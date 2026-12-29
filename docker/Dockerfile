# ---------------------------------------------------------------------------
# Stage 1: build the React/TS SPA
# ---------------------------------------------------------------------------
FROM node:22-slim AS spa-builder

WORKDIR /build

# Copy manifest files first so the install layer is cached across source-only changes.
# The repo is one npm workspace, so the root manifests and the package.json of the app
# and of the two packages it is built from drive the install.
# Copies package-lock.json too when present (real Vite project); placeholder has none.
COPY package.json ./
COPY package-lock.json* ./
COPY frontend/package.json ./frontend/
COPY packages/viewer/package.json ./packages/viewer/
COPY packages/studio-ui/package.json ./packages/studio-ui/

# Use npm ci when a lockfile exists (deterministic, faster); fall back to npm install
# for the placeholder build that ships without a lockfile.
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi

COPY frontend/ ./frontend/
COPY packages/viewer/ ./packages/viewer/
COPY packages/studio-ui/ ./packages/studio-ui/
# The Acknowledgements view bundles the npm license list from this SBOM.
COPY sds-governance/sbom_frontend.json ./sds-governance/
# Builds @cirrobio/spatial-viewer first, then the app.
# chmod: a checkout can hold files only their owner may read, and nginx is not that user.
RUN npm run build && chmod -R a+rX frontend/dist

# Verify the output exists
RUN test -f frontend/dist/index.html


# ---------------------------------------------------------------------------
# Stage 2: Python runtime
# ---------------------------------------------------------------------------
FROM python:3.11-slim AS runtime

# OS libraries required by scientific wheels and OpenGL-backed squidpy/spatialdata
# - libgl1 / libglib2.0-0: OpenGL context needed by some squidpy image functions
# - libgomp1: OpenMP runtime (numpy/scipy BLAS)
# - build-essential / gcc: compile any wheel that ships source-only
# - curl: used by the HEALTHCHECK
RUN apt-get update && apt-get install -y --no-install-recommends \
        libgl1 \
        libglib2.0-0 \
        libgomp1 \
        nginx \
        supervisor \
        tini \
        curl \
    && rm -rf /var/lib/apt/lists/*

# uv (pinned) as the installer: much faster than pip and deterministic against the
# fully-pinned requirements.txt. Copied from the official image so no bootstrap pip.
COPY --from=ghcr.io/astral-sh/uv:0.5.16 /uv /uvx /bin/

# Install Python deps before copying app code so this layer is cached across
# app-code-only changes.
WORKDIR /app
COPY backend/requirements.txt ./requirements.txt
# celltypist declares a hard dependency on the GPL Leiden chain (leidenalg ->
# igraph). This app never uses that code path (it clusters via graspologic-native,
# MIT), so strip the copyleft packages after install to keep the image GPL-free.
# Install + strip are one layer so the sealed image never contains them; the
# license gate (sds-governance/scan_licenses.py) fails if they reappear.
# --compile-bytecode: otherwise every new container compiles each module it imports on
# its first start, since what it writes is lost with the container.
RUN uv pip install --system --no-cache --compile-bytecode -r requirements.txt \
    && uv pip uninstall --system leidenalg igraph

# Copy backend source
COPY backend/ ./backend/
RUN python -m compileall -q backend

# The Acknowledgements view's Python list (GET /api/about/licenses) reads
# sds-governance/sbom.json, which is generated rather than committed. Scan this image's
# own installed packages so the list matches what ships; the scan is also the R15
# license gate, so a forbidden or un-adjudicated copyleft package fails the build.
COPY sds-governance/ ./sds-governance/
# The terms the source above is under.
COPY LICENSE.md ./
RUN cd sds-governance/checks && python scan_licenses.py

# Copy built SPA from stage 1 into the static dir that uvicorn (and nginx) serves
COPY --from=spa-builder /build/frontend/dist /app/spa

# nginx config and supervisord config
COPY docker/nginx.conf     /etc/nginx/nginx.conf
COPY docker/supervisord.conf /etc/supervisor/conf.d/spatial-data-studio.conf

# Entrypoint shim: sizes the /work tmpfs from the detected memory limit before starting
# supervisord (needs CAP_SYS_ADMIN, granted via compose cap_add; fail-open otherwise).
COPY docker/work-tmpfs.sh /usr/local/bin/work-tmpfs.sh
RUN chmod +x /usr/local/bin/work-tmpfs.sh

# Home directory for the app. SDS_DATA_DIR defaults to $HOME (backend/app/config.py),
# where the deployment environment mounts datasets (e.g. $HOME/datasets). Create it and
# run from it so the app reads/writes there when no external volume is mounted over it.
ENV HOME=/home/cirro
RUN mkdir -p "$HOME"
WORKDIR $HOME

# Working dir for the live session working set (unpacked archives + raster caches).
# Created so a bare `docker run` works (on the container's writable layer, i.e. disk);
# docker-compose mounts a tmpfs here and sets SDS_WORK_DIR_IN_RAM=1 to hold it in RAM,
# and the work-tmpfs.sh entrypoint resizes that tmpfs to SDS_WORK_TMPFS_PCT of the
# detected memory limit. Left in RAM mode OFF by default so a run without a tmpfs at
# /work doesn't statvfs the whole overlay fs as if it were the app's working set.
RUN mkdir -p /work

# Expose the edge port (nginx)
EXPOSE 8888

# Runtime env defaults (overridden in docker-compose or docker run -e). SDS_DATA_DIR is
# left unset so it defaults to $HOME (the single read-write data dir: inputs + checkpoints
# + snapshots). SDS_CONTAINER_MEM_MB is left unset so the memory limit auto-detects from
# the container cgroup (ECS task memory / `--memory` / `mem_limit`); set it only to override.
ENV SDS_STATIC_DIR=/app/spa \
    SDS_WORK_DIR=/work \
    SDS_WORK_TMPFS_PCT=85 \
    SDS_MAX_SESSIONS=8 \
    SDS_ADMISSION_PCT=0.80 \
    PYTHONUNBUFFERED=1 \
    MPLBACKEND=Agg

# tini as PID 1; the work-tmpfs shim sizes /work then execs supervisord (the main process)
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/work-tmpfs.sh"]
CMD ["/usr/bin/supervisord", "-c", "/etc/supervisor/supervisord.conf", "-n"]

# Readiness check — generous: 60 s start period, 30 s interval, 3 retries
# This matches DESIGN §19.8 ("tolerate several consecutive misses"). Probes
# /api/readyz (not /api/healthz) so the container reports healthy only once the
# operation registry has finished building and requests will actually succeed;
# the 60 s start period covers that build window.
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD curl -sf http://127.0.0.1:8888/api/readyz || exit 1
