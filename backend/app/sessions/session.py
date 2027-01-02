"""A session = one in-memory SpatialData + one FIFO queue + one worker thread +
its attrs state (DESIGN §11.1). Compute mutates in place; the queue is strictly
serial (§6.2). A read/write lock keeps async data serving off a half-mutated
object (§20.2).
"""
import contextlib
import os
import queue
import shutil
import threading
import time
import uuid
import zipfile
from concurrent.futures import BrokenExecutor, ThreadPoolExecutor
from contextlib import contextmanager

from . import appstate, save_request
from .adapter import ADAPTER
from ..persistence.working_files import (LostWorkingFiles, NotedFile, crc_of, files_in_zip,
                                         is_whole)
from ..registry.introspect import REGISTRY
from ..registry.reader_paths import validate_reader_params
from ..transport import livelog
from ..transport.sse import BUS
from ..workdir import writing_work_dir


class RWLock:
    """Many readers OR one writer, writer-preferring (DESIGN §20.2): a waiting writer
    blocks NEW readers while in-flight ones drain, so sustained overlapping reads
    (deck.gl tile bursts) can't starve a compute commit/save indefinitely."""
    def __init__(self):
        self._cond = threading.Condition()
        self._readers = 0
        self._writer = False
        self._writers_waiting = 0

    def acquire_read(self, timeout=None):
        """Block until no writer holds — or is waiting for — the lock, then register a
        reader. With `timeout` (seconds), give up and return False if the writer side
        still blocks entry when it elapses; return True once the read lock is held."""
        with self._cond:
            if timeout is None:
                while self._writer or self._writers_waiting > 0:
                    self._cond.wait()
            else:
                deadline = time.monotonic() + timeout
                while self._writer or self._writers_waiting > 0:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return False
                    self._cond.wait(remaining)
            self._readers += 1
            return True

    def release_read(self):
        with self._cond:
            self._readers -= 1
            if self._readers == 0:
                self._cond.notify_all()

    def acquire_write(self):
        with self._cond:
            # Register as waiting BEFORE blocking so acquire_read stops admitting new
            # readers (writer preference). try/finally: an interrupted wait must not
            # leak the count, or readers would be locked out forever.
            self._writers_waiting += 1
            try:
                while self._writer or self._readers > 0:
                    self._cond.wait()
                self._writer = True
            finally:
                self._writers_waiting -= 1
                if not self._writer:
                    # Interrupted before taking ownership: readers this waiting
                    # writer held back may have no other notifier left, wake them.
                    self._cond.notify_all()

    def release_write(self):
        with self._cond:
            self._writer = False
            self._cond.notify_all()

    @contextmanager
    def reading(self, timeout=None):
        if not self.acquire_read(timeout):
            raise TimeoutError("read lock not acquired within timeout")
        try:
            yield
        finally:
            self.release_read()

    @contextmanager
    def writing(self):
        self.acquire_write()
        try:
            yield
        finally:
            self.release_write()


def _now():
    import datetime
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


# Extracts (`Function.read_lane`) run off the serial queue on this shared pool so they
# don't wait behind a long compute (DESIGN §24). Plots stay on the queue: they cache
# `uns['<col>_colors']` on the live table (see `_enqueue_job`). Each task blocks on the
# compute pool, so a few threads suffice — extras just queue on the compute pool.
_READ_LANE_WORKERS = 4
_read_lane_pool: "ThreadPoolExecutor | None" = None
_read_lane_lock = threading.Lock()


def _read_lane_executor() -> "ThreadPoolExecutor":
    # Lazily built the first time an extract is dispatched. Guard the init: HTTP
    # executor threads for different sessions can reach here concurrently, and an
    # unlocked check-then-create would build (and orphan) two pools.
    global _read_lane_pool
    if _read_lane_pool is None:
        with _read_lane_lock:
            if _read_lane_pool is None:
                _read_lane_pool = ThreadPoolExecutor(max_workers=_READ_LANE_WORKERS,
                                                     thread_name_prefix="readlane")
    return _read_lane_pool


def _shallow_adata(adata):
    """A container-level copy of the active table that SHARES the underlying arrays but
    has independent obs/var/obsm/... containers. Compute commits only ever rebind
    container entries (`m[k] = v`, DESIGN §24), never mutate array contents in place, so
    this snapshot stays consistent while the live object keeps changing — safe to pickle
    to the compute pool for a read-lane extract even as a concurrent compute commits.
    (loky pickles args asynchronously on a feeder thread, so a read lock can't cover the
    pickle; a private snapshot is what makes it race-free.)"""
    import anndata as ad
    import pandas as pd
    snap = ad.AnnData(
        X=adata.X,
        obs=adata.obs.copy(deep=False), var=adata.var.copy(deep=False),
        obsm=dict(adata.obsm), varm=dict(adata.varm),
        obsp=dict(adata.obsp), varp=dict(adata.varp),
        layers=dict(adata.layers), uns=dict(adata.uns),
    )
    if adata.raw is not None:
        # .raw is never rebound by a commit, so share its arrays too (no data copy).
        snap.raw = ad.AnnData(X=adata.raw.X, var=adata.raw.var.copy(deep=False),
                              obs=pd.DataFrame(index=adata.obs_names))
    return snap


class _ReadSnapshot:
    """The read-only slice of the `session` surface an extract's `execute()` touches
    (active_table/sdata/active_image), backed by a shallow table snapshot. Read-lane jobs
    are adata-only, so sdata/image are None."""
    def __init__(self, adata):
        self._adata = adata
        self.sdata = None

    def active_table(self):
        return self._adata

    def active_image(self):
        return None


# The statuses `Session.job_status` reports once a job will not change again. A drawn
# plot's durable record can later move to `invalidated`, but that is the record's status:
# the job's own stays `drawn`, so `invalidated` never reaches a caller of job_status.
TERMINAL_JOB_STATUSES = frozenset({"completed", "drawn", "failed", "cancelled"})

_CLOSED_WHILE_LOADING = "the session was closed before it finished loading"
_CANCELLED_WHILE_LOADING = "the load was cancelled before it finished"


class SessionLoadingError(Exception):
    """A mutation refused because the session is still `loading` (see
    `Session._refuse_while_loading`). Not a RuntimeError: the routes' `bad_request`
    maps those to 400, and this is a conflict with the session's state (main.py maps it
    to 409)."""


# What the shared session guards (deps.py) refuse a request with. Raised as domain
# errors because those guards are also reached off-HTTP, by the MCP surface; main.py
# maps each onto its status once. None is a RuntimeError/KeyError/ValueError: routes
# catch those around the same calls to answer 400/404, and would relabel these.
class SessionNotFoundError(Exception):
    """No live session has the requested id (404)."""


class SessionReadOnlyError(Exception):
    """A mutation refused because the session is read-only (403)."""


class SessionLockedError(Exception):
    """A mutation refused because another viewer holds the session's edit lock (423)."""


class SessionBusyError(Exception):
    """A read that could not take the session's read lock in time (503, retryable)."""


def _updated_in_place(name: str) -> bool:
    """Whether an incremental save may change this file of the store and still need what is
    in it: metadata, and shapes, which it may put in another order (`store._index_shapes`)."""
    return name.endswith(".json") or name.startswith("shapes/") and name.endswith(".parquet")


class Session:
    def __init__(self, sid, name, sdata, app_state, manager, parent_id=None, store_path=None,
                read_only=False):
        self.id = sid
        self.name = name
        self.sdata = sdata
        self.app_state = app_state
        self.manager = manager
        self.parent_id = parent_id
        self.store_path = store_path
        # True for a session opened frozen (create_from_load(read_only=True)), or one
        # whose checkpoint carries a newer app_state schema than this app (`_run_load`):
        # every mutating route rejects it (deps.py::get_writable_session) so it stays a
        # read-only view of its checkpoint.
        self.read_only = read_only
        # True when the in-memory object matches its saved checkpoint: set on load
        # (matches the file it came from) and after every save; cleared by any
        # data/history mutation. Drives the "unsaved changes" indicator.
        self.saved = store_path is not None
        # Which parts of the object changed since the last save, so a save can rewrite
        # only those (see _write_checkpoint). `force_full` trips whenever a raster or
        # other non-table element changed, since those can't be updated incrementally,
        # and stays set once a full save has run (see _write_checkpoint).
        self.dirty_tables: set[str] = set()
        self.dirty_transforms: set[str] = set()
        self.force_full = False
        # Serializes checkpoint writes. Saves hold only the RWLock read lock (so data
        # reads can continue during a multi-GB zip), but an incremental save mutates
        # the backing store in place, and snapshot saves run off the serial worker (in
        # the FastAPI thread pool) — so two saves could otherwise clobber the store.
        self._save_lock = threading.Lock()
        self.extract_dir = None  # temp dir if loaded from a .zarr.zip; cleaned on close
        self.raster_cache_dir = None  # temp store of tile-normalized rasters; cleaned on close
        self.raster_stores: dict[str, str] = {}  # element name -> its {i}.zarr store dir in raster_cache_dir
        # What the folders that rasters and points are read from held when they were opened,
        # and what the store unpacked into `extract_dir` held, so a save can tell that files
        # have gone (_write_checkpoint).
        self.source_files: dict[str, dict[str, NotedFile]] = {}
        self._store_files: dict[str, NotedFile] = {}
        # The store that the figures and logs this session was opened with are read from: the
        # one unpacked into `extract_dir` (in an archive it can sit one folder down), or the
        # folder opened in place. `store_path` moves on with each save.
        self.opened_store = store_path
        self.stored_figures: dict[str, dict[str, int]] = {}  # `figure_index` of that store
        self.raster_cache_mb = 0.0  # on-disk size of raster_cache_dir; computed once at load, surfaced in resource_sample
        # Set by manager.close under the write lock. A checkpoint load or read bootstrap
        # computes with no lock held, so close() can run first and find no object; both
        # adoption paths check this under their own write lock and discard what they
        # staged instead of adopting it into a removed session.
        self.closed = False
        # The checkpoint load or read bootstrap that brings in the first object. While
        # it is held at the memory boundary it can be cancelled, which must end the
        # session `errored` rather than leave it loading with nothing coming.
        self._first_job = None
        self.created_at = _now()
        self.status = "ready" if sdata is not None else "loading"
        self.error = None  # failure message when status == "errored"; surfaced in the session summary
        self.active_table_key = self._default_table_key()

        self.lock = RWLock()
        # Guards the job/history bookkeeping (`_jobs` and the app_state collections)
        # that the event-loop thread (endpoints) and the worker thread both touch, so
        # a cancel/dequeue claim is atomic and iteration never races a mutation. It is
        # only ever held for quick dict/list operations — never across an RWLock
        # acquire — so it cannot deadlock against the compute write lock. A thread that
        # needs both takes `lock` first.
        self._book = threading.Lock()
        self._queue: "queue.Queue" = queue.Queue()
        self._jobs = {}                 # job_id -> {kind, descriptor, status}
        self._failed_logs = {}          # job_id -> log of a failure with no history record (special jobs: save, subset, load, …)
        # Jobs whose compute worker died mid-call (OOM kill, segfault) rather than raising.
        self._worker_killed = set()
        # plot_id -> {"svg":bytes,"pdf":bytes,"png":bytes} for the plots THIS session
        # drew; `figure`/`figure_index` fall back to the ones a loaded checkpoint carries.
        self.plot_figures = {}
        self._stop = threading.Event()
        self._worker = threading.Thread(target=self._run, name=f"worker-{sid}", daemon=True)
        self._worker.start()

    # ---- object accessors -------------------------------------------------
    def _default_table_key(self):
        if self.sdata is None:
            return None
        keys = list(self.sdata.tables.keys())
        return keys[0] if keys else None

    def active_table(self):
        if self.sdata is None or self.active_table_key is None:
            raise RuntimeError("session has no table yet")
        return self.sdata.tables[self.active_table_key]

    def _table_field_paths(self) -> list[str]:
        """Every versioned field path of the active table (`obs:`, `obsm:`, `obsp:`,
        `layers:`, plus the coarse `X:` gene-expression marker) — the set to bump when
        the whole table is replaced at once (e.g. a reshaping compute like filter_cells,
        which also changes X for every remaining cell)."""
        ad = self.active_table()
        return ([f"obs:{c}" for c in ad.obs.columns] + [f"obsm:{k}" for k in ad.obsm]
                + [f"obsp:{k}" for k in ad.obsp] + [f"layers:{k}" for k in ad.layers] + ["X:"])

    def active_image(self):
        imgs = list(getattr(self.sdata, "images", {}).keys())
        return self.sdata.images[imgs[0]] if imgs else None

    def edit_displays(self, edit) -> None:
        """Replace the display list with `edit(current)`, the one way displays change.
        `edit` returns a new list and leaves the current one, and every spec in it,
        untouched: a display list never changes once published, so whoever holds one (a
        save writing it out for minutes, a figure render) keeps a consistent list with no
        lock. That is what spares a display edit the object's write lock, where waiting
        behind a save would hold back every new reader until the save ended."""
        with self._book:
            self.app_state["displays"] = edit(self.app_state["displays"])

    def add_display(self, spec: dict) -> dict:
        """Append a display spec, assigning it an id."""
        self._refuse_while_loading(displays=True)
        spec["id"] = str(uuid.uuid4())
        self.edit_displays(lambda displays: [*displays, spec])
        return spec

    def update_display(self, display_id: str, spec: dict) -> bool:
        """Replace the display identified by `display_id`. Returns False if no such
        display exists."""
        self._refuse_while_loading(displays=True)
        if all(d["id"] != display_id for d in self.app_state["displays"]):
            return False  # a display is never removed, so one found here is still there
        spec["id"] = display_id
        self.edit_displays(
            lambda displays: [spec if d["id"] == display_id else d for d in displays])
        return True

    # ---- enqueue / staging (PENDING lifecycle, spec §5.4) -----------------
    def _refuse_while_loading(self, *, displays: bool = False) -> None:
        """Refuse an app_state mutation the first object's arrival would lose. A
        checkpoint load (the one loading session with a `store_path`) replaces app_state
        wholesale when it lands (`_run_load`), so a record or edit made against the
        placeholder would silently vanish. A read bootstrap keeps app_state, so history
        writes queue behind it and run on what it adopts. Display writes (`displays`) are
        refused during either: until the object lands there is no table for a display to
        resolve against, and one added early would stand in for the default displays
        (`auto_displays`). Special jobs (save, annotate, …) need no check: they queue
        behind the load and run against what it adopts."""
        if self.status == "loading" and (displays or self.store_path is not None):
            raise SessionLoadingError("the session is still loading; try again once it is ready")

    def _collection(self, ec: str) -> list:
        return self.app_state["plots"] if ec == "plot" else self.app_state["compute_history"]

    def _make_record(self, descriptor: dict, entry_id: str, status: str):
        fn = self.manager.registry.get(f"{descriptor['namespace']}.{descriptor['function']}")
        ec = "plot" if (fn is not None and fn.effect_class == "plot") else "compute"
        rec = {"id": entry_id, "namespace": descriptor["namespace"], "function": descriptor["function"],
               "params": descriptor.get("params", {}), "status": status,
               "library_versions": self.manager.registry.library_versions}
        if ec == "plot":
            rec["references"] = self._references(descriptor.get("params", {}))
        else:
            rec["structural_diff"] = {}
        return ec, rec

    def _enqueue_job(self, entry_id: str, ec: str, descriptor: dict):
        self._jobs[entry_id] = {"kind": ec, "descriptor": descriptor, "status": "queued"}
        fn = self.manager.registry.get(f"{descriptor['namespace']}.{descriptor['function']}")
        revision = fn and (fn.revision or (appstate.REWRITING_REVISION if fn.key in appstate.REWRITING_STEPS else ""))
        if revision:
            # Here, not when the record is made: a staged step or a redraw can be an earlier
            # version's record, run by this one.
            rec = self._find_record(entry_id, ec)
            rec["library_versions"] = {**rec["library_versions"], fn.key: revision}
        if fn is not None and fn.read_lane:
            # Extract: run it concurrently on a table snapshot instead of behind the serial
            # mutation queue, so an extract of existing data doesn't wait out a running
            # compute (DESIGN §24). Plots stay on the queue (they persist uns colors).
            BUS.publish("job.queued", {"session_id": self.id, "job_id": entry_id,
                                       "descriptor": descriptor, "position": 0, "effect_class": ec})
            _read_lane_executor().submit(self._run_read_lane, entry_id, ec, descriptor)
            return
        self._queue.put((entry_id, ec, descriptor))
        BUS.publish("job.queued", {"session_id": self.id, "job_id": entry_id,
                                   "descriptor": descriptor, "position": self._queue.qsize(),
                                   "effect_class": ec})

    def _guard_reader_paths(self, descriptor: dict):
        """Containment-check a read-effect descriptor's paths before it is recorded.

        Session creation validates its own descriptor (manager.create_from_read), but a
        reader re-run on an already-open session is a supported flow (see the re-import
        note in _run_call) and arrives here instead — from /jobs, /jobs/stage,
        /recipe/run and the MCP run_function tool. Without this, any of those reads a
        store from outside DATA_DIR and adopts it into the session. Raises RuntimeError,
        which the routes map to 400."""
        fn = self.manager.registry.get(f"{descriptor['namespace']}.{descriptor['function']}")
        if fn is not None and fn.effect_class == "read":
            validate_reader_params(descriptor.get("params", {}))

    def enqueue_descriptor(self, descriptor: dict, *, bootstrap: bool = False) -> str:
        """Run-now fast path: record + submit immediately. A failed job stays in
        history for the user to inspect or delete (audit-log model, DESIGN §6.1).
        `bootstrap` marks the read that creates the session (create_from_read)."""
        self._refuse_while_loading()
        self._guard_reader_paths(descriptor)
        entry_id = str(uuid.uuid4())
        ec, rec = self._make_record(descriptor, entry_id, "queued")
        self._collection(ec).append(rec)
        if bootstrap:
            self._first_job = entry_id
        self._enqueue_job(entry_id, ec, descriptor)
        return entry_id

    def stage_descriptor(self, descriptor: dict) -> str:
        """Stage a PENDING step: visible + editable, not submitted (spec §5.4)."""
        self._refuse_while_loading()
        self._guard_reader_paths(descriptor)
        entry_id = str(uuid.uuid4())
        ec, rec = self._make_record(descriptor, entry_id, "pending")
        self._collection(ec).append(rec)
        return entry_id

    def _descriptor_of(self, rec: dict) -> dict:
        return {"namespace": rec["namespace"], "function": rec["function"], "params": rec["params"]}

    def run_pending(self, entry_id: str) -> bool:
        self._refuse_while_loading()
        for ec in ("compute", "plot"):
            rec = self._find_record(entry_id, ec)
            if rec and rec["status"] == "pending":
                rec["status"] = "queued"
                self._enqueue_job(entry_id, ec, self._descriptor_of(rec))
                return True
        return False

    def run_all_pending(self) -> int:
        self._refuse_while_loading()
        n = 0
        for ec in ("compute", "plot"):
            for rec in list(self._collection(ec)):
                if rec["status"] == "pending" and self.run_pending(rec["id"]):
                    n += 1
        return n

    def edit_pending(self, entry_id: str, params: dict) -> bool:
        self._refuse_while_loading()
        for ec in ("compute", "plot"):
            rec = self._find_record(entry_id, ec)
            if rec and rec["status"] == "pending":
                # Re-check: this rewrites the params run_pending will later execute, so
                # a staged step validated at stage time could otherwise be edited into
                # an out-of-root path.
                self._guard_reader_paths({**self._descriptor_of(rec), "params": params})
                rec["params"] = params
                if ec == "plot":
                    rec["references"] = self._references(params)
                return True
        return False

    def delete_entry(self, entry_id: str) -> bool:
        """Remove a history entry the user chose to delete (e.g. a kept failure).
        Queued/running entries can't be deleted; cancel them first."""
        self._refuse_while_loading()
        for ec in ("compute", "plot"):
            coll = self._collection(ec)
            for i, rec in enumerate(coll):
                if rec["id"] == entry_id:
                    if rec.get("status") in ("queued", "running"):
                        return False
                    coll.pop(i)
                    self.plot_figures.pop(entry_id, None)
                    # Drop the worker-side bookkeeping too, or GET /jobs/{id} and
                    # /jobs/{id}/log keep answering for an entry the user deleted.
                    self._jobs.pop(entry_id, None)
                    self._failed_logs.pop(entry_id, None)
                    return True
        return False

    def enqueue_special(self, kind: str, payload: dict) -> str:
        job_id = str(uuid.uuid4())
        self._jobs[job_id] = {"kind": kind, "descriptor": payload, "status": "queued"}
        self._queue.put((job_id, kind, payload))
        BUS.publish("job.queued", {"session_id": self.id, "job_id": job_id,
                                   "descriptor": {"kind": kind}, "position": self._queue.qsize()})
        return job_id

    def enqueue_load(self, path: str, load_id: str | None = None,
                     adopt_name: bool = True) -> str:
        """Open a saved checkpoint as this session's first job (create_from_load). The
        unzip/read/re-tile is too slow to run inside the POST — a large store blows past a
        fronting proxy's origin timeout (a 504) — so it runs here on the worker and adopts
        the object under the write lock, exactly like a read bootstrap.

        `adopt_name` lets the checkpoint's own recorded name (`app_state["name"]`, see
        `rename`) replace the filename-derived one the shell was created with; the caller
        clears it when the user named this session explicitly."""
        self._first_job = self.enqueue_special("load", {"path": path, "load_id": load_id,
                                                        "adopt_name": adopt_name})
        return self._first_job

    def cancel(self, job_id: str) -> bool:
        """Cancel a QUEUED job only (RUNNING is non-interruptible, §6.1). Claims the
        job under _book so it can't race the worker's dequeue: the worker flips the
        same status to "running" under _book, so exactly one of cancel/run wins."""
        with self._book:
            job = self._jobs.get(job_id)
            if not job or job["status"] != "queued":
                return False
            job["status"] = "cancelled"  # worker skips cancelled entries
            self._drop_history(job_id, job.get("kind"))
        if job_id == self._first_job:
            # The load or bootstrap was claimed while held at the memory boundary: no
            # object will ever arrive.
            self._mark_errored(_CANCELLED_WHILE_LOADING)
        return True

    # ---- worker loop ------------------------------------------------------
    def _run(self):
        while not self._stop.is_set():
            try:
                job_id, kind, payload = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue
            # Claim the job atomically against cancel(): once it flips to "running"
            # here, a concurrent cancel() sees status != "queued" and refuses, so a
            # cancelled job can never still execute and mutate the object (§6.1 audit
            # model). Checking the status and claiming the job in two separate steps
            # would let a job cancelled in between still run with its history record
            # dropped.
            with self._book:
                job = self._jobs.get(job_id)
                if job is None or job["status"] == "cancelled":
                    continue
                job["status"] = "running"
            # Memory boundary at dequeue: hold THIS job in place until admit_job accepts
            # it, rather than re-putting it on the queue — a tail re-put would let a
            # later-submitted job run first, breaking strict seriality (DESIGN §6.2).
            # The pressure (often a transient tile burst) usually clears in seconds.
            # For each wait the job is flipped back to "queued" so cancel() can still
            # claim it, then re-claimed — exactly one of cancel/run wins, as at dequeue.
            # admit_job publishes memory.warning per refused check, so the hold reports
            # once per backoff interval.
            cancelled = False
            while not self.manager.admit_job(self):
                with self._book:
                    j = self._jobs.get(job_id)
                    if j is not None and j["status"] == "running":
                        j["status"] = "queued"
                self._stop.wait(self._MEMORY_HOLD_BACKOFF_S)
                if self._stop.is_set():
                    return
                with self._book:
                    j = self._jobs.get(job_id)
                    if j is None or j["status"] != "queued":  # cancelled during the hold
                        cancelled = True
                        break
                    j["status"] = "running"
            if cancelled:
                continue
            try:
                self._dispatch(job_id, kind, payload)
            except Exception as e:  # a bookkeeping error must never kill the worker
                import traceback
                traceback.print_exc()
                self._fail(job_id, kind, str(e))

    def _dispatch(self, job_id, kind, payload):
        # The job's worker-record status was already claimed "running" under _book in
        # _run (the atomic point vs cancel); here just mirror it to the durable record.
        self._set_status(job_id, kind, "running")
        BUS.publish("job.started", {"session_id": self.id, "job_id": job_id})
        try:
            if kind in ("compute", "plot"):
                self._run_call(job_id, kind, payload)
            elif kind == "save":
                self._run_save(job_id, payload)
            elif kind == "subset":
                self._run_subset(job_id, payload)
            elif kind == "annotate":
                self._run_annotate(job_id, payload)
            elif kind == "shape_annotate":
                self._run_shape_annotate(job_id, payload)
            elif kind == "set_transform":
                self._run_set_transform(job_id, payload)
            elif kind == "load":
                self._run_load(job_id, payload)
        except BrokenExecutor as e:
            # The OS killed the compute worker (compute_pool.run), which is the
            # environment failing rather than the call. The offline CLI tells the
            # two apart (worker_killed) so a workflow can retry with more memory.
            self._worker_killed.add(job_id)
            self._fail(job_id, kind, str(e))
        except Exception as e:  # worker must never die
            self._fail(job_id, kind, str(e))
        finally:
            self._prune_jobs()

    _TERMINAL_JOB_CAP = 200
    _MEMORY_HOLD_BACKOFF_S = 2.0  # pause before retrying a job held at the memory boundary

    def _prune_jobs(self):
        """Bound worker job bookkeeping. Queued/running entries are always kept; the
        durable record lives in app_state. Old terminal entries (and their logs) are
        dropped beyond a recent window."""
        terminal = [jid for jid, j in list(self._jobs.items())
                    if j["status"] in TERMINAL_JOB_STATUSES]
        if len(terminal) <= self._TERMINAL_JOB_CAP:
            return
        for jid in terminal[:-self._TERMINAL_JOB_CAP]:  # all but the most recent CAP
            self._jobs.pop(jid, None)
            self._failed_logs.pop(jid, None)

    def _adopt_rasters(self, known_stores, progress=None) -> None:
        """Re-tile the live object's images/labels and take ownership of the resulting
        cache dir. Shared by the three commit paths that can introduce or replace
        rasters: whole-object adoption, in-place images/labels facet merge, and
        checkpoint load.

        A reshaping op (e.g. filter_cells) returns a new object carrying the SAME
        already-tiled refs forward, so normalize_rasters finds them canonical and
        rebuilds nothing (new_cache is None). Those refs still stream lazily from the
        previous cache, so it must be KEPT — deleting it would leave every image a
        dangling ref that zarr fills with 0 (a black canvas, no error). Only when a
        genuinely fresh, non-canonical object is adopted does normalize build a new
        store, orphaning the previous cache; drop it only then. The store map is
        assigned unconditionally — normalize_rasters can return canonical-and-local
        entries even when it builds no new dir. `known_stores` is the element-name->
        store map trusted as already-local (callers empty it when identity can't be
        trusted); `progress` streams a lengthy rebuild's log when set."""
        from .. import rasters
        from ..persistence.store import note_source_files
        prev_cache = self.raster_cache_dir
        unpacked = (str(self.sdata.path), self._store_files) if self._store_files and self.sdata.path else None
        if unpacked is not None:
            # Before the rebuild too, which would otherwise bake a lost chunk in as a blank.
            self.source_files = note_source_files(self.sdata, self.source_files, unpacked)
        with writing_work_dir():
            new_cache, new_stores = rasters.normalize_rasters(self.sdata, progress, known_stores=known_stores)
        self.raster_stores = new_stores
        self.source_files = note_source_files(self.sdata, self.source_files, unpacked)
        if new_cache is not None:
            self.raster_cache_dir = new_cache
            self.raster_cache_mb = rasters.cache_size_mb(new_cache)
            # A PARTIAL rebuild is the common case for an in-place facet merge: only the
            # changed element moves into new_cache while the rest keep the store dir
            # normalize_rasters carried forward from `known_stores` — which is prev_cache.
            # Deleting it then dangles those refs into zarr fill values, i.e. the silent
            # black canvas described above, so keep it while anything still points inside.
            if prev_cache and prev_cache != new_cache and not any(
                    str(s) == prev_cache or str(s).startswith(prev_cache + os.sep)
                    for s in new_stores.values()):
                shutil.rmtree(prev_cache, ignore_errors=True)

    def _run_call(self, job_id, kind, descriptor):
        # kind is always "compute" or "plot" here (the only two _dispatch routes here).
        # The call itself (ADAPTER.execute) runs the compute in a subprocess and holds
        # NO lock: the child works on a pickled copy (registry/kernel.py), so the live
        # object is untouched for the whole — possibly minutes-long — compute. Reads
        # (session state, obs values, image tiles, arrow data) therefore keep serving
        # the last-committed object during a job instead of blocking on the write lock
        # for its entire duration (DESIGN §20.2). Only the commit below mutates the live
        # object, held under a brief write lock.
        # A read bootstrap can run for minutes; stream its log to the client live so the
        # import spinner shows progress (transport/livelog.py). Other jobs just buffer.
        fn = REGISTRY.get(f"{descriptor['namespace']}.{descriptor['function']}")
        target = (livelog.job_target(self.id, job_id)
                  if fn is not None and fn.effect_class == "read" else contextlib.nullcontext())
        # No object adopted before this call: it is the read bootstrap, and a failure
        # leaves the session with nothing to show.
        bootstrap = self.sdata is None
        result = None
        try:
            with target:
                result = ADAPTER.execute(descriptor, self)
            if result.status == "failed":
                if bootstrap:
                    self._mark_errored(result.error or "failed")
                self._fail(job_id, kind, result.error or "failed", log=result.log)
                return
            with self.lock.writing():
                if self.closed:
                    # close() ran while the call computed (it holds no lock), so it found
                    # nothing of this result to clean up. Adopting now would leave the
                    # staged extract dir, and the raster cache _adopt_rasters builds, in
                    # WORK_DIR with no owner, and the summary would put the removed
                    # session back in every client's list.
                    if result.extract_dir is not None:
                        shutil.rmtree(result.extract_dir, ignore_errors=True)
                    # Settled without an announcement, so a waiter still polling this
                    # object (MCP run_function / create_session) stops.
                    self._jobs[job_id]["status"] = "cancelled"
                    if bootstrap:
                        self.status, self.error = "errored", _CLOSED_WHILE_LOADING
                    return
                if result.new_object is not None:
                    new_object = result.new_object
                    import anndata
                    if isinstance(new_object, anndata.AnnData):
                        # Reflected read.* squidpy readers (visium/vizgen/nanostring) return
                        # a bare AnnData, which has no .tables: adopting it as-is leaves
                        # _default_table_key None and the session "ready" but silently dead.
                        # Wrap it here, at the single adoption point, so the raster-collision
                        # guard and everything downstream sees a SpatialData.
                        from spatialdata import SpatialData
                        new_object = SpatialData(tables={"table": new_object})
                    # Adopt a returned object (read bootstrap / Edge B) under the write lock
                    # so readers never see a new sdata with a stale table key.
                    # A reshape that emptied a region (filter_cells dropping a whole
                    # CosMx FOV) would otherwise leave a table its next save rejects.
                    from . import transform
                    transform.prune_table_regions(new_object)
                    replaced = self.sdata is not None and self.sdata is not new_object
                    if replaced:
                        from .. import imaging
                        imaging.evict_caches(self.sdata)  # old id() is about to be freed
                    self.sdata = new_object
                    self.force_full = True  # a freshly adopted object must be written whole once
                    if result.extract_dir is not None and result.extract_dir != self.extract_dir:
                        # A reader staged the temp dir its archive unpacked into (see
                        # CallResult.extract_dir); own it atomically with the object it
                        # backs. The previous dir served only the object just replaced,
                        # so retire it here — a re-import would otherwise leak one
                        # unpacked multi-GB dir per run (WORK_DIR is tmpfs in the
                        # shipped compose).
                        if self.extract_dir:
                            shutil.rmtree(self.extract_dir, ignore_errors=True)
                        self.extract_dir = result.extract_dir
                        self.opened_store = str(new_object.path)
                    is_read_call = fn is not None and fn.effect_class == "read"
                    # An imported store may itself be a checkpoint this app wrote (opened
                    # via Import Data instead of the checkpoint loader): its attrs carry
                    # the writing session's app_state, whose compute_history is the
                    # provenance of the data. Carry those records into this session
                    # instead of silently dropping them.
                    if is_read_call:
                        self._adopt_import_history(new_object)
                        self._store_files = result.extract_files
                    # A reader's images/labels can be single-scale or huge-chunked; tile
                    # them now so the canvas never realizes a multi-GB chunk per tile.
                    # known_stores is keyed by element NAME, not dataset identity, so it's
                    # only trustworthy on a same-object reshape: a genuine re-import (a
                    # read-effect function re-run on an already-open session,
                    # registry/custom/read_spatialdata.py) can hand back a fresh dataset
                    # that happens to reuse a conventional image name, which would otherwise
                    # be wrongly treated as "already known local" — leaving raster_stores[name]
                    # pointing at the PREVIOUS dataset's cache dir. Force a from-scratch
                    # locality check for every read call by passing no prior knowledge at
                    # all (the first bootstrap has none to pass anyway).
                    known_stores = {} if is_read_call else self.raster_stores
                    # A read call's rebuild (the first bootstrap or a re-import) can be
                    # lengthy (multi-GB); stream its progress over the same job.log channel
                    # `target` above already taps, so the import spinner keeps moving during
                    # this (write-lock-held) rebuild.
                    progress = ((lambda message, pct=None: BUS.publish(
                        "job.log", {"session_id": self.id, "job_id": job_id, "chunk": f"{message}\n"}))
                                if is_read_call else None)
                    self._adopt_rasters(known_stores, progress)
                    self.active_table_key = self._default_table_key()
                    if not self.app_state["displays"]:
                        self.manager.auto_displays(self)
                    self.status = "ready"  # the read bootstrap adopted the object
                    self.error = None
                    self._publish_summary()
                    # Replacing the live object mid-session (e.g. sc.pp.filter_cells adopted
                    # whole, §4.6) changed every field: the row-count differs, so any cached
                    # canvas array is now stale. The facet diff can't express a wholesale
                    # swap, so bump every field path of the new table explicitly, letting the
                    # canvas refetch and dependent plots invalidate.
                    if replaced and not result.changed_fields:
                        result.changed_fields = self._table_field_paths()
                else:
                    # The common compute/plot path: write the child's changed facets back
                    # onto the live object. This is the only live-object mutation here, so it
                    # alone needs the write lock.
                    from ..registry import kernel
                    if result.changed_facets:
                        kernel.apply_changed_facets(self.active_table(), self.sdata, result.changed_facets)
                        if "images" in result.changed_facets or "labels" in result.changed_facets:
                            # A compute that wrote an images/labels facet in place (mutating
                            # facets without reshaping the table, so it never reaches the
                            # new_object branch above) still needs tile-chunking, or it
                            # reproduces the multi-GB-chunk-per-tile OOM rasters.py exists
                            # to prevent, and the new element never gets a raster_stores
                            # entry. An ordinary in-session mutation, never a re-import, so
                            # the existing known_stores map is always trusted.
                            self._adopt_rasters(self.raster_stores)
                            # imaging's chunk/norm caches key on (id(sdata), element, ...),
                            # and an in-place facet merge keeps the same object identity —
                            # so without an eviction, raster_store would keep serving
                            # pre-compute chunk bytes under the new ETag and thumbnails
                            # would keep the stale channel norm.
                            from .. import imaging
                            imaging.evict_caches(self.sdata)
        except Exception as e:
            # Adoption failed before the staged dir was owned (self.extract_dir still
            # differs): nothing tracks it — close() cleans only self.extract_dir — so
            # drop it here or the unpacked archive leaks. A failure AFTER the swap
            # leaves the dir owned (equal), and close() handles it.
            if (result is not None and result.extract_dir is not None
                    and result.extract_dir != self.extract_dir):
                shutil.rmtree(result.extract_dir, ignore_errors=True)
            if bootstrap:
                # _dispatch only fails the job, and the status is what the UI and the MCP
                # create_session tool wait on: without this the session reads "loading"
                # forever. A half-adopted object stays bound with the dirs it owns, which
                # close() removes.
                self._mark_errored(str(e))
            raise

        self.saved = False  # a completed compute/plot changed the object or its cached state

        if kind == "plot":
            # A plot mutates nothing but may cache uns['<col>_colors'] on the active
            # table (see the write-lock note above), so that element is now dirty.
            if self.active_table_key:
                self.dirty_tables.add(self.active_table_key)
            self.plot_figures[job_id] = {"svg": result.figure_svg, "pdf": result.figure_pdf,
                                         "png": result.figure_png}
            self._set_status(job_id, kind, "drawn", log=result.log)
            BUS.publish("plot.drawn", {"session_id": self.id, "plot_id": job_id})
            BUS.publish("job.completed", {"session_id": self.id, "job_id": job_id, "kind": "plot",
                                          "plot_id": job_id, "data_versions": self.app_state["data_versions"]})
            return

        # compute
        self._set_status(job_id, kind, "completed", structural_diff=result.structural_diff, log=result.log)
        self._mark_dirty(result.structural_diff)
        appstate.bump_versions(self.app_state, result.changed_fields)
        invalidated = self._invalidate_plots(result.changed_fields)
        BUS.publish("job.completed", {"session_id": self.id, "job_id": job_id, "kind": "compute",
                                      "structural_diff": result.structural_diff,
                                      "data_versions": self.app_state["data_versions"]})
        if invalidated:
            BUS.publish("plot.invalidated", {"session_id": self.id, "plot_ids": invalidated})

    def _run_read_lane(self, job_id, ec, descriptor):
        """Run an extract concurrently on a shallow snapshot of the active table, off the
        serial worker (DESIGN §24). An extract reads a value out of the object (e.g.
        `sc.get.*`) and writes nothing back, so it never needs the mutation queue. Claims
        the job against cancel() like `_run`, snapshots under a brief read lock, then runs
        the call in the compute pool with NO lock held — the snapshot is private, so a
        concurrent compute commit can't corrupt its async pickle."""
        with self._book:
            job = self._jobs.get(job_id)
            if job is None or job["status"] == "cancelled":
                return
            job["status"] = "running"
        self._set_status(job_id, ec, "running")
        BUS.publish("job.started", {"session_id": self.id, "job_id": job_id})
        try:
            with self.lock.reading():
                snapshot = _ReadSnapshot(_shallow_adata(self.active_table()))
            result = ADAPTER.execute(descriptor, snapshot)  # runs in the compute pool, no lock held
            if result.status == "failed":
                self._fail(job_id, ec, result.error or "failed", log=result.log)
                return
            # Read-only: the extract's value is not written back to the live object.
            self._set_status(job_id, ec, "completed", log=result.log)
            BUS.publish("job.completed", {"session_id": self.id, "job_id": job_id, "kind": "compute",
                                          "structural_diff": {}, "data_versions": self.app_state["data_versions"]})
        except Exception as e:  # a read-lane failure must never take down the pool thread
            self._fail(job_id, ec, str(e))
        finally:
            self._prune_jobs()

    def _commit_field_changes(self, job_id, kind, changed, *, invalidate: bool = False) -> None:
        """Shared post-write bookkeeping for the annotate handlers: group changed field
        paths (`elem:key`) into a structural diff, mark dirty, bump versions, optionally
        invalidate dependent plots, and publish `job.completed`."""
        self.saved = False
        self._jobs[job_id]["status"] = "completed"
        diff: dict = {}
        for f in changed:
            elem, key = f.split(":", 1)
            diff.setdefault(elem, []).append(key)
        self._mark_dirty(diff)
        appstate.bump_versions(self.app_state, changed)
        invalidated = self._invalidate_plots(changed) if invalidate else []
        BUS.publish("job.completed", {"session_id": self.id, "job_id": job_id, "kind": kind,
                                      "structural_diff": diff,
                                      "data_versions": self.app_state["data_versions"]})
        if invalidated:
            BUS.publish("plot.invalidated", {"session_id": self.id, "plot_ids": invalidated})

    def _run_annotate(self, job_id, payload):
        """Region labeling: mutate obs/shapes in place under the write lock (§3.1)."""
        from . import regions
        with self.lock.writing():
            changed = regions.assign(self, payload)
        self._commit_field_changes(job_id, "annotate", changed, invalidate=True)

    def _run_shape_annotate(self, job_id, payload):
        """Shape-annotation editor: create/update/delete one shape in
        `sdata.shapes["annotations"]` in place, under the write lock."""
        from . import shape_annotations
        op = payload.get("op", "create")
        with self.lock.writing():
            if op == "update":
                changed = shape_annotations.update(self, payload["shape_id"], payload["shape"])
            elif op == "delete":
                changed = shape_annotations.delete(self, payload["shape_id"])
            else:
                changed = shape_annotations.create(self, payload["shape"])
        # A shapes element can't be updated incrementally (see _mark_dirty), so this
        # always forces a full save — fine since annotation counts are small relative
        # to a full checkpoint. Shape edits drive no plots, so no invalidation pass.
        self._commit_field_changes(job_id, "shape_annotate", changed)

    def _mark_dirty(self, structural_diff: dict) -> None:
        """Record which elements a data mutation touched so the next save rewrites only
        those. The mutation ran on the active table, so mark it unconditionally — an
        `X`-only change leaves the structural diff empty (`registry.base.structural_diff`
        keeps `X` out of it), and the active table is cheap to rewrite regardless. The
        diff is used to catch OTHER changed table elements (`tables` facet) and to force
        a full save when a raster or geometry element changed (those can't be updated in
        place)."""
        from ..registry.base import is_table_facet
        if self.active_table_key:
            self.dirty_tables.add(self.active_table_key)
        for facet, keys in structural_diff.items():
            if facet == "tables":
                self.dirty_tables.update(keys)
            elif not is_table_facet(facet):
                self.force_full = True

    def _clear_dirty(self) -> None:
        # `force_full` is deliberately left alone: only the incremental route runs with
        # it clear, and once a full save has set it, it stays set (_write_checkpoint).
        self.dirty_tables.clear()
        self.dirty_transforms.clear()

    def _write_checkpoint(self, path: str, hash_name: bool,
                          include: dict[str, list[str]] | None = None,
                          levels: dict[str, int] | None = None,
                          slots: dict[str, list[str]] | None = None,
                          figures: dict[str, dict[str, bytes]] | None = None) -> str:
        """Persist the object to `path`, incrementally when possible: rewrite only the
        changed table/transform elements (reusing the on-disk rasters untouched) when
        the session is still backed by the writable directory store it loaded from and
        no raster changed; otherwise re-serialize the whole object. The caller holds
        the session lock — the read side for a save job, the write side for
        close-with-save — and updates saved-state after this returns.

        `include` writes only the named elements, `levels` writes named images at
        reduced resolution, `slots` writes named tables without some of their parts. All
        three short-circuit above the incremental branch because `update_checkpoint`
        reuses the on-disk store wholesale, which would put back exactly the elements,
        pyramid levels and table slots the caller asked to drop.

        `figures` is the complete set of rendered plots to end up in the file (see
        `figures_to_persist`) — on both routes, whatever it omits is not in the file.
        Logs travel the same way: the full route carries over the ones the session reads
        lazily from the store it was loaded from (`get_log`).

        Files can go missing from the store under an open session (a system clears old
        files from its temp folder). An incremental save would leave them out, so it is
        taken only while that store is whole. A full one writes tables and shapes from
        memory, and raises when an image, labels or points it reads have lost files."""
        from ..persistence.store import (save_spatialdata, update_checkpoint,
                                          can_update_incrementally)
        whole = include is None and not levels and not slots
        with self._save_lock:
            incremental = (whole and path.endswith(".zarr.zip") and not self.force_full
                           and can_update_incrementally(self.sdata, self.extract_dir)
                           and self._store_is_whole())
            if incremental or os.path.realpath(path) == os.path.realpath(self.opened_store or ""):
                self._hold_dropped_figures(figures or {})
            if incremental:
                try:
                    written = update_checkpoint(self.sdata, path, self.app_state,
                                                tables=self.dirty_tables, transforms=self.dirty_transforms,
                                                hash_name=hash_name, figures=figures,
                                                check=self._require_store_files)
                except (LostWorkingFiles, FileNotFoundError):  # some went during the save
                    self.force_full = True
                else:
                    with zipfile.ZipFile(written) as zf:
                        self._store_files = files_in_zip(zf)
                    return written
            written = save_spatialdata(self.sdata, path, self.app_state, hash_name=hash_name,
                                       include=include, levels=levels, slots=slots,
                                       figures=figures,
                                       log_store=self.opened_store,
                                       source_files=self.source_files)
            if whole:
                # A full write leaves the live object backed by the store it was read from
                # (`_save_zip` writes with update_sdata_path=False), and that store lacks
                # every change this write just put in the file — not only rasters and
                # shapes, but tables no longer dirty. An incremental save over it would
                # quietly put the old elements back, so every later save takes this route.
                self.force_full = True
            return written

    def _store_files_kept(self) -> dict[str, NotedFile]:
        """The files of the unpacked store that an incremental save doesn't write itself."""
        folders = ["logs", "viewer/figures", "viewer/shapes"]
        for key in self.dirty_tables:
            folders += [f"tables/{key}", f"viewer/tables/{key}"]
        rewritten = tuple(f"{folder}/" for folder in folders)
        return {name: file for name, file in self._store_files.items()
                if not name.startswith(rewritten)}

    def _store_is_whole(self) -> bool:
        root, kept = str(self.sdata.path), self._store_files_kept()
        return is_whole(root, kept) and all(
            crc_of(os.path.join(root, name)) == file.crc for name, file in kept.items()
            if _updated_in_place(name) and file.crc is not None)

    def _require_store_files(self, written: str) -> None:
        """Raise unless the zip `written` from the unpacked store has all that is kept of it."""
        with zipfile.ZipFile(written) as zf:
            found = files_in_zip(zf)
        for name, file in self._store_files_kept().items():
            if name not in found or not _updated_in_place(name) and (
                    found[name].size != file.size or file.crc not in (None, found[name].crc)):
                raise LostWorkingFiles(f"{name} went missing or changed")

    def lost_raster_file(self, element: str, key: str) -> bool:
        """Whether zarr key `key` of image `element`'s store (`raster_stores`) names a file
        that it had when it was opened. For a key with no file now: it is then lost, and not
        an empty chunk."""
        store = self.raster_stores[element]
        path = os.path.realpath(os.path.join(store, key))
        return not os.path.isdir(store) or any(
            path.startswith(folder + os.sep) and os.path.relpath(path, folder) in files
            for folder, files in self.source_files.items())

    def _hold_dropped_figures(self, keeping: dict[str, dict[str, bytes]]) -> None:
        """Read into memory any drawn plot's figure that a save is about to prune from the
        store this session was opened from, which it also reads its figures through.
        Deselecting a figure changes what the FILE carries, not what the open session can
        still show."""
        drawn = self.drawn_plot_ids()
        for pid, sizes in self.stored_figures.items():
            if pid in keeping or pid not in drawn:
                continue
            for fmt in sizes:
                try:
                    blob = self.figure(pid, fmt)
                except LostWorkingFiles:
                    continue  # still in `stored_figures`, so still reported as lost
                self.plot_figures.setdefault(pid, {})[fmt] = blob

    def _save_and_finish(self, job_id: str, payload: dict, kind: str) -> None:
        """Shared completion tail for the checkpoint-writing jobs (save, set_transform):
        write the checkpoint under the read lock (data reads keep flowing during a
        multi-GB zip), then flip the saved-state bookkeeping and publish the job's
        terminal event. The callers have already checked the target path
        (`save_request.require_save_path`), before mutating anything."""
        with self.lock.reading():
            figures, warning = self.figures_to_persist(payload.get("figures"))
        include, levels = payload.get("include"), payload.get("levels")
        slots = payload.get("slots")
        with self.manager.checkpoint_write(), self.lock.reading():
            written = self._write_checkpoint(payload["path"], payload.get("hash_name", False),
                                             include=include, levels=levels, slots=slots,
                                             figures=figures)
        # A filtered write is an export, not this session's checkpoint: the object still
        # holds elements — or pyramid levels, or table slots — the file doesn't contain,
        # so adopting it as `store_path` and calling the session saved would both be false.
        if include is None and not levels and not slots:
            self.store_path = written
            self.saved = True
            self._clear_dirty()
        self._jobs[job_id].update(status="completed", warning=warning)
        BUS.publish("job.completed", {"session_id": self.id, "job_id": job_id, "kind": kind,
                                      "path": written, "warning": warning,
                                      "data_versions": self.app_state["data_versions"]})

    def _run_set_transform(self, job_id, payload):
        """Set the points->global transform on the active table's region element and
        persist to disk so it survives a session restart (§3.1 mutating job)."""
        from . import transform
        # Before the affine is touched: a refused target leaves the transform as it was.
        save_request.require_save_path(payload["path"])
        with self.lock.writing():
            region = transform.set_affine6(self.sdata, self.active_table(), payload["affine"])
        if region:
            self.dirty_transforms.add(region)
        # The affine is live from here whether or not the write below succeeds, so the
        # session is unsaved and the coordinates clients hold are stale now. Bumping
        # before the save reaches them either way: job.completed carries data_versions,
        # and job.failed has clients refetch the session state that holds them.
        self.saved = False
        appstate.bump_versions(self.app_state, ["obsm:spatial"])
        self._save_and_finish(job_id, payload, "set_transform")

    def _run_save(self, job_id, payload):
        # Before the rename: a refused target leaves the session named as it was.
        save_request.require_save_path(payload["path"])
        name = payload.get("name")
        # Also renames when only `app_state` lacks the name: a session that has never
        # been renamed still needs it recorded, or a file saved under a different prefix
        # would reopen named after that prefix.
        if name and (name != self.name or name != self.app_state.get("name")):
            self.rename(name)
        self._save_and_finish(job_id, payload, "save")

    def rename(self, name: str) -> None:
        """Adopt a new display name for the session, recording it in `app_state` so the
        checkpoint carries it (`_run_load` reads it back). The filename is only a storage
        name — a save can write the same session under any prefix, or into a folder of
        many — so the name a reload shows has to travel inside the object.

        Runs on the worker as the first step of the save job, so the name in the file is
        the name the header ends up showing, and a save that fails to even start leaves
        the session named as it was."""
        with self.lock.writing():
            self.name = name
            self.app_state["name"] = name
        self.saved = False  # on disk the checkpoint still carries the old name
        self._publish_summary()

    def _run_subset(self, job_id, payload):
        # No lock held here: perform_subset reads self.sdata under its own read lock
        # and then ends by closing this session, which acquires the write lock. Holding
        # either lock across that whole call would self-deadlock (this IS that call's
        # worker thread; the RWLock isn't reentrant for the thread that already holds it).
        child = self.manager.perform_subset(self, payload)
        self._jobs[job_id]["status"] = "completed"
        BUS.publish("job.completed", {"session_id": self.id, "job_id": job_id, "kind": "subset",
                                      "child_id": child.id, "data_versions": self.app_state["data_versions"]})

    def _run_load(self, job_id, payload):
        """Open a saved checkpoint on the worker: unzip/read the archive and re-tile its
        rasters (both slow for a large Xenium store), then adopt the object under the
        write lock — the async analogue of the read-bootstrap adoption in _run_call. The
        POST that created this session already returned a `loading` shell, so progress and
        the terminal result stream over `session.loading`, keyed by the client-minted
        `load_id`; the checkpoint's own app_state replaces the shell's fresh one."""
        from ..persistence.store import figure_index, load_spatialdata
        load_id = payload.get("load_id")

        def report(message, pct=None):
            if load_id:
                BUS.publish("session.loading", {"load_id": load_id, "message": message, "pct": pct})

        try:
            with livelog.forward_load_logs(load_id):
                files = {}
                sdata, app_state, newer, extract_dir, hash_check = load_spatialdata(
                    payload["path"], report, files)
            with self.lock.writing():
                if self.closed:
                    # close() ran while the archive unpacked (the read holds no lock), found
                    # no object, and so cleaned up nothing of this load's. Adopting now
                    # would leave the extract dir, and the raster cache _adopt_rasters
                    # builds, in WORK_DIR with no owner, and the summary would put the
                    # removed session back in every client's list. The terminal event
                    # still goes out: the New Session dialog waits on it.
                    if extract_dir:
                        shutil.rmtree(extract_dir, ignore_errors=True)
                    self._jobs[job_id]["status"] = "cancelled"
                    self.status, self.error = "errored", _CLOSED_WHILE_LOADING
                    if load_id:
                        BUS.publish("session.loading", {
                            "load_id": load_id, "done": True, "status": "errored",
                            "error": _CLOSED_WHILE_LOADING})
                    return
                self.sdata = sdata
                self.app_state = app_state
                self.extract_dir = extract_dir
                self.opened_store = str(sdata.path)
                self._store_files = files
                self.stored_figures = figure_index(self.opened_store)
                # The file's own name (set by a save that renamed the session) beats the
                # one derived from its filename — the two differ whenever the save used a
                # different prefix. An explicitly named session keeps the caller's name.
                if payload.get("adopt_name") and app_state.get("name"):
                    self.name = app_state["name"]
                # Older stores hold huge-chunked rasters; re-tile them so canvas tiles
                # stay cheap (a no-op for stores already in canonical form). See rasters.py.
                self._adopt_rasters(self.raster_stores, report)
                self.active_table_key = self._default_table_key()
                if self.active_table_key and not newer:
                    appstate.note_unchanged_matrix(app_state["compute_history"], self.active_table().X)
                report("Building views…")
                if not self.app_state["displays"]:
                    self.manager.auto_displays(self)
                if newer:
                    # A file written by a later app carries app_state this one cannot
                    # migrate, so every mutating route has to refuse it
                    # (deps.get_writable_session reads this attribute, and so does the
                    # summary published below).
                    self.read_only = True
                self.status = "ready"
                self.error = None
                self._publish_summary()
        except Exception as e:
            # Handle the failure here rather than letting it propagate to _dispatch: the
            # New Session dialog follows the load over `session.loading` (keyed by load_id),
            # not job.failed, so it needs the terminal event to surface the error.
            self._mark_errored(str(e))
            self._fail(job_id, "load", str(e))
            if load_id:
                BUS.publish("session.loading", {"load_id": load_id, "done": True,
                                                "status": "errored", "error": str(e)})
            return
        self.saved = True  # the in-memory object matches the checkpoint it was loaded from
        self._jobs[job_id]["status"] = "completed"
        if newer:
            BUS.publish("memory.warning", {"session_id": self.id,
                        "message": "app_state schema newer than app; opened read-only"})
        if load_id:
            BUS.publish("session.loading", {"load_id": load_id, "done": True, "status": "ready",
                                            "hash_check": hash_check, "message": "Ready"})

    def _adopt_import_history(self, new_object) -> None:
        """Carry an imported store's own compute_history into this session.

        Import Data on a store this app previously saved (registry/custom/
        read_spatialdata.py) adopts the object but not `attrs["app_state"]`, so
        without this the functions that produced the data vanish from History.
        The store's records are inserted ahead of this import's own read record,
        which is already in the collection and postdates them. Only a blob that
        migrates cleanly (same rules as the checkpoint loader) is adopted — a
        foreign, malformed, or newer-than-app app_state is ignored rather than
        poisoned into the session's state, where the save job's validate_app_state
        would reject it long after the import. Runs under the caller's write lock.
        The adopted records' logs live in the archive's logs/ and stay readable
        through get_log's lazy opened_store fallback."""
        prior = (getattr(new_object, "attrs", None) or {}).get("app_state")
        if not isinstance(prior, dict) or not prior.get("compute_history"):
            return
        if prior.get("schema_version", 0) > appstate.SCHEMA_VERSION:
            return
        import copy
        try:
            migrated = appstate.migrate(copy.deepcopy(prior))
        except ValueError:
            return
        # Skip ids already present: a read-effect re-run on an open session can
        # import the same store twice, and duplicated records would render twice.
        seen = {r.get("id") for r in self.app_state["compute_history"]}
        adopted = [r for r in migrated["compute_history"] if r.get("id") not in seen]
        if new_object.tables:
            # The table the session opens on (_default_table_key).
            appstate.note_unchanged_matrix(adopted, next(iter(new_object.tables.values())).X)
        if adopted:
            self.app_state["compute_history"][:0] = adopted

    # ---- status bookkeeping ----------------------------------------------
    def _publish_summary(self) -> None:
        """Re-publish this session's list summary after a status transition
        (loading -> ready/errored). The sessions list (GET /api/sessions) has no
        other live refresh path — it is not polled — so without this its row stays
        stuck on the initial loading status until a manual page reload."""
        BUS.publish("session.updated", {"session_id": self.id, "summary": self.manager.summary(self)})

    def _mark_errored(self, error: str) -> None:
        """Flip a session whose first object never arrived (or failed to adopt) to
        `errored` and announce it. Under the write lock close() sets `closed` under, so a
        session already removed is never re-announced into every client's list."""
        with self.lock.writing():
            if self.closed:
                return
            self.status = "errored"
            self.error = error
            self._publish_summary()

    def _set_status(self, job_id, kind, status, structural_diff=None, log=None):
        self._jobs[job_id]["status"] = status
        rec = self._find_record(job_id, kind)
        if rec is None:
            return
        rec["status"] = status
        if status == "running":
            rec["started_at"] = _now()
        if status in ("completed", "drawn"):
            rec["finished_at"] = _now()
        if structural_diff is not None:
            rec["structural_diff"] = structural_diff
        if log is not None:
            rec["_log"] = log

    def _find_record(self, job_id, kind):
        coll = self.app_state["plots"] if kind == "plot" else self.app_state["compute_history"]
        for r in list(coll):  # snapshot: the event-loop thread may append concurrently
            if r["id"] == job_id:
                return r
        return None

    def find_record(self, job_id: str) -> dict | None:
        """Look up a job's durable history record in either collection. Public wrapper
        over `_find_record` for callers outside this package (e.g. the MCP surface),
        mirroring the is_table_facet precedent in registry/base.py."""
        for kind in ("compute", "plot"):
            rec = self._find_record(job_id, kind)
            if rec is not None:
                return rec
        return None

    def _fail(self, job_id, kind, error, log=""):
        self._jobs[job_id]["status"] = "failed"
        self._failed_logs[job_id] = log or error
        # Failed compute/plot jobs stay in history for the user to inspect or delete
        # (audit-log model, DESIGN §6.1); mark the durable record failed.
        if kind in ("compute", "plot"):
            rec = self._find_record(job_id, kind)
            if rec:
                rec["status"] = "failed"
                rec["_log"] = log or error
        descriptor = self._jobs.get(job_id, {}).get("descriptor") or {}
        source = f"{descriptor['namespace']}.{descriptor['function']}" if "function" in descriptor else kind
        BUS.publish("job.failed", {"session_id": self.id, "job_id": job_id, "kind": kind,
                                   "error": error, "source": source, "timestamp": time.strftime("%H:%M:%S")})

    def _drop_history(self, job_id, kind="compute"):
        """Cancelling a queued job (or dropping a not-kept failure) must remove its
        record from whichever collection it actually lives in — a plot job's record
        is in app_state["plots"], not compute_history, and redraw_plot/delete_entry
        both refuse queued/running records, so a plot left there is stuck forever."""
        coll_key = "plots" if kind == "plot" else "compute_history"
        # Mutate the list in place instead of rebinding app_state[coll_key]: enqueue_
        # descriptor/stage_descriptor append from the event-loop thread without _book, so
        # a rebind concurrent with a submit drops the just-appended record — the job still
        # runs, but _set_status/_find_record no longer see it and the row the frontend
        # added from `job.queued` never reaches a terminal status.
        coll = self.app_state[coll_key]
        coll[:] = [r for r in coll if r["id"] != job_id]

    def _references(self, params: dict) -> list:
        refs = []
        try:
            ad = self.active_table()
        except RuntimeError:
            return refs
        for v in list(params.values()):
            for item in (v if isinstance(v, list) else [v]):
                if not isinstance(item, str):
                    continue
                if item in ad.obs.columns:
                    refs.append(f"obs:{item}")
                elif item in ad.var_names:
                    refs.append(f"X:{item}")
        return refs

    def _invalidate_plots(self, changed_fields) -> list:
        changed = set(changed_fields)
        # A plot references the genes it reads as `X:<gene>`, but a rewrite of the
        # expression matrix reports only the coarse `X:` (registry/base.py keyset: X is
        # tracked as one whole matrix), so a changed `X:` hits every gene reference —
        # the same folding useColorField applies to gene colorings.
        x_changed = "X:" in changed
        invalidated = []
        for p in list(self.app_state["plots"]):
            refs = set(p.get("references", []))
            if p["status"] == "drawn" and (
                    refs & changed or (x_changed and any(r.startswith("X:") for r in refs))
                    or f"layers:{p['params'].get('layer')}" in changed):
                p["status"] = "invalidated"
                invalidated.append(p["id"])
        return invalidated

    def figure(self, plot_id: str, fmt: str) -> bytes | None:
        """One rendered figure's bytes: this session's own render when it drew the plot,
        otherwise the copy the checkpoint it was loaded from carries (read lazily, like
        `get_log`). None when neither has it; raises when the checkpoint did and its file
        can't be read."""
        blob = (self.plot_figures.get(plot_id) or {}).get(fmt)
        if blob is not None or fmt not in self.stored_figures.get(plot_id, {}):
            return blob
        from ..persistence.store import read_figure
        return read_figure(self.opened_store, plot_id, fmt)

    def drawn_plot_ids(self) -> set[str]:
        """The ids of the plots currently `drawn` — the set every figure path filters on
        (figure_index, _hold_dropped_figures, the save route's figure validation). An
        `invalidated` plot's bytes still exist but no longer match the data."""
        return {p["id"] for p in self.app_state["plots"] if p["status"] == "drawn"}

    def figure_index(self) -> dict[str, dict[str, int]]:
        """`{plot_id: {format: byte length}}` over the figures this session can serve —
        what the save dialog sizes its figures group from and what tells a client which
        plots the Plots view can render. A redrawn plot's in-memory bytes shadow the
        stale ones still in the store it was loaded from.

        Only `drawn` plots appear. The bytes of an invalidated one are still around (in
        memory, or in the store), but they no longer match the data — reporting them
        would put a stale figure on screen instead of the redraw prompt."""
        drawn = self.drawn_plot_ids()
        # dict(...) first: the worker inserts into plot_figures after releasing the write
        # lock (_run_call's plot tail), so a caller's read lock does NOT exclude it and
        # iterating the live dict raises "dictionary changed size during iteration" when a
        # plot lands mid-poll — the same hazard manager.state snapshots its lists against.
        # The per-plot dict needs the same snapshot: a save running concurrently is inside
        # _hold_dropped_figures, which fills format keys into the very entry its own
        # setdefault just created, so an entry can grow between two of this walk's steps.
        index = {pid: {fmt: len(blob) for fmt, blob in dict(blobs).items() if blob}
                 for pid, blobs in dict(self.plot_figures).items() if pid in drawn}
        for pid, sizes in self.stored_figures.items():
            if pid in drawn:
                index.setdefault(pid, sizes)
        return {pid: sizes for pid, sizes in index.items() if sizes}

    def figures_to_persist(self, keep: list[str] | None = None
                           ) -> tuple[dict[str, dict[str, bytes]], str | None]:
        """Figure bytes for the checkpoint writer: every plot currently `drawn`, or just
        those in `keep` (the save dialog's selection), and a sentence naming the figures
        left out because their file can't be read, or None. An `invalidated` plot is left out
        — its figure no longer matches the data, which is the whole meaning of the
        status."""
        from ..persistence.store import FIGURE_FORMATS
        wanted = None if keep is None else set(keep)
        out: dict[str, dict[str, bytes]] = {}
        lost = []
        for rec in self.app_state["plots"]:
            pid = rec["id"]
            if rec["status"] != "drawn" or (wanted is not None and pid not in wanted):
                continue
            # A plot whose render produced only some formats (a backend that couldn't
            # emit PDF, say) persists the ones it has.
            blobs, unread = {}, []
            for fmt in FIGURE_FORMATS:
                try:
                    if blob := self.figure(pid, fmt):
                        blobs[fmt] = blob
                except LostWorkingFiles:
                    unread.append(fmt.upper())
            if blobs:
                out[pid] = blobs
            if unread:
                name = f"{rec['namespace']}.{rec['function']}"
                lost.append(f"{name} ({', '.join(unread)})" if blobs else name)
        if not lost:
            return out, None
        return out, (f"These figures were left out, because their files are missing or damaged: "
                     f"{', '.join(lost)}. Redraw them and save again to keep them.")

    def redraw_plot(self, plot_id: str) -> bool:
        self._refuse_while_loading()
        rec = self._find_record(plot_id, "plot")
        if not rec or rec["status"] not in ("invalidated", "failed", "drawn"):
            return False
        descriptor = {"namespace": rec["namespace"], "function": rec["function"], "params": rec["params"]}
        # redraw reuses the SAME plot id so the figure cache key stays stable
        rec["status"] = "queued"
        self._enqueue_job(plot_id, "plot", descriptor)  # serial queue: a plot caches uns colors
        return True

    def job_status(self, job_id: str):
        job = self._jobs.get(job_id)
        return job["status"] if job else None

    def job_warning(self, job_id: str) -> str | None:
        """What a save that completed left out of the file, in words for the reader."""
        return self._jobs.get(job_id, {}).get("warning")

    def worker_killed(self, job_id: str) -> bool:
        return job_id in self._worker_killed

    def job_ids(self) -> list[str]:
        """Ids of every job in the bookkeeping table, whatever its status
        (`queue_view` shows only queued/running). Public for callers outside this
        package — the MCP surface reads an errored load's job id to fetch its log
        tail — mirroring `find_record`."""
        return list(self._jobs)

    def get_log(self, job_id: str):
        for kind in ("compute", "plot"):
            rec = self._find_record(job_id, kind)
            if rec is None:
                continue
            if "_log" in rec:
                return rec["_log"], rec["status"]
            # Reloaded checkpoint: the log was relocated out of app_state into the
            # store's logs/ (see persistence.store); read it back lazily.
            from ..persistence.store import read_log
            log = read_log(self.opened_store, job_id)
            if log is not None:
                return log, rec["status"]
        if job_id in self._failed_logs:
            return self._failed_logs[job_id], "failed"
        return None, None

    def queue_view(self) -> list:
        return [{"job_id": jid, "status": j["status"], "kind": j["kind"]}
                for jid, j in list(self._jobs.items()) if j["status"] in ("queued", "running")]

    def shutdown(self):
        self._stop.set()

    def resume(self):
        """Undo shutdown(): restart the worker loop so queued and future jobs run again
        (a close whose save failed leaves the session open). Must not be called holding
        `lock` — the old worker may be blocked on it mid-job, and is joined first so two
        workers never dequeue at once (strict seriality, DESIGN §6.2)."""
        self._worker.join()
        self._stop.clear()
        self._worker = threading.Thread(target=self._run, name=f"worker-{self.id}", daemon=True)
        self._worker.start()
