# The web app (`cirro-studio/`)

Spatial Data Studio's web app: a static site, and a front-end-only Cirro OAuth app, that
opens public examples with no account or signs users in with Cirro, reads their
projects' SpatialData stores in place, runs analyses in the browser, and saves each
result as a light version on top of the store. What it does for users is in the guide,
from [Public Data](../docs/guide/public-data.md) on;
the version format is [`docs/LAYER_FORMAT.md`](../docs/LAYER_FORMAT.md). This file is
for working on it.

It follows the [Cirro app kit](https://github.com/CirroBio/Cirro-app-kit) (sign-in, API
calls, permissions, deployment, `tools/scan.py` and its review skill). Its map of a
project borrows from Expression Studio, the bulk RNA-seq app built on the same kit; an
opened item looks like Spatial Data Studio itself, the tissue edge to edge with its
controls in drawers over it, and its display settings are the Studio's own panel (the
Studio being the Analysis Workspace's code: `frontend/` and `backend/`).

## Run it

```bash
npm install          # at the repo root: one workspace with packages/*, frontend and this app
npm run dev:studio   # http://localhost:5171
npm --prefix docs-site run docs:dev -- --port 5180   # optional: the docs the app links to
```

The app links to its docs at `about/`, where the deployed site serves them. The dev server
passes `/about/` on to the docs dev server on port 5180 (`vite.config.ts`), so with that
running the links open this checkout's docs; without it they fail.

The port is fixed because Cirro's development registration on dev.cirro.bio (the `dev`
entry in `public/tenants.json`) lists `http://localhost:5171` as this app's redirect URI.
That registration isn't discoverable, so the app needs its client ID, and no client ID is
kept in the repo: put it in `cirro-studio/.env.local` (ignored by git), which the dev server
reads.

```bash
echo 'VITE_TENANT_CLIENT_IDS=dev:<client id>' > cirro-studio/.env.local
```
**Public projects** need no sign-in. A public project is a Cirro publication: a project
of static copies of Cirro datasets in a public bucket, written by `cirro-publish`
([Cirro-publish-data-objects](https://github.com/CirroBio/Cirro-publish-data-objects)),
and the app lists everything in it. Or it is a folder of zipped checkpoints with an
`index.json` at its root (`src/data/indexFolder.ts`; the format is
[`docs/CHECKPOINT_FORMAT.md` §8](../docs/CHECKPOINT_FORMAT.md#8-indexjson--a-collection-of-checkpoints)),
each entry a dataset of one file; Settings tries a publication's `catalog.json` first,
then `index.json`. Which public projects a browser lists is that
visitor's own setting, kept in `localStorage` (`src/data/publicProjects.ts`; Settings in
`src/app/Settings.tsx`): it starts with Spatial Data Studio's own,
`published/spatial-data-studio` in the public bucket (`DEFAULT_PUBLIC_PROJECT`), and any
publication can be added by its root's address or dropped. Each one is listed by its
publication's project ID and name, beside the user's Cirro projects once they log in, and
opens as a `PublicProject` (`src/data/publicProject.ts`), read-only, with versions saved in
this browser and filed under the project they were made in (`src/data/browserStore.ts`, which
a Cirro project the user can only read uses too: see `Collection.access`). Publishing a dataset into
Spatial Data Studio's publication is what makes it part of the default public data.

**A store opened by its address** (`?open=<URL-encoded address of a .zarr.zip>`,
`OPEN_PARAM` in `src/app/route.ts`, kept through every navigation) is a read-only project
of that one store. `openedStoreProject` (`src/data/publicProjects.ts`) knows it by its
address without the query, so a presigned link signed again finds the versions saved on
it; `storeIndex` (`src/data/indexFolder.ts`) reads it as a folder of one checkpoint; and
`OpenedStore` (`src/app/App.tsx`) shows only its item page, under a shell with no
project picker, map or Settings, titled by the store's own `app_state.name` when it has
one. It never starts a Cirro session, and logging in opens a tab of its own.
[docs/guide/link-a-dataset.md](../docs/guide/link-a-dataset.md) is the user's side.
`src/cirro/cirro-publication.ts` is that repository's publication shim, copied in
unchanged (never edit the copy; change the canonical file there). Through it a
publication answers the same calls as a Cirro project (`src/cirro/datasetReader.ts`), so a
dataset's Folder tags file it on the map, and its `credit.<field>: <value>` tags (source,
publisher, license, what was changed) are shown as its credit, as a Creative Commons
license asks. A publication that doesn't answer is listed in Settings as not reachable,
with the shim's error ("Not published: v2/project.json" before it exists). The About links go to `about/` beside
the app, which only the assembled site has (`.github/workflows/docs.yml`); the gallery
build links to the deployed site's.
`npx vite --port <other>` runs it elsewhere for public data alone; sign-in only returns to
5171.

```bash
npm run test:studio                     # vitest
npx tsc --noEmit -p cirro-studio        # typecheck
npm run build:studio                    # cirro-studio/dist
npm run build:studio:gallery            # cirro-studio/dist-gallery, for the Cirro App Gallery
```

One test (`src/stack/python.test.ts`) writes a two-version stack with the browser code
and reads it back with anndata and spatialdata through
`backend/app/persistence/sds_layers.py`. It needs
the repo's Python environment (`.venv-introspect`, see
[`DEVELOPMENT.md`](../DEVELOPMENT.md#local-dev-environment)) and skips itself without it,
as in CI.

## Layout

```
src/main.tsx        boot: the gallery build starts from the gallery; otherwise a store opened
                    by its address on its own, or refuse to run framed, load tenants.json,
                    sign in, start the app
src/auth.ts         oidc-client-ts against the tenant's authorize page (openid scope,
                    PKCE, sessionStorage, client ID from the tenant by callback URL);
                    signInState.ts is what needs no library
src/tenants.ts      the tenants the log-in box suggests (tenants.json), a typed or linked Cirro
                    address, and where a page load starts
src/app/            shell, which starts the zstd decoder's download with the item page's
                    code (App.tsx), URL routing (route.ts), the catalog store (catalog.ts:
                    a public project's datasets listed 12 at a time, being static files, and
                    a Cirro project's 4, being API calls), the
                    project model (library.ts: stages, stores with their versions, figures,
                    lineage links), the studio context (studio.tsx)
src/cirro/          everything that talks to Cirro: the project as a Collection
                    (cirroCollection.ts: datasets, version uploads, pipeline links and
                    upload data types, both matched by name), reading a dataset's record,
                    manifest and files from a project or a publication (datasetReader.ts),
                    the publication shim (cirro-publication.ts, a copy; see above),
                    the Cirro App Gallery's adapter and client (cirro-gallery-sdk.ts,
                    cirro-gallery.js and its types, copies) and the session made from
                    them (gallerySession.ts), the catalog sheet (catalogSheet.ts),
                    provenance notes, error wording
src/data/           the Collection interface both sources implement, discovery of stores,
                    runs and images from a file listing (discover.ts, which applies the
                    workflow's own nextflow/data_types.json), public projects (the
                    visitor's list, publicProjects.ts; one opened, publicProject.ts, read
                    from a publication or an index.json folder, indexFolder.ts) and
                    browser storage (idb.ts)
src/stack/          writing a version: the Zarr v3 writer, the AnnData editor and the
                    version's files. Reading one is the viewer's (packages/viewer/src/stack/)
src/workbench/      an opened stack: its draft, edits into it, reopening, saving. Tabs share
                    the stored draft: each edit, save or discard takes a Web Lock for the
                    dataset and first takes up what another tab stored
src/map/            the home map (stages as bubbles) and an open stage: its items as a tree
                    of folders with facts in words (browse.ts, pure and tested;
                    StageTree.tsx) beside the stages' minimaps (StageView.tsx)
src/item/           an opened item: the store page (its views as tabs in ViewTabs.tsx,
                    the canvas tools beside them in ViewTools.tsx, history, the
                    unsaved-changes bar), the image page (OME-TIFF via Viv), the run
                    page, and the frame they share (ViewFrame.tsx: the view edge to edge,
                    the tasks and Display drawers over it, the bar over its top);
                    landing.ts is where a link naming a dataset but no item goes;
                    displayState.ts is how each opened store is being looked at, and
                    cellFilter.ts which of its cells (FilterControl.tsx sets it)
src/tasks/          the drawer's tasks, grouped by question in TaskList.tsx, and their
                    panels, each writing into the draft; an analysis keeps its run
                    and opens its report
src/reports/        each analysis's report, drawn from the result kept in uns (store.ts
                    writes and lists results; ReportView.tsx opens one by its kind; nextSteps.ts is
                    where each kind leads; effect.ts is how the gene tests' reports put the size of a
                    difference, and what a report kept by an earlier version got wrong); the
                    Composition view's comparison across a column draws the sections of
                    its report (CompositionReport.tsx) live
src/analysis/       the analyses, run in a Web Worker (ops.ts is the table of operations;
                    client.ts hands the expression matrix over as a transferred copy, which
                    the worker normalizes in place: clustering holds it twice, until its PCA
                    is made); blocks.ts, the per-gene tests, shared among a few workers a
                    block of genes at a time, whether the matrix is held or too large to be;
                    composition.ts, a
                    count and a test per pair of groups, runs on the page
src/charts/         SVG charts (volcano, heatmap, dot plot, bar list, stacked bars,
                    histogram, scree) and the tissue thumbnails reports draw
src/figures/        figure specs in uns, and SVG/PNG/PDF export; a PDF's text is set in the fonts
                    of fonts/ (pdf.ts), as jsPDF's own lack characters such as ≥ and α
src/workspaces/     Analysis Workspaces on chosen items: Cirro's
                    side (cirro.ts: the environment, mounts, sizes, the per-user limit),
                    the top-bar button and sheet (Workspaces.tsx, loaded only for a
                    signed-in project), the form (NewWorkspace.tsx), and what an item
                    asks for (request.ts)
src/add/            the Add Data page: per stage, the `cirro upload` command for this
                    Cirro and project (uploadCommand.ts) and the pipelines that make that
                    stage's data, each linking to Cirro's launch form
public/THIRD_PARTY_LICENSES.txt  the licenses of code and fonts copied into src/, at the
                    root of both builds; add a project's here with what is copied
deploy/tenants.json the tenants the published site serves
cirro-permissions.json  what the registration grants, and why
cirro-app.json      the gallery build's manifest: its entry, protocol, Cirro API use,
                    the one outside site it reads (public projects) and its icon
                    (public/favicon.svg)
```

The Python reader for versions, `backend/app/persistence/sds_layers.py`, lives in the
Studio's backend, which opens versions through it; it also runs on its own (open a
stack in place, or flatten it).

`@cirrobio/spatial-viewer` (`packages/viewer`) draws the canvases and reads the stores. It
resolves to its sources, as it does for the Studio frontend, and is given the composed
stack through `openCheckpointStore`.

`@cirrobio/studio-ui` (`packages/studio-ui`) is the Studio's display settings panel. The
canvas hands it to `LensCanvas.tsx` through its `controls` slot, which docks it in the
Display drawer with a portal. It is styled with Tailwind, which this app runs only for
that package (`tailwind.config.js`, `src/styles/studio-ui.css`): preflight is off so the
app's own pages keep `src/styles`, and `studio-ui.css` applies what the panel needs of it
inside elements with the `studio-ui` class. See
[`packages/studio-ui/README.md`](../packages/studio-ui/README.md).

The palette is the Studio's (`frontend/src/index.css`): `src/styles/tokens.css` carries the
same colors as the app's `--sds-` tokens and as the Studio's own `--color-*` RGB channels,
which the viewer's on-image legends and overview and the settings panel read. A change to the Studio's palette
is a change to make there too.

## Connecting a tenant

The app gets its client ID from each tenant by its callback URL (dynamic client
registration, `src/auth.ts`), so the published site needs nothing built in for a tenant.
To connect one:

1. A tenant admin registers a **Public App** with redirect URI
   `https://spatial-studio.apps.cirro.bio` (exactly, with no trailing slash: the app
   is served at the domain's root, `src/signInState.ts`), **discovery enabled**, and
   the permissions in `cirro-permissions.json` as project permissions, and approves it. A registration without discovery works only
   with its `clientId` in the tenant's `deploy/tenants.json` entry.
2. `deploy/tenants.json` lists the tenants the log-in box suggests, each an `id`, a
   `name` and a `url` (the tenant's web address). The box suggests the entries whose
   name, id or address match once three characters are typed, takes the address of a
   Cirro the file doesn't list, or only the first part of one under `cirro.bio`, and
   remembers the last choice. Logging in to one works once it has registered the app. The
   file is public, so it names only Cirro's own tenants. The Pages workflow checks every
   entry and copies the file over the development one.

   A link's `tenant` opens a listed `id`, and a Cirro this browser has chosen or is logged
   in to. Any other directly under `cirro.bio`, by its first part or its whole address, opens
   once the visitor presses **Log in** on a page that shows the address; nothing is asked of
   it before. The rest are refused, since a link could name a look-alike.
3. Before asking a tenant's admins to approve it, run the kit's scanner and review
   skill. The app kit's deploy skill describes the request itself.

   ```bash
   python3 ../Cirro-app-kit/tools/scan.py cirro-studio
   ```

   It reports two medium findings, `unpinned-cirro` for `@cirrobio/spatial-viewer: *` and
   `@cirrobio/studio-ui: *`. Those are the workspace siblings (`packages/viewer` and
   `packages/studio-ui`), resolved to their sources by the Vite aliases rather than
   installed from npm, so there is no published version to pin.

The site is served from github.io, an origin other sites share, so tokens stay in
sessionStorage. A new tab signs in again, and nothing else on github.io can read the
tokens. Served from an origin of its own (a custom domain), the app kit allows keeping
the login in localStorage, shared by every tab, once the tenant's admins have shortened
the refresh-token lifetime on the app's client; the registration has no field for it.
GitHub Pages can't send a `frame-ancestors` header, so `main.tsx` refuses to run inside
another page's frame, except for a store opened by its address: that page starts no Cirro
session and reads no stored login, so a page framing it has nothing to act on.

## Workspaces

**Open in an Analysis Workspace** and the top bar's **Workspaces** start Cirro workspaces from
Cirro's Spatial Data Studio environment (`cirro-spatial-data-studio`, found by name,
`Cirro/spatial-data-studio`, where the ID differs), which runs this repo's Docker image.
Each item brings its datasets, a saved version every dataset beneath it, mounted
read-only at `$HOME/datasets/<folder>` with the folder named for the dataset (`mountsFor`
in `src/workspaces/cirro.ts`). A version names its parent by dataset ID, so the
workspace also gets `SDS_CIRRO_DATASETS`, a JSON map from each dataset ID to its folder,
which the Studio's backend reads (`backend/app/config.py`) to assemble the stack
([docs/LAYER_FORMAT.md](../docs/LAYER_FORMAT.md#in-an-analysis-workspace)).

The rest follows the app kit's workspace guide:
- **Naming.** Workspaces carry no tags, so the app names its own
  `spatial-data-studio / …` and leaves a provenance note on each.
- **Lifecycle.** Auto-stop is two hours, with Extend to postpone it. Each workspace opens
  in a new tab, with a fresh connection URL every click.
- **Limits and changes.** Cirro's per-user limit is read from its refusal, with an offer
  to delete a workspace. A stopped workspace's datasets change in place: `updateWorkspace`,
  then start.
- **Sizes.** Machine sizes are the environment's default CPU and memory times 1, 2 or 4.
- **Loading.** The code loads only for a signed-in project (`Shell.tsx` lazy-loads
  `Workspaces.tsx`), so the examples never download the Cirro client for it.
- **Permissions.** The workspace permissions are optional in `cirro-permissions.json`.
  A registration without them gets Cirro's refusal, worded by `describeError`.

## Deploying

`.github/workflows/docs.yml` builds the app with the docs site and publishes it at the
site's root, with `deploy/tenants.json` as its `tenants.json`;
the docs are its About section, under `/about/`.
Merging to `main` deploys it. No release tag is involved: the app doesn't ship in the
Nextflow workflow's viewer bundle. Its gallery build waits for one
([below](#in-the-cirro-app-gallery)).

## In the Cirro App Gallery

The same app also runs as an app in the
[Cirro App Gallery](https://github.com/CirroBio/Cirro-app-gallery), which runs a static
build saved as a dataset in a sandboxed frame and makes every Cirro request for it.
`npm run build:studio:gallery` (Vite's mode `gallery`) writes that build to
`cirro-studio/dist-gallery/`, with `cirro-app.json` at its root: upload the folder's
contents as a dataset tagged `cirro-app`, or run it from the gallery's builder page.
`GALLERY_BUILD` (`src/app/appInfo.ts`) is the one switch; the standalone build has no
gallery code in it, and the gallery build has no sign-in, tenant list or analytics.

What changes inside the gallery:
- **Starting.** `main.tsx` skips the frame guard and sign-in, and builds the session from
  the gallery's context and data source (`src/cirro/gallerySession.ts`), opening on the
  project the app was launched in, with the tenant's web address from the context. The
  launch link can name the app's own parameters (`route.ts`; any others are left out), so
  another gallery app can open a dataset, in any project:
  `#/launch/<tenant>/<project>/<app>?project=…&dataset=…&section=item`.
  `openLinksInGallery()` sends links to other sites (Cirro's pages among them) through
  the gallery's `openUrl`, since the sandbox opens no tabs. Opened outside the gallery,
  the build says so and links to the app's own site.
- **Light only.** The gallery is light only, so the build sets `data-theme="light"` on
  `<html>`, which `tokens.css` and the canvases' theme (`src/item/LensCanvas.tsx`) put
  before the system's dark theme.
- **Requests.** `cirro-gallery-sdk.ts` gives a `DataService` whose calls go through the
  gallery, and a `FileService` that turns a dataset file's storage address into its
  address in the sandbox, with no signing request. The gallery asks the user before a
  write (once per project: a version, its note, the catalog sheet) and before creating,
  starting or deleting a workspace. When the user says no, the error says so
  (`isUserRefusal` in `session.ts`, which reads the adapter's errors and those of the
  gallery client's own calls, such as `createDataset`, by shape) rather than naming a
  missing permission.
- **Saving a version.** The gallery's `createDataset` uploads the files, in place of
  `uploadDataset`, credentials and `uploadFile`; the app then adds its provenance note
  and polls the dataset until it is COMPLETED, as it does standalone. It reports no
  progress.
- **The catalog.** What opening a project finds is written to the catalog sheet only
  after the first version saved there this visit, so opening a project never asks to
  change it. Until then nothing is written, and the next visit finds it again.
- **Workspaces.** Opening one asks the gallery's `openWorkspace`, which connects itself.
- **Roles.** The gallery refuses `users.*`, where roles are read, but its `listProjects`
  says which projects the user can only view: those are read-only (`projectAccess`), so
  nothing that would change them is offered. One whose role the gallery doesn't know, or
  any in a gallery too old to say, counts as writable until a save is refused.
- **Left out.** The user is named by username only. There is no logging out: the gallery
  owns the sign-in.
- **Public data.** The gallery can open the app on a publication, with nobody signed in:
  its context says `user.loggedIn: false` and gives `''` as the tenant's address. The
  session's `signedIn` is then false. Its projects are read-only (`projectAccess`), so
  nothing offers to add to them, versions are saved in the browser, and no dataset has a
  page in Cirro. The shell lists the projects as public ones and, unlike the standalone
  build's, offers no log-in (`src/app/Shell.tsx`). The gallery clears what an app keeps in
  the browser when a different app opens.
- **Icon.** `cirro-app.json` names `favicon.svg` (from `public/`, in the build's root) as
  the icon the gallery shows on the app's card and in its catalog list.
- **Outside sites.** `cirro-app.json` lists only `https://published.cirrodata.io`, the
  default public projects. A public project the user adds on another site is blocked by
  the gallery's security policy.
- **Script rules.** The gallery runs scripts and workers only from the release's own
  files: no inline scripts, no `eval` or `new Function`, and no code from a `blob:` or
  `data:` address. The app's two workers (`src/analysis/worker.ts` and the viewer's
  `matrixWorker.ts`) load from files in the build. OME-TIFF images decode on the main
  thread, with no geotiff decoder `Pool`.
  - **zstd.** zarrita (its own copy and Viv's) reads zstd chunks with numcodecs' zstd, an
    Emscripten build that makes functions with the `Function` constructor. The Studio
    writes its checkpoints' images with zstd. So the gallery build points
    `numcodecs/zstd` at the viewer's `packages/viewer/src/data/zstd.ts` (`vite.config.ts`),
    which decodes the same chunks with zstddec, the C library compiled to WebAssembly
    without such bindings, as the `<cirro-spatial-viewer>` script does. zstddec fetches its
    WebAssembly from a `data:` address, which the gallery's `connect-src` allows. The
    standalone build keeps numcodecs' zstd.
  - **Blosc and LZ4.** numcodecs' blosc and lz4 are the same kind of build. Blosc is
    the default compressor of zarr-python 2. The gallery build points both at
    the viewer's `blosc.ts` and `lz4.ts`, beside `zstd.ts`: decoders in plain JavaScript,
    which read every Blosc 1 compressor except snappy.
  - **Unreached.** Three more dependencies bundle code that breaks the rules, but the app
    never reaches it:
    - `@geoarrow/deck.gl-layers` 0.3 builds its earcut worker from a blob, through
      threads.js. It does that only when `earcutWorkerUrl` is set, and the app's one
      polygon layer sets it to `null` (`usePolygonBbox.ts` in `packages/viewer`).
    - loaders.gl's `WorkerThread` wraps a worker's address in a blob. The app uses no
      loader that runs on a worker.
    - apache-arrow 18's `createIsValidFunction` calls `new Function`. Only builders made
      from JavaScript values (`vectorFromArray`, `makeBuilder`) call it. The app builds
      its tables from typed arrays (`makeTable`, `makeData`), which use no builder.

  A dependency upgrade, or a new use of any of these, can bring that code back into use.
  To find it again, search the gallery build for `createObjectURL`, `new Function`,
  `=Function` (Emscripten's form) and `importScripts`. Before each release, open the build
  in the gallery in Chrome, load a checkpoint's image, and check the console for
  content-security-policy errors. The gallery's `npm run headless` can run the build
  without a Cirro account, but its stand-in tenant has no spatial data. The built-in
  browser in Claude's desktop app can't run the gallery's service worker.

`src/cirro/cirro-gallery-sdk.ts`, `cirro-gallery.js` and `cirro-gallery-types/` are
copies from the gallery's repository (`client/sdk/` and the built `client/dist/`); as with
the publication shim, never edit the copies.

Each `v*` tag publishes the gallery build. `.github/workflows/gallery.yml` builds it from
the tag, scans `cirro-studio/` and `packages/` with the Cirro App Kit's `scan.py`, attests
it, adds it to the `gallery-releases` branch as `releases/<tag>/` with
`scripts/publish_gallery_release.mjs` (the App Kit's publishing tool), then starts
`docs.yml`, which serves the branch at `/gallery/`. A published release is never changed.
A project lists the app through a pointer: a dataset tagged `cirro-app` holding only this
`cirro-app.json`.

```json
{ "source": { "url": "https://spatial-studio.apps.cirro.bio/gallery/", "release": "latest" } }
```

To pin a release instead, set `release` to its tag and `sha256` to the fingerprint the
workflow run's summary prints. The github.io address won't do: it redirects over http,
which the gallery can't follow.
