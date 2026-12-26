"""SpatialData-zarr importer — the "Import Data" reader for an already-SpatialData
store. spatialdata's own `read_zarr` only opens a `.zarr` directory; this reader
additionally accepts a `.zarr.zip` or `.zarr.tar.gz` archive, or the folder of a version
the Cirro app saved (docs/LAYER_FORMAT.md), by unpacking or flattening it to a temp dir
(owned by the session, cleaned on close) before reading. Extraction + format detection
live in persistence/store.read_spatialdata_archive, shared with the checkpoint load
path."""
from __future__ import annotations

import logging
import shutil
import traceback

from ..base import CallResult, Function, ParamSpec, capture_log, short_error
from ._docs import custom_doc

_log = logging.getLogger(__name__)

_STORE_PARAM = ParamSpec(
    "store", {"type": "string"}, "text", None, required=True,
    tooltip=("Path to a SpatialData store: a .zarr directory, a .zarr.zip / .zarr.tar.gz "
             "archive, or the folder of a version saved in the Cirro app"),
    path_kind="either")
_SELECTION_PARAM = ParamSpec(
    "selection", {"type": "array", "items": {"type": "string",
                                             "enum": ["images", "labels", "points", "shapes", "tables"]}},
    "multitext", None, required=False,
    tooltip=("Element groups to read (images, labels, points, shapes, tables); empty reads "
             "them all. Leaving out points skips unpacking them, which is most of an "
             "instrument export's size and is never drawn"))
_TABLE_PARAM = ParamSpec.text(
    "table", default=None,
    tooltip="Table to open the session on, for a store holding several; empty keeps the store's first")


class ReadSpatialDataZarr(Function):
    source = "custom"
    # Keeps the reader's descriptor stable as io.read_zarr (the introspected
    # spatialdata.read_zarr entry it replaces), so existing import call sites and
    # saved read-bootstrap history keep resolving.
    key = "io.read_zarr"
    namespace = "io"
    function = "read_zarr"
    effect_class = "read"
    input_kind = "either"
    label = "SpatialData zarr (.zarr / .zip / .tar.gz)"
    citation = ("SpatialData (Marconato, L., Palla, G., Yamauchi, K.A. et al. Nat Methods 22, "
                "58-62 (2025)); .zarr.zip / .zarr.tar.gz archive extraction and saved-version "
                "reading added in this repository.")
    documentation = custom_doc("spatialdata-zarr-import")
    summary = ("Open a SpatialData store: a .zarr directory, a .zarr.zip / .zarr.tar.gz archive, "
               "or a version saved in the Cirro app.")
    doc = """SpatialData zarr import

Opens an existing SpatialData store as a new session. Accepts a `.zarr` directory,
a compressed archive of one (`.zarr.zip` or `.zarr.tar.gz`), or the folder of a
version saved in the Cirro app, which holds only what it changed over the store
below it; an archive is unpacked, and a version assembled with everything below it,
into a temporary directory that the session owns and cleans up when it closes. This
is the raw-import counterpart to opening an app checkpoint —
the session starts with fresh displays and plots, but if the store was written by
this app its recorded compute history is carried into the new session, so the
provenance of the data stays visible in History.

Parameters
----------
store
    Path to the SpatialData store (a `.zarr` directory, a `.zarr.zip` /
    `.zarr.tar.gz` archive, or a saved version's folder) under the data directory.
selection
    The element groups to read; empty reads them all. Leaving out `points` is how a
    store carrying tens of GB of transcript points opens at all: the viewer never
    draws them, and they are not unpacked.
table
    The table to open the session on, moved to the front of the store's tables (the
    session and a saved checkpoint both open on the first). Empty keeps the store's
    own order.

A store written by other software is also brought into the shape the viewer reads:
a table's `obsm['spatial']` stored as a data frame of coordinate columns becomes an
array, and a table spanning several regions whose coordinates are region-local gains
the stitched ones (see `sessions/transform.stitch_world_coordinates`).
"""
    params = [_STORE_PARAM, _SELECTION_PARAM, _TABLE_PARAM]

    def execute(self, params: dict, session) -> CallResult:
        from ...persistence.store import read_spatialdata_archive
        from ...sessions.transform import stitch_world_coordinates
        from .. import reader_fixes

        store = params.get("store")
        if not store:
            return CallResult(status="failed", error="a store path is required")
        extract_dir, extract_files = None, {}
        # Runs on the session worker thread in the API process, not in a pool child.
        with capture_log(process_wide=False) as buf:
            try:
                sdata, extract_dir, _ = read_spatialdata_archive(
                    store, selection=params.get("selection") or None, files=extract_files)
                if params.get("table"):
                    sdata = reader_fixes.table_first(sdata, params["table"])
                reader_fixes.spatial_coordinates_as_array(sdata)
                for name, table in sdata.tables.items():
                    if (key := stitch_world_coordinates(sdata, table)) is not None:
                        _log.info(f"table {name!r}: region-local obsm['spatial'] stitched into obsm[{key!r}]")
            except Exception as e:
                # The archive reader cleans up a failed unpack itself; a correction that
                # fails after it leaves an extract dir no session will ever adopt.
                if extract_dir is not None:
                    shutil.rmtree(extract_dir, ignore_errors=True)
                return CallResult(status="failed", log=buf.getvalue() + "\n" + traceback.format_exc(),
                                  error=short_error(e))
            log = buf.getvalue()
        # Stage extract_dir on the result rather than on the session: the worker
        # adopts it together with the object under the write lock (session._run_call),
        # which also retires the previous dir a re-import replaces. zarr reads chunks
        # from it lazily for the object's lifetime; the session cleans it on close
        # (same contract as create_from_load).
        return CallResult(status="completed", log=log, new_object=sdata,
                          extract_dir=extract_dir, extract_files=extract_files)
