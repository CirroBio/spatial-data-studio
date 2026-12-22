"""Snapshots: high-quality figure exports of a display, rendered server-side with
matplotlib.

A snapshot is a *figure* — a vector PDF and/or raster PNG of the current view — not a
re-openable session. Saving one bakes the framing (viewport window + output size/DPI)
and reproduces the display exactly as styled on the live canvas:

- the microscopy image (when shown) is rasterized into an image layer, composited the
  same way the live Viv canvas composites channels (per-channel color + contrast window);
- cell points are drawn as **vector** markers (circle/square/hexagon), colored by the same
  deterministic palette/colormap the frontend uses (see colorUtils.ts) so the figure
  matches the canvas without the client shipping a per-cell color buffer;
- when the display is in render_mode 'points+shapes' and zoomed in far enough, the point
  markers are replaced by the same viewport-clipped cell-boundary polygons (filled or
  outline) the canvas overlays — drawn as vector paths, colored per cell to match;
- above a cell-count cap the point/polygon layer is rasterized, to keep the PDF small/fast;
- when the request asks for it (`include_minimap`), an overview inset — the whole section
  with a white box marking the rendered window — is drawn in the figure's top-left corner,
  matching the live canvas minimap.

Extensive provenance metadata (dataset, viewport, output settings, full display encoding,
and the analysis recipe that produced the data) is embedded in every output file (PDF
/Info + PNG tEXt) and written to a sidecar `<name>.figure.json` the gallery lists from.
Colors/styling come from the session's persisted display encoding; the render request
only carries framing + output settings.
"""
from __future__ import annotations

import datetime
import hashlib
import io
import json
import math
import os
from pathlib import Path

import numpy as np

from .config import config, within_data_dir
from . import imaging, recipes
from .sessions.appstate import encoding_default

# One snapshot is a set of sibling files sharing a base name `<slug>-<hash>`:
#   <base>.figure.json        sidecar metadata (the gallery lists these)
#   <base>.figure.pdf / .png  the deliverable(s) the user chose
#   <base>.figure.thumb.png   always written, backs the gallery grid
FIGURE_EXT = ".figure.json"
THUMB_SUFFIX = ".figure.thumb.png"
SNAPSHOT_SCHEMA_VERSION = "3.0"

# Length of the content-hash suffix in a snapshot's base name. Matches
# persistence/store.HASH_LEN, which does the same job for checkpoints.
_HASH_LEN = 12


def _content_hash(payload: bytes) -> str:
    """The content-hash suffix a snapshot's artifact names carry, so two renders of the
    same figure dedupe onto one base name and two different ones never collide. Named
    (rather than inlined at the one call site) so the governance gate's R13 can exercise
    the real hashing instead of grepping this module for `hashlib.sha256`."""
    return hashlib.sha256(payload).hexdigest()[:_HASH_LEN]

# Above this many cells in view, the point layer is rasterized instead of emitted as
# vector markers — a vector scatter of hundreds of thousands of markers makes a PDF that
# is huge and slow to open. Recorded in metadata when it trips.
POINT_VECTOR_CAP = 60000

# render_mode 'points+shapes' overlays cell-boundary polygons in place of the point
# markers once the view is zoomed in far enough (matching the live canvas). These
# mirror the frontend so a snapshot shows shapes exactly when the canvas would:
#   POLYGON_LIMIT   — usePolygonBbox.POLYGON_LIMIT: over this many cells in view the
#                     shapes overlay is suppressed and points are shown instead.
#   SHAPES_MIN_CELL_PX — useCanvasViewState.SHAPES_MIN_CELL_PX: a cell must reach this
#                     on-screen diameter (px) before its outline is drawn.
POLYGON_LIMIT = 20000
SHAPES_MIN_CELL_PX = 6

THUMB_MAX_PX = 320

# Longest windowed edge (px) the image composite will read: the pyramid-level pick in
# `_composite_window` drops to a coarser level until the read fits, so this bounds the
# decode regardless of how far out the snapshot is framed. Well above any output size the
# export offers, so it never costs visible resolution.
TARGET_READ_PX = 2048

# Minimap (overview inset, drawn when the request sets include_minimap): the whole
# section with a white rectangle marking the rendered window, mirroring the live
# canvas overlay. Its longest side is this fraction of the figure's matching side.
MINIMAP_FIG_FRACTION = 0.18
MINIMAP_MARGIN_FRACTION = 0.02
# Cells drawn in the scatter overview (no image, or the image hidden); beyond this
# the points are strided — the overview only needs the shape of the section.
MINIMAP_MAX_POINTS = 4000

# Cell-color palettes, kept byte-identical to packages/viewer/src/canvas/colorUtils.ts
# so a snapshot matches the live canvas exactly. CATEGORY_COLORS: 15 distinct
# (colorblind-friendly) colors, assigned to the *sorted* category list.
CATEGORY_COLORS: list[tuple[int, int, int]] = [
    (86, 180, 233), (230, 159, 0), (0, 158, 115), (240, 228, 66), (0, 114, 178),
    (213, 94, 0), (204, 121, 167), (153, 153, 153), (255, 127, 14), (44, 160, 44),
    (214, 39, 40), (148, 103, 189), (140, 86, 75), (227, 119, 194), (188, 189, 34),
]
MAX_CATEGORICAL_LEVELS = 100  # matches useSpotColors.MAX_CATEGORICAL_LEVELS
DIM_ALPHA = 30  # isolated-category dimming, matches useSpotColors

# Mirrors PLOT_BACKGROUNDS in packages/viewer/src/canvas/colorUtils.ts, which in turn
# tracks --color-bg per theme, so an exported figure matches the canvas it came from.
PLOT_BACKGROUNDS = {"dark": (7 / 255, 11 / 255, 36 / 255), "light": (250 / 255, 251 / 255, 252 / 255)}


def _dir() -> str:
    d = str(config.DATA_DIR)
    os.makedirs(d, exist_ok=True)
    return d


def _resolve(name: str) -> Path:
    """Resolve a client-supplied snapshot name under DATA_DIR, rejecting any that
    escapes it (a `../`/absolute name)."""
    path = (config.DATA_DIR / name).resolve()
    if not within_data_dir(path):
        raise ValueError(f"invalid snapshot name: {name}")
    return path


# ---- viridis LUT (256 entries), identical to colorUtils.ts VIRIDIS -----------
def _viridis_lut() -> np.ndarray:
    """The 256x3 uint8 viridis table the frontend samples. Built from matplotlib's
    viridis at the same 256 stops and `floor(t*255)` indexing the frontend uses, so a
    numeric coloring lands on the same RGB. Cached on the module."""
    global _VIRIDIS
    try:
        return _VIRIDIS
    except NameError:
        pass
    from matplotlib import colormaps
    cmap = colormaps["viridis"]
    _VIRIDIS = (np.asarray([cmap(i / 255.0)[:3] for i in range(256)]) * 255).round().astype(np.uint8)
    return _VIRIDIS


# The percentiles of a numeric field's non-zero values its colors span by default.
# Mirrors DEFAULT_COLOR_PERCENTILES in packages/viewer/src/canvas/colorUtils.ts.
DEFAULT_COLOR_PERCENTILES = (0.01, 0.99)


def default_color_limits(vals: np.ndarray) -> tuple[float, float] | None:
    """The range a numeric coloring spans when the display sets no `color_limits`: the
    1st to 99th percentile of the non-zero values, widened to take in zero when any cell
    is zero. Computed exactly as colorUtils.ts `defaultColorLimits` (float32 values,
    numpy's linear interpolation between ranks), so a figure keys its colors over the
    same range as the canvas. None when there are no finite values."""
    vals = np.asarray(vals, dtype=np.float32)
    finite = vals[np.isfinite(vals)]
    if finite.size == 0:
        return None
    has_zero = bool((finite == 0).any())
    nonzero = np.sort(finite[finite != 0])
    if nonzero.size == 0:
        return (0.0, 0.0)

    def quantile(q: float) -> float:
        at = q * (nonzero.size - 1)
        lo = math.floor(at)
        hi = min(lo + 1, nonzero.size - 1)
        return float(nonzero[lo]) + (float(nonzero[hi]) - float(nonzero[lo])) * (at - lo)

    low, high = quantile(DEFAULT_COLOR_PERCENTILES[0]), quantile(DEFAULT_COLOR_PERCENTILES[1])
    if has_zero:
        low, high = min(low, 0.0), max(high, 0.0)
    return (low, high)


def resolve_display(session, display_id: str | None):
    """The display to render: by id, else the spatial canvas, else the first.
    Public: also the resolver mcp/server.py's display-addressed tools use."""
    displays = session.app_state.get("displays", [])
    if display_id:
        for d in displays:
            if d.get("id") == display_id:
                return d
        return None
    for d in displays:
        if d.get("type") == "spatial_canvas":
            return d
    return displays[0] if displays else None


# ---- geometry: viewport window -> figure coordinates -------------------------
def point_coords(session, enc: dict, kind: str) -> np.ndarray:
    """Nx2 point coordinates in the canvas' coordinate space (spot/world space).
    For a spatial display this honors the editable points->global affine, matching
    the `/data/obsm:spatial` endpoint; for an embedding it reads the chosen obsm
    components directly."""
    from .transport import arrow
    from .sessions import transform
    table = session.active_table()
    if kind == "embedding":
        key = enc.get("obsm_key") or "X_umap"
        if key not in table.obsm:
            raise ValueError(f"table has no obsm['{key}'] for an embedding display")
        xi, yi = int(enc.get("x_component", 0)), int(enc.get("y_component", 1))
        arr = np.asarray(table.obsm[key])
        return np.column_stack([arr[:, xi], arr[:, yi]]).astype(np.float64)
    world = f"obsm:{transform.world_key(session.sdata, table)}"
    coords = enc.get("coords") or world
    batch = arrow.resolve_field(table, coords)
    xy = np.column_stack([np.asarray(batch.column("d0")), np.asarray(batch.column("d1"))]).astype(np.float64)
    if coords == world:
        affine6 = transform.get_affine6(session.sdata, table)
        if not transform.is_identity(affine6):
            xy = transform.apply_affine6_xy(affine6, xy)
    return xy


def _image_element(session, enc: dict) -> str | None:
    el = enc.get("image_layer")
    if el and el in getattr(session.sdata, "images", {}):
        return el
    return None


def view_frame(session, display: dict):
    """The space a display renders in, as (kind, element, p2w, w2p). `kind` is
    "embedding" or "spatial", and `element` the image a spatial display composites, if
    any. With an image the view is its level-0 pixel space (points carry a world->pixel
    transform) and `p2w`/`w2p` map it to world and back; without one the view is
    world/spot (or embedding) space itself and both are None. mcp/vision.py builds its
    pixel->world contract on the same frame, so the two cannot disagree about it."""
    kind = "embedding" if display.get("type") == "embedding_canvas" else "spatial"
    element = _image_element(session, display.get("encoding", {})) if kind == "spatial" else None
    if element is None:
        return kind, None, None, None
    p2w = imaging.pixel_to_world(session.sdata, element, session.active_table())
    return kind, element, p2w, np.linalg.inv(p2w)


def _shapes_element(session, enc: dict) -> str | None:
    """The polygonal shapes element the cell-boundary overlay would use: the
    encoding's `shapes_layer` if it still exists and is polygonal, else the first
    available polygonal shapes element, cells before nuclei (mirrors SpatialCanvas'
    `shapesElement`).

    The shape-annotation element is polygonal (every drawn arrow/box/label is stored as
    a Polygon) but is not segmentation, so it is excluded: otherwise a session with no
    real boundary element falls back onto it and the figure draws the user's own
    drawings as cell outlines. The exclusion also neutralises a `shapes_layer` that a
    session persisted while the pick was still offering it."""
    from .sessions import shape_annotations
    from .transport import geometry
    shapes = getattr(session.sdata, "shapes", {})
    polygonal = [name for name, gdf in shapes.items()
                 if name != shape_annotations.ELEMENT and geometry.is_polygonal(gdf)]
    chosen = enc.get("shapes_layer")
    if chosen and chosen in polygonal:
        return chosen
    return min(polygonal, key=geometry.draws_nuclei, default=None)


def viewport_window(target, zoom, width_px, height_px):
    """Axis-aligned window [x0,y0,x1,y1] in the view's coordinate space. deck's
    OrthographicView puts 2**zoom pixels per unit, so `n` output px span n/2**zoom
    units, centered on target."""
    tx, ty = float(target[0]), float(target[1])
    scale = 2.0 ** float(zoom)
    hw = (width_px / 2.0) / scale
    hh = (height_px / 2.0) / scale
    return [tx - hw, ty - hh, tx + hw, ty + hh]


# ---- cell colors, reproduced from the display encoding -----------------------
def _cell_rgba(session, enc: dict, n: int) -> np.ndarray:
    """Nx4 float RGBA in [0,1] for the cells, reproducing useSpotColors + colorUtils
    from the color-by field and the encoding (opacity, isolated categories)."""
    from .transport import arrow
    opacity = float(encoding_default(enc, "opacity"))
    color_by = enc.get("color_by")
    rgba = np.empty((n, 4), dtype=np.float64)
    rgba[:, 3] = opacity
    if not color_by:
        rgba[:, :3] = 0.5  # neutral grey when nothing drives the color
        return rgba

    batch = arrow.resolve_field(session.active_table(), color_by)
    meta = batch.schema.metadata or {}
    if meta.get(b"kind") == b"categorical":
        categories = json.loads(meta[b"categories"].decode())
        codes = np.asarray(batch.column("code"))
        if len(categories) > MAX_CATEGORICAL_LEVELS:
            rgba[:, :3] = 0.5
            return rgba
        order = {cat: i for i, cat in enumerate(sorted(categories))}
        palette = np.array([CATEGORY_COLORS[order[c] % len(CATEGORY_COLORS)] for c in categories],
                           dtype=np.float64) / 255.0
        # Per-category color overrides from the display settings win over the default
        # palette, matching useSpotColors on the live canvas.
        overrides = (enc.get("category_colors") or {}).get(color_by) or {}
        for i, c in enumerate(categories):
            rgb = imaging.hex_to_rgb(overrides[c]) if c in overrides else None
            if rgb is not None:
                palette[i] = np.array(rgb, dtype=np.float64) / 255.0
        missing = codes < 0  # pandas' code for cells with no category value
        safe = np.clip(codes, 0, len(categories) - 1)
        rgba[:, :3] = palette[safe]
        rgba[missing, :3] = 0.5  # unlabeled cells render neutral grey, matching the live canvas
        # `isolated_category` is the single group of a store saved before 1.14
        # (isolatedCategoriesOf in the viewer).
        isolated = enc.get("isolated_categories")
        if isolated is None and enc.get("isolated_category") is not None:
            isolated = [enc["isolated_category"]]
        if isolated:
            dim = ~np.isin(np.asarray(categories, dtype=object)[safe], isolated)
            dim |= missing  # an unlabeled cell is never an isolated category
            rgba[dim, 3] = DIM_ALPHA / 255.0
    else:
        # Rounded to float32 first, as the canvas holds every value it colors.
        vals = np.asarray(batch.column("value"), dtype=np.float32).astype(np.float64)
        lut = _viridis_lut()
        limits = (enc.get("color_limits") or {}).get(color_by) or default_color_limits(vals)
        if limits is None:
            rgba[:, :3] = 0.5
        else:
            vmin, vmax = float(limits[0]), float(limits[1])
            rng = vmax - vmin
            t = np.where(np.isfinite(vals), 0.5 if rng == 0 else np.clip((vals - vmin) / (rng or 1), 0, 1), 0.0)
            idx = np.clip(np.floor(t * 255).astype(int), 0, 255)
            rgba[:, :3] = lut[idx] / 255.0
            rgba[~np.isfinite(vals), 3] = 0.0
    return rgba


# ---- image compositing for a window ------------------------------------------
def _composite_window(session, element: str, enc: dict, px_bbox) -> tuple[np.ndarray, list[float]] | None:
    """Composite the microscopy image over the pixel-space window `px_bbox`
    ([x0,y0,x1,y1] in level-0 pixels) into an RGB uint8 HWC array, reading only the
    windowed region of a zoom-appropriate pyramid level. Returns (rgb, extent) where
    extent is [x0,x1,y0,y1] in level-0 pixels, or None if the window misses the image."""
    sdata = session.sdata
    el = sdata.images[element]
    w0, h0 = imaging.image_dims(sdata, element)
    x0 = max(0, int(np.floor(px_bbox[0]))); y0 = max(0, int(np.floor(px_bbox[1])))
    x1 = min(w0, int(np.ceil(px_bbox[2]))); y1 = min(h0, int(np.ceil(px_bbox[3])))
    if x1 <= x0 or y1 <= y0:
        return None

    # Pick a pyramid level whose windowed resolution is near the output size: the
    # finest level that still keeps the read modest. levels are a 2x pyramid.
    # (TARGET_READ_PX caps the composited read; it supersamples typical output sizes.)
    levels = imaging.scale_names(el) if imaging.is_multiscale(el) else ["scale0"]
    win_px = max(x1 - x0, y1 - y0)
    # The FINEST level whose windowed read is within the cap, falling back to the coarsest
    # when even that is over it — stated as one expression because the previous loop
    # assigned `level` both before its break and as its last statement, leaving which of
    # the two it meant readable only by simulating it.
    level = next((lv for lv in range(len(levels)) if win_px / (2 ** lv) <= TARGET_READ_PX),
                 len(levels) - 1)
    arr = imaging.level_array(el, level)
    factor = 2 ** level
    lx0, ly0, lx1, ly1 = x0 // factor, y0 // factor, -(-x1 // factor), -(-y1 // factor)
    # Slice with an ellipsis so a genuinely 2-D (single-channel) element works: indexing
    # `[:, ...]` assumed 3-D and raised before the ndim == 2 promotion below could run.
    window = arr[..., ly0:ly1, lx0:lx1]
    data = np.asarray(window.data if hasattr(window, "data") else window)
    if data.ndim == 2:
        data = data[None]

    names = imaging.channel_names(el)
    is_rgb = imaging.is_rgb(sdata, element)
    if is_rgb:
        rgb = np.moveaxis(data[:3], 0, -1).astype(np.uint8)
    else:
        rgb = _tint_channels(data, names, enc, sdata, element)
    extent = [lx0 * factor, lx1 * factor, ly0 * factor, ly1 * factor]
    return rgb, extent


def _tint_channels(data_cyx, names, enc, sdata, element) -> np.ndarray:
    """Additive per-channel tint honoring the encoding's channel state (visible, color,
    contrast window [min,max]), matching the live Viv compositor. Falls back to the
    default channel palette + percentile norm when the encoding doesn't override."""
    nch, h, w = data_cyx.shape
    channels = enc.get("channels") or {}
    default_norm = imaging.channel_norm(sdata, element)
    out = np.zeros((h, w, 3), dtype=np.float32)
    any_visible = False
    for c in range(nch):
        name = names[c] if c < len(names) else str(c)
        cs = channels.get(name) or channels.get(str(c)) or {}
        # No channel state at all: show the first channels by default (the canvas caps
        # at 6 visible); with explicit state, honor `visible`.
        visible = cs.get("visible", c < 6) if channels else c < 6
        if not visible:
            continue
        any_visible = True
        color = imaging.hex_to_rgb(cs["color"]) if cs.get("color") else \
            imaging.DEFAULT_CHANNEL_COLORS[c % len(imaging.DEFAULT_CHANNEL_COLORS)]
        limits = cs.get("contrast_limits")
        lo, hi = (float(limits[0]), float(limits[1])) if limits else (0.0, float(default_norm[c]))
        frac = (data_cyx[c].astype(np.float32) - lo) / max(hi - lo, 1e-6)
        out += np.clip(frac, 0, 1)[:, :, None] * np.array(color, dtype=np.float32)
    if not any_visible:
        return np.zeros((h, w, 3), dtype=np.uint8)
    return np.clip(out, 0, 255).astype(np.uint8)


# ---- cell-boundary polygons (render_mode 'points+shapes') --------------------
def _geom_to_path(geom):
    """A matplotlib compound Path for a shapely Polygon/MultiPolygon: exterior +
    interior rings as sub-paths, so holes render (the same geometry the GeoArrow
    polygon layer tessellates on the canvas). None if the geometry has no rings."""
    from matplotlib.path import Path as MplPath
    from shapely.geometry import MultiPolygon
    polys = list(geom.geoms) if isinstance(geom, MultiPolygon) else [geom]
    verts, codes = [], []
    for poly in polys:
        for ring in [poly.exterior, *poly.interiors]:
            coords = np.asarray(ring.coords)
            if len(coords) == 0:
                continue
            verts.append(coords)
            c = np.full(len(coords), MplPath.LINETO, dtype=np.uint8)
            c[0] = MplPath.MOVETO
            c[-1] = MplPath.CLOSEPOLY
            codes.append(c)
    if not verts:
        return None
    return MplPath(np.concatenate(verts), np.concatenate(codes))


def _draw_shapes(ax, session, enc, element, view_bbox, p2w, w2p, n_cells, dpi) -> int:
    """Draw cell-boundary polygons over `view_bbox` (in the view's coordinate space:
    level-0 pixels when an image is shown, else world). Returns the number of
    polygons drawn — 0 when the viewport holds none or more than `POLYGON_LIMIT`
    cells, in which case the caller falls back to the point scatter (matching the
    live canvas, where the outlines drop out and the points show)."""
    from matplotlib.collections import PathCollection
    from shapely.affinity import affine_transform
    from .sessions import transform
    from .transport import geometry

    # The query bbox is world space; convert from pixel space when an image is shown.
    if p2w is not None:
        world_bbox = tuple(imaging.bbox_aabb(p2w, view_bbox))
    else:
        world_bbox = (view_bbox[0], view_bbox[1], view_bbox[2], view_bbox[3])

    geoms, cell_index = geometry.clipped_polygons(
        session.sdata, session.active_table(), element, world_bbox, limit=POLYGON_LIMIT)
    if len(geoms) == 0:
        return 0

    # World -> view (pixel) space, the same transform the points carry.
    if w2p is not None:
        aff = transform.shapely_affine(w2p)
        geoms = [affine_transform(g, aff) for g in geoms]

    rgba = _cell_rgba(session, enc, n_cells)
    outline = enc.get("boundary_style", "filled") == "outline"
    line_pts = float(enc.get("boundary_line_width", 1)) * 72.0 / dpi  # px -> points at this dpi
    transparent = (0.0, 0.0, 0.0, 0.0)

    paths, facecolors, edgecolors = [], [], []
    for g, ci in zip(geoms, cell_index):
        path = _geom_to_path(g)
        if path is None:
            continue
        color = tuple(rgba[ci]) if 0 <= ci < n_cells else transparent
        paths.append(path)
        facecolors.append(transparent if outline else color)
        edgecolors.append(color if outline else transparent)
    if not paths:
        return 0

    coll = PathCollection(paths, facecolors=facecolors, edgecolors=edgecolors,
                          linewidths=line_pts if outline else 0, antialiased=True,
                          rasterized=len(paths) > POINT_VECTOR_CAP, zorder=1)
    ax.add_collection(coll)
    return len(paths)


# ---- minimap (overview inset) ------------------------------------------------
def _draw_minimap(fig, session, enc, element, pts, bbox, facecolor, dpi) -> bool:
    """Draw the overview inset in the figure's top-left corner: the whole section —
    the composited image when one is shown, else the (strided) cell scatter — with a
    white rectangle marking the window this figure renders. Same context the live
    canvas minimap gives. Coordinates are the figure's view space (level-0 pixels with
    an image, else world). Returns False when there is nothing to draw."""
    from matplotlib.patches import Rectangle

    if element is not None:
        w0, h0 = imaging.image_dims(session.sdata, element)
        extent = [0.0, 0.0, float(w0), float(h0)]
    elif len(pts):
        extent = [float(pts[:, 0].min()), float(pts[:, 1].min()),
                  float(pts[:, 0].max()), float(pts[:, 1].max())]
    else:
        return False
    ew = max(extent[2] - extent[0], 1e-9)
    eh = max(extent[3] - extent[1], 1e-9)

    # Fit the content aspect inside a box whose longest side is MINIMAP_FIG_FRACTION of
    # the figure's matching side, inset by an equal pixel margin from the top-left.
    fig_w, fig_h = (float(s) * dpi for s in fig.get_size_inches())
    scale = min(MINIMAP_FIG_FRACTION * fig_w / ew, MINIMAP_FIG_FRACTION * fig_h / eh)
    box_w, box_h = ew * scale, eh * scale
    margin = MINIMAP_MARGIN_FRACTION * min(fig_w, fig_h)
    ax = fig.add_axes([margin / fig_w, 1.0 - (margin + box_h) / fig_h,
                       box_w / fig_w, box_h / fig_h], zorder=5)
    ax.set_facecolor(facecolor)
    ax.set_xticks([])
    ax.set_yticks([])
    for spine in ax.spines.values():
        spine.set_color("white")
        spine.set_linewidth(0.6)

    if element is not None:
        comp = _composite_window(session, element, enc, extent)
        if comp is not None:
            rgb, img_extent = comp
            ax.imshow(rgb, extent=img_extent, origin="lower", interpolation="nearest", zorder=0)
    elif len(pts):
        stride = max(1, -(-len(pts) // MINIMAP_MAX_POINTS))
        sample = pts[::stride]
        ax.scatter(sample[:, 0], sample[:, 1], s=0.5,
                   c=_cell_rgba(session, enc, len(pts))[::stride], linewidths=0, zorder=1)

    ax.add_patch(Rectangle((bbox[0], bbox[1]), bbox[2] - bbox[0], bbox[3] - bbox[1],
                           fill=False, edgecolor="white", linewidth=0.8, zorder=3))
    ax.set_xlim(extent[2], extent[0]) if enc.get("invert_x") else ax.set_xlim(extent[0], extent[2])
    ax.set_ylim(extent[3], extent[1]) if enc.get("invert_y") else ax.set_ylim(extent[1], extent[3])
    return True


# ---- the render core ---------------------------------------------------------
def render_figure(session, spec: dict):
    """Render into an in-memory matplotlib Figure. Returns (fig, render_meta).

    Deliberately never pyplot: pyplot's Gcf figure registry is process-global and
    unlocked (registry/base.py's _PLOT_LOCK exists for that hazard on the plot path),
    and this runs on concurrent FastAPI executor threads — the export modal re-renders
    a preview per setting change. A directly constructed Figure touches no global
    state, so renders are thread-safe with no lock and need no plt.close(); savefig
    swaps in the right canvas class per format (pdf/png) on its own."""
    from matplotlib.backends.backend_agg import FigureCanvasAgg
    from matplotlib.figure import Figure

    display = resolve_display(session, spec.get("display_id"))
    if display is None:
        raise ValueError("no display to snapshot")
    enc = display.get("encoding", {})

    width_px = int(spec["width_px"]); height_px = int(spec["height_px"])
    dpi = int(spec.get("dpi", 150))
    vp = spec.get("viewport") or display.get("viewport") or {}
    target = vp.get("target", [0, 0]); zoom = float(vp.get("zoom", 0))

    # A table subset can select nothing, and every downstream step assumes at least one
    # cell: the image's pixel->world reconciliation in `view_frame` and the spacing
    # reduction below take the min/max of an empty axis, and `_cell_rgba` would build its
    # `dim` mask from an empty list comprehension, which numpy types float64 and then
    # refuses as an index. The `len(pts)` guard further down is too late for all three.
    # ValueError so `routers/snapshots._snapshot_errors` answers 400 — an empty selection
    # is a bad request, not a server fault.
    if not session.active_table().n_obs:
        raise ValueError("nothing to render: this table has no cells "
                         "(a filter or subset selected none)")
    kind, element, p2w, w2p = view_frame(session, display)
    xy = point_coords(session, enc, kind)

    affine_scale = 1.0
    if element is not None:
        pts = (w2p[:2, :2] @ xy.T).T + w2p[:2, 2]
        affine_scale = float(np.sqrt(abs(np.linalg.det(p2w[:2, :2]))))
    else:
        pts = xy

    bbox = viewport_window(target, zoom, width_px, height_px)

    # mean inter-point spacing (full dataset bounds) -> world radius, matching
    # buildSpotLayer.estimateMeanSpacing + pointWorldRadius.
    area = max(1.0, (xy[:, 0].max() - xy[:, 0].min()) * (xy[:, 1].max() - xy[:, 1].min()))
    spacing = np.sqrt(area / max(1, len(xy)))
    world_radius = (float(encoding_default(enc, "point_size")) / 8.0) * spacing
    radius_data = world_radius / affine_scale  # data-unit radius in the view's space

    background = encoding_default(enc, "background")
    facecolor = PLOT_BACKGROUNDS.get(background, PLOT_BACKGROUNDS["dark"])

    fig = Figure(figsize=(width_px / dpi, height_px / dpi), dpi=dpi)
    FigureCanvasAgg(fig)  # a bare Figure has no canvas; savefig needs one attached
    fig.patch.set_facecolor(facecolor)
    ax = fig.add_axes([0, 0, 1, 1])
    ax.set_facecolor(facecolor)
    ax.set_axis_off()

    rasterized_points = False
    show_image = enc.get("show_image", element is not None) and element is not None
    if show_image:
        comp = _composite_window(session, element, enc, bbox)
        if comp is not None:
            rgb, extent = comp
            ax.imshow(rgb, extent=extent, origin="lower", interpolation="nearest", zorder=0)

    show_points = enc.get("show_points", True)
    cells_in_view = 0
    shapes_drawn = 0
    if show_points and len(pts):
        # render_mode 'points+shapes' replaces the point markers with cell-boundary
        # polygons once a cell is big enough on screen (SHAPES_MIN_CELL_PX) and the
        # viewport fits under POLYGON_LIMIT — the same gate the live canvas applies.
        # The scatter is the fallback for the zoomed-out / over-budget regimes.
        render_mode = enc.get("render_mode")
        shapes_mode = render_mode in ("points+shapes", "shapes")
        shapes_element = _shapes_element(session, enc) if (shapes_mode and kind == "spatial") else None
        mean_spacing_screen = spacing / affine_scale  # world spacing scaled to view space
        zoomed_in_for_shapes = mean_spacing_screen > 0 and \
            zoom >= math.log2(SHAPES_MIN_CELL_PX / max(mean_spacing_screen, 1e-9))
        if shapes_element is not None and zoomed_in_for_shapes:
            shapes_drawn = _draw_shapes(ax, session, enc, shapes_element, bbox, p2w, w2p, len(pts), dpi)

        if not shapes_drawn:
            # cull to a slightly padded window so off-view markers don't bloat the file
            pad = radius_data
            m = ((pts[:, 0] >= bbox[0] - pad) & (pts[:, 0] <= bbox[2] + pad)
                 & (pts[:, 1] >= bbox[1] - pad) & (pts[:, 1] <= bbox[3] + pad))
            vx, vy = pts[m, 0], pts[m, 1]
            rgba = _cell_rgba(session, enc, len(pts))[m]
            rasterized_points = len(vx) > POINT_VECTOR_CAP
            marker = {"circle": "o", "square": "s", "hexagon": "h"}.get(enc.get("point_marker", "circle"), "o")
            # radius (data units) -> points at this figure size (equal aspect, window aspect
            # == figure aspect): pts-per-data-unit = 72 * 2**zoom / dpi.
            radius_pts = radius_data * 72.0 * (2.0 ** zoom) / dpi
            s = max((2.0 * radius_pts) ** 2, 0.25)
            ax.scatter(vx, vy, s=s, c=rgba, marker=marker, linewidths=0, rasterized=rasterized_points, zorder=1)
            cells_in_view = int(m.sum())
        else:
            cells_in_view = shapes_drawn

    ax.set_xlim(bbox[2], bbox[0]) if enc.get("invert_x") else ax.set_xlim(bbox[0], bbox[2])
    ax.set_ylim(bbox[3], bbox[1]) if enc.get("invert_y") else ax.set_ylim(bbox[1], bbox[3])

    # Overview inset — opt-in per render (the export modal's "Minimap inset"), not read
    # from the encoding: a figure can carry it whether or not the canvas is showing one.
    minimap = bool(spec.get("include_minimap")) and kind == "spatial" and _draw_minimap(
        fig, session, enc, element if show_image else None, pts, bbox, facecolor, dpi)

    render_meta = {"kind": kind, "rasterized_points": rasterized_points,
                   "image_element": element if show_image else None,
                   "cells_in_view": cells_in_view, "shapes_drawn": shapes_drawn,
                   "minimap": minimap}
    return fig, render_meta


# ---- public: preview, save, list, delete -------------------------------------
def render_preview(session, spec: dict) -> bytes:
    """A low-cost PNG of the framing for the modal preview. Same core, no file writes
    and no embedded metadata."""
    with session.lock.reading(config.READ_LOCK_TIMEOUT_S):
        fig, _ = render_figure(session, spec)
    buf = io.BytesIO()
    fig.savefig(buf, format="png", dpi=fig.dpi)
    return buf.getvalue()


def _metadata(session, spec: dict, display, render_meta: dict, formats: list[str]) -> dict:
    enc = display.get("encoding", {})
    recipe = recipes.steps_from_history(session.app_state)
    return {
        "schema_version": SNAPSHOT_SCHEMA_VERSION,
        "label": spec.get("label") or session.name,
        "created": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "dataset": session.name,
        "kind": render_meta["kind"],
        "formats": formats,
        "output": {"width_px": int(spec["width_px"]), "height_px": int(spec["height_px"]),
                   "dpi": int(spec.get("dpi", 150))},
        "viewport": spec.get("viewport") or display.get("viewport") or {},
        "encoding": enc,
        "render": render_meta,
        "recipe": recipe,
    }


def save_snapshot(session, spec: dict) -> dict:
    """Render and persist a snapshot figure. `spec`:
    {viewport:{target,zoom}, width_px, height_px, dpi, formats:['pdf'|'png'], label?,
     display_id?, include_minimap?}. Writes the chosen formats + a thumbnail + a sidecar
     `.figure.json`, each embedding the provenance metadata."""
    if session.sdata is None:
        return {"status": "failed", "error": "no data to snapshot"}
    display = resolve_display(session, spec.get("display_id"))
    if display is None:
        return {"status": "failed", "error": "no display to snapshot"}
    formats = [f for f in (spec.get("formats") or ["pdf"]) if f in ("pdf", "png")] or ["pdf"]

    # Only the render and the metadata read the live object, so only they need the lock —
    # and it is bounded like every other read path (deps.read_locked) instead of blocking
    # past a proxy's origin timeout into a 504. The figure is self-contained once drawn, so
    # the file writes happen after releasing: this lock is writer-preferring, and holding it
    # across several multi-MB savefig calls stalls a pending compute commit for their whole
    # duration.
    with session.lock.reading(config.READ_LOCK_TIMEOUT_S):
        fig, render_meta = render_figure(session, spec)
        meta = _metadata(session, spec, display, render_meta, formats)

    meta_json = json.dumps(meta)
    slug = "".join(c if c.isalnum() or c in "-_" else "-" for c in str(meta["label"]))[:48].strip("-") or "snapshot"
    base = f"{slug}-{_content_hash(meta_json.encode())}"
    d = _dir()

    for fmt in formats:
        path = os.path.join(d, f"{base}.figure.{fmt}")
        if fmt == "pdf":
            fig.savefig(path, format="pdf", dpi=fig.dpi,
                        metadata={"Title": meta["label"], "Creator": "Spatial Data Studio",
                                  "Subject": f"snapshot of {session.name}", "Keywords": meta_json})
        else:
            fig.savefig(path, format="png", dpi=fig.dpi, metadata={"sds-snapshot": meta_json})
    # Thumbnail (always) — a small PNG the gallery grid reads.
    thumb_dpi = max(1, int(THUMB_MAX_PX / max(fig.get_size_inches())))
    fig.savefig(os.path.join(d, f"{base}{THUMB_SUFFIX}"), format="png", dpi=thumb_dpi)

    with open(os.path.join(d, f"{base}{FIGURE_EXT}"), "w") as f:
        f.write(meta_json)

    return {"status": "completed", "name": f"{base}{FIGURE_EXT}", "formats": formats,
            "rasterized_points": render_meta["rasterized_points"]}


def _entry(name: str, cfg: dict) -> dict:
    base = name[: -len(FIGURE_EXT)]
    return {
        "name": name,
        "base": base,
        "label": cfg.get("label", name),
        "created": cfg.get("created"),
        "kind": cfg.get("kind", "spatial"),
        "dataset": cfg.get("dataset"),
        "formats": cfg.get("formats", []),
        "output": cfg.get("output", {}),
        "thumbnail_url": f"/api/snapshots/{name}/thumbnail",
        "metadata": cfg,
    }


def list_snapshots() -> list[dict]:
    d = str(config.DATA_DIR)
    if not os.path.isdir(d):
        return []
    files = [f for f in os.listdir(d) if f.endswith(FIGURE_EXT)]
    files.sort(key=lambda f: os.path.getmtime(os.path.join(d, f)), reverse=True)
    out = []
    for f in files:
        try:
            with open(os.path.join(d, f)) as fh:
                cfg = json.load(fh)
        except (OSError, ValueError):
            continue
        out.append(_entry(f, cfg))
    return out


def artifact_path(name: str, kind: str) -> str:
    """Absolute path of a snapshot's sibling artifact. `kind` is 'pdf', 'png',
    'thumbnail', or 'json'."""
    if not name.endswith(FIGURE_EXT):
        raise ValueError(f"not a snapshot name: {name}")
    base_path = _resolve(name)
    base = str(base_path)[: -len(FIGURE_EXT)]
    suffix = {"pdf": ".figure.pdf", "png": ".figure.png",
              "thumbnail": THUMB_SUFFIX, "json": FIGURE_EXT}[kind]
    p = Path(base + suffix)
    if not within_data_dir(p):
        raise ValueError(f"invalid snapshot name: {name}")
    return str(p)


def delete_snapshot(name: str) -> bool:
    """Remove a snapshot and all its sibling artifacts. Returns False if absent."""
    if not name.endswith(FIGURE_EXT):
        raise ValueError(f"not a snapshot name: {name}")
    removed = False
    for kind in ("json", "pdf", "png", "thumbnail"):
        p = artifact_path(name, kind)
        if os.path.isfile(p):
            os.remove(p)
            removed = True
    return removed
