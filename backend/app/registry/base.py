"""The universal function layer.

`Function` is everything common to *any* runnable operation — identity, the
form descriptor (JSON Schema + ui hints), an effect class, and the `execute`
contract — independent of whether it is a library call or a hand-written
operation. `LibraryFunction` (library_fn.py) and the `custom/` functions both
subclass it, so they flow through the same picker -> form -> queue -> history
machinery.

At module scope this file imports nothing from the rest of the registry or from
sessions, so the concrete function classes can import it freely. `run_compute` /
`run_plot` do need kernel.py (which imports both this module and
sessions/compute_pool at module scope); that import is deferred into the two
function bodies, which keeps the back edge out of import time.
"""
from __future__ import annotations

import contextlib
import io
import logging
import threading
import traceback
import zlib
from abc import ABC, abstractmethod
from collections.abc import Sequence
from dataclasses import dataclass, field

# pyplot state is process-global; sessions plot concurrently (DESIGN §4.6 step 6).
_PLOT_LOCK = threading.Lock()

_TABLE_FACETS = ["obs", "var", "obsm", "obsp", "layers", "uns"]
_SDATA_FACETS = ["images", "labels", "points", "shapes", "tables"]
_FACET_TO_ELEMENT = {"obs": "obs", "var": "var", "obsm": "obsm", "obsp": "obsp", "layers": "layers", "X": "X"}


def is_table_facet(facet: str) -> bool:
    """True if `facet` is a table-scoped facet key (see `_TABLE_FACETS`) rather than
    an sdata-scoped one. Public wrapper for callers outside the registry package
    (e.g. sessions/session.py's `_mark_dirty`) so they don't reach across the
    package boundary for the underscore-prefixed list itself."""
    return facet in _TABLE_FACETS


def sdata_facets() -> tuple[str, ...]:
    """The sdata-scoped element facets (see `_SDATA_FACETS`), in a fixed order. For
    callers outside the registry package that enumerate a SpatialData object's
    elements (e.g. persistence/store.py's `select_elements`), same rationale as
    `is_table_facet`."""
    return tuple(_SDATA_FACETS)

# Closed vocabularies for a ParamSpec / Function, mirrored from the frontend so the
# form can't be handed a value it doesn't render. WIDGETS is the exact `UiWidget`
# union in frontend/src/types.ts; EFFECT_CLASSES / ROLES are `EffectClass` and the
# role field there. The registry self-check (custom/__init__.py) enforces these.
WIDGETS = frozenset({
    "checkbox", "number", "text", "select", "multitext", "obs_key", "obs_categorical",
    "var_names", "layer_key", "obsm_key", "obsp_key", "library_id", "obs_value_map", "json",
})
EFFECT_CLASSES = frozenset({"compute", "plot", "read", "extract"})
ROLES = frozenset({"input", "output"})


@dataclass
class ParamSpec:
    name: str
    schema: dict          # JSON Schema fragment
    widget: str           # a WIDGETS member
    bound_to: str | None  # obs_value_map: its companion column; a relative-file path: the primary-path param it roots against; else None
    required: bool
    tooltip: str = ""
    role: str = "input"   # input | output (output params name a slot the step creates)
    # For reader path params: 'folder' | 'file' | 'either' — render a filesystem
    # picker (see registry/reader_paths.py) instead of the plain widget. None = value.
    path_kind: str | None = None

    # Named-intent constructors: one per common parameter kind, each baking in the
    # correct widget and schema skeleton so a contributor picks intent, not magic
    # strings. bound_to is always None (only obs_value_map sets it, via the plain
    # constructor). The positional ParamSpec(...) constructor still works.
    @classmethod
    def obs_categorical(cls, name: str, *, required: bool = False, tooltip: str = "") -> "ParamSpec":
        """A picker over the categorical obs columns."""
        return cls(name, {"type": "string"}, "obs_categorical", None, required=required, tooltip=tooltip)

    @classmethod
    def obs_column(cls, name: str, *, required: bool = False, tooltip: str = "") -> "ParamSpec":
        """A picker over all obs columns."""
        return cls(name, {"type": "string"}, "obs_key", None, required=required, tooltip=tooltip)

    @classmethod
    def obsm_key(cls, name: str, *, default: str = "spatial", required: bool = False,
                 tooltip: str = "") -> "ParamSpec":
        """A picker over obsm keys (embeddings/coordinates)."""
        return cls(name, {"type": "string", "default": default}, "obsm_key", None,
                   required=required, tooltip=tooltip)

    @classmethod
    def number(cls, name: str, *, default=None, required: bool = False, tooltip: str = "",
               integer: bool = False) -> "ParamSpec":
        """A numeric input; pass integer=True for an int-typed schema."""
        schema = {"type": "integer" if integer else "number"}
        if default is not None:
            schema["default"] = default
        return cls(name, schema, "number", None, required=required, tooltip=tooltip)

    @classmethod
    def text(cls, name: str, *, default: str = "", required: bool = False, tooltip: str = "",
             output: bool = False) -> "ParamSpec":
        """A free-text input. output=True marks a param that names a slot the step
        creates (e.g. key_added), setting role='output'."""
        schema = {"type": "string"}
        if default is not None:
            schema["default"] = default
        return cls(name, schema, "text", None, required=required, tooltip=tooltip,
                   role="output" if output else "input")

    @classmethod
    def choice(cls, name: str, choices, *, default=None, required: bool = False,
               tooltip: str = "") -> "ParamSpec":
        """A dropdown over a fixed set of string choices."""
        schema = {"type": "string", "enum": list(choices)}
        if default is not None:
            schema["default"] = default
        return cls(name, schema, "select", None, required=required, tooltip=tooltip)

    @classmethod
    def flag(cls, name: str, *, default: bool = False, required: bool = False,
             tooltip: str = "") -> "ParamSpec":
        """A boolean checkbox."""
        return cls(name, {"type": "boolean", "default": default}, "checkbox", None,
                   required=required, tooltip=tooltip)


@dataclass
class CallResult:
    """The result envelope every function — library or custom — returns to the
    session worker: status plus any produced object, figure, diff, or error."""
    status: str                       # completed | drawn | failed
    log: str = ""
    structural_diff: dict = field(default_factory=dict)
    changed_fields: list = field(default_factory=list)  # field paths for version bump
    # The child's changed facets ({facet: {key: value}}), carried back UNAPPLIED: the
    # session worker applies them onto the live object under a brief write lock in the
    # commit phase (session._run_call), so the long pool compute runs lock-free and
    # reads keep serving the last-committed object (DESIGN §20.2).
    changed_facets: dict = field(default_factory=dict)
    figure_svg: bytes | None = None
    figure_pdf: bytes | None = None
    figure_png: bytes | None = None
    new_object: object | None = None
    # Temp dir a reader unpacked an archive into (new_object reads chunks from it
    # lazily). Staged here rather than written onto the session at execute() time so
    # the worker swaps it in atomically with the object adoption (session._run_call,
    # under the write lock) — mutating the session early would strand the previous
    # dir (leaking one unpacked multi-GB dir per re-import) and, on a failed
    # adoption, leave the still-live old object reading from an untracked dir.
    extract_dir: str | None = None
    extract_files: dict = field(default_factory=dict)  # what it held when it was unpacked
    error: str | None = None


class Function(ABC):
    """Everything universal about a runnable function.

    Subclasses set the identity/descriptor attributes (key, namespace,
    function, effect_class, summary, doc, label, params, ...) and implement
    `execute`. The JSON Schema / ui hints / public dict are derived here from
    `params`, so every function — library or custom — presents identically to
    the frontend.
    """

    key: str
    namespace: str
    function: str
    effect_class: str                 # compute | plot | read | extract (see EFFECT_CLASSES)
    summary: str = ""
    doc: str = ""
    label: str | None = None          # human title for the picker; library fns use namespace.function
    source: str = ""                  # squidpy | scanpy | spatialdata_io | custom (subclass sets it)
    params: list                      # list[ParamSpec], in display order
    partially_supported: bool = False
    # Empty tuple, not `[]`: a mutable class-level default would be ONE list shared by
    # every function that doesn't set its own (all the custom ones), so a single append
    # would show up on the whole registry. Library functions assign their own list per
    # instance (library_fn.py), hence the Sequence annotation.
    unsupported_params: Sequence[str] = ()
    # For `read` functions only: whether the New Session import picker should accept
    # a "folder", a "file", or "either" as the input path. None for non-readers.
    input_kind: str | None = None
    # Provenance shown in the picker (mandatory for every function — see CLAUDE.md).
    # Library functions inherit both from registry/library_meta.yaml (one entry per
    # library); custom functions set them explicitly (citation = where the method
    # came from; documentation = its section in custom/README.md).
    citation: str = ""
    documentation: str = ""
    # Raised when a fix changes what the function computes, and written in its records
    # (session._enqueue_job): a record without it was made before the fix, which the
    # frontend says (frontend/src/lib/savedResults.ts), as the assistant's tools do.
    revision: str = ""

    def earlier_fault(self, adata, params: dict) -> bool:
        """Whether a run with `params` made before `revision` can be wrong, by the rule the
        frontend goes by."""
        return True

    def json_schema(self) -> dict:
        props, required = {}, []
        for p in self.params:
            props[p.name] = p.schema
            if p.required:
                required.append(p.name)
        return {"type": "object", "properties": props, "required": required}

    def ui_schema(self) -> dict:
        return {p.name: {"widget": p.widget, "bound_to": p.bound_to, "tooltip": p.tooltip,
                         "path_kind": p.path_kind}
                for p in self.params}

    def to_public(self) -> dict:
        return {
            "key": self.key, "namespace": self.namespace, "function": self.function,
            "effect_class": self.effect_class, "summary": self.summary, "doc": self.doc,
            "label": self.label, "source": self.source,
            "citation": self.citation, "documentation": self.documentation,
            "json_schema": self.json_schema(), "ui_schema": self.ui_schema(),
            "partially_supported": self.partially_supported,
            "unsupported_params": self.unsupported_params,
            "input_kind": self.input_kind,
        }

    @property
    def read_lane(self) -> bool:
        """An extract reads a value out of the active table and writes nothing back, so the
        session worker runs it concurrently on a shallow table snapshot off the serial
        mutation queue instead of behind a running compute (DESIGN §24). Plots are NOT
        eligible: a plot caches `uns['<col>_colors']` on the live object, so it stays on the
        lock-blocked mutation path where that write is applied and persisted."""
        return self.effect_class == "extract"

    @abstractmethod
    def execute(self, params: dict, session) -> CallResult:
        """Run the operation against the session, returning a CallResult."""


# ---- shared execution primitives (reused by library + custom functions) -----

def short_error(e: Exception) -> str:
    """A concise, user-facing error string for the failure toast."""
    msg = str(e).strip().splitlines()[0] if str(e).strip() else e.__class__.__name__
    return f"{e.__class__.__name__}: {msg}"[:300]


# Cap the captured job log. A progress bar (pynndescent/tqdm) or a repeated warning can
# push a single compute's raw output into tens of MB; we collapse and bound it so the
# persisted checkpoint log and the /jobs/{id}/log fetch stay small.
MAX_LOG_CHARS = 256 * 1024


def _clean_log(text: str) -> str:
    r"""Render captured output the way a terminal would, then bound its size. A bare
    `\r` rewrites the current line, so a progress bar that wrote thousands of updates
    collapses to the final frame of each line (CRLF newlines are normalised first so a
    real line isn't mistaken for a rewrite)."""
    if not text:
        return text
    lines = [ln.rsplit("\r", 1)[-1] for ln in text.replace("\r\n", "\n").split("\n")]
    cleaned = "\n".join(lines)
    if len(cleaned) > MAX_LOG_CHARS:
        keep = MAX_LOG_CHARS // 2
        omitted = len(cleaned) - 2 * keep
        cleaned = f"{cleaned[:keep]}\n... [{omitted} chars omitted] ...\n{cleaned[-keep:]}"
    return cleaned


class _CaptureBuffer(io.StringIO):
    """Captures everything a call logs/prints. `getvalue()` returns the cleaned,
    size-bounded text (see _clean_log). When a live `sink` is given, each raw write is
    also forwarded to it so transport/livelog.py can stream it to the client as the
    call runs."""
    def __init__(self, sink=None):
        super().__init__()
        self._sink = sink

    def write(self, s):
        n = super().write(s)
        if s and self._sink is not None:
            try:
                self._sink(s)
            except Exception:
                # A live-stream failure must never corrupt the captured call.
                pass
        return n

    def getvalue(self):
        return _clean_log(super().getvalue())


# zarr does a store's reads on one loop thread of its own (zarr.core.sync), and that
# is where it logs each group and array it opens — the only progress an in-process
# store read reports.
_STORE_IO_THREADS = ("zarr_io",)


@contextlib.contextmanager
def capture_log(sink=None, *, process_wide: bool = True):
    """Capture everything the call logs/prints into a returned buffer. When a `sink`
    is given (or an ambient live-log target is set — see transport/livelog.py), each
    write is also streamed to the client live.

    The default swaps sys.stdout/sys.stderr and taps the root logger unfiltered, which
    is only sound where the call owns its process: a compute-pool child (kernel.py). A
    call that runs in the API process on a session worker thread passes
    `process_wide=False` and gets the records its own thread logs (the root's and
    spatialdata's), with zarr's from its I/O thread, and nothing else — not what it or
    a library prints or warns straight to stdout/stderr, which stays on the console
    (livelog.own_thread_logs has the reasons)."""
    from ..transport import livelog
    if sink is None:
        sink = livelog.current_sink()
    buf = _CaptureBuffer(sink)
    if not process_wide:
        with livelog.own_thread_logs(buf.write, logging.DEBUG, detached=True,
                                     helper_threads=_STORE_IO_THREADS):
            yield buf
        return
    handler = logging.StreamHandler(buf)
    handler.setLevel(logging.DEBUG)
    root = logging.getLogger()
    prev_level = root.level
    root.addHandler(handler)
    root.setLevel(logging.DEBUG)
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            yield buf
    finally:
        root.removeHandler(handler)
        root.setLevel(prev_level)


def missing_obs_column(adata, name: str | None) -> str | None:
    """Failure message if `name` isn't a column of `adata.obs`, else None. Custom
    functions that take an obs-column param check this before running `mutate`."""
    if not name or name not in adata.obs.columns:
        return f"obs column '{name}' does not exist"
    return None


def mixed_samples(adata, sample_key: str, key: str) -> str | None:
    """Failure message if any value of `sample_key` holds cells of more than one `key`,
    else None. A step that sums each sample into one profile and compares samples by `key`
    (a condition, a batch) has no right answer for such a sample."""
    import pandas as pd

    held = pd.DataFrame({"sample": adata.obs[sample_key], "value": adata.obs[key]})
    held = held.dropna().astype(str).drop_duplicates()
    mixed = held[held.duplicated("sample", keep=False)]
    if mixed.empty:
        return None
    sample = mixed["sample"].iloc[0]
    values = sorted(mixed.loc[mixed["sample"] == sample, "value"])
    return (f"{mixed['sample'].nunique()} of {held['sample'].nunique()} '{sample_key}' samples hold cells of more "
            f"than one '{key}' (for example {sample}: {', '.join(values[:4])}). This step compares whole samples, so "
            f"each needs a single '{key}': use a sample column that names both, such as \"{sample}_{values[0]}\"")


def missing_layer(adata, layer: str | None) -> str | None:
    """Failure message if `layer` is named but isn't in `adata.layers`, else None. An
    unset layer is valid (it means X), so this only rejects a name that doesn't resolve.
    Sibling of `missing_obs_column`, for the several custom functions that take a
    layer param."""
    if layer and layer not in adata.layers:
        return f"layer '{layer}' does not exist"
    return None


def missing_uns_key(adata, key: str, step_label: str) -> str | None:
    """Failure message if `key` isn't in `adata.uns` yet, else None. Guards a step
    that consumes another step's uns[...] output; `step_label` names that
    producing step (e.g. "Milo differential abundance") for the error text."""
    if key not in adata.uns:
        return f"run '{step_label}' for this key first (uns['{key}'] not found)"
    return None


def resolve_per_celltype(adata, key_added: str, cell_type: str, *, default) -> tuple[str | None, str | None]:
    """Resolve `cell_type` against `adata.uns[key_added]['per_celltype']` for a plot
    step that reads another step's per-cell-type result. Call after confirming
    `key_added` is present (e.g. via `missing_uns_key`). `default(per_celltype)`
    picks the cell type when `cell_type` is blank — callers pass their own
    selection rule. Returns (resolved_cell_type, None) on success, or (None, error)
    with the failure message the caller wraps in a CallResult — the same
    convention as `missing_obs_column`."""
    per_celltype = adata.uns[key_added].get("per_celltype", {})
    if not per_celltype:
        return None, f"uns['{key_added}'] has no per-cell-type results"
    if not cell_type:
        cell_type = default(per_celltype)
    if cell_type not in per_celltype:
        return None, (f"cell type {cell_type!r} not found in uns['{key_added}']['per_celltype']; "
                       f"available: {sorted(per_celltype)}")
    return cell_type, None


def resolve_obsm_key(adata, params: dict, param: str = "coords", default: str = "spatial") -> str:
    """Resolve an obsm key from `params[param]` (falling back to `default`).
    Raises KeyError(key) if that key isn't in `adata.obsm`, so callers can build
    their own failure `CallResult` from the missing key."""
    key = params.get(param) or default
    if key not in adata.obsm:
        raise KeyError(key)
    return key


def resolve_obsm_or_result(adata, params: dict, param: str = "coords",
                           default: str = "spatial") -> tuple:
    """`resolve_obsm_key` wrapped for the common custom-function shape: return
    `(key, None)` on success or `(None, CallResult(failed))` with the standard
    "does not exist" message on a missing key, so a caller can write
    `key, err = resolve_obsm_or_result(...); if err: return err`."""
    try:
        return resolve_obsm_key(adata, params, param=param, default=default), None
    except KeyError as e:
        return None, CallResult(status="failed", error=f"obsm['{e.args[0]}'] does not exist")


def resolve_coords_or_result(session, adata, params: dict) -> tuple:
    """`resolve_obsm_or_result` for the cell-coordinates param (`coords`, default
    `'spatial'`): `'spatial'` resolves to the coordinates the canvas draws, which on a
    multi-region table are not `obsm['spatial']` (`sessions/transform.coordinates_key`)."""
    from ..sessions.transform import coordinates_key

    key, err = resolve_obsm_or_result(adata, params)
    return (None, err) if err else (coordinates_key(session.sdata, adata, key), None)


def keyset(adata, sdata) -> dict:
    """Per-key identity snapshot. `id()` of the stored object lets the diff catch
    keys that were *overwritten in place* (e.g. re-running clustering replaces
    `obs['leiden']`), not just keys that were added (DESIGN §6.4). Over-detection
    is harmless (a redundant refetch); under-detection leaves a stale canvas."""
    snap = {}
    for f in _TABLE_FACETS:
        m = getattr(adata, f)
        if f in ("obs", "var"):
            snap[f] = {k: id(m[k].values) for k in m.columns}
        elif f in ("layers", "obsm"):
            # A step told to rewrite one (scanpy's `layer` and `obsm`) does it in place, as
            # with `X` below.
            snap[f] = {k: (id(v), _matrix_fingerprint(v)) for k, v in m.items()}
        else:
            snap[f] = {k: id(v) for k, v in m.items()}
    # `X` is a single matrix, not a key→value mapping, so it can't be tracked per key.
    # Snapshot the whole matrix under a sentinel empty key: a change surfaces as the
    # coarse field path `X:` — enough for a gene-colored canvas (colorByPath `X:<gene>`)
    # to invalidate — and ships the whole matrix back (kernel._facet_values). Per-gene
    # granularity isn't recoverable from one matrix-wide fingerprint.
    snap["X"] = {"": _matrix_fingerprint(adata.X)}
    if sdata is not None:
        for f in _SDATA_FACETS:
            snap[f] = {k: id(v) for k, v in getattr(sdata, f, {}).items()}
    return snap


def _matrix_fingerprint(X) -> tuple:
    """`keyset`'s snapshot of a matrix: its content, not its identity.
    Identity misses the common case, since scanpy's normalize_total and log1p rescale
    a sparse X's `data` in place and nothing changes id; and it over-reports, since
    scipy's `eliminate_zeros` (run by calculate_qc_metrics) re-slices `data` and
    `indices` into new array objects even when it removes nothing. So every buffer is
    checksummed (CRC32), one full pass over X before the call and one after. That is
    cheap next to what every compute already pays to pickle the whole table into the
    child: in the app image CRC32 runs at ~6.5 GB/s, pickling the same buffer at
    ~0.4 GB/s. A sampled fingerprint would cost nothing but could miss a compute that
    edits a few values, which is the silent no-op this exists to catch."""
    import numpy as np
    from scipy import sparse
    if sparse.issparse(X):
        buffers = (X.data, X.indices, X.indptr)
    elif isinstance(X, np.ndarray) and not X.dtype.hasobject:
        buffers = (X,)
    else:  # no X, or one with no in-memory buffer to checksum
        return (id(X),)
    crc = 0
    for buf in buffers:
        # ravel(order="K") is a view for any contiguous layout, so this copies nothing.
        crc = zlib.crc32(buf.ravel(order="K"), crc)
    return (type(X).__name__, X.shape, X.dtype.str, crc)


def diff(before: dict, after: dict) -> tuple[dict, list]:
    out, fields = {}, []
    for facet, after_map in after.items():
        bmap = before.get(facet, {})
        changed = sorted(k for k, v in after_map.items() if bmap.get(k) != v)
        if changed:
            elem = _FACET_TO_ELEMENT.get(facet)
            if elem:
                fields.extend(f"{elem}:{k}" for k in changed)
            out[facet] = changed
    return out, fields


def structural_diff(facets: dict) -> dict:
    """A compute's structural diff (history entry, `job.completed`, `_mark_dirty`)
    from the changed facets its child shipped back. `X` is left out: it travels as one
    matrix with no names to list, the checkpoint schema keeps it out of every
    structural diff, and the coarse `X:` changed field already reports it. The active
    table is marked dirty on every compute regardless, so the save still rewrites it."""
    return {facet: sorted(values) for facet, values in facets.items() if facet != "X"}


def run_compute(session, mutate) -> CallResult:
    """Run an in-place compute mutation `mutate(adata)` in the compute pool (see
    kernel.py) so a slow custom function never holds the API process's GIL. Returns
    the changed facets UNAPPLIED — the session worker applies them under a brief
    write lock in its commit phase (session._run_call); the pool call itself holds
    no lock so reads serve the last-committed object during the compute."""
    from . import kernel
    adata = session.active_table()
    env = kernel.run_mutate(mutate, adata, session.sdata)
    if env["status"] == "failed":
        return CallResult(status="failed", error=env.get("error"), log=env.get("log", ""))
    if env.get("new_object") is not None:
        # A mutation that changed the table's row/column count is adopted whole
        # rather than facet-merged (see kernel._table_reshaped).
        return CallResult(status="completed", log=env.get("log", ""), new_object=env["new_object"])
    facets = env.get("changed_facets", {})
    return CallResult(status="completed", log=env.get("log", ""), changed_facets=facets,
                      structural_diff=structural_diff(facets),
                      changed_fields=env.get("changed_fields", []))


def run_plot(session, fn, injected: list | None = None, bound: dict | None = None) -> CallResult:
    """Run a custom plotting callable in the compute pool (see kernel.py) — the
    same GIL isolation as a library plot. `injected` defaults to `[active_table]`,
    the shape every custom plot function uses today. Returns any incidental changed
    facets (e.g. matplotlib's uns['<col>_colors']) UNAPPLIED, for the worker to
    commit under a brief write lock."""
    from . import kernel
    adata = session.active_table()
    env = kernel.run_custom_plot(fn, injected if injected is not None else [adata], bound or {},
                                  adata)
    if env["status"] == "failed":
        return CallResult(status="failed", error=env.get("error"), log=env.get("log", ""))
    return CallResult(status=env["status"], log=env.get("log", ""),
                      changed_facets=env.get("changed_facets", {}),
                      figure_svg=env.get("figure_svg"), figure_pdf=env.get("figure_pdf"),
                      figure_png=env.get("figure_png"))


def render_plot(fn, injected: list, bound: dict, buf) -> CallResult:
    """Run a plotting callable under the global pyplot lock and capture SVG+PDF."""
    import numpy as np
    import matplotlib
    matplotlib.use("Agg", force=True)
    import matplotlib.pyplot as plt

    def _figure_from(ret):
        # scanpy's dotplot-family plots return an unrendered BasePlot object under
        # return_fig=True (pinned for every plot); it only produces a figure once
        # make_figure() runs, so drive that before the generic Axes handling below.
        if ret is not None and hasattr(ret, "make_figure") and hasattr(ret, "fig"):
            ret.make_figure()
            return ret.fig
        if ret is not None:
            axes = np.ravel(ret) if isinstance(ret, (list, tuple, np.ndarray)) else [ret]
            for a in axes:
                figure = getattr(a, "figure", None) or getattr(a, "get_figure", lambda: None)()
                if figure is not None:
                    return figure
        return plt.gcf()

    with _PLOT_LOCK:
        try:
            plt.close("all")
            ret = fn(*injected, **bound)
            fig = _figure_from(ret)
            svg, pdf, png = io.BytesIO(), io.BytesIO(), io.BytesIO()
            fig.savefig(svg, format="svg", bbox_inches="tight")
            fig.savefig(pdf, format="pdf", bbox_inches="tight")
            # Raster copy for consumers that can't rasterize SVG/PDF themselves —
            # chiefly the MCP assistant's view_plot (vision models read PNG).
            fig.savefig(png, format="png", dpi=130, bbox_inches="tight")
            plt.close("all")
            return CallResult(status="drawn", log=buf.getvalue(),
                              figure_svg=svg.getvalue(), figure_pdf=pdf.getvalue(),
                              figure_png=png.getvalue())
        except Exception as e:
            plt.close("all")
            return CallResult(status="failed", log=buf.getvalue() + "\n" + traceback.format_exc(),
                              error=short_error(e))
