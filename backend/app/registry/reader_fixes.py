"""Corrections to what a reader returns, applied before the session adopts the object:
in the read call's child process for a reflected spatialdata-io reader
(registry/kernel.py), and by the SpatialData-zarr importer for a store another program
wrote (registry/custom/read_spatialdata.py)."""

# The shapes element `cosmx_cell_outlines` writes. Xenium's reader uses the same name for
# its cell polygons, so the outline layer's shape-set picker reads the same on both.
CELL_OUTLINES = "cell_boundaries"

# Douglas-Peucker tolerance, in label pixels, for a traced outline. A traced contour
# turns at every pixel edge (about 200 vertices for a CosMx cell); 1 px keeps about 15,
# the density of Xenium's own cell boundaries, and moves no edge by more than a pixel.
_OUTLINE_TOLERANCE_PX = 1.0


def cosmx_cell_outlines(sdata):
    """Trace every CosMx cell's segmentation mask into a polygon, as shapes element
    `CELL_OUTLINES`.

    spatialdata-io's cosmx reader loads segmentation only as one labels raster per FOV
    (`<fov>_labels`, the table's regions), and the outline layer draws polygons, so
    without this a CosMx section stays dots at every zoom. The polygons go in one element
    for the whole section, because the viewer draws one shapes element at a time and a
    per-FOV element would outline one FOV. Their vertices are already in the system the
    table's cells are placed in (`transform.world_space`: the stitched 'global'), each FOV
    traced and pushed through its own labels element's transform there, so the element
    declares identity into that system.

    Each polygon is indexed by its cell's obs name (`<cell_ID>_<fov>`), not by the mask
    value: the mask value is `cell_ID`, the table's instance key, which restarts in
    every FOV, so keying on it would hand every FOV's outlines to the first FOV's cells.
    A mask with no table row (a cell the reader already left out) gets no polygon. A cell
    a later filter removes keeps its polygon, which then maps to no row
    (`transport.geometry.cell_index` gives -1), as Xenium's boundaries do."""
    import geopandas as gpd
    import numpy as np
    import pandas as pd
    import shapely
    from spatialdata import to_polygons
    from spatialdata.models import ShapesModel
    from spatialdata.transformations import Identity

    from .. import imaging
    from ..sessions import transform

    table = sdata.tables["table"]
    attrs = table.uns["spatialdata_attrs"]
    system = transform.world_space(sdata, table)[1]
    if system is None:
        # Every FOV's labels element is needed to place the cells themselves; without
        # them the cells sit on FOV-local origins and outlines would have nowhere to go.
        print("CosMx cell outlines not traced: the FOVs' labels elements share no "
              "coordinate system the table's cells are placed in")
        return sdata
    regions = table.obs[attrs["region_key"]].astype(str).to_numpy()
    cell_ids = table.obs[attrs["instance_key"]].to_numpy()
    # skimage's find_contours, which `to_polygons` traces with, puts a pixel's centre on
    # integer coordinates; spatialdata puts pixel i over [i, i + 1], so the traced outline
    # sits half a pixel up and left of the raster the viewer draws.
    half_pixel = np.array([[1.0, 0.0, 0.5], [0.0, 1.0, 0.5], [0.0, 0.0, 1.0]])

    geoms, names, fovs = [], [], 0
    for region in transform.region_names(table):
        if region not in sdata.labels:
            continue
        rows = regions == region
        name_of = pd.Series(table.obs_names[rows], index=cell_ids[rows])
        traced = to_polygons(sdata.labels[region])
        traced = traced[traced.index.isin(name_of.index)]
        if len(traced) == 0:
            continue
        a = imaging.affine_xy(sdata.labels[region], system) @ half_pixel
        outlines = shapely.simplify(traced.geometry.to_numpy(), _OUTLINE_TOLERANCE_PX,
                                    preserve_topology=True)
        geoms.append(shapely.transform(outlines, lambda xy, a=a: xy @ a[:2, :2].T + a[:2, 2]))
        names.append(name_of.loc[traced.index].to_numpy())
        fovs += 1
    if not geoms:
        return sdata

    geoms, names = np.concatenate(geoms), np.concatenate(names)
    sdata.shapes[CELL_OUTLINES] = ShapesModel.parse(
        gpd.GeoDataFrame(geometry=geoms, index=pd.Index(names)),
        transformations={system: Identity()})

    # Printed into the read log, so a run on a new export shows whether the outlines sit
    # on their cells without opening the viewer.
    cells = pd.DataFrame(transform.world_xy(sdata, table), index=table.obs_names)
    centroids = shapely.get_coordinates(shapely.centroid(geoms))
    offset = np.hypot(*(centroids - cells.loc[names].to_numpy()).T)
    print(f"traced {len(names)} CosMx cell outlines from {fovs} FOVs into '{CELL_OUTLINES}'; "
          f"median outline-centroid distance from its cell's position {np.median(offset):.2f} px")
    return sdata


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
