"""Library functions — the one executor for every reflected library call
(squidpy, scanpy, spatialdata-io). v3 Part 1.4.

`LibraryFunction` is built by reflection (`build_library_function`) from a
`library` + dotted `path`. It injects the session-held objects
(AnnData/SpatialData/ImageContainer) by type, binds and validates the form
params, runs the callable, and returns the contract envelope (CallResult). No
specific library function is ever named in code; reflection + the manifest are
the only path to one (invariant R1).
"""
from __future__ import annotations

import inspect
import typing

from .base import Function, ParamSpec, CallResult, structural_diff
from .dictionary import DICTIONARY
from .reader_paths import classify_path_param, primary_path_param
from . import kernel, library_meta
from ..sessions.transform import coordinates_key

# Session-held types filled by injection (DESIGN §4.6 step 2), matched on the
# annotation's string form so we never depend on import identity. Only the FIRST
# param of each kind is injected (e.g. sc.pp.scrublet's second AnnData `adata_sim`
# is left to its default).
_INJECT_TOKENS = [("AnnData", "adata"), ("SpatialData", "sdata"), ("ImageContainer", "image")]
_SCALAR_SCHEMA = {bool: {"type": "boolean"}, int: {"type": "integer"},
                  float: {"type": "number"}, str: {"type": "string"}}


class LibraryFunction(Function):
    def __init__(self, *, key, library, path, namespace, function, effect_class, summary, doc,
                 injected, pinned, params, partially_supported, unsupported_params,
                 citation="", documentation=""):
        self.key = key
        self.source = library           # the library is the source tag (squidpy | scanpy | spatialdata_io)
        self.library = library          # importable module name: squidpy | scanpy | spatialdata_io
        self.path = path                # dotted attribute path within the module, e.g. gr.spatial_neighbors
        self.namespace = namespace
        self.function = function
        self.effect_class = effect_class
        self.summary = summary
        self.doc = doc
        self.citation = citation        # library-wide reference (registry/library_meta.yaml)
        self.documentation = documentation  # this function's page in the library docs
        self.label = None
        self.injected = injected           # param_name -> injection kind (adata|sdata|image)
        self.pinned = pinned               # param_name -> pinned value
        self.params = params
        self.partially_supported = partially_supported
        self.unsupported_params = unsupported_params
        # Every reflected library reader (spatialdata-io Xenium/Visium/… ) takes a
        # raw acquisition directory; the SpatialData-zarr importer that also accepts
        # archive files is the custom reader, which sets its own input_kind.
        self.input_kind = "folder" if effect_class == "read" else None

    @property
    def read_lane(self) -> bool:
        # Extracts (sc.get.*) are adata-only reads — run them concurrently. Plots stay on
        # the lock-blocked mutation path (they persist uns colors), so they're excluded.
        return self.effect_class == "extract" and set(self.injected.values()) <= {"adata"}

    def execute(self, params: dict, session) -> CallResult:
        try:
            bound = self._bind_and_validate(params, session)
        except Exception as e:
            return CallResult(status="failed", error=str(e), log=str(e))

        injected_order = list(self.injected.values())
        # Only a `read` bootstrap runs before any object exists; every other class has a
        # table. (Gating on effect_class, not `session.sdata`, lets a read-lane snapshot —
        # which carries the table but no sdata — inject its adata correctly.)
        adata = None if self.effect_class == "read" else session.active_table()
        image = session.active_image() if "image" in injected_order else None

        # The call itself (inject/invoke/before-after-diff) runs in a subprocess
        # (registry/kernel.py) so a long squidpy/scanpy call never holds the API
        # process's GIL — see kernel.py for why the diff has to travel with it.
        envelope = kernel.run_library_call(
            library=self.library, path=self.path, effect_class=self.effect_class,
            injected_order=injected_order, bound=bound,
            adata=adata, sdata=session.sdata, image=image,
        )
        return self._apply(session, envelope)

    def _apply(self, session, env: dict) -> CallResult:
        # Carries the child result back UNAPPLIED: the session worker mutates the live
        # object (facet write-back or the extract stash) under a brief write lock in
        # its commit phase, so this call — which blocks on the pool — holds no lock and
        # reads keep serving the last-committed object (DESIGN §20.2).
        if env["status"] == "failed":
            return CallResult(status="failed", error=env.get("error"), log=env.get("log", ""))
        log = env.get("log", "")
        if env.get("new_object") is not None:
            return CallResult(status="completed", log=log, new_object=env["new_object"])
        if self.effect_class == "extract":
            # read-only extraction (sc.get.*): runs for its return value but writes
            # nothing back, and nothing currently consumes the result (DESIGN §4.6).
            return CallResult(status="completed", log=log)
        facets = env.get("changed_facets", {})
        if self.effect_class == "plot":
            return CallResult(status=env["status"], log=log, changed_facets=facets,
                              figure_svg=env.get("figure_svg"), figure_pdf=env.get("figure_pdf"),
                              figure_png=env.get("figure_png"))
        return CallResult(status="completed", log=log, changed_facets=facets,
                          structural_diff=structural_diff(facets),
                          changed_fields=env.get("changed_fields", []))

    def _bind_and_validate(self, params: dict, session) -> dict:
        bound = dict(self.pinned)  # pinned policy params first (DESIGN §16, can't be overridden)
        # A `read` bootstrap job runs before any object exists; nothing to validate yet (§12).
        adata = None if self.effect_class == "read" else session.active_table()
        by_name = {p.name: p for p in self.params}
        for name, value in params.items():
            if name in self.pinned:
                continue
            spec = by_name.get(name)
            if value is None or value == "" or value == []:
                continue  # unset -> let the library's own default apply
            if spec is None:
                # A name this function does not take (a recipe written against another
                # version, a hand-built MCP descriptor). Rejecting it here names the
                # parameter; passing it through surfaced as a bare TypeError from inside
                # scanpy, which says nothing about which key was wrong.
                raise ValueError(
                    f"unknown parameter '{name}' for {self.key}; expected one of: "
                    f"{', '.join(sorted(by_name)) or '(none)'}")
            if adata is not None:
                self._validate_reference(spec, value, adata)
            bound[name] = value
        for p in self.params:
            if p.required and p.name not in bound:
                raise ValueError(f"missing required parameter: {p.name}")
        if adata is not None:
            # A coordinate key asked for, or left to default to, 'spatial' (squidpy's
            # `spatial_key`) reads the cells where the canvas draws them.
            for p in self.params:
                if p.bound_to == "obsm" and bound.get(p.name, p.schema.get("default")) == "spatial":
                    key = coordinates_key(session.sdata, adata, "spatial")
                    if key != "spatial":
                        bound[p.name] = key
        return bound

    @staticmethod
    def _validate_reference(spec, value, adata):
        """Validate-on-dequeue (DESIGN §6.2): convention-bound refs must exist now."""
        b = spec.bound_to
        vals = value if isinstance(value, list) else [value]
        if b in ("obs", "obs_categorical"):
            for v in vals:
                if v not in adata.obs.columns:
                    raise ValueError(f"obs column '{v}' does not exist on the current object")
        elif b == "var_names":
            for v in vals:
                if v not in adata.var_names:
                    raise ValueError(f"gene '{v}' not in var_names")
        elif b == "obsm":
            for v in vals:
                if v not in adata.obsm:
                    raise ValueError(f"obsm key '{v}' does not exist")
        elif b == "obsp":
            for v in vals:
                if v not in adata.obsp:
                    raise ValueError(f"obsp key '{v}' does not exist")
        elif b == "layers":
            for v in vals:
                if v not in adata.layers:
                    raise ValueError(f"layer '{v}' does not exist")


# ---- introspection builder (DESIGN §4) -------------------------------------

def _annot_str(annot) -> str:
    if annot is inspect.Parameter.empty or annot is None:
        return ""
    return getattr(annot, "__name__", None) or str(annot)


def _resolve_hints(fn) -> dict:
    """Best-effort type-hint resolution (DESIGN §17). scanpy/squidpy use
    `from __future__ import annotations`, so raw annotations are strings and a
    single unresolvable forward ref (e.g. a `TYPE_CHECKING`-only `AnnData`) makes
    `typing.get_type_hints` raise for the *whole* function. Resolve each annotation
    independently so one bad name doesn't drop every param to its string form —
    otherwise numeric params (`float`/`int`) fall through to a text widget and reach
    the library as strings (e.g. `sc.tl.umap(alpha="1.0")` -> numba typing error)."""
    try:
        return typing.get_type_hints(fn)
    except Exception:
        pass
    ns = {**vars(typing), **getattr(fn, "__globals__", {})}
    hints = {}
    for name, annot in getattr(fn, "__annotations__", {}).items():
        if not isinstance(annot, str):
            hints[name] = annot
            continue
        try:
            hints[name] = eval(annot, ns)  # annotation source is the trusted library
        except Exception:
            pass  # leave unresolved; caller falls back to the raw string annotation
    return hints


def _injection_kind(annot) -> str | None:
    s = _annot_str(annot)
    for token, kind in _INJECT_TOKENS:
        if token in s:
            return kind
    return None


def _strip_optional(annot):
    """Return (inner_annotation, is_optional) unwrapping `X | None` / Optional[X]."""
    import types as _types
    origin = typing.get_origin(annot)
    if origin is typing.Union or str(origin) == "types.UnionType" or origin is getattr(_types, "UnionType", None):
        args = [a for a in typing.get_args(annot) if a is not type(None)]
        is_opt = len(args) != len(typing.get_args(annot))
        if len(args) == 1:
            return args[0], is_opt
        return annot, is_opt  # genuine multi-type union, keep as-is
    return annot, False


def _canonical_type(annot) -> str | None:
    """Coarse type name for dictionary type-only matches (spec §1.2)."""
    inner, _ = _strip_optional(annot)
    return {bool: "bool", int: "int", float: "float", str: "str"}.get(inner)


def _schema_for(annot, default, has_default) -> tuple[dict, str, bool]:
    """Map an annotation to (json_schema_fragment, widget, serializable)."""
    inner, _ = _strip_optional(annot)
    origin = typing.get_origin(inner)

    if origin is typing.Literal:
        vals = list(typing.get_args(inner))
        if all(isinstance(v, bool) for v in vals):
            return {"type": "boolean", "enum": vals}, "select", True
        if all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in vals):
            return {"type": "number", "enum": vals}, "select", True
        if all(isinstance(v, str) for v in vals):
            return {"type": "string", "enum": vals}, "select", True
        return {"type": "string", "enum": [str(v) for v in vals]}, "select", True

    if origin in (list, tuple) or _annot_str(inner).startswith(("collections.abc.Sequence", "typing.Sequence")):
        return {"type": "array", "items": {"type": "string"}}, "multitext", True

    if inner in _SCALAR_SCHEMA:
        sch = dict(_SCALAR_SCHEMA[inner])
        return sch, ("checkbox" if inner is bool else "number" if inner in (int, float) else "text"), True

    s = _annot_str(inner)
    if origin is dict or s.startswith(("dict", "typing.Dict", "collections.abc.Mapping", "typing.Mapping")):
        return {"type": ["object", "null"]}, "json", True

    NON_SERIALIZABLE = ("Callable", "ndarray", "Colormap", "Axes", "Figure", "function",
                        "Container", "Graph", "NDArray", "dtype", "type",
                        "AnnData", "SpatialData", "ImageContainer")
    if any(t in s for t in NON_SERIALIZABLE):
        return {"type": "string"}, "text", False

    return {"type": "string"}, "text", True


# numpydoc sections that end the Parameters block when they appear as a header.
_DOC_SECTIONS = frozenset({
    "Returns", "Return", "Yields", "Receives", "Other Parameters", "Raises", "Warns",
    "Warnings", "See Also", "Notes", "Note", "References", "Examples", "Example",
    "Attributes", "Methods",
})


def _parse_param_docs(doc: str) -> dict:
    """Best-effort numpydoc Parameters section -> {param: first-paragraph description}.

    After `inspect.getdoc` dedents, a numpydoc param name sits at column 0 (`name`
    or `name : type`) with its description indented beneath it; a blank line or the
    next name ends that description, and a following section header ends the block."""
    out = {}
    in_params = False
    cur = None
    for ln in doc.splitlines():
        st = ln.strip()
        if not in_params:
            if st == "Parameters":
                in_params = True
            continue
        if st and set(st) == {"-"}:  # the "----------" underline under a header
            continue
        if st in _DOC_SECTIONS:  # next section -> Parameters block is done
            break
        if not st:  # blank line ends the current param's first paragraph
            cur = None
            continue
        if not ln[0].isspace():  # column-0 line -> a parameter declaration
            cur = st.split(" : ")[0].split(",")[0].strip()
            out.setdefault(cur, "")
        elif cur is not None:  # indented line -> (continued) description for cur
            out[cur] = f"{out[cur]} {st}".strip() if out[cur] else st
    return out


def _default_effect_for_namespace(namespace: str) -> str:
    return "plot" if namespace == "pl" else ("read" if namespace == "read" else "compute")


def build_library_function(library: str, namespace: str, name: str, fn, *,
                           effect_class: str | None = None, path: str | None = None,
                           key: str | None = None, overrides: dict | None = None) -> LibraryFunction | None:
    """Reflect a callable into a LibraryFunction. `namespace.name` is the form key
    by default; `path` is the dotted attribute path within `library` (defaults to
    `namespace.name`). `overrides` is an optional per-param {name: {help, ...}} map
    (manifest overrides, term-dictionary style)."""
    try:
        sig = inspect.signature(fn)
    except (ValueError, TypeError):
        return None
    hints = _resolve_hints(fn)

    overrides = overrides or {}
    injected, pinned, params, unsupported = {}, {}, [], []
    injected_kinds: set[str] = set()
    partially = False
    doc = inspect.getdoc(fn) or ""
    summary = doc.split("\n")[0].strip()
    param_docs = _parse_param_docs(doc)

    for pname, p in sig.parameters.items():
        if p.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
            partially = True  # variadic can't be form-generated (DESIGN §21 R1)
            continue
        annot = hints.get(pname, p.annotation)

        kind = _injection_kind(annot)
        if kind is not None and kind not in injected_kinds:
            injected[pname] = kind  # first object of this kind -> type-injected data slot
            injected_kinds.add(kind)
            continue
        if kind is not None:
            # a second AnnData/SpatialData/image param can't be form-supplied; lock to default
            unsupported.append(pname)
            if p.default is inspect.Parameter.empty:
                partially = True
            continue

        has_default = p.default is not inspect.Parameter.empty
        default = p.default if has_default else None
        base_schema, type_widget, serializable = _schema_for(annot, default, has_default)

        res = DICTIONARY.resolve(
            key=key or f"{namespace}.{name}", name=pname, canonical_type=_canonical_type(annot),
            base_schema=base_schema, type_widget=type_widget, serializable=serializable,
            has_default=has_default, default=default,
        )
        if res.action == "pin":
            pinned[pname] = res.pin_value
            continue
        if res.action == "lock":
            unsupported.append(pname)  # managed-hidden or non-serializable: locked to its default
            if not has_default:
                partially = True
            continue

        tooltip = res.tooltip or overrides.get(pname, {}).get("help", "") or param_docs.get(pname, "")
        params.append(ParamSpec(
            name=pname, schema=res.schema, widget=res.widget, bound_to=res.bound_to,
            required=not has_default, tooltip=tooltip, role=res.role,
        ))

    eff = effect_class or _default_effect_for_namespace(namespace)
    if eff == "read":
        # Tag path params so the New Session form renders a folder/file picker per
        # param (the primary acquisition path is a folder for every reflected reader).
        primary = primary_path_param([p.name for p in params])
        for p in params:
            classified = classify_path_param(p.name, primary, "folder")
            if classified is not None:
                p.path_kind, p.bound_to = classified

    key = key or f"{namespace}.{name}"
    resolved_path = path or f"{namespace}.{name}"
    return LibraryFunction(
        key=key, library=library, path=resolved_path,
        namespace=namespace, function=name,
        effect_class=eff, summary=summary, doc=doc,
        injected=injected, pinned=pinned, params=params,
        partially_supported=partially, unsupported_params=unsupported,
        citation=library_meta.citation(library),
        documentation=library_meta.documentation(library, resolved_path),
    )
