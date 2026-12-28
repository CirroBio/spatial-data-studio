# @cirrobio/spatial-viewer

The WebGL spatial and embedding canvases from [Spatial Data Studio](../../README.md),
plus the checkpoint reader that feeds them, as a library. Spatial Data Studio renders
its canvas from this package; a Cirro dashboard tile can import the same components
instead of embedding the whole app in an iframe. **One source of truth for the canvas.**

## Show a checkpoint

In a React 19 app:

```bash
npm install @cirrobio/spatial-viewer
```

```tsx
import { CheckpointViewer } from '@cirrobio/spatial-viewer';

<div style={{ height: 600 }}>
  <CheckpointViewer url="https://example.org/run.sdata.zarr.zip" />
</div>
```

It fills its parent, so the parent needs a height. Pan, zoom, hover and the legend work;
there is no settings panel, and nothing is written.

The package loads only in a browser: importing it in Node fails. In an app rendered on a
server, import it on the client alone (in Next.js, `dynamic(() => …, { ssr: false })`).

| Prop | |
|---|---|
| `url` | a `.zarr.zip`, a `.zarr/` folder when it ends in `/`, or a saved version's `layer.json` ([below](#a-saved-version)). The server must answer range requests, and allow the page's origin (CORS) when it is another site |
| `view` | `"spatial"` or `"embedding"`; by default the spatial display, or the embedding of a store with no other |
| `initialDisplay` | `{ encoding, viewport }` laid over the saved display when the store opens |
| `onReady` | `({ displays, fields })`: the displays saved in the store, and its columns, embeddings and images |
| `onDisplayChange` | the display after someone pans, zooms or picks groups in the legend, once they pause |
| `onError` | a message; the viewer shows it as well |
| `ref` | a `CheckpointViewerHandle`, whose `setDisplay({ encoding, viewport })` changes the display without reading the store again |

`encoding` takes any keys of `DisplayEncoding` (`EmbeddingEncoding` for an embedding), such as
`color_by`, `invert_y`, `legend_visible`, `category_colors` or `isolated_categories`. A key
given replaces that key's whole value and the others stay as they are. `viewport` is
`{ target: [x, y], zoom }`, where one unit spans 2^`zoom` CSS pixels, or `null` to fit all
the data; left out of `setDisplay`, the camera stays put. The unit is a pixel of the image
when the display has one (`encoding.image_layer`), and the cells' own coordinates when not. The viewer opens fitted to the
data rather than on a saved camera, which was framed for a window of another size.

### On a page without React

`<cirro-spatial-viewer>` is the same viewer as a custom element, in one script that carries
everything it needs (about 700 KB compressed, and more for the codecs a store uses):

```html
<script type="module"
  src="https://cdn.jsdelivr.net/npm/@cirrobio/spatial-viewer@1.22.1/dist/element/cirro-spatial-viewer.js"></script>

<cirro-spatial-viewer
  url="https://example.org/run.sdata.zarr.zip"
  display='{"encoding": {"invert_y": true}, "viewport": null}'
  style="height: 600px"></cirro-spatial-viewer>
```

It draws in the page, with no iframe. `url`, `view` and `display` (JSON, read when the store
opens) are the props above; `setDisplay` is a method; and the callbacks are events, with
their argument as `detail`: `ready`, `display-changed` and `error` (`detail.message`). To
serve the script yourself, copy the whole `dist/element/` folder.

```js
const viewer = document.querySelector('cirro-spatial-viewer');
viewer.addEventListener('ready', () => viewer.setDisplay({ encoding: { legend_visible: false } }));
```

**In the Cirro App Gallery, or under a similar content security policy.** The gallery runs
scripts and workers only from the app's own files, so it refuses the CDN address above:
copy the whole `dist/element/` folder into the app and load the script from there. A policy
of your own needs `'wasm-unsafe-eval'` in `script-src`, and `data:` in `connect-src` if it
limits that: the zstd decoder is WebAssembly, fetched from a `data:` address inside the
script. Nothing needs `'unsafe-eval'`: the script reads Zarr compressed with zstd, Blosc
(the default of zarr-python 2; not its snappy variant) and LZ4 without it.

### A saved version

A version saved in the web app holds only what changed, over the store it was made from
([docs/LAYER_FORMAT.md](../../docs/LAYER_FORMAT.md)). Given the address of the version's
`layer.json`, the viewer reads the two together:

```html
<cirro-spatial-viewer
  url="https://example.org/datasets/5f1c…/data/layer.json"></cirro-spatial-viewer>
```

A version names what it sits on by dataset ID, so the datasets must be served side by side,
each in a folder named by its ID and laid out as the version's own is: here the viewer looks
for the store's dataset at `https://example.org/datasets/<its ID>/data/`. The datasets of a
project published from Cirro are served that way. An address signed for one file doesn't
work, since the viewer has to read the others too.

## What's in it

- `CheckpointViewer` — the whole viewer from an address, above.
- `SpatialCanvas` / `EmbeddingCanvas` — the deck.gl canvases, with their layers,
  legends, minimap, cell selection (lasso plus the circle/ellipse/square/rectangle
  tools of `selectionShapes`) and shape-annotation editing. `DeckCanvas`, which they mount
  through, is deck.gl's `DeckGL` giving its WebGL context back when it unmounts.
- `CanvasHostProvider` — the contract a host implements to drive them (see below).
- `DataSourceProvider` + `openCheckpoint` — the read surface the canvases render
  through, and the reader that implements it with zarrita and no backend at all: a
  `.zarr.zip` over HTTP Range, or a `.zarr/` folder (`HostSignedFolderStore` when each
  object needs its own presigned URL). A store this app did not save is read as plain
  SpatialData, with its table, image manifests and default displays derived on open. `openCheckpoint` also returns the file's `app_state`, its field
  inventory, the table key it reads (`tableKey`), and its `figures` index (which plots it carries a rendered figure for);
  `DataSource.getPlotFigure(plotId, format)` reads one as a blob, so a host can show the
  saved SVG/PDF/PNG figures without a backend.
  `readShapeAnnotations()` on the same handle returns the store's drawn shape
  annotations as `ShapeAnnotation`s (empty without an `annotations` element), ready for
  the host's `annotations.shapeAnnotations`. `readCellLabels(column?)` returns each
  cell's name (the `obs` index), or an `obs` column's values as text, for a host that
  matches a table of cells from elsewhere to the store's cells. `countGroups(column)`
  returns how many groups a categorical `obs` column has, from metadata alone, and null for
  any other column, plain text included. `worldPerSpatialUnit` is how many of the canvas's
  units one unit of the table's own `obsm/spatial` is drawn as, for a host that states
  lengths: a store may keep microns and draw them among the image's pixels.
  A host that assembles the zarrita store itself — the web app stacks saved versions
  over a base store, with `resolveChain` and `LayeredStore` from `src/stack/` — opens it
  with `openCheckpointStore(store, id)` instead;
  `openZarrStore(target, refreshUrl, folder)` is the store `openCheckpoint` would have
  opened for the same arguments, and `RangeGetReader` the coalescing Range reader behind a
  `.zarr.zip`.
- The display model (`DisplaySpec`, `DisplayEncoding`, `SessionFields`, `ImageInfo`, …)
  and `SPATIAL_ENCODING_DEFAULTS` / `EMBEDDING_ENCODING_DEFAULTS` — the fallbacks the
  canvases apply for absent encoding fields, so a host authoring a display agrees with
  what the canvas will actually render.

## Hosting the canvases yourself

For a host that needs its own controls, editing or persistence, `CheckpointViewer`
(`src/CheckpointViewer.tsx`) is the smallest example of what it assembles:

```tsx
import {
  CanvasHostProvider, DataSourceProvider, SpatialCanvas, openCheckpoint,
} from '@cirrobio/spatial-viewer';

const { source, appState } = await openCheckpoint(url);

<DataSourceProvider source={source}>
  <CanvasHostProvider host={host}>
    <SpatialCanvas
      display={display}
      sessionId={id}
      canvasMode={null}
      annotationTarget={null}
      followDisplayViewport
    />
  </CanvasHostProvider>
</DataSourceProvider>
```

`CanvasHost` is the only seam between the canvases and whoever is hosting them: the
field inventory, the data versions, the theme, the edit gate, and `onDisplayChange` —
the host decides what persisting a display edit means. Cell selection, shape
annotations and snapshot export are optional groups; omit one and the canvas turns
that feature off, affordances included, rather than offering a control that does
nothing. An optional `onView` receives the spatial canvas' world units per screen
pixel as the camera moves, which is what a host needs to draw a scale bar. An optional
`drawHint` words the banner shown while cells are being selected; without it the banner
names the Studio's own annotation and subset controls. An optional `overlayInset` says how
much of the canvas' left and right edges (and, optionally, its top) the host covers with
panels of its own; the legends, overview and hints then keep clear of them while the
canvas still fills its box.

A `DataSource` may also offer `getExpressionMatrix(onProgress?, range?)`: the whole expression
matrix, gene-major (CSC), for host-side statistics over every gene. The checkpoint source
reads the store's `X_csc` mirror when there is one and transposes `X` otherwise, in a
module worker so the page stays responsive; `onProgress` gets the fraction of chunks read.
A dense `X` can hold too many nonzeros to keep in memory: `getDenseMatrixLayout()` gives its
cells and its genes per chunk (null when `X` is sparse), `estimateDenseNonzeros()` samples
how many of its values are nonzero, and `getExpressionMatrix(onProgress, [start, stop])`
reads those genes alone.
The build emits that worker beside the bundle (`dist/assets/matrixWorker-*.js`) and loads
it relative to it. Reads of a `.zarr.zip` coalesce nearby chunk ranges into single GETs,
and a chunk is handed over as soon as its bytes arrive. A read that a dropped connection
fails is retried for about half a minute before the error is reported, or for a second and
a half when the server has never answered.

### No stylesheet

The package ships no CSS. The in-canvas overlays (legends, hints, minimap, loading
cues, notices of a field that couldn't be read) carry their own inline styles, which read the host's theme tokens
(`--color-surface`, `--color-text`, …, as space-separated RGB channels) when they are
defined and fall back to a dark palette when they are not.

An in-canvas settings panel is *not* included — it is host UI. Both canvases take an
optional `controls` slot that receives the canvas-internal state a panel needs
(channels, the live camera, the resolved legend); pass nothing for a bare canvas.

## Peer dependencies — one copy of each

`npm install` adds the peers by itself. `@deck.gl/*` is held to `~9.3.3` because that is what
Viv accepts: with a wider range npm picks a newer deck.gl and the install fails.

`@deck.gl/*`, `@luma.gl/*` and `@math.gl/*` are peers, never dependencies. deck.gl
registers layers on a module-level registry and checks `instanceof` across package
boundaries, so a second copy of any of them silently breaks picking and layer updates.
A fresh npm install gets a single copy. In an app that brings deck.gl versions of its own,
force one — this repo does it with Vite's `resolve.dedupe`:

```js
resolve: {
  dedupe: ['@deck.gl/core', '@luma.gl/core', '@luma.gl/engine', '@luma.gl/webgl', '@math.gl/core'],
}
```

`apache-arrow` is a peer, and `>=17` rather than the `>=13` it used to be, because
`usePolygonBbox` builds Arrow objects and hands them to the host's
`GeoArrowPolygonLayer`: the two must be the *same* copy, and `@geoarrow/deck.gl-layers`
imports `Duration`, which arrow added after 13. A host on 13 therefore cannot serve this
package — it fails at bundle time on that export, or silently hands geoarrow objects from
a copy it does not share. Do not "fix" that by moving `apache-arrow` to `dependencies`:
a nested copy puts a different Arrow on each side of exactly the call this range exists
to protect. The host has to supply one copy `>=17`, deduped with `@geoarrow/*`.

The package is **not** `"type": "module"`: apache-arrow 13 has no `types` export
condition, so a CJS-typed package resolves its `Arrow.dom.d.ts` while an ESM one does
not — which is what lets a consumer still type-checking against an older arrow resolve
these declarations at all. Do not add `"type": "module"`.

## License

MIT (`LICENSE` in this directory), unlike the rest of the repository, which is under the
[Cirro Bio Source Available License](../../LICENSE.md). The build writes the licenses of the
packages bundled into `dist/` to `dist/element/THIRD_PARTY_LICENSES.txt`.

## Releasing

A `v*` tag builds the package, attaches it to the GitHub release as
`cirrobio-spatial-viewer-<version>.tgz`, and publishes that same file to npm (the `npm` job
in `.github/workflows/release.yml`). The version comes from the tag. A version published to
npm can't be replaced, so a fix needs a new tag.

The job signs in by npm
[trusted publishing](https://docs.npmjs.com/trusted-publishers): npm accepts this
repository's `release.yml` as the publisher, and no token is stored. npm allows that to be
set up only on a package that already exists, so the first version is published by hand by a
member of the `cirrobio` npm organization, from the release's `.tgz`:

```bash
gh release download v1.18.0 --repo CirroBio/spatial-data-studio --pattern 'cirrobio-spatial-viewer-*.tgz'
npm login --registry https://registry.npmjs.org/
npm publish ./cirrobio-spatial-viewer-1.18.0.tgz
```

Then, in the package's settings on npmjs.com, add a GitHub Actions trusted publisher:
organization `CirroBio`, repository `spatial-data-studio`, workflow `release.yml`.
