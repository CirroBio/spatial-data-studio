# Spatial Data Studio

**Look at and analyze spatial omics data in your browser — no code required.**

Spatial Data Studio is a web application for spatial transcriptomics and imaging. Open a
section (Xenium, Visium, Visium HD, CosMx, MERSCOPE, or anything else
[SpatialData](https://spatialdata.scverse.org/) can read), see every cell over the tissue
image, find clusters, compare groups and the genes that set them apart, and keep what you
find. Explore public data with no account, or open your own projects in
[Cirro](https://cirro.bio/), save results back to them, and work on them with your team.

![A Xenium pancreas section open in the web app: every cell drawn over the immunofluorescence image and colored by its cellular neighborhood, with the analysis tasks in a drawer on the left and the display settings in a drawer on the right.](./docs/images/web-app.jpg)

## Use it

Open **[spatial-studio.apps.cirro.bio][app]**: it opens straight onto public
example sections, with no account. **Log In (Cirro)** adds your own Cirro projects. Every
project is either one you can add to, where each result is saved back as a version, or a
read-only one, where what you save stays in your browser.

For work beyond the browser, the web app starts an **Analysis Workspace** in your Cirro
project: the server version of Spatial Data Studio, with every
[`squidpy`](https://squidpy.readthedocs.io/) and [`scanpy`](https://scanpy.readthedocs.io/)
function behind point-and-click forms.

## Run it on your own computer

An Analysis Workspace is also one Docker image, which needs nothing but Docker and a
folder of your own data:

```bash
docker run -d -p 127.0.0.1:8080:8888 \
  -v "$(pwd)/data":/data -e SDS_DATA_DIR=/data \
  public.ecr.aws/cirrobio/spatial-data-studio:v1
```

Open `http://localhost:8080` and start a session on anything in that folder.
[Run it with Docker](docs/guide/docker.md) has the rest, including connecting an AI
assistant; [`docker/README.md`](docker/README.md) has the compose file, the memory limits
and the full environment contract; [`DEVELOPMENT.md`](DEVELOPMENT.md#local-dev-environment)
has how to run from a clone instead.

## Documentation

**[spatial-studio.apps.cirro.bio/about][docs]** renders every file below, so the
same words read the same on GitHub and on the site.

[docs]: https://spatial-studio.apps.cirro.bio/about/
[app]: https://spatial-studio.apps.cirro.bio/

| | |
| --- | --- |
| [Guide](docs/guide/README.md) | what the app does and how to use it — the source of truth for it |
| [Share and embed the viewer](docs/guide/viewer.md) | saved sections on your own site or dashboard |
| [Analysis methods](backend/app/registry/custom/README.md) | what each bundled method does |
| [Version layer format](docs/LAYER_FORMAT.md) | how the web app saves a version of a store, opening one in an Analysis Workspace, and reading one from Python |
| [Docker image](docker/README.md) | the image, its memory limits and environment |
| [Development guide](DEVELOPMENT.md) | architecture, repo layout, dev setup, tests |
| [The web app](cirro-studio/README.md) | the browser-only app, for developers |
| [Design](DESIGN.md) | the full specification and the reasoning behind it |
| [API contract](docs/CONTRACT.md) | the REST / SSE / Arrow contract |
| [Contributing](CONTRIBUTING.md) | adding a recipe or an analysis function |
| [License](LICENSE.md) | the Cirro Bio Source Available License; the [viewer library](packages/viewer/README.md) is MIT |

The default licence grant covers evaluation, review, and preparing contributions; any
other use, including production use, needs a written authorization from Cirro Bio, Inc.
The viewer library, published to npm as `@cirrobio/spatial-viewer`, is under the MIT
license instead.

> **Maintenance rule:** this README stays a short orientation — the pitch, where to use
> the app, the Docker command, and where the docs are. The [guide](docs/guide/README.md)
> is the source of truth for **what the app does**, and [`DEVELOPMENT.md`](DEVELOPMENT.md)
> for the developer-facing detail. Any change that adds, removes, or alters a user-facing
> capability updates the guide page that covers it in the same commit (and refreshes a
> screenshot if it materially changes a pictured panel); a change to the run command
> updates this README. See [`CLAUDE.md`](CLAUDE.md).
