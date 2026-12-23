"""The worker processes that run the actual squidpy/scanpy/custom-function call
(registry/kernel.py), so CPU-bound compute never holds the API process's GIL —
see registry/kernel.py for why the call itself, not just the whole session
model, is what needs to cross the process boundary.

Uses joblib's vendored loky executor (already a squidpy/scikit-learn
dependency) rather than `concurrent.futures.ProcessPoolExecutor`: loky submits
via cloudpickle, so a custom function's `mutate` closure (registry/custom/*.py)
crosses the boundary as-is — stdlib `pickle` can't serialize a closure at all.

Each worker has an executor of its own, because an executor that loses one worker fails
every job it holds and kills its other workers. The most recently used idle worker is
taken first, and a new one is started only when all are busy, so someone working alone
stays on one worker.

Workers are kept between jobs because a new one is slow twice over: it imports the
analysis libraries (seconds), and it compiles every numba function it meets
(`sc.pp.neighbors` alone is ~15 s, and pynndescent keeps no cache on disk).
"""
import contextlib
import gc
import logging
import os
import sys
import threading
import time
from concurrent.futures import BrokenExecutor, Future, wait

import psutil
from joblib.externals.loky import ProcessPoolExecutor
from joblib.externals.loky.process_executor import TerminatedWorkerError

from ..config import config

_log = logging.getLogger(__name__)

_IDLE_TIMEOUT_S = 900

# A worker still holding more than this once its job is over is stopped, not kept. After
# PCA, neighbors and UMAP on 140,000 cells one holds about 1.2 GB, mostly compiled code.
_MAX_IDLE_WORKER_BYTES = 2_000_000_000

_LIVENESS_POLL_S = 2.0

# Read once, when OpenMP, the BLAS and numba load. On their own they start a thread per
# host core, whatever share of the host this container was given.
_BLAS_THREAD_VARS = ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS")
_THREAD_COUNT_VARS = (*_BLAS_THREAD_VARS, "NUMBA_NUM_THREADS")

_WORKER_DIED = ("The system stopped the process running this step, most often because the "
                "server ran out of memory. Close other sessions or give the server more "
                "memory, then try again.")

_free_slots = threading.BoundedSemaphore(config.COMPUTE_POOL_WORKERS)
_idle: list[ProcessPoolExecutor] = []  # most recently used last
_releasing = threading.Lock()


def run(fn, *args):
    """Call `fn(*args)` in a worker and return its result, waiting for a worker if
    `COMPUTE_POOL_WORKERS` are busy. Raises BrokenExecutor if the worker dies."""
    with _free_slots:
        worker = _take_idle() or _new_worker()
        try:
            return _result(worker, worker.submit(fn, *args))
        except TerminatedWorkerError as e:
            _log.warning("a compute worker died: %s", e)
            raise BrokenExecutor(_WORKER_DIED) from e
        finally:
            _keep_or_stop(worker)


def _result(worker: ProcessPoolExecutor, future: Future):
    """Wait for `future`. loky notices for itself that a worker died, except while it is
    receiving a result: it then waits for the rest forever, because the pipe's write end is
    open in this process too."""
    while not wait([future], timeout=_LIVENESS_POLL_S).done:
        processes = list(worker._processes.values())
        if processes and not any(p.is_alive() for p in processes):
            worker._result_queue._writer.close()
            raise TerminatedWorkerError("it was killed while sending its result")
    return future.result()


def prewarm() -> None:
    """Start one worker and wait until it has finished `_init_worker`."""
    run(os.getpid)


def release_idle() -> None:
    """Stop the workers that are running nothing, returning once their memory is free.
    A second caller waits for the first, so that it measures the same freed memory."""
    with _releasing:
        while _idle:
            with contextlib.suppress(IndexError):  # a job took the last one meanwhile
                _stop(_idle.pop())


def _take_idle() -> ProcessPoolExecutor | None:
    while True:
        try:
            worker = _idle.pop()
        except IndexError:
            return None
        try:
            worker.submit(os.getpid).result()
            return worker
        except BrokenExecutor:  # it died while idle, which must not cost a job
            _stop(worker)


def _new_worker() -> ProcessPoolExecutor:
    threads = {name: str(config.CPU_COUNT) for name in _THREAD_COUNT_VARS
               if name not in os.environ}
    return ProcessPoolExecutor(
        max_workers=1, timeout=_IDLE_TIMEOUT_S, env=threads,
        initializer=_init_worker,
        initargs=(os.getpid(), [name for name in _BLAS_THREAD_VARS if name in threads]))


def _keep_or_stop(worker: ProcessPoolExecutor) -> None:
    try:
        if worker.submit(_settle).result() <= _MAX_IDLE_WORKER_BYTES:
            _idle.append(worker)
            return
    except BrokenExecutor:
        pass
    _stop(worker)


def _stop(worker: ProcessPoolExecutor) -> None:
    # Killed, not asked to finish: it holds nothing worth keeping, and may itself have
    # started processes (squidpy's own `n_jobs`).
    worker.shutdown(wait=True, kill_workers=True)


# ---- in the worker --------------------------------------------------------

def _init_worker(parent_pid: int, blas_thread_vars: list[str]) -> None:
    # loky restarts a worker that has grown 300 MB since its first job, less than the code
    # and caches one `sc.pp.neighbors` leaves behind; `_keep_or_stop` limits the size
    # instead. An exception here would break the worker, so this private name is looked
    # up, not assumed: without it, workers are only restarted more often.
    loky_worker = sys.modules.get("joblib.externals.loky.process_executor")
    if hasattr(loky_worker, "_MAX_MEMORY_LEAK_SIZE"):
        loky_worker._MAX_MEMORY_LEAK_SIZE = sys.maxsize
    threading.Thread(target=_exit_with_parent, args=(parent_pid,), daemon=True).start()
    import squidpy  # noqa: F401
    from threadpoolctl import threadpool_info
    from ..registry import kernel  # noqa: F401
    # joblib shares the cores out among the processes a job starts (`sc.pp.regress_out`),
    # but not where it finds a count already set. OpenMP may read its own only when first
    # used, which asking for it does.
    threadpool_info()
    for name in blas_thread_vars:
        del os.environ[name]
    gc.freeze()  # leaves `_settle`'s collection only what jobs allocate


def _exit_with_parent(parent_pid: int) -> None:
    """uvicorn re-raises SIGTERM once it has shut down, which skips the atexit hook loky
    stops its workers from (as does an OOM kill). An orphan would hold its memory until
    the idle timeout, beside the workers of the server that replaced this one."""
    while os.getppid() == parent_pid:
        time.sleep(_LIVENESS_POLL_S)
    os._exit(1)


def _settle() -> int:
    """Ready the worker for its next job, and return its resident bytes."""
    import numba
    numba.set_num_threads(numba.config.NUMBA_NUM_THREADS)  # squidpy leaves this at 1
    gc.collect()  # an AnnData is a reference cycle, so the last job's table is still here
    return psutil.Process().memory_info().rss
