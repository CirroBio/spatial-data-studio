# Spatial Data Studio — project rules

## Keep the docs current (always)

Documentation is split by audience, and **every change keeps the relevant file
accurate in the same commit** — a PR/commit that changes behavior but leaves a doc
stale is incomplete.

- `README.md` is a **short orientation only**: the pitch, where to use the app (the web
  app's address), the Docker command for running an Analysis Workspace yourself, and
  links into the rest of the documentation. A change to the run command updates it; a
  feature change does not belong here. Keep it brief — do not grow it back into a
  feature manual.
- `docs/guide/` is the source of truth for the **user-facing** app: what it does, panel
  by panel and flow by flow, one page per part, in the order a new user needs them —
  `README.md` (what it is and which part you need); `public-data.md` and `cirro.md` (the
  web app's two ways in), then `find-a-dataset.md`, `look-at-a-section.md`, `analyze.md`
  and `link-a-dataset.md` (the web app, the same for both); `analysis-workspaces.md` and
  `docker.md` (the Analysis Workspace); `viewer.md` (the viewer on its own, the advanced
  case); and `glossary.md` (the words the guide uses in a particular sense). A change
  that adds, removes, or alters a user-facing capability or a user-facing panel/flow
  updates the page that covers it. If a UI change materially alters a panel shown in one
  of its screenshots (`docs/images/*`), refresh that screenshot too. A new term of art,
  or a change to what one means, updates `glossary.md`. File-level detail (file names,
  extensions, store paths, matching rules) goes in a `<details>` block after the plain
  account it qualifies, which renders folded both on GitHub and on the site; never put a
  heading inside one.
- `DEVELOPMENT.md` is the source of truth for the **developer-facing** detail:
  architecture, repo layout / where-to-change-what, the local dev environment, and the
  test suite / offline CLI. A change to any of those updates `DEVELOPMENT.md` (and
  `DESIGN.md` / `docs/CONTRACT.md` where the design or API contract also moves) in
  the same commit.

When in doubt, skim all three before committing and fix anything they now misstate. Do
not fold developer detail into `docs/guide/`, and do not leave user-facing feature
changes out of it.

The three parts have one name each, in the docs and in the UI alike: **the web app**
(`cirro-studio/`), **the Analysis Workspace** (the server app, `backend/` + `frontend/`,
whether Cirro runs it as a workspace or someone runs it with Docker; "the Studio" is
its name in the code only), and **the viewer** (a saved checkpoint opened with no
backend, or embedded in another page). The web app comes first wherever the docs
introduce the product.

The documentation site (`docs-site/`) publishes the files above **unmodified** — it
points VitePress at the repo root, so the markdown in the repo *is* the site. Never
copy or paraphrase `README.md`, `docs/guide/`, `DEVELOPMENT.md`, `DESIGN.md` or
any component README into `docs-site/`; pages there may only add site-specific material (navigation, the
landing page, the live-viewer demos). The landing page
(`docs-site/index.md` → `.vitepress/theme/components/LandingPage.vue`, served at the docs site's root, the About section at `/about/` on Pages)
is presentation: it orients a reader and routes into the docs, and every fact it states
must already be stated — and stay stated — in the repo markdown it links to. A change
that makes the landing page wrong is fixed on the landing page *and* in whichever doc
owns the fact; `README.md` keeps its own orientation job at `/overview`. Adding, renaming or moving a published `.md` updates the sidebar in
`docs-site/.vitepress/config.mts` in the same commit — the build's dead-link check fails
otherwise. `<ViewerEmbed>` may appear only in pages under `docs-site/`, never in
published repo markdown, which has to stay readable on GitHub.

The site's chrome is **shared with prompt-nb's `docs-site/`**, so the two Cirro
documentation sites read as one shelf: `theme/style.css` (the Cirro palette and
typefaces), `theme/components/SiteBrand.vue` (the Cirro-wordmark-and-product header
lockup), `theme/components/Layout.vue` (that lockup plus the brand rule above the nav)
and `theme/assets/cirro-*.png` are the same files in both repositories. Changing one of
them here is a change to make there too.

## Keep run.sh / stop.sh current (always)

`run.sh` is the local dev launcher (backend `uvicorn` + frontend `npm run dev`);
`stop.sh` stops what it started (reads `.run.pids`, kills each process group).
If a change alters how the app is launched, configured, or stopped — the venv
path/name, required env vars, the backend start command or port, the
data/checkpoint directories, how the frontend is started, or how the two
processes are tracked/killed — update `run.sh` and/or `stop.sh` (and the "Local
dev environment" section of `DEVELOPMENT.md`) in the same commit. A change
that leaves `run.sh` unable to boot the app, or `stop.sh` unable to stop it, is
incomplete.

## Nextflow code must pass the official linter (always)

Every `.nf` script and `nextflow.config` in the repo must lint clean with Nextflow's
own linter. Run it over the whole `nextflow/` tree before committing a change that
touches any of it:

```bash
nextflow lint nextflow/
```

A change that leaves an error is incomplete — fix the code, not the report. The linter
is also the formatter (`nextflow lint -format`), so it is the arbiter of layout too;
don't hand-argue with its indentation.

## Tag a release when the SPA changes (always)

The Nextflow workflow does not build the viewer. `nextflow.config`'s `viewer_dist`
defaults to the `viewer-dist.tar.gz` attached to the **latest GitHub release**, which
`.github/workflows/release.yml` builds and uploads on every `v*` tag push. That archive
is the only SPA a run launched from a fresh clone can obtain — `frontend/dist` is
gitignored — so **an SPA change that is merged but not tagged does not reach a workflow
run.** Cirro runs the workflow straight from the repository, so "merged to main" is not
the thing that ships it; the tag is.

A change that alters what the built SPA does needs a new `v*` tag to take effect:

- anything under `frontend/`, `packages/viewer/` or `packages/studio-ui/` that changes
  rendered behavior, and
- anything that changes what the SPA reads out of a checkpoint — the `viewer/` sidecar
  layout, `VIEWER_SIDECAR_VERSION`, the GeoParquet/CSC mirror shape, or the checkpoint
  schemas in `backend/app/schemas/checkpoint/`, since a viewer that predates the change
  will refuse or misread a store written after it.

Backend-only, docs-only, and `nextflow/`-only changes do not.

The tag also publishes the web app's Cirro App Gallery build
(`.github/workflows/gallery.yml`; `cirro-studio/README.md`), while the web app itself
deploys from `main`. A web-app change reaches the gallery only with the next tag.

Tag from `main` once the change has landed there, and let the workflow attach the asset:

```bash
git tag v1.2.3 && git push origin v1.2.3
```

Two obligations that come with the tag. Bump the `version` in the root `package.json`,
`frontend/package.json`, `packages/viewer/package.json` and
`packages/studio-ui/package.json` to match it in the same commit as the change — a tag whose name disagrees with the manifests makes the shipped
bundle unidentifiable. And when a checkpoint-format change is what forced the tag, say
so in the release notes: pinning `--viewer_dist` to an older asset is the documented
escape hatch (`nextflow/README.md`), and it only works if the incompatibility is
findable.

## Reuse code elements (always)

Before adding a new function, class, component, hook, endpoint, or other
distinct code element — backend or frontend — search for an existing element
that already does something similar and adapt it (e.g. a new parameter or
flag) instead of writing a new one. A new element is justified only when the
behavior is substantively different, not merely a variant of an existing one.
Example: the obs column picker (`ObsFieldSelect`) is shared by Color By and Draw
Label, with the `creatable` prop covering their difference.

## Every function declares its provenance (always)

Every function the app exposes must define two attributes — `citation` (a text
reference) and `documentation` (a URL) — surfaced in the picker and enforced by
`backend/test_e2e.py` (the registry round-trip asserts both are non-empty for
every entry). Populate them by *source*, never by hardcoding per introspected
function:

- **External (library) functions** — squidpy, scanpy, spatialdata-io, and any
  future reflected library. Do **not** set these per function. Add/keep the
  library's entry in `backend/app/registry/library_meta.yaml`: `citation` is the
  library's own reference (appropriate for the library as a whole); `doc_url` is a
  template whose `{path}` is filled with each function's dotted path, so the link
  lands on *that function's* page in the library's docs. Every reflected function
  from the library then inherits both automatically. Adding a new library to
  `library_catalog.yaml`/`introspect.py` means adding one `library_meta.yaml`
  entry — nothing per function.
- **Custom functions** (`registry/custom/`) — set both on the class: `citation`
  points to where the method came from (a paper, online post, or tutorial; for
  an original method, say so), and `documentation = custom_doc("<anchor>")`
  (from `custom/_docs.py`) points to that method's section in
  `backend/app/registry/custom/README.md`. That README section must be written to
  explain what the method does in terms a user understands; keep its heading's
  GitHub anchor in sync with the `custom_doc(...)` anchor.

## Orientation

- Backend: FastAPI (`backend/app`). Operations are discovered by reflecting the
  supported libraries (squidpy wholesale; scanpy/spatialdata-io via
  `library_catalog.yaml`); never hardcode a library function name. Parameter knowledge lives in
  the Parameter Term Dictionary (`backend/app/registry/terms.yaml` + `dictionary.py`),
  keyed by parameter term, not by function.
- Frontend: React + TS + Vite + Tailwind + Radix + deck.gl (`frontend/src`).
- App state persists in `sdata.attrs["app_state"]`; compute mutates the object in
  place under a per-session write lock (audit-log model, no undo).
- Verify changes empirically: `backend/test_e2e.py` for the backend round trip;
  `npx tsc --noEmit -p tsconfig.app.json && npm run build` for the frontend; and
  drive the live UI in a browser for UI changes.
