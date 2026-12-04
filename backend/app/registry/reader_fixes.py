"""Corrections to what a reader returns, applied before the session adopts the object:
in the read call's child process for a reflected spatialdata-io reader
(registry/kernel.py), and by the SpatialData-zarr importer for a store another program
wrote (registry/custom/read_spatialdata.py)."""


def name_steinbock_channels(sdata):
    """Name each steinbock image's channels after the table's markers.

    spatialdata-io's steinbock reader loads every `ome/*.ome.tiff` with `imread`, which
    drops the OME channel names, so the channels arrive numbered 0..n-1 (or as r, g, b
    when there are exactly three, which spatialdata takes for RGB) and the viewer's
    channel picker can't say which marker is which. steinbock writes an image's channels
    in the order of the panel's kept rows, the same order as `cells.h5ad`'s var
    (https://bodenmillergroup.github.io/steinbock/latest/file-types/), so the table's
    marker names are the channel names."""
    from spatialdata.models import get_channel_names, set_channel_names

    markers = [str(name) for name in sdata.tables["table"].var_names]
    for name, image in list(sdata.images.items()):
        n_channels = len(get_channel_names(image))
        if n_channels != len(markers):
            raise ValueError(f"steinbock image {name!r} has {n_channels} channels but cells.h5ad "
                             f"has {len(markers)} markers, so its channels can't be named")
        sdata.images[name] = set_channel_names(image, markers)
    return sdata


def table_first(sdata, name: str):
    """Move table `name` to the front of `sdata.tables`.

    The session opens on the first table (`Session._default_table_key`) and so does a
    saved checkpoint in the viewer, so a store holding several tables opens on whichever
    its writer happened to list first, which is not necessarily the cell table. Only
    the in-memory order changes; nothing is deleted from the backing store."""
    if name not in sdata.tables:
        raise ValueError(f"no table {name!r} in this store; its tables are "
                         f"{', '.join(sdata.tables) or 'none'}")
    tables = dict(sdata.tables)
    for key in tables:
        del sdata.tables[key]
    for key in [name, *(k for k in tables if k != name)]:
        sdata.tables[key] = tables[key]
    return sdata


def spatial_coordinates_as_array(sdata) -> None:
    """Store each table's `obsm['spatial']` as a float array when it arrived as a data
    frame of coordinate columns.

    AnnData allows an obsm entry to be a data frame, and some writers store the cell
    coordinates that way (a group of `X`/`Y` columns on disk). The viewer reads
    `obsm['spatial']` as an n x d array and cannot open a store whose coordinates are a
    group; every consumer here takes `np.asarray` of it anyway, so the column order of
    the frame is the axis order it already meant."""
    import numpy as np
    import pandas as pd

    for name, table in sdata.tables.items():
        coords = table.obsm.get("spatial")
        if not isinstance(coords, pd.DataFrame):
            continue
        non_numeric = [c for c in coords.columns if not pd.api.types.is_numeric_dtype(coords[c])]
        if non_numeric:
            raise ValueError(f"table {name!r}: obsm['spatial'] is a data frame with non-numeric "
                             f"column(s) {non_numeric}, so it cannot be read as coordinates")
        table.obsm["spatial"] = coords.to_numpy(dtype=np.float64)
