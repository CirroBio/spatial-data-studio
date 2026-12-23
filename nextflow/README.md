# Spatial data workflow (Nextflow)

Point it at a folder. It finds the spatial datasets inside — Xenium, Visium, Visium HD,
MERSCOPE, CosMx, Curio, Steinbock, MCMICRO, or a SpatialData store some other program
wrote — loads each with the right reader, runs that data type's preprocessing recipes,
and publishes the results in a tree mirroring where they were found, plus a MultiQC
report over the whole run and a browsable viewer.

This is the repo's only workflow entrypoint.

```bash
nextflow run nextflow/main.nf -profile docker --input /data/experiments
```

## How it decides what to do

Nothing in `main.nf` knows about any particular data type. Recognition patterns, reader
names, preprocessing recipes and which parameter applies to which type all live in
[`data_types.json`](data_types.json), which conforms to
[`data_types.schema.json`](data_types.schema.json). Adding support for a format is an
edit to that one file.

| Data type | Recognised by | Preprocessing |
| --------- | ------------- | ------------- |
| 10x Xenium | `experiment.xenium` | QC → filter → normalize → log1p → PCA → neighbors → UMAP (2D + 3D) → Leiden → markers → cellular neighborhoods |
| 10x Visium HD | `binned_outputs/`, `segmented_outputs/`, `*feature_slice.h5` | scanpy Visium path (with HVG selection) → cellular neighborhoods |
| 10x Visium | `spatial/scalefactors_json.json` + a count matrix, and *not* `binned_outputs/` | as Visium HD |
| Vizgen MERSCOPE | `detected_transcripts.csv` + `cell_by_gene.csv`/`cell_metadata.csv` | as Xenium (same modality: targeted panel, cell resolution) |
| NanoString CosMx | `*exprMat_file.csv`, `*metadata_file.csv`, `*fov_positions_file.csv` | as Xenium |
| Curio Seeker | `anndata.h5ad` + `Metrics.csv`/`cluster_assignment.txt` | as Visium (whole transcriptome) |
| Steinbock | `cells.h5ad` + `ome/` + a masks folder | z-score → PCA → neighbors → Leiden → UMAP, then neighborhoods |
| MCMICRO | `quantification/` + `markers.csv` + `registration/`/`dearray/` | as Steinbock |
| SpatialData store | a `*.zarr.zip` file or `*.zarr` folder, by name | none: read and published as is |

### How each result opens in the viewer

The published checkpoint carries the display it opens on, and the catalog sets it per
type. Every type opens with cell boundaries on (`points+shapes`: the markers become the
real cell outlines once you zoom in far enough, and stay markers for a type whose shapes
are not polygons, such as Visium spots), coloured by the column that says the most about
the tissue:

| Coloured by | Types | Why |
| ----------- | ----- | --- |
| `--neighborhood_key` (`cellular_neighborhood`) | Xenium, MERSCOPE, CosMx, Steinbock, MCMICRO | Cell resolution: the recurring niches are what the spatial view is for, and the clusters are one click away. |
| `--cluster_key` (`leiden`) | Visium, Visium HD, Curio | A spot or bead is already a mixture of cells, so its cluster *is* the tissue domain. |

CosMx carries its segmentation only as one mask image per FOV, so reading it traces the
masks into outlines (`cell_boundaries`). Steinbock and MCMICRO carry masks the same way
and are not traced yet, so they stay markers at every zoom.

Rename either column and the display follows it — the catalog names the parameter, not
the column. With `--preprocess false` the boundaries still come on but the colouring is
left as read, since neither column exists without the recipes that write them. A
SpatialData store, which has no recipes, is always coloured as read.

The **Embeddings** view is configured too, on the UMAP the recipes compute (the obsm
picker in its controls switches to the 3D UMAP or the PCA, and the 3D toggle turns the
view into an orbit). It has to be written into the checkpoint here: no embedding
exists when the dataset is first read, and a viewer opening a checkpoint that lacks the
view can only rebuild it by hand, for that browser session only.

A **SpatialData store** is one some other program already wrote: an instrument's own
export, spatialdata-io, or a previous run of this workflow. It has no recipes, because a
store says nothing about the assay that made it; the checkpoint is published as read,
for analysis in the app. Reading it brings it into the shape the viewer opens:

- **Points are not read.** Nothing draws them, and an instrument export can carry tens of
  GB of transcript points, more than the rest of the store together; they are not even
  unpacked. The Xenium, MERSCOPE and CosMx readers leave transcripts out for the same
  reason.
- **`--table` picks the table to open on**, for a store holding several. Otherwise it is
  the store's first, by name, which is not necessarily the table of cells.
- **Cell coordinates stored as a data frame** (`X`/`Y` columns in `obsm['spatial']`)
  become the array the viewer reads.
- **Coordinates local to each region are stitched.** A table spanning several regions
  (the wells of a plate, the fields of view of a slide) may hold each cell's position
  relative to its own region. When the positions fit their regions that way and not as
  world coordinates, the world ones are written beside them as `obsm['spatial_<system>']`
  and drawn instead, so the regions are laid out rather than stacked on one origin.

The published checkpoint is rewritten whole, with the store at the archive root, so a
store that arrived nested one folder down inside its zip opens directly.

Steinbock and MCMICRO measure **protein intensity**, not transcript counts, so they take
a path with no `normalize_total`/`log1p` and no highly-variable-gene selection — those
assume counts. See `backend/app/recipes/25_cluster_protein_intensities.json`.

**Only the Xenium defaults have been executed against real data.** Every other entry
carries `"validated": false` in the catalog: its patterns and recipe are reasoned from
`spatialdata_io`'s own format constants and the standard analysis path for the modality,
but no run has proven them. Treat them as a starting point.

### Discovery

With `--recurse` (the default) the input tree is walked and every folder matching a
catalogued type becomes a dataset. Matching is **greedy** — a folder that is recognised
is not descended into, so a format that nests its own sub-outputs yields one dataset
rather than several. When two types match the same folder the more specific one wins, so
a Visium HD run does not also register as the Visium-shaped matrix it contains.

A type recognised by name alone (`detect.name` in the catalog) can match a file as well
as a folder: each `*.zarr.zip` is a SpatialData store of its own, published under its
name less the suffix (`run1.zarr.zip` → `run1/`). A Xenium bundle's own `.zarr.zip`
outputs are not picked up, since the bundle folder is recognised first and not
descended into. A store that turns out not to be SpatialData (a bare OME-Zarr image)
fails to read like any other unreadable dataset.

With `--recurse false` each input root is expected to be a dataset itself.

### Files that only work in pairs

Some optional files are only interpretable alongside a second one, and the readers do
not insist: they read the first and quietly do without what the second carried. A 10x
Xenium bundle's added H&E or IF image is the case that matters here — where it sits on
the section is in a `*alignment.csv` beside it, and `spatialdata_io` places an image whose
alignment file is absent at **identity**: one image pixel per morphology pixel, no
rotation, no offset. The dataset then analyses and publishes cleanly, and the cells simply
do not line up with that image in the viewer.

The catalog declares these pairs per type (`companion_files`), so discovery checks the
folder while it still has it — the checkpoint the reader goes on to build carries no trace
of the difference. An unsatisfied pair is reported, never fatal: the file is named at the
**top of that dataset's `results.log`**, above the load that is about to do without it,
and counted in the report's Datasets table as `images_unplaced`. Add the missing file to
the data folder and re-run to place the image.

## Two ways to specify input

**A folder.** Output paths are relative to it, so the layout does not change if you pass
the same tree by a different path:

```bash
nextflow run nextflow/main.nf -profile docker --input /data/experiments
```

```
/data/experiments/folderA/folderB/{experiment.xenium, …}
  -> results/results/folderA/folderB/results-<hash>.sdata.zarr.zip
```

**A map of roots**, as `.json` or `.yaml`, when the data lives in several unrelated
places and you want one organised output tree. The key is the output prefix and fully
replaces the root's own path; anything found by recursion nests beneath it:

```json
{
  "folderA": "s3://path/to/folderA/",
  "folderB/folderC": "s3://someother/completely/different/path/to/folder/B/"
}
```

```
-> results/results/folderA/results-<hash>.sdata.zarr.zip
   results/results/folderB/folderC/results-<hash>.sdata.zarr.zip
```

Roots may be local paths or `s3://`, `gs://`, `az://` — discovery goes through Nextflow's
own `file()` API, so it uses whatever credentials the executor already has.

**Published folders are ASCII.** A folder name or key with other characters is folded:
accents are dropped and anything else becomes `-`, so `Melanoma — Xenium 5K` publishes
to `results/results/Melanoma - Xenium 5K/`. The viewer listing, the report and the name
recorded in each checkpoint keep the original. Two datasets that fold to the same
folder stop the run before any analysis starts.

## Output layout

```
results/
  index.html                       # the viewer, at the publish root
  assets/…
  index.json                       # lists every checkpoint below
  results/                         # mirrors where each dataset was found
    folderA/
      folderB/                         # one folder per dataset, same names inside
        results-<hash>.sdata.zarr.zip    # the full checkpoint
        lowres-<hash>.sdata.zarr.zip     # image pyramid capped (see below)
        plots/<NN>_<ns>.<fn>/figure.{svg,pdf}
        results.log                      # always written
  multiqc/
    multiqc_report.html
    multiqc_report_data/
```

The `-<hash>` in each filename is a hash of that checkpoint's own contents, the same
suffix the app puts on its saves: opening the file reports whether its bytes still match
the name it was published under. The dataset's path in this tree (`folderA/folderB`) is
also recorded *inside* each checkpoint as its own name, so the two fixed filenames stay
unambiguous — reopening either one shows the dataset it holds, not the word "results".

Only the checkpoints that the dataset's `results.log` records as saved (`[ok] saved …`)
are published and listed in `index.json`. AWS Batch can run a task's job a second time
in the same work directory, for instance when a spot instance is reclaimed during the
upload, and the earlier attempt's files stay there. A checkpoint's hash differs from one
attempt to the next, so without this check the dataset would be published with two
checkpoints of each kind.

Serving the `results/` directory over HTTP — any static host — renders every dataset in
the browser with no backend (DESIGN §14.3). The same `.zarr.zip` files also open in the
full app (New Session → Load) when you need to compute on them.

**A dataset that fails to load does not fail the run** — unless every dataset failed, or
`--fail_on_dataset_error` is set. Its log is published where its checkpoint would have
gone, it appears in the report's Datasets table as `failed`, and the other datasets carry
on; the run's console warns with the path of each failed dataset's log. When no dataset
produced a checkpoint, or any failed under `--fail_on_dataset_error`, the run fails with
that list instead, and publishes no viewer.

**A broken environment stops the run**, since that is not the data's fault. A package
download that fails is tried again for about three and a half minutes first. The datasets
already being analysed then finish and publish, no new ones start, and `-resume` picks up
from there.

**A task that is killed is retried**, twice, with more memory each time (32 GB, then 64,
then 96). Usually that is the OOM killer, which may take the whole task or only the
analysis's worker process (exit 137 either way); it is also a machine reclaimed from under
the task. If the last attempt is killed too, the run fails rather than publishing the
dataset as `failed`. A task over a time limit you set (`process.time`) counts as killed.

On a machine with less memory than a retry asks for, Nextflow stops the whole run, and the
datasets still running with it. Cap the request in a config file passed with `-c`:

```groovy
process.resourceLimits = [memory: 48.GB]
```

**An analysis uses the CPUs its task asks for** (`cpus`, 4 by default), however many the
machine has: Docker and AWS Batch only weight a task by that number and would let it start
a thread for every core. Raise `cpus` for `ANALYSE` in a config file to give one more.

**A recipe step that fails does not stop the analysis either.** The step is kept in the
checkpoint's history as `failed` with its log and the following steps still run, so the
dataset is analysed and published with the part that worked. The Datasets table reports
it as `partial` with the number of failed steps, its published log holds each failure,
and opening the checkpoint in the full app shows the failed steps and their logs the way
the live app shows a function that failed.

### The low-resolution copy

Every checkpoint is published alongside a copy whose image pyramid has had its finest
levels dropped until the images fit under `--lowres_max_image_mb` (10 MB by default).
The image is the largest part of an imaging dataset, so the copy carries the whole
analysis — cells, clusters, neighborhoods, boundaries, plots, history — in a fraction of
the space, and renders identically until you zoom past the level it no longer has.

Nothing is resampled: each kept level already stores its own transform to the coordinate
system, so the trimmed pyramid occupies exactly the same world extent and the cells still
land on the image. Levels come off whichever image is largest, and at least one level of
each image always survives.

## Parameters

Full descriptions, types and defaults are in
[`nextflow_schema.json`](nextflow_schema.json). Analysis parameters are marked with the
data types they apply to, because not every knob is meaningful for every format — a
targeted panel has no highly-variable-gene step, a whole-transcriptome one has no
per-gene cell floor. A parameter is simply ignored by a type that does not use it.

| Param | Default | |
| ----- | ------- | --- |
| `--input` | — (required) | A folder, or a `.json`/`.yaml` map of output prefix to root. |
| `--outdir` | `results` | Publish directory. |
| `--title` | `Spatial data analysis` | Names the viewer collection and the report. |
| `--data_types` | all | Comma-separated ids to look for, e.g. `xenium,visium`. |
| `--recurse` | `true` | Walk into subfolders. |
| `--preprocess` | `true` | Run each type's recipes. Off loads and publishes unanalysed. |
| `--fail_on_dataset_error` | `false` | Fail the run if any dataset produces no checkpoint. Off, only a run where none did fails. |
| `--table` | the store's first | The table each checkpoint opens on, for a store holding several. A dataset without it fails to read. (SpatialData store) |
| `--lowres_max_image_mb` | `10` | Image budget for the low-res copy. |
| `--min_reads_per_cell` | `10` | (Xenium, MERSCOPE, CosMx, Visium, Visium HD, Curio) |
| `--max_reads_per_cell` | `35000` | (Visium, Visium HD, Curio) |
| `--min_cells_per_gene` | `5` | (Xenium, MERSCOPE, CosMx) |
| `--n_top_genes` | `2000` | (Visium, Visium HD, Curio) |
| `--cluster_key` | `leiden` | (all but SpatialData store) |
| `--resolution` | `1.0` | (Xenium, MERSCOPE, CosMx, Steinbock, MCMICRO) |
| `--marker_method` | `wilcoxon` | (Xenium, MERSCOPE, CosMx, Visium, Visium HD, Curio) |
| `--n_marker_genes` | `5` | (Xenium, MERSCOPE, CosMx) |
| `--neighborhood_resolution` | `0.1` | (all but SpatialData store) |
| `--neighborhood_key` | `cellular_neighborhood` | (all but SpatialData store) |

Profiles: `docker` enables Docker (each process declares its own image); `test` points
`--input` at the bundled raw Xenium bundle that `scripts/prepare_xenium_data.py`
downloads, and trims the analysis task's resources.

```bash
nextflow run nextflow/main.nf -profile test,docker
```

## Where the viewer comes from

The workflow does not build the SPA — the repo already builds it in two other places
(the docs site and the Docker image), and a third build path would be one too many. It
downloads one instead: `--viewer_dist` defaults to the `viewer-dist.tar.gz` attached to
the [latest release](https://github.com/CirroBio/spatial-data-studio/releases/latest),
which `.github/workflows/release.yml` builds and uploads on every `v*` tag. That is what
makes the workflow runnable from a fresh clone — `frontend/dist` is gitignored, so a
checkout carries no build.

Two reasons to override it:

- **To pin the viewer to a version** rather than tracking the newest release, pass that
  release's asset URL:
  `--viewer_dist https://github.com/CirroBio/spatial-data-studio/releases/download/v1.2.3/viewer-dist.tar.gz`
- **To publish a local build**, point it at the directory `npm ci && npm run build`
  writes: `--viewer_dist frontend/dist`. A local path that is missing, or a directory
  with no `index.html` in it, stops the run before any work starts.

## uv at runtime

The analysis container is the public `uv` image; the pinned Python dependencies
(`backend/requirements.txt`) are installed into a venv at runtime and `backend/` is
staged in, so there is no custom image to build. uv caches wheels, so only the first run
pays for the install — though under the `docker` profile each task gets a fresh
container, so mount a persistent cache to share it:

```groovy
docker.runOptions = '-v $HOME/.cache/uv:/root/.cache/uv'
```

squidpy does not support Python 3.13+, so the venv is pinned to 3.11 both by the image
tag and by `uv venv --python 3.11`.

Because every supported type carries images, `--os_packages` installs
`libgl1 libglib2.0-0 libgomp1` by default. To run without the `docker` profile on a host
that has no `apt-get`, turn it off — Nextflow drops an empty value given on the command
line, so this has to go through a config file:

```bash
echo "params.os_packages = ''" > no-pkgs.config
nextflow run nextflow/main.nf -profile test -c no-pkgs.config
```

## Container images must provide `ps`

Both images the workflow runs need `ps` (Debian/Ubuntu `procps`, conda `procps-ng`).
This is not about nice-to-have metrics: Nextflow's task wrapper runs `nxf_trace`
**inside** the container whenever tracing is enabled — `-with-trace`, `-with-report`,
`-with-timeline`, which most launchers turn on — and it opens with

```sh
command -v ps &>/dev/null || { >&2 echo "Command 'ps' required by nextflow ..."; exit 1; }
```

so an image without `ps` fails *every task* rather than merely losing resource numbers.
`nxf_tree`/`nxf_kill` also walk the process table (`ps -e -o pid= -o ppid=`) to stop a
task's children.

Both defaults ship it. If you point `--multiqc_container` or `--analysis_container`
somewhere else, check it first:

```bash
python nextflow/tests/check_containers.py
```

## Tests

```bash
python nextflow/tests/check_catalog.py     # run by CI
python nextflow/tests/check_containers.py  # run by hand, when changing an image
```

`check_catalog.py` validates the catalog against its schema, checks every recipe it names
exists, verifies that each parameter's `applies_to` really is the set of types whose
recipes declare it, checks the parameters agree across `nextflow.config` and
`nextflow_schema.json`, and runs discovery over a synthetic tree of every catalogued type.
CI runs it alongside `nextflow lint nextflow/`.

`check_containers.py` is **not** in CI: it has to pull the images (~2.4 GB) to look
inside them, which would make that job the slowest in the suite and tie every PR to a
registry being reachable. Run it yourself when you change `--analysis_container` or
`--multiqc_container`. Skipping it is not silent in practice — Nextflow reports
`Command 'ps' required by nextflow ... cannot be found` and fails the task — this check
just tells you before you have waited on a long run.
