# Checkpoint file format (`.zarr.zip`)

This is a byte-for-byte specification of the checkpoint file Spatial Data Studio
saves and reads: a single `.sdata.zarr.zip` archive that holds a complete
[SpatialData](https://spatialdata.scverse.org/) object plus a small amount of
app-defined metadata layered on top. It is written for someone building a
**different** application that needs to read (or write) this file — the app's own
`backend/app/persistence/store.py` (writer) and `packages/viewer/src/data/checkpointSource.ts`
(reader) are the reference implementation; this document describes the format
they agree on, independent of either implementation.

If you only need the *design rationale* (why a sidecar exists, why rasters are
sharded), see [DESIGN.md](../DESIGN.md) §14. This document is the field-level
reference DESIGN.md points to.

Every app-defined structure described below has a canonical [JSON Schema](https://json-schema.org/)
document under `backend/app/schemas/checkpoint/*.schema.json` (also listed in
[Schema files](#schema-files)). The app validates every one of these structures
against its schema **before** writing it to disk — see
[Validation guarantee](#validation-guarantee) — so a checkpoint this app produced
is always schema-conformant. A schema file is portable JSON Schema (draft
2020-12): validate against it with any language's JSON Schema library, not just
Python's.

## Contents

- [1. File-level structure](#1-file-level-structure)
- [2. SpatialData / Zarr conventions (not app-defined)](#2-spatialdata--zarr-conventions-not-app-defined)
- [3. `attrs["app_state"]` — application state](#3-attrsapp_state--application-state)
- [4. The `viewer/` sidecar group](#4-the-viewer-sidecar-group)
- [5. Raster sharding](#5-raster-sharding)
- [6. Worker logs (`logs/`)](#6-worker-logs-logs)
- [7. Content-hash filenames](#7-content-hash-filenames)
- [8. `index.json` — a collection of checkpoints](#8-indexjson--a-collection-of-checkpoints)
- [9. Versioning and compatibility](#9-versioning-and-compatibility)
- [10. Reading a checkpoint from scratch](#10-reading-a-checkpoint-from-scratch)
- [Schema files](#schema-files)
- [Validation guarantee](#validation-guarantee)

---

## 1. File-level structure

A checkpoint is a **zip archive**, `ZIP_STORED` (no zip-level compression — every
array inside is already zstd-compressed at the Zarr codec level, so compressing
again would just cost CPU for no size benefit). Its entries are exactly the files
of a [Zarr v3](https://zarr-specs.readthedocs.io/en/latest/v3/core/index.html)
directory store, flattened with `/`-separated relative paths as zip arcnames —
i.e. unzip it anywhere and you have an ordinary Zarr v3 store on disk.

```
<name>-<12-hex-content-hash>.sdata.zarr.zip     # see §7 for the filename convention
├── zarr.json                     # root group metadata + attrs (app_state lives here, §3)
├── images/<element>/...          # SpatialData images (multiscale OME-Zarr-ish arrays)
├── labels/<element>/...          # SpatialData labels (segmentation masks)
├── points/<element>/...          # SpatialData points
├── shapes/<element>/...          # SpatialData shapes (GeoParquet, spatially indexed — §4.4)
├── tables/<key>/...              # SpatialData tables (AnnData: X, obs, var, obsm, obsp, layers, uns)
├── viewer/                       # APP-DEFINED sidecar — not a SpatialData element (§4)
│   ├── zarr.json                 #   sidecar_version, table_keys, images, coords_transform,
│                                 #   world_key, figures, shapes, shapes_transform
│   ├── tables/<key>/X_csc/       #   gene-major mirror of a sparse table's X
│   ├── figures/<plot_id>/<fmt>   #   rendered plot figures, one uint8 array per format (§4.3)
│   └── shapes/<el>/<key>/cell_index  #   each shape row's obs row position (§4.4)
├── logs/<record_id>.log.gz       # APP-DEFINED — relocated worker stdout/stderr (§6)
└── .zmetadata / consolidated…    # Zarr consolidated metadata, written last (see §2)
```

Everything **except** `viewer/` and `logs/` is a plain SpatialData Zarr store —
readable with `spatialdata.read_zarr()` (Python) with no knowledge of this app at
all (`sd.read_zarr` ignores unknown root-level groups, so `viewer/` and `logs/`
are silently skipped by it). `attrs["app_state"]` on the root group is technically
plain Zarr group metadata, but its *contents* are app-defined (§3).

A reader that wants **only** the SpatialData object can stop there. A reader that
wants to reproduce this app's own rendering — which image/table/display was
showing, in what colors, at what pan/zoom — needs `attrs["app_state"]` (§3) and,
for a browser-based reader with no server backend, the `viewer/` sidecar (§4).

## 2. SpatialData / Zarr conventions (not app-defined)

These are upstream conventions this app relies on but does not define; consult
the [SpatialData](https://spatialdata.scverse.org/en/stable/) and
[Zarr v3](https://zarr-specs.readthedocs.io/en/latest/v3/core/index.html) specs
for their full definitions. Pinned versions: spatialdata 0.7.3, zarr-python 3.x,
anndata (see `backend/requirements.txt` for exact pins).

- **Root group attrs** (`zarr.json`'s `attributes`) carry `spatialdata_attrs`
  (SpatialData's own format/version marker) alongside this app's `app_state` (§3)
  — they're just two keys in the same JSON object.
- **`images/`, `labels/`** — multiscale pyramidal rasters (OME-Zarr-flavored
  multiscale metadata), shape `(c, y, x)` or `(y, x)`, coordinate transforms
  recorded in SpatialData's own `coordinateTransformations` metadata (not this
  app's `coords_transform`, which is a different, narrower affine — see §4).
- **`points/`, `shapes/`** — points as Parquet-backed dataframes; shapes as
  GeoParquet (geometry column + attribute columns) at
  `shapes/<element>/shapes.parquet`. The container is not app-defined and a reader
  needs GeoParquet support to decode it; what *is* app-defined is that polygonal
  shape files are written **spatially indexed** so a range-reading client can query
  a viewport without downloading them whole (§4.4). The index is additive — the
  file stays an ordinary GeoParquet that `spatialdata.read_zarr()` reads unchanged.
- **`tables/<key>/`** — one AnnData per table: `X` (dense or CSR sparse
  expression/intensity matrix), `obs`/`var` (row/column metadata, categoricals
  stored the anndata-zarr way), `obsm` (arrays keyed by name, e.g. `spatial`,
  `X_umap`), `obsp` (sparse graphs), `layers`, `uns` (free-form).
  `obs["<region>"]`-style linkage back to a shapes/labels/points element is
  recorded in `uns["spatialdata_attrs"]["region"]`. A save can leave individual
  slots out (the dialog's per-table checkboxes, `slots` in
  [docs/CONTRACT.md](CONTRACT.md)); `obs`, `var` and `uns` are always present, and
  **`X` may legitimately be absent**. A table with no `X` node still has its full
  shape — AnnData takes it from `obs`/`var` — and carries no §4.2 mirror either. A
  reader must treat the missing node as "this file holds no expression values" and
  offer no gene coloring, never as a zero matrix or as corruption.
- **Consolidated metadata** — `_write_browser_reader_support` (§9) always
  finishes a write by re-running Zarr's consolidated-metadata pass
  (`zarr.consolidate_metadata` / spatialdata's own wrapper around it) so the
  entire group tree can be discovered from the root `zarr.json` in one read,
  with no server-side directory listing. **This must be current for the file to
  be usable by a range-read browser client** — Zarr v3 stores carry no separate
  child index, so a stale consolidated tree (e.g. from hand-editing the archive)
  makes elements invisible to that kind of reader even though the bytes are
  present on disk.

## 3. `attrs["app_state"]` — application state

Lives at `sdata.attrs["app_state"]` — i.e. a key in the **root group's**
`zarr.json` `attributes` object, inlined as plain JSON (not a separate array or
group). This is the entire piece of state a reload needs to reproduce the
in-app UI: the compute audit log, plot records, display configuration
(color-by, viewport, channel visibility, …), per-field version counters, and
region-set (annotation) definitions.

Schema file: [`backend/app/schemas/checkpoint/app_state.schema.json`](../backend/app/schemas/checkpoint/app_state.schema.json).

```jsonc
{
  "schema_version": 3,
  "name": "Cluster pass 2",                 // optional; what the session was called
  "compute_history": [ /* §3.1 */ ],
  "plots":           [ /* §3.2 */ ],
  "displays":        [ /* §3.3 */ ],
  "data_versions":   { "obs:leiden": 3 },   // field_path -> monotonic counter, never reset
  "regions":         [ /* §3.4 */ ]
}
```

`name` is what the session was called when it was saved. It is optional — files
written before it existed, and plain imports, carry none — and it exists because
the filename is only a storage name: a save chooses its folder and filename
prefix independently of the name, so a reader that wants to *show* the session's
name reads it here and falls back to the file's basename (§7) only when it is
absent.

`data_versions` is a flat map from a **field path** (the same address grammar
used throughout the app — `obs:<col>`, `obsm:<key>`, `X:<gene>`, `var:<col>`,
`obsp:<key>`, `image:<element>`, `shapes:<element>`) to an integer that is
bumped every time a compute step's structural diff touches that field. It has
no other structure; values only ever increase.

### 3.1 `compute_history[]`

One entry per compute step ever run (queued, running, completed, or failed) —
an append-only audit log, never rewritten in place except for `status`.

| field | type | required | notes |
|---|---|---|---|
| `id` | string | yes | UUID |
| `namespace` | string | yes | e.g. `gr`, `im`, `tl`, `read`, `sc.pp`, `sc.tl`, `sc.get`, `custom` |
| `function` | string | yes | dotted function name within the namespace |
| `params` | object | yes | the exact kwargs the function was called with |
| `status` | enum | yes | `pending` \| `queued` \| `running` \| `completed` \| `failed` |
| `library_versions` | object (string→string) | yes | library name → version, stamped once at creation (e.g. `{"squidpy":"1.8.2"}`) |
| `structural_diff` | object | yes | `{facet: [changed names]}` — see below; `{}` until the step completes |
| `started_at` | string (ISO-8601) | no | present once `status` first becomes `running` |
| `finished_at` | string (ISO-8601) | no | present once `status` becomes `completed`; **absent on `failed`** |

`structural_diff` keys are drawn from a fixed vocabulary of eleven facets:
`obs`, `var`, `obsm`, `obsp`, `layers`, `uns` (table-level) and `images`,
`labels`, `points`, `shapes`, `tables` (SpatialData-element-level). `X` is
deliberately never a key here (an X-only mutation, e.g. normalization, is
tracked through `data_versions` instead, not a structural diff). A step's own
captured stdout/stderr is **never** part of the persisted record — see §6.

A file on disk can legitimately contain a `running` or `queued` compute-history
entry (a checkpoint saved while another step was mid-flight); a reader should
treat those as stale/unknown outcome, not as an error.

### 3.2 `plots[]`

Same shape as a compute-history entry but for plot-producing calls (namespace
`pl`), with two differences: `references` instead of `structural_diff`, and a
wider `status` enum. The rendered figure of a `drawn` plot is carried in
`viewer/figures/<plot_id>/` (§4.3) when the save kept it; the record here is
always enough to redraw it from scratch.

| field | type | required | notes |
|---|---|---|---|
| `id`, `namespace`, `function`, `params`, `library_versions`, `started_at`, `finished_at` | — | as above | same semantics as a compute-history entry |
| `status` | enum | yes | `pending` \| `queued` \| `running` \| `drawn` \| `invalidated` \| `failed` |
| `references` | array of string | yes | field paths the plot depends on, e.g. `["obs:leiden"]` or `["X:CD3"]` |

On **load**, this app keeps a `drawn` plot `drawn` when the file carries its
figure (`viewer/figures` lists its id, §4.3) and remaps it to `invalidated`
otherwise; `running`/`queued` always become `invalidated`, since those outcomes
cannot be resumed. `failed` survives the round trip unchanged — a failure stays in
history for the user to inspect (its log is in `logs/<id>.log.gz`, §6) or delete,
and calling it `invalidated` would claim the plot once worked. The file itself can
and does contain all six values, since that remap happens after load, not before
save. A reader reproducing "what plots exist" should read `drawn` on disk as "was
drawn as of the last save" and pair it with `viewer/figures` to know whether a
rendered copy came along.

### 3.3 `displays[]`

One entry per open canvas (spatial or embedding). There is **no server-side
validation** of this shape in the live app today — the schema in
`app_state.schema.json` is this app's own commitment to the shape it writes,
enforced only at the checkpoint-write boundary (§ Validation guarantee), not on
every API call that edits a display.

Common envelope:
```jsonc
{ "id": "uuid", "type": "spatial_canvas" | "embedding_canvas",
  "encoding": { /* shape depends on type, see below */ },
  "viewport": { "target": [x, y] /* or [x,y,z] */, "zoom": z,
                "rotationX"?: number, "rotationOrbit"?: number } | null }
```
`rotationX`/`rotationOrbit` are present only on a 3D embedding canvas viewport.

**`type: "spatial_canvas"` → `encoding`:**

| field | type | required | notes |
|---|---|---|---|
| `coords` | string | yes | field path of the plotted coordinates, e.g. `obsm:spatial` |
| `color_by` | string \| null | yes | field path colouring the points, or null |
| `image_layer` | string \| null | yes | image element shown, or null |
| `shapes_layer` | string \| null | yes | shapes element shown, or null |
| `point_size` | number | yes | |
| `opacity` | number | yes | |
| `colormap` | string | yes | e.g. `viridis`, used when `color_by` is numeric |
| `channels` | object | no | keyed by **stringified channel index** (`"0"`, `"1"`, …) → `{visible: bool, name: string, color?: string, contrast_limits?: [number, number]}` |
| `legend_visible`, `show_points`, `show_image`, `show_channel_legend`, `show_minimap` | boolean | no | layer/legend visibility toggles |
| `legend_title` | string | no | |
| `legend_scale` | number | no | multiplies every legend's type and swatch size; defaults to 1. `> 0` |
| `lock_view` | boolean | no | freezes the camera (no zoom/pan/rotate); defaults to false |
| `isolated_categories` | string[] | no | dim every category except these; empty or absent dims none |
| `isolated_category` | string \| null | no | the single isolated category of a store saved before 1.14; read as `isolated_categories: [it]`, never written |
| `category_colors` | object | no | `{color_by_path: {category_label: "#rrggbb"}}` |
| `color_limits` | object | no | `{color_by_path: [low, high]}`, the range a numeric `color_by` spans; values beyond it take the end color. A field with no entry spans the 1st–99th percentile of its non-zero values, widened to take in zero when any cell is zero |
| `render_mode` | enum | no | `points` \| `points+shapes` \| `shapes` |
| `boundary_style` | enum | no | `filled` \| `outline` |
| `boundary_line_width` | number | no | |
| `point_marker` | enum | no | `circle` \| `square` \| `hexagon` |
| `invert_x`, `invert_y` | boolean | no | mirror the plot |
| `background` | enum | no | `light` \| `dark` |

**`type: "embedding_canvas"` → `encoding`:**

| field | type | required | notes |
|---|---|---|---|
| `obsm_key` | string | yes | e.g. `X_umap` |
| `x_component`, `y_component`, `z_component` | integer | yes | column indices into the `obsm` array; `z_component` is only *used* when `is_3d` |
| `is_3d` | boolean | yes | |
| `color_by` | string \| null | yes | |
| `point_size`, `opacity` | number | yes | |
| `colormap` | string | yes | |
| `legend_visible`, `legend_title`, `legend_scale`, `lock_view`, `category_colors`, `color_limits` | — | no | same as spatial canvas |

An embedding encoding never carries `image_layer`, `channels`,
`render_mode`, or any of the spatial-only fields above — don't union the two
shapes.

### 3.4 `regions[]`

A **region set** is a named categorical annotation over cells, backed by an
ordinary `obs` column of the same name (drawing a region never creates
geometry — see DESIGN.md §10.1 for why). Registered here purely as a
convenience index over `obs` columns that are region sets.

```jsonc
{ "id": "uuid", "name": "tumor_vs_stroma", "obs_column": "tumor_vs_stroma",
  "categories": [
    { "label": "tumor", "color": "#c1432b", "n_cells": 18234 },
    { "label": "unassigned", "color": "#bbbbbb", "n_cells": 1203 }
  ] }
```
`name` and `obs_column` are always identical in this app (there is no rename
that diverges them, but a reader should not assume that invariant holds
forever). `categories` is the **complete, replaced-in-full** list as of the
last time the set was assigned — not an incremental diff. `color` is a hex
string; this app always writes 6-digit lowercase hex, but a hand-edited or
third-party-written file could carry an arbitrary string here, so a strict
reader should validate the `^#[0-9a-fA-F]{6}$` pattern rather than assume it.

## 4. The `viewer/` sidecar group

A top-level Zarr **group** (not a SpatialData element — ordinary
`spatialdata.read_zarr()` ignores it entirely). It exists so a browser can
render a checkpoint with **no backend at all**: everything in it is either
expensive to recompute from the raw SpatialData arrays (per-image geometry,
contrast domains) or would otherwise force downloading far more bytes than
necessary (the CSC gene mirror, §4.2). A file that predates this group, or
whose sidecar is stale relative to the data, cannot be opened by a
backend-less reader — see §9.

Schema file: [`backend/app/schemas/checkpoint/viewer_sidecar.schema.json`](../backend/app/schemas/checkpoint/viewer_sidecar.schema.json).

Group attrs (`viewer/zarr.json`'s `attributes`):

```jsonc
{
  "sidecar_version": 2,
  "table_keys": ["adata"],
  "images": {
    "<image_element>": {
      "<table_key_or_empty_string>": { /* ImageInfo, §4.1 */ }
    }
  },
  "coords_transform": {
    "<table_key>": [a, b, c, d, e, f]   // see affine convention below
  },
  "world_key": {                        // which obsm key coords_transform belongs to
    "<table_key>": "spatial"
  },
  "figures": {                          // rendered plot figures in this file, §4.3
    "<plots[].id>": { "svg": 53392, "pdf": 22054, "png": 40940 }   // byte length per format
  },
  "shapes": {                           // boundary spatial index, §4.4
    "<shapes_element>": { /* shape index report, §4.4 */ }
  },
  "shapes_transform": {                 // where each boundary element's polygons go, §4.4
    "<shapes_element>": { "<table_key>": [a, b, c, d, e, f] }
  }
}
```

`images` is keyed **twice**: by image element name, then by table key (plus the
empty string `""` for "no table"). This is because reconciling an image against
cell coordinates (`pixel_to_world`, inside `ImageInfo`) depends on *which*
table's spots the image is being aligned to — a dataset with two tables
pointing at the same image can have two different reconciliations. Every
combination is precomputed at save time so a reader never has to re-derive it.

**Affine convention** (`coords_transform` and `ImageInfo.pixel_to_world`): a
flat 6-float array `[a, b, c, d, e, f]` meaning
```
x' = a*x + b*y + c
y' = d*x + e*y + f
```
i.e. a 2D affine in row-major `[a b c; d e f; 0 0 1]` form. `coords_transform[table]`
is the affine that table's cell coordinates must be multiplied through to land
in the same global coordinate space the image is in — apply it to every `(x,
y)` pair before plotting cells against the image. Identity is `[1,0,0,0,1,0]`.

Which coordinates those are is `world_key[table]`, and a reader must apply
`coords_transform` to **that** `obsm` key and no other. It is `spatial` for a
single-region table, which is nearly all of them. A table annotating several region
elements is the exception: its `obsm['spatial']` holds region-*local* coordinates (one
origin per region, so plotting them stacks every region on top of each other) while the
stitched coordinates live under a different key — `world_key` names whichever key that
is. Applying the affine to `spatial` there would transform coordinates it was never
derived for.

### 4.1 `ImageInfo` (baked per image × table)

Every field below is required and present for every combination in `images`:

| field | type | notes |
|---|---|---|
| `element` | string | the image element's name (redundant with the outer key, included for convenience) |
| `height`, `width` | integer | level-0 (finest) pixel dimensions |
| `channels` | integer | number of channels (1 for a single-band image) |
| `channel_names` | array of string | length == `channels` |
| `bounds` | `[x0, y0, x1, y1]` | axis-aligned world-space bounds of the full image |
| `pixel_to_world` | `[a,b,c,d,e,f]` | level-0-pixel → world affine, same convention as above |
| `levels` | array of `{level, width, height}` | pyramid levels, **finest first** (level 0 = `height`/`width` above) |
| `tile_size` | integer | the tile edge length (pixels) tiled reads are chunked to; `512` in this app |
| `contrast_limits` | array of `[0.0, hi]`, one per channel | the compositing range: values ≥ `hi` clip to full intensity |
| `contrast_range` | array of `[lo, hi]`, one per channel | the observed data range (for a contrast-adjustment UI's slider bounds) |
| `is_rgb` | boolean | true for a 3-channel image meant to be shown as RGB passthrough rather than per-channel additive compositing |

**Compositing convention** (needed to render `contrast_limits`/`is_rgb`
correctly): when `is_rgb` is false, the displayed color at a pixel is the
per-channel-additive sum `Σ clip(value / limit, 0, 1) * channel_color`, where
`limit` is that channel's `contrast_limits[1]` and `channel_color` is whatever
color the reader has assigned that channel (not stored here — this app's own
default channel colors come from a fixed palette cycled by channel index, and
a user-chosen override lives in `displays[].encoding.channels`, §3.3). When
`is_rgb` is true, the three channels are shown as literal RGB with no
per-channel math.

### 4.2 `viewer/tables/<table_key>/X_csc/` — gene-major mirror

Written only when the table's `X` is **sparse**; skipped for a dense `X`
(already column-sliceable by its own chunk grid, so no mirror is needed) and for a
table saved without an `X` at all (§2). This
duplicates the sparse matrix in gene-major (CSC) order so that fetching one
gene's expression column is two contiguous byte-range reads instead of
downloading the entire CSR `data`+`indices` arrays.

The group is rewritten from scratch every time its table is written, removed when
that write leaves the table with a dense or absent `X`, and removed along with its
whole `viewer/tables/<table_key>/` group when the store no longer holds that table
key at all — so a mirror present in a checkpoint always mirrors that checkpoint's
own `X`, and a reader may prefer it over `tables/<key>/X` without checking the two
agree.

Group attrs — schema file
[`csc_table.schema.json`](../backend/app/schemas/checkpoint/csc_table.schema.json):
```jsonc
{ "shape": [n_cells, n_genes] }
```

Sibling arrays under the same group (not covered by the attrs schema above,
since they're ordinary Zarr arrays, not JSON — described here instead):

| array | dtype | shape | meaning |
|---|---|---|---|
| `data` | same as source `X.data` | `(nnz,)` | non-zero values, gene-major order |
| `indices` | same as source `X.indices` | `(nnz,)` | row (cell) index of each value in `data` |
| `indptr` | int | `(n_genes + 1,)` | CSC index pointer: gene `g`'s values are `data[indptr[g]:indptr[g+1]]` (and `indices[...]` for the matching cell indices) |

Cell order matches the table's `obs` row order; gene order matches `var`'s
index — neither is duplicated in the mirror, so a reader must already know
which row of `var` a gene name maps to before indexing `indptr`.

**To read gene `g`'s expression column:** read `indptr[g]` and `indptr[g+1]`
(two int reads, or one two-element slice), then read
`data[indptr[g]:indptr[g+1]]` and `indices[indptr[g]:indptr[g+1]]`; the result
is a sparse column — cell `indices[i]` has value `data[i]`, every other cell
is zero.

### 4.3 `viewer/figures/<plot_id>/<format>` — rendered plot figures

The rendered output of a `drawn` plot (§3.2), one group per `plots[].id` and one
**uint8 array per format** inside it, holding that file's bytes verbatim:

| array | contents |
|---|---|
| `svg` | the figure as SVG (`image/svg+xml`) — what this app displays |
| `pdf` | the figure as PDF (`application/pdf`) — the publication export |
| `png` | the figure as PNG (`image/png`), 130 DPI — raster fallback, and what the app's assistant tools look at |

Each array is written as a **single chunk**, so a reader fetches a whole figure
in one byte-range read, decompressed with the store's ordinary zstd codec (an
SVG scatter compresses several-fold; the PDF and PNG are already compressed and
gain little). Nothing about the arrays is figure-specific: `shape` is
`(byte length,)`, and the bytes are the complete file.

Which figures are present is listed in the `viewer` group's `figures` attr
(§4), plot id -> format -> byte length, so a reader knows what exists — and how
big it is — without opening any array. **A group present here but absent from
that attr should be ignored**; the attr is the index of record.

Only `drawn` plots ever appear. A save can exclude any of them (the app's save
dialog lists them with their sizes), and a checkpoint written before this
group existed has neither the groups nor the attr — in both cases the plot
record survives on its own and the figure has to be redrawn, which is why this
app reloads such a plot as `invalidated` (§3.2).

### 4.4 `shapes` — the boundary spatial index

`shapes/<element>/shapes.parquet` is written **spatially indexed** for every
polygonal shapes element, so a range-reading client can fetch the boundaries in a
viewport instead of the whole file. Written by
`backend/app/persistence/store.py:_index_shapes`; read by
`packages/viewer/src/data/parquetShapes.ts`.

Three properties make the file queryable. All are ordinary GeoParquet 1.1 features,
so the file remains readable by any GeoParquet reader, and `geopandas.read_parquet`
recognizes the `covering` column and drops it again — the `GeoDataFrame` a Python
reader gets back is unchanged.

1. **Rows are Hilbert-sorted** on feature centroids, so a row group holds geometry
   that is adjacent on the slide. Without this the other two are decoration: every
   row group's bounding box would approximate the whole extent and pruning would
   eliminate nothing. **Note this reorders rows** relative to the in-memory order —
   row labels are preserved and all linkage is by label, never by position.
2. **A `covering` bbox column**: a `bbox` struct of `{xmin, ymin, xmax, ymax}`
   doubles per feature, registered under the `geo` metadata's `covering` key. Its
   members carry real numeric per-row-group statistics, which is what a client
   intersects a viewport against — Parquet's own statistics on the WKB `geometry`
   column are lexicographic over bytes and spatially meaningless. Readers must
   resolve the column paths from `covering` rather than assuming the name `bbox`.
3. **Small row groups, zstd, page index.** Row groups are `n / 256` rows clamped to
   `[4096, 65536]`: the ratio bounds the footer (which every query pays) on a large
   element, the floor stops a small one being cut into row groups too thin to be
   worth a request.

Point/circle shapes are not indexed (they are drawn as scatter from the table's
coordinates, not as outlines), nor is the `annotations` element (a handful of
user-drawn shapes whose row order is the order the annotation list shows), which the
serverless viewer reads whole instead.

Per-element report in the sidecar attrs — schema
[`viewer_sidecar.schema.json`](../backend/app/schemas/checkpoint/viewer_sidecar.schema.json)
`#/$defs/shape_index`. Only indexed elements appear:

| field | meaning |
|---|---|
| `geometry_types` | e.g. `["Polygon"]` — decides the GeoArrow nesting a reader builds |
| `num_rows`, `row_groups` | file shape, for planning a read |
| `file_bytes` | entry size, so a reader can address the parquet without consulting the zip directory for it |
| `footer_bytes` | lets a reader fetch the footer in **one** exactly-sized request instead of a speculative 512 KiB tail |
| `bounds` | `[x0, y0, x1, y1]` in the element's **intrinsic** space (the space the covering statistics are in) — a viewport that misses this costs zero requests |
| `selectivity` | median fraction of the extent one row group covers. Ideal is `1/row_groups`; near 1.0 means the rows are not sorted and pruning will not pay. This is the regression signal if a writer upgrade ever drops the sort |
| `label_column` | the parquet column `cell_index` (below) was matched by, `null` for a RangeIndex. **Absent** from checkpoints written before 1.18.1 |

**`shapes_transform[element][table_key]`** — the affine taking that element's
**intrinsic** vertices (the space `bounds` and the `covering` statistics are in) into
the world space the cells are drawn in, same 6-float convention as above. Apply it to
every decoded vertex, and invert it to map a world-space viewport into the space the
covering statistics can be compared against.

This is **not** `coords_transform[table]`, and substituting one for the other is a
silent misplacement. `coords_transform` is the *region* element's affine — the boundary
element's own transform only when the table annotates exactly that one element. A table
annotating several regions has no single region affine at all (`coords_transform` is
then identity) while its boundaries carry a real transform, so borrowing it drops the
boundaries' placement entirely. `shapes_transform` is derived per element from that
element's own `coordinateTransformations`, reconciled against the table's cells the way
an image is (`backend/app/transport/geometry.py:element_to_world`) — which on Xenium
divides out the 4.7x micron→pixel scale `cell_boundaries` declares, so it agrees with
`coords_transform` there and disagrees exactly where the two elements differ.

An element the writer could not place against a table is **absent** from
`shapes_transform` (its `shapes` index report is still written, since the file is still
a valid indexed GeoParquet). A reader must then withhold that element's boundaries
rather than substitute another affine: nothing in the file says where those polygons
belong. Checkpoints at `sidecar_version` 1 carry no `shapes_transform` at all — see §9.

**`viewer/shapes/<element>/<table_key>/cell_index`** — an int32 array, one entry per
parquet row **in file order**, giving that shape's row position in `table_key`'s
`obs` (`-1` if unmatched). This is what a client gathers per-cell colors from. It is
baked because the mapping is by *label*, so deriving it client-side would mean
downloading the element's whole label column and the table's whole `obs` index just
to align two orderings. A shape's label is its `cell_id` column where the element has
one, else its index; it matches the `obs` index first, then the table's `instance_key`
column. Chunked at the file's row-group length, so reading one surviving row group's
slice is one chunk.

Xenium 2.0+ `nucleus_boundaries` is why the column comes first: its index numbers the
nuclei, which are not one per cell, and `instance_key` holds cell numbers over the same
range. Checkpoints written before 1.18.1 matched that index, so their `cell_index` for
such an element points at other cells. A reader should ignore the array when
`label_column` is absent and the parquet has a `cell_id` column, and derive the mapping
from that column instead, as this app's own reader does.

The whole `viewer/shapes/` group is rebuilt on every save, so what it holds is
exactly the elements listed in the `shapes` index report crossed with the store's
current table keys: an element that was removed, or that stopped being polygonal,
leaves no `cell_index` behind for a reader to mistake for a live one.

## 5. Raster sharding

Not a new structure, but a **codec requirement** a reader must support: every
array under `images/` and `labels/` is written (or rewritten, on a full save)
using the Zarr v3 [`sharding_indexed`](https://zarr-specs.readthedocs.io/en/latest/v3/codecs/sharding-indexed/index.html)
codec — inner chunks of `512×512` (one channel per inner chunk for a
multi-channel array, i.e. inner chunk shape `(1, 512, 512)`), grouped into
`4096×4096` shards (rounded down to a whole number of inner chunks on axes
smaller than that). This exists purely to keep the zip's central directory
small: an unsharded multi-gigabyte pyramid level can have tens of thousands of
chunk-file entries, which a browser must download in full (as the zip
directory) before it can request its first tile. A reader that doesn't
implement Zarr v3 sharding will see this codec in the array metadata and must
decode it accordingly — the same tile is not laid out as one chunk-per-file
under an unsharded reading.

## 6. Worker logs (`logs/`)

A compute or plot step's captured stdout/stderr is **never** part of
`app_state` on disk (see the `_log` note in §3.1/§3.2) — it is written instead
to `logs/<record_id>.log.gz` (gzip-compressed UTF-8 text), one file per
record `id` that produced output, only if there is any. A reader wanting a
step's log looks it up by the record's `id` field from `compute_history[]` or
`plots[]`; a record with no matching log file simply produced no captured
output. The app mints ids as UUIDs; a log is written only for an id made of
letters, digits, `-` and `_`, so a file can't name a path outside `logs/`, and
a record whose id has any other character has no log file.

## 7. Content-hash filenames

An auto-named checkpoint (one this app names itself, as opposed to an explicit
"save as") gets a 12-hex-character content hash appended to its stem:
`<stem>-<12 lowercase hex chars>.sdata.zarr.zip`. The stem is the save's chosen
filename prefix, which defaults to the session's name but is set independently of
it — so the stem is a storage name, not the session's name (§3 records that inside
the file). The hash is a SHA-256 over
the archive's **logical contents**, computed like this:

1. List every file in the (uncompressed) Zarr directory store, as
   `(relative_path, absolute_path)` pairs.
2. Sort by `relative_path` (plain string sort — this is what makes the hash
   deterministic across runs and machines, since a filesystem walk order is
   not guaranteed).
3. For each pair in sorted order: feed the UTF-8-encoded relative path into a
   running SHA-256, then feed the file's raw bytes into the same hash.
4. Take the first 12 hex characters of the final digest.

A re-save of the same content (even with a different mtime, since mtimes
aren't part of the hash) reproduces the same 12 characters, and a previous
hash suffix is stripped from the stem before a new one is appended (so
re-saving replaces rather than stacks the suffix). This lets a caller verify a
downloaded/copied file wasn't corrupted or truncated without needing a
separate checksum sidecar — recompute the hash the same way and compare
against the filename. A checkpoint from an explicit "save as" or a plain
import carries no such suffix and has nothing to verify against; that's
expected, not an error condition.

## 8. `index.json` — a collection of checkpoints

Not part of any single checkpoint file — a sibling manifest describing a
**directory of them**, for a static deployment (a built frontend + a folder of
`.zarr.zip` files + this manifest), a Cirro dataset upload, or a public project in the
web app: any folder on a host a browser can read, added in the web app's Settings
(`cirro-studio/src/data/indexFolder.ts`).

Schema file: [`backend/app/schemas/checkpoint/checkpoint_index.schema.json`](../backend/app/schemas/checkpoint/checkpoint_index.schema.json).

```jsonc
{
  "title": "My study",                 // optional; the web app's name for the public project
  "description": "…",                  // optional; shown with the public project in Settings
  "checkpoints": [
    { "path": "sessions/foo.sdata.zarr.zip",   // required; resolved relative to this index.json's own URL
      "id": "foo",                             // optional; what `from` refers to; defaults to the path
      "label": "Foo",                          // optional; falls back to the file's name without its extension or content hash
      "description": "…",                      // optional
      "folder": "Xenium/Lung",                 // optional; the web app's map files it here ("/" nests)
      "from": ["raw/foo.sdata.zarr.zip"],      // optional; the checkpoints it was made from, by id or path
      "tags": ["tumor", "site: Seattle"],      // optional; plain text, shown and searched
      "date": "2026-10-01",                    // optional; when it was made (ISO date)
      "size": 83456789,                        // optional; bytes, for a host that doesn't say
      "credit": {                              // optional; any of the six, shown with the checkpoint
        "source": "FFPE Human Pancreas with Xenium Multimodal Cell Segmentation",
        "url": "https://www.10xgenomics.com/datasets/…",
        "by": "10x Genomics",
        "license": "CC BY 4.0",
        "licenseUrl": "https://creativecommons.org/licenses/by/4.0/",
        "changes": "…" } }                    // what was done to the data to make the checkpoint
  ]
}
```
`path` can be a sibling, a subfolder path, or an absolute URL on another host
— always resolve it against the `index.json` file's own URL, never assume it's
relative to the page. This app's own writer (`backend/app/cirro.py`,
`_write_viewer_index`) only ever emits `path` and `label` — `title` and
`description` are reader-side conveniences a hand-authored manifest can add,
not something this app currently produces. So are the rest, which the web app reads when the
folder is a public project: each checkpoint becomes a dataset of one file, filed by `folder`,
linked to what it was made from by `from`, tagged, dated, and credited with the attribution a
Creative Commons license asks of a copy (the source, its publisher, the license, what was
changed; shown when it names a source or a license). Only zipped checkpoints can be listed this
way: a host serving a folder of files has no listing for a reader to find a `.zarr/` folder's
keys. The standalone viewer reads `title`, `path`, `label` and `description`, and ignores the
rest. The writer's `label` is each file's stem (§7),
derived without opening the file; the session name recorded *inside* the file
(§3) is what a reader shows once it has actually opened it.

## 9. Versioning and compatibility

Two independent version numbers govern compatibility, at two different
granularities:

- **`app_state.schema_version`** (currently `3`) — the shape of `attrs["app_state"]`.
  This app **migrates forward** on load: a file with an older schema version is
  upgraded in memory to the current shape (missing collections default to
  empty). Stamping the current version is a claim of conformance, so it is
  checked rather than asserted — `appstate.migrate` validates the migrated blob
  against `app_state.schema.json` (minus the per-record `_log`, which never
  reaches disk) and **fails the load** with a message naming the offending
  field when the file cannot be brought to the current shape. Without that
  check such a file opens normally and first fails much later, inside a save.
  A file with a *newer* schema version than the app understands is exempt from
  the check and opens read-only with a warning rather than being rejected
  outright, since the underlying SpatialData is still perfectly readable even
  if some app-state fields are unrecognized.
- **`viewer.sidecar_version`** (currently `2`) — the shape of the `viewer/`
  group (§4). Bumped only on a breaking layout change; **additive** keys (`figures`,
  `shapes`) do not bump it, since an older reader ignores what it doesn't know and
  bumping would make it refuse a file it can still render. Unlike `schema_version`,
  a backend-less reader has no data to fall back to if the sidecar it finds is
  newer than the version it understands, so this app's own reader **refuses**
  to open a checkpoint whose `sidecar_version` exceeds what it was built
  against, rather than guessing at an unknown shape. A store with **no**
  `viewer/` group at all (written before the sidecar existed, or not written by
  this app) is read as plain SpatialData: the backend-less reader derives what the
  sidecar would have said from the consolidated metadata (the first table with
  `obsm/spatial`, each image's manifest, identity `coords_transform`, and each
  polygonal shapes element's `shapes` entry and `shapes_transform` from its parquet
  footer; see `packages/viewer/src/data/plainSpatialData.ts`), and refuses the store only when
  that finds nothing to draw. A store with images and no tables at all reads as
  image-only: `table_keys` empty and each image under the `""` key, as this app writes
  a table-less checkpoint. Consolidated metadata is then required, because Zarr
  v3 has no child index to enumerate tables from otherwise. Additive keys do **not** bump this version: `figures`
  (§4.3) was added without one, because an older reader ignoring a key it does
  not know still renders the file correctly, while a bump would make it refuse
  a file it could have read.

  Version `2` added `world_key` and `shapes_transform`. Both **corrected** a rule
  rather than adding a capability, which is why they bumped it: a v1 reader applies
  `coords_transform` to `obsm['spatial']` whether or not that is the key the affine was
  derived for, and places boundary polygons with it instead of with the boundary
  element's own transform. Reading a v2 file under the v1 rules raises no error — it
  just draws things in the wrong place — so a v1 reader has to refuse it, which the
  bump makes it do. In the other direction, a v2 reader opening a v1 checkpoint gets
  everything except the boundary overlay: the points, images, plots and app state all
  read normally, and boundaries are withheld (with a message saying to re-save) because
  a v1 file cannot say whether its `coords_transform` is the boundary element's own
  transform or another element's. Re-saving the checkpoint from the app writes a v2
  sidecar and restores them.

A checkpoint that only needs to be read by *this app's own backend* (i.e.
`spatialdata.read_zarr()` plus `attrs["app_state"]` migration) never needs the
`viewer/` sidecar at all — that group exists solely to serve a browser reading
the file directly with no backend.

## 10. Reading a checkpoint from scratch

A minimal recipe for a from-scratch reader, in order of increasing
capability:

1. **Open the zip** as a random-access byte source (a local file, or an HTTP
   Range-capable client — every chunk is a contiguous byte span thanks to
   `ZIP_STORED`, §1).
2. **Read the root `zarr.json`.** Its `attributes.app_state` (§3) is enough to
   know what compute has run, what plots exist, and what displays/viewports
   were open — everything **except** actual data values.
3. **Read Zarr's consolidated metadata** (§2) to enumerate every group/array
   in the store without a directory listing.
4. To read **SpatialData content** (tables, images, shapes, points): follow
   the SpatialData/Zarr conventions in §2 — this needs no app-specific
   knowledge at all, and is what `spatialdata.read_zarr()` does.
5. To render **without a backend** (a pure client-side viewer): additionally
   read `viewer/zarr.json`'s attrs (§4) — check `sidecar_version` first (§9).
   Use `coords_transform[table]` to map that table's `obsm:<world_key[table]>`
   into the same coordinate space as any image (§4, affine convention). Use
   `images[element][table_key].pixel_to_world`/`levels`/`contrast_*`/`is_rgb`
   to place and composite the image (§4.1, §5 for the sharding codec a
   pyramid level's arrays are stored under). Prefer
   `viewer/tables/<key>/X_csc` over the table's own `X` when coloring by one
   gene at a time (§4.2) — it exists precisely to make that single-column read
   cheap.
6. To **show a plot** rather than describe it: read the `viewer` attrs' `figures`
   index (§4.3) and fetch `viewer/figures/<plots[].id>/<format>` — one uint8
   array holding that file's bytes. A plot absent from the index has no
   rendered copy in this file.
7. To draw **cell boundaries** without downloading every polygon: use the
   `shapes` report (§4.4). Fetch the footer of
   `shapes/<element>/shapes.parquet` at the size `footer_bytes` gives, prune row
   groups by intersecting your viewport (mapped into intrinsic space through the
   inverse of `shapes_transform[element][table]`) against the `covering` column's
   per-row-group statistics, then range-read only the surviving row groups'
   `bbox` column to find the exact hits and only then their `geometry`. Gather
   per-cell values through `viewer/shapes/<element>/<table>/cell_index`, and place
   the decoded vertices with `shapes_transform[element][table]` — never with
   `coords_transform`, which is a different affine (§4.4). Reading
   the `bbox` column before the geometry is what keeps a zoomed-out viewport
   cheap; note the statistics asymmetry — a row group's box needs the **min** of
   `bbox.xmin` and the **max** of `bbox.xmax`, and reversing that drops features
   with no error raised anywhere.
8. To reproduce **which record's log** goes with which compute/plot entry:
   match `compute_history[].id` / `plots[].id` against `logs/<id>.log.gz` (§6).

## Schema files

| File | Validates |
|---|---|
| [`backend/app/schemas/checkpoint/app_state.schema.json`](../backend/app/schemas/checkpoint/app_state.schema.json) | `attrs["app_state"]` (§3) |
| [`backend/app/schemas/checkpoint/viewer_sidecar.schema.json`](../backend/app/schemas/checkpoint/viewer_sidecar.schema.json) | the `viewer/` group's attrs (§4) |
| [`backend/app/schemas/checkpoint/csc_table.schema.json`](../backend/app/schemas/checkpoint/csc_table.schema.json) | `viewer/tables/<key>/X_csc`'s attrs (§4.2) |
| [`backend/app/schemas/checkpoint/checkpoint_index.schema.json`](../backend/app/schemas/checkpoint/checkpoint_index.schema.json) | `index.json` (§8) |

Each is standard JSON Schema (draft 2020-12) — no app-specific extensions —
and can be validated against with any language's implementation (Python
`jsonschema`, JS `ajv`, etc.), independent of this app.

## Validation guarantee

`backend/app/schemas/checkpoint/__init__.py` exposes one validation function
per schema above (`validate_app_state`, `validate_viewer_sidecar`,
`validate_csc_table_attrs`, `validate_checkpoint_index`). Every write site in
`backend/app/persistence/store.py` and `backend/app/cirro.py` calls the
matching validator on the exact dict it is about to write, **before** any
bytes reach disk — a `jsonschema.ValidationError` aborts the write rather than
letting a malformed structure land in a checkpoint. This means: a checkpoint
this app writes is *always* conformant to the schemas above; the schemas are
the authority, and this document is the human-readable transcription of them.

If the schemas and this document ever appear to disagree, the schema files are
correct — `sds-governance/checks/check_checkpoint_schema_docs.py` is meant to
catch that drift by failing whenever a schema file changes without this
document changing in the same commit, but treat that check as a safety net,
not a substitute for reading the schema file directly when precision matters.
