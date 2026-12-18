"""Which coordinates the canvas draws, and the editable points->global transform.

The cells drawn on the canvas are the active table's ``obsm[world_key(...)]`` —
``'spatial'`` for almost every dataset — which live in the coordinate space of the
table's annotated region element (``uns['spatialdata_attrs']['region']`` — a
shapes/labels/points element). This module reads and sets that element's
transformation to the ``global`` coordinate system as a 2D affine, so a user can
nudge the points into alignment with the image and have the change persist inside
the SpatialData object.

A table may annotate SEVERAL region elements, and then neither half of that holds:
its ``obsm['spatial']`` is region-*local* (CosMx writes per-FOV pixel coordinates,
one origin per FOV), and no single affine maps every row to world space because
each region carries its own. ``world_space`` handles that case; see its docstring.

The affine is exchanged with the frontend as 6 floats [a, b, c, d, e, f] meaning
``x' = a*x + b*y + c`` and ``y' = d*x + e*y + f``.
"""
from __future__ import annotations

import numpy as np

IDENTITY6: list[float] = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0]


def region_names(table) -> list[str]:
    """Every region element the table annotates. Usually one; CosMx annotates one
    labels element per FOV, steinbock one per sample."""
    region = (getattr(table, "uns", {}).get("spatialdata_attrs") or {}).get("region")
    if region is None:
        return []
    names = list(region) if isinstance(region, (list, tuple)) else [region]
    return [str(n) for n in names]


def prune_table_regions(sdata) -> None:
    """Stop each table annotating the region elements none of its rows belong to any
    more, and drop those regions' unused categories from its `region_key` column.

    A cell filter (`sc.pp.filter_cells`) can remove every row of one region — a CosMx
    FOV whose cells all have zero counts — and spatialdata refuses to write a table
    whose declared regions differ from the values in its `region_key` column. Only the
    table's annotation changes: the emptied region's labels/images stay in `sdata`."""
    import pandas as pd

    for name, table in sdata.tables.items():
        region_key = (table.uns.get("spatialdata_attrs") or {}).get("region_key")
        if region_key not in table.obs:
            continue
        declared = region_names(table)
        present = set(table.obs[region_key].astype(str))
        kept = [r for r in declared if r in present]
        if len(kept) == len(declared):
            continue
        column = table.obs[region_key]
        if isinstance(column.dtype, pd.CategoricalDtype):
            table.obs[region_key] = column.cat.remove_unused_categories()
        sdata.set_table_annotates_spatialelement(name, region=kept[0] if len(kept) == 1 else kept)


def region_name(table) -> str | None:
    """The table's single region element, or None when it names none — or several.

    None for several is the point: the region element supplies the points->world
    affine, and a table spanning regions with different transforms has no single one.
    Taking `region[0]` (what this used to do) applied one FOV's transform to every
    cell in the section."""
    names = region_names(table)
    return names[0] if len(names) == 1 else None


def _element_named(sdata, name: str):
    """A shapes/labels/points element by name, or None."""
    for group in ("shapes", "labels", "points"):
        coll = getattr(sdata, group, {})
        if name in coll:
            return coll[name]
    return None


def _region_element(sdata, table):
    region = region_name(table)
    return _element_named(sdata, region) if region else None


def get_affine6(sdata, table) -> list[float]:
    from spatialdata.transformations import get_transformation

    elem = _region_element(sdata, table)
    if elem is None:
        return list(IDENTITY6)
    try:
        m = np.asarray(get_transformation(elem, "global").to_affine_matrix(("x", "y"), ("x", "y")))
    except (KeyError, ValueError):
        # No `global` mapping for this element, or one spatialdata cannot express as a
        # 2-D affine (e.g. a sequence including a non-affine step). Identity is the right
        # answer for both — the overlay is drawn unaligned rather than not at all — but the
        # catch stays narrow so a genuine failure in here surfaces instead of silently
        # rendering a misaligned overlay that looks like a data problem.
        return list(IDENTITY6)
    return affine6(m)


def _multiregion_regions(sdata, table) -> dict | None:
    """`{region element name: element}` for a table that annotates several of them, or
    None when it annotates one (the ordinary case, handled by `get_affine6`) or when the
    pieces needed to place its rows are missing."""
    names = region_names(table)
    if len(names) < 2 or "spatial" not in getattr(table, "obsm", {}):
        return None
    region_key = (getattr(table, "uns", {}).get("spatialdata_attrs") or {}).get("region_key")
    if not region_key or region_key not in getattr(table, "obs", {}):
        return None
    elements = {n: _element_named(sdata, n) for n in names}
    return None if any(el is None for el in elements.values()) else elements


def _multiregion_system(sdata, table) -> str | None:
    """The coordinate system every one of a multi-region table's region elements maps
    into — the only space its rows can share. None when they share none, which is not a
    defect: steinbock's samples are separate acquisitions, each in its own system, with
    no defined spatial relationship to lay them out by."""
    from spatialdata.transformations import get_transformation
    from .. import imaging

    elements = _multiregion_regions(sdata, table)
    if elements is None:
        return None
    shared = set.intersection(
        *(set(get_transformation(el, get_all=True)) for el in elements.values()))
    # `system_order` puts the most-populated system first, which is the one holding the
    # whole section rather than a per-kind subset (CosMx declares 'global' over images
    # and labels both, plus 'global_only_image'/'global_only_labels' over one each).
    return next((cs for cs in imaging.system_order(sdata) if cs in shared), None)


def _multiregion_world_xy(sdata, table, system: str) -> np.ndarray | None:
    """Exact world coordinates, in `system`, for a table whose rows span several region
    elements: each row's own region transform, applied to that row's own region-local
    `obsm['spatial']`.

    Raises ValueError when a row's `region_key` value names none of the declared
    regions. Nothing places such a row — its local coordinates belong to an origin the
    object does not describe — and the alternative is worse than the error: the returned
    array is compared against every `obsm` key to find the one holding the stitched
    coordinates, so leaving those rows undefined (this used to hand back whatever
    `np.empty_like` picked up) makes every candidate key miss and `world_space` fall
    back to the region-*local* `obsm['spatial']`, stacking the whole section onto one
    FOV's origin with nothing said."""
    from .. import imaging

    elements = _multiregion_regions(sdata, table)
    if elements is None:
        return None
    region_key = table.uns["spatialdata_attrs"]["region_key"]
    xy = np.asarray(table.obsm["spatial"])[:, :2].astype(float)
    rows = np.asarray(table.obs[region_key].astype(str))
    out = np.empty_like(xy)
    placed = np.zeros(len(xy), dtype=bool)
    for name, elem in elements.items():
        a = imaging.affine_xy(elem, system)
        if a is None:
            return None
        mask = rows == name
        if mask.any():
            out[mask] = apply_affine6_xy(affine6(a), xy[mask])
            placed |= mask
    if not placed.all():
        stray = sorted(set(rows[~placed]))
        raise ValueError(
            f"table column '{region_key}' names {len(stray)} region element(s) the table "
            f"does not annotate ({', '.join(stray[:5])}), leaving "
            f"{int((~placed).sum())} of {len(rows)} rows with no transform into world space")
    return out


def world_space(sdata, table) -> tuple[str, str | None]:
    """`(obsm key holding the coordinates the canvas draws, the system they are in)`.

    `("spatial", None)` for every single-region table, which is nearly all of them: the
    key is `obsm['spatial']` and which system it is in is for `imaging` to infer by
    overlay. A multi-region table's `obsm['spatial']` is region-*local* instead, and
    plotting it stacks every region on one origin (a CosMx section collapses into one
    FOV's footprint). The reader that produced such a table generally also carries the
    stitched coordinates in another `obsm` key — CosMx writes `obsm['global']` — so
    rather than guess by name, derive the true per-row world coordinates and return
    whichever key reproduces them, together with the system they live in. The system
    lets `imaging` place a per-region image outright: a CosMx FOV image covers a few
    percent of the section, so every overlay candidate scores near zero and the best of
    them is noise.

    The match tolerance is loose on purpose. CosMx's per-region transform is
    least-squares fitted from the local/global column pair, so it reproduces the
    stitched coordinates only up to the fit residual; the comparison only has to tell a
    matching key from one that differs by whole FOV offsets, so it is scaled to the
    coordinate span.

    Falls back to `("spatial", None)` when nothing matches — the behavior that was there
    before, wrong for such a table but no worse, and the alternative would be inventing
    an `obsm` key the object never had. That fallback covers "no key reproduces the world
    coordinates"; a table whose rows cannot be placed at all raises out of
    `_multiregion_world_xy` instead of falling through to it."""
    system = _multiregion_system(sdata, table)
    world = _multiregion_world_xy(sdata, table, system) if system is not None else None
    if world is None:
        return "spatial", None
    span = float(np.ptp(world, axis=0).max()) or 1.0
    for key in getattr(table, "obsm", {}):
        if key == "spatial":
            continue
        arr = np.asarray(table.obsm[key])
        # An obsm entry may be a data frame of text (an Element export's per-cell guide
        # assignment), which can't hold coordinates and won't convert to float.
        if (not np.issubdtype(arr.dtype, np.number) or arr.ndim != 2
                or arr.shape[0] != world.shape[0] or arr.shape[1] < 2):
            continue
        if np.abs(arr[:, :2].astype(float) - world).max() <= 1e-3 * span:
            return key, system
    return "spatial", None


def _intrinsic_box(elem) -> list[float] | None:
    """A region element's extent in its own intrinsic space, [x0, y0, x1, y1]: the
    level-0 pixel grid of a labels element, the geometry bounds of a shapes element.
    None for points, whose extent would mean computing every point."""
    import geopandas as gpd
    from .. import imaging

    if isinstance(elem, gpd.GeoDataFrame):
        x0, y0, x1, y1 = elem.total_bounds
        return [float(x0), float(y0), float(x1), float(y1)]
    if hasattr(elem, "dims") or hasattr(elem, "children"):
        arr = imaging.level_array(elem, 0)
        return [0.0, 0.0, float(arr.shape[-1]), float(arr.shape[-2])]
    return None


def _inside(xy: np.ndarray, box) -> np.ndarray:
    x0, y0, x1, y1 = box
    return (xy[:, 0] >= x0) & (xy[:, 0] <= x1) & (xy[:, 1] >= y0) & (xy[:, 1] <= y1)


def stitch_world_coordinates(sdata, table) -> str | None:
    """Give a multi-region table whose `obsm['spatial']` is region-local the stitched
    world coordinates it lacks, as `obsm['spatial_<system>']`; returns that key, or None
    when nothing was added.

    `world_space` can only find stitched coordinates a reader already wrote (CosMx's
    `obsm['global']`); a store that carries just the region-local ones falls back to
    drawing every region on one origin. This writes them, so `world_space` then finds
    them like any other key.

    Whether `obsm['spatial']` is region-local is decided from the data rather than
    assumed, because some writers put world coordinates there: the rows must lie inside
    their own region element's intrinsic extent, and fewer of them inside that extent
    mapped into the shared system. A region placed at the origin fits both readings, so
    it is the other regions that tell them apart; when every region fits both equally
    the two readings agree and nothing needs stitching. Otherwise the coordinates are
    left as they are."""
    from .. import imaging

    if world_space(sdata, table)[1] is not None:
        return None
    elements = _multiregion_regions(sdata, table)
    system = _multiregion_system(sdata, table) if elements is not None else None
    if system is None:
        return None
    key = f"spatial_{system}"
    if key in table.obsm:
        return None
    region_key = table.uns["spatialdata_attrs"]["region_key"]
    xy = np.asarray(table.obsm["spatial"])[:, :2].astype(float)
    rows = np.asarray(table.obs[region_key].astype(str))
    local_fit = world_fit = 0
    for name, elem in elements.items():
        box = _intrinsic_box(elem)
        a = imaging.affine_xy(elem, system)
        if box is None or a is None:
            return None
        mask = rows == name
        local_fit += int(_inside(xy[mask], box).sum())
        world_fit += int(_inside(xy[mask], imaging.bbox_aabb(a, box)).sum())
    if len(xy) == 0 or local_fit < 0.99 * len(xy) or world_fit >= local_fit:
        return None
    table.obsm[key] = _multiregion_world_xy(sdata, table, system)
    return key


def world_key(sdata, table) -> str:
    """The `obsm` key holding the coordinates the canvas draws (see `world_space`)."""
    return world_space(sdata, table)[0]


def coordinates_key(sdata, table, requested: str = "spatial") -> str:
    """The `obsm` key a spatial computation reads when it asks for `requested`.

    A request for `'spatial'` means "the cells' positions", and on a multi-region table
    that key is region-*local*: every CosMx FOV sits on one origin, so a kNN window or
    radius graph built over it pairs cells from different FOVs as neighbors. Such a
    request gets the `world_key` the canvas draws instead, so a computation sees the
    cells where the viewer shows them and its windows cross FOV edges as the tissue
    does. Any other key, and every single-region table, comes back as asked."""
    return world_key(sdata, table) if requested == "spatial" else requested


def separate_regions_key(table, coords: str) -> str | None:
    """The obs column naming each row's region when `coords`, as `coordinates_key`
    resolved it, holds region-*local* positions; None when the rows share one space.

    That is a multi-region table with no stitched coordinates to move to: steinbock's
    samples are separate acquisitions, each in its own coordinate system with no defined
    relationship to the others, so `coordinates_key` keeps `obsm['spatial']` and every
    sample sits on the same origin. A spatial window or nearest-neighbor search over it
    pairs cells from different samples, so it has to run within each region, as it
    would within each slide."""
    if coords != "spatial" or len(region_names(table)) < 2:
        return None
    region_key = (table.uns.get("spatialdata_attrs") or {}).get("region_key")
    return region_key if region_key in table.obs.columns else None


def world_xy(sdata, table) -> np.ndarray:
    """The table's cells in world space, exactly as the canvas draws them: the
    `world_key` coordinates after the points->world affine. The one place that
    resolves both halves, so the image reconciliation, lasso membership and the
    figure renderer cannot disagree about where a cell is."""
    xy = np.asarray(table.obsm[world_key(sdata, table)])[:, :2].astype(float)
    return apply_affine6_xy(get_affine6(sdata, table), xy)


def matrix3x3(affine6: list[float]) -> np.ndarray:
    a, b, c, d, e, f = affine6
    return np.array([[a, b, c], [d, e, f], [0.0, 0.0, 1.0]], dtype=float)


# The same six numbers travel in two element orders: the row-major [a, b, c, d, e, f]
# this module exchanges with the frontend (and imaging/persistence bake into manifests),
# and shapely.affinity.affine_transform's [a, b, d, e, xoff, yoff] with the translation
# last. Flatten through these two helpers rather than hand-indexing a matrix — a
# transposed index silently misplaces geometry instead of erroring.
def affine6(m) -> list[float]:
    """Row-major 6-float affine [a, b, c, d, e, f] from a 3x3 (or 2x3) matrix."""
    return [float(m[0, 0]), float(m[0, 1]), float(m[0, 2]),
            float(m[1, 0]), float(m[1, 1]), float(m[1, 2])]


def shapely_affine(m) -> list[float]:
    """Shapely-ordered 6-float affine [a, b, d, e, xoff, yoff] from a 3x3 (or 2x3)
    matrix, for shapely.affinity.affine_transform."""
    return [float(m[0, 0]), float(m[0, 1]), float(m[1, 0]), float(m[1, 1]),
            float(m[0, 2]), float(m[1, 2])]


def apply_affine6_xy(affine6: list[float], xy: np.ndarray) -> np.ndarray:
    """Apply the 6-float affine to an (N, 2) array of xy points, returning a new
    (N, 2) array: ``x' = a*x + b*y + c``, ``y' = d*x + e*y + f``."""
    a, b, c, d, e, f = affine6
    return np.column_stack([a * xy[:, 0] + b * xy[:, 1] + c,
                            d * xy[:, 0] + e * xy[:, 1] + f])


def is_identity(affine6: list[float]) -> bool:
    return np.allclose(matrix3x3(affine6), np.eye(3))


def set_affine6(sdata, table, affine6: list[float]) -> str:
    from spatialdata.transformations import Affine, set_transformation

    elem = _region_element(sdata, table)
    if elem is None:
        raise ValueError("active table has no annotated region element to transform")
    affine = Affine(matrix3x3(affine6), input_axes=("x", "y"), output_axes=("x", "y"))
    set_transformation(elem, affine, "global")
    return region_name(table) or ""
