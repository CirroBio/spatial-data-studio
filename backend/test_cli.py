"""End-to-end test for the offline CLI (backend/cli.py). Drives cli.main in-process
(the registry build + squidpy compute is the same work test_e2e.py does) against the
real visium_hne dataset in zarr-load mode, then asserts the output SpatialData, its
display settings and the plot files are produced and reload cleanly — and that a step
which cannot complete is kept as a `failed` history entry with its log while the rest of
the recipe still runs. A second pass over the Xenium fixture covers the display an
embedding-producing recipe leaves behind.

Run from backend/:  python test_cli.py
Needs test-data/visium_hne.zarr (scripts/prepare_test_data.py writes it, ~375 MB).
"""
import contextlib
import glob
import io
import json
import os
import subprocess
import sys
import tempfile

os.environ.setdefault("SDS_CONTAINER_MEM_MB", "65536")
os.environ.setdefault("SDS_MAX_SESSIONS", "64")

_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DATA = os.path.join(_REPO_ROOT, "test-data", "visium_hne.zarr")

# Steps 1, 2 and 5 are the exact compute + plot chain test_e2e.py proves runs clean on
# visium_hne (log-normalised X, obs["leiden"], obsm["spatial"]). Steps 3 and 4 are
# deliberate failures, one from each layer that can reject a step: 3 fails
# validate-on-dequeue (the obs column does not exist), 4 fails inside the compute
# subprocess (more components than the data has). They assert the run keeps going and
# each failure is kept with its log, rather than aborting the recipe.
BAD_OBS_STEP, BAD_COMPUTE_STEP = 3, 4
PLOT_STEP = 5
# What --session-name records inside the file. Deliberately unlike the output stem: the
# name a reload shows has to travel in the object, not in the filename.
SESSION_NAME = "CLI smoke run"
RECIPE = {
    "schema_version": 1,
    "meta": {"name": "cli-smoke", "description": "spatial neighbors -> nhood enrichment (+plot), "
                                                 "with two failing steps in between"},
    "steps": [
        {"namespace": "gr", "function": "spatial_neighbors",
         "params": {"coord_type": "generic", "n_neighs": 6}},
        {"namespace": "gr", "function": "nhood_enrichment",
         "params": {"cluster_key": "leiden", "seed": 0, "show_progress_bar": False}},
        {"namespace": "gr", "function": "nhood_enrichment",
         "params": {"cluster_key": "no_such_obs_column", "seed": 0, "show_progress_bar": False}},
        {"namespace": "sc.pp", "function": "pca", "params": {"n_comps": 100_000}},
        {"namespace": "pl", "function": "nhood_enrichment", "params": {"cluster_key": "leiden"}},
    ],
}

# The Xenium fixture's obsm holds only `spatial`, so its session is built with no
# embedding to display — the state every reader-mode run starts in. The embedding
# canvas can therefore only come from the pass the CLI makes once the recipe below has
# computed one, and a serverless viewer (read-only) cannot add it afterwards.
XENIUM = os.path.join(_REPO_ROOT, "test-data", "xenium.zarr")
EMBEDDING_RECIPE = {
    "schema_version": 1,
    "meta": {"name": "cli-embedding", "description": "normalize -> PCA -> neighbors -> UMAP"},
    "steps": [
        {"namespace": "sc.pp", "function": "normalize_total", "params": {}},
        {"namespace": "sc.pp", "function": "log1p", "params": {}},
        {"namespace": "sc.pp", "function": "pca", "params": {}},
        {"namespace": "sc.pp", "function": "neighbors", "params": {}},
        {"namespace": "sc.tl", "function": "umap", "params": {}},
    ],
}


def check_embedding_display(cli) -> int:
    """Skips with a [skip] line when the Xenium fixture is absent (as test_e2e.py's
    Xenium-backed flows do), so CI runs the visium_hne half alone."""
    if not os.path.isdir(XENIUM):
        print(f"[skip] {XENIUM} absent; post-recipe embedding display not checked")
        return 0
    with tempfile.TemporaryDirectory() as tmp:
        recipe_path = os.path.join(tmp, "embedding.json")
        with open(recipe_path, "w") as f:
            json.dump(EMBEDDING_RECIPE, f)
        out_dir = os.path.join(tmp, "out")
        rc = cli.main(["--parser", "zarr", "--input", XENIUM, "--name", "xen_result",
                       "--recipe", recipe_path, "--output", out_dir])
        assert rc == 0, f"cli returned {rc}"

        from app.persistence.store import load_spatialdata
        _sdata, app_state, _newer, _extract, _hash = load_spatialdata(
            written_checkpoint(out_dir, "xen_result"))
        types = [d["type"] for d in app_state["displays"]]
        assert types.count("spatial_canvas") == 1, types   # not duplicated by the second pass
        assert types.count("embedding_canvas") == 1, types
        emb = next(d for d in app_state["displays"] if d["type"] == "embedding_canvas")
        assert emb["encoding"]["obsm_key"] == "X_umap", emb["encoding"]
        print("[ok] embedding canvas added after the recipe computed it (obsm_key=X_umap)")
    return 0


# Where each well of the synthetic store below sits in its shared 'global' system.
WELL_OFFSETS = {"w1": (0.0, 0.0), "w2": (1000.0, 500.0)}
WELL_SHAPE = (100, 120)   # (y, x) of each well's label image


def write_foreign_store(tmp: str) -> str:
    """A SpatialData `.zarr.zip` shaped the way instrument exports are and this app's own
    checkpoints are not: one labels region per well placed in a shared 'global' system,
    a table annotating both with well-local coordinates stored as an `X`/`Y` data frame,
    a points element, several tables with the cell table not first (and one with no rows
    or region at all), and the store one folder down inside the archive. Returns the
    archive's path."""
    import zipfile

    import anndata as ad
    import numpy as np
    import pandas as pd
    import spatialdata as sd
    from spatialdata.models import Labels2DModel, PointsModel, TableModel
    from spatialdata.transformations import Translation

    rng = np.random.default_rng(0)
    labels, rows = {}, []
    for well, (dx, dy) in WELL_OFFSETS.items():
        to_global = {"global": Translation([dx, dy], axes=("x", "y"))}
        labels[f"{well}-labels-Cell"] = Labels2DModel.parse(
            np.zeros(WELL_SHAPE, dtype=np.uint32), dims=("y", "x"), transformations=to_global)
        for i in range(10):
            rows.append({"region_key": f"{well}-labels-Cell", "cell_id": len(rows) + 1,
                         "X": float(rng.uniform(5, WELL_SHAPE[1] - 5)),
                         "Y": float(rng.uniform(5, WELL_SHAPE[0] - 5))})
    obs = pd.DataFrame(rows)
    obs.index = obs.index.astype(str)
    cells = ad.AnnData(X=rng.poisson(3, (len(obs), 5)).astype(np.float32),
                       obs=obs[["region_key", "cell_id"]].assign(
                           region_key=lambda o: o["region_key"].astype("category")))
    cells.obsm["spatial"] = obs[["X", "Y"]]
    # Other obsm entries can be data frames of text, such as each cell's assigned guide.
    cells.obsm["target_assignment"] = pd.DataFrame(
        {"guide": [f"CTNNB1_{i % 3}" for i in range(len(obs))], "n_reads": 1}, index=obs.index)
    region = list(labels)
    tables = {
        "a-guides": TableModel.parse(cells[:, :2].copy(), region=region,
                                     region_key="region_key", instance_key="cell_id"),
        "cells": TableModel.parse(cells, region=region, region_key="region_key",
                                  instance_key="cell_id"),
        "metadata": TableModel.parse(ad.AnnData()),
    }
    points = {"w1-points": PointsModel.parse(
        pd.DataFrame({"x": rng.uniform(0, 120, 50), "y": rng.uniform(0, 100, 50)}),
        transformations={"global": Translation([0.0, 0.0], axes=("x", "y"))})}
    store = os.path.join(tmp, "src", "run.zarr")
    sd.SpatialData(labels=labels, points=points, tables=tables).write(store)

    archive = os.path.join(tmp, "data", "run.zarr.zip")
    os.makedirs(os.path.dirname(archive))
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_STORED) as zf:
        for dirpath, _dirs, files in os.walk(store):
            for name in files:
                full = os.path.join(dirpath, name)
                zf.write(full, os.path.join("run.zarr", os.path.relpath(full, store)))
    return archive


def check_foreign_store(cli) -> int:
    """The SpatialData-store path the workflow's `spatialdata` type takes: the importer
    with the catalog's reader params. Dataset-free, so it always runs. The store is
    written under test-data/ because the data root the reader is held to is fixed by the
    first run in the process, which is the Visium one's parent when main() runs."""
    import zipfile

    import numpy as np

    data_root = os.path.dirname(DATA)
    os.makedirs(data_root, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=data_root) as tmp:
        archive = write_foreign_store(tmp)
        out_dir = os.path.join(tmp, "out")
        reader_params = {"selection": ["images", "labels", "shapes", "tables"], "table": "cells"}
        rc = cli.main(["--parser", "io.read_zarr", "--input", archive, "--name", "store_result",
                       "--reader-params", json.dumps(reader_params), "--output", out_dir])
        assert rc == 0, f"cli returned {rc}"
        out_zip = written_checkpoint(out_dir, "store_result")

        from app.persistence.store import _selected_members, load_spatialdata

        names = ["run.zarr/", "run.zarr/zarr.json", "run.zarr/points/p/zarr.json",
                 "run.zarr/tables/t/zarr.json"]
        assert _selected_members(names, ("tables",)) == ["run.zarr/", "run.zarr/zarr.json",
                                                         "run.zarr/tables/t/zarr.json"]
        assert _selected_members(["zarr.json", "points/p/zarr.json"],
                                 ("labels", "tables")) == ["zarr.json"]
        print("[ok] archive members of a left-out element group are not extracted, at the "
              "root or one folder down")

        sdata, app_state, _newer, _extract, _hash = load_spatialdata(out_zip)
        assert not sdata.points, f"points were not dropped: {list(sdata.points)}"
        assert list(sdata.tables)[0] == "cells", list(sdata.tables)
        table = sdata.tables["cells"]
        assert isinstance(table.obsm["spatial"], np.ndarray), type(table.obsm["spatial"])
        print(f"[ok] points left out, opened on 'cells' (tables: {list(sdata.tables)}), "
              f"obsm['spatial'] an array")

        local = np.asarray(table.obsm["spatial"])
        wells = table.obs["region_key"].astype(str).str.split("-").str[0].to_numpy()
        offsets = np.array([WELL_OFFSETS[w] for w in wells])
        np.testing.assert_allclose(table.obsm["spatial_global"], local + offsets)
        canvas = next(d for d in app_state["displays"] if d["type"] == "spatial_canvas")
        assert canvas["encoding"]["coords"] == "obsm:spatial_global", canvas["encoding"]
        print("[ok] region-local coordinates stitched into obsm['spatial_global'], "
              "and the canvas draws those")

        from app.transport.arrow import describe_fields
        offered = [f["name"] for f in describe_fields(table, sdata)["obsm"]]
        assert "target_assignment" not in offered and "spatial_global" in offered, offered
        print(f"[ok] a text obsm entry is skipped as coordinates and not offered in pickers "
              f"(offered: {offered})")

        # A writer that already put world coordinates in obsm['spatial'] is left alone.
        from app.sessions.transform import stitch_world_coordinates
        table.obsm["spatial"] = np.asarray(table.obsm.pop("spatial_global"))
        assert stitch_world_coordinates(sdata, table) is None
        assert "spatial_global" not in table.obsm
        print("[ok] coordinates already in world space are not stitched again")

        with zipfile.ZipFile(out_zip) as zf:
            assert "zarr.json" in zf.namelist(), "checkpoint is not at the archive root"
            sidecar = json.loads(zf.read("viewer/zarr.json"))["attributes"]
        # What the browser viewer opens on: the sidecar's first table and its world key.
        assert sidecar["table_keys"][0] == "cells", sidecar["table_keys"]
        assert sidecar["world_key"]["cells"] == "spatial_global", sidecar["world_key"]
        print("[ok] checkpoint written with the store at the archive root; its sidecar opens "
              "the viewer on 'cells' drawn from obsm['spatial_global']")

        # Opened again from an archive with the store one folder down.
        nested = os.path.join(tmp, "data", "nested.zarr.zip")
        with zipfile.ZipFile(out_zip) as src, zipfile.ZipFile(nested, "w") as dst:
            for name in src.namelist():
                dst.writestr(f"store.zarr/{name}", src.read(name))
        assert cli.main(["--parser", "zarr", "--input", nested, "--name", "resaved", "--output", out_dir]) == 0
        read_id = app_state["compute_history"][0]["id"]
        with zipfile.ZipFile(written_checkpoint(out_dir, "resaved")) as zf:
            assert f"logs/{read_id}.log.gz" in zf.namelist(), "the log of an earlier run was lost"
        print("[ok] a store one folder down in its archive keeps its logs when saved again")

        # The workflow's MultiQC step reads the same checkpoint, and has to pick the
        # table the session opened on out of several ('a-guides' sorts first).
        metrics_dir = os.path.join(tmp, "metrics")
        os.makedirs(metrics_dir)
        subprocess.run([sys.executable, os.path.join(_REPO_ROOT, "nextflow", "bin", "dataset_metrics.py"),
                        "--sample", "store_result", "--data-type", "spatialdata", "--status", "ok",
                        "--checkpoint", out_zip, "--source-dir", tmp, "--outdir", metrics_dir],
                       check=True)
        with open(os.path.join(metrics_dir, "store_result_analysis_mqc.json")) as f:
            summary = json.load(f)["data"]["store_result"]
        assert summary == {"cells": table.n_obs, "features": table.n_vars}, summary
        print(f"[ok] the workflow's metrics step reads the 'cells' table of a multi-table "
              f"checkpoint ({summary})")
    return 0


def written_checkpoint(out_dir: str, base: str) -> str:
    """The checkpoint cli.py wrote under `base`. Its name embeds a hash of its own
    contents, so the exact filename is only known once the bytes are."""
    from app.persistence.store import CHECKPOINT_EXT
    matches = glob.glob(os.path.join(out_dir, f"{base}-*{CHECKPOINT_EXT}"))
    assert len(matches) == 1, f"expected one {base} checkpoint in {out_dir}, found {matches}"
    return matches[0]


def main() -> int:
    assert os.path.isdir(DATA), f"missing {DATA}; run scripts/prepare_test_data.py first"
    import cli

    # --list-parsers reports the spatialdata-io readers and the zarr sentinel.
    with tempfile.TemporaryDirectory() as tmp:
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            cli.main(["--list-parsers", "--parser", "zarr", "--input", DATA,
                      "--recipe", "unused", "--output", tmp])
        listed = buf.getvalue().split()
        assert "zarr" in listed and any(k.startswith("io.") for k in listed), listed
        assert "io.xenium" in listed, listed
        print(f"[ok] --list-parsers: {len(listed)} parsers incl. io.xenium + zarr")

    with tempfile.TemporaryDirectory() as tmp:
        recipe_path = os.path.join(tmp, "recipe.json")
        with open(recipe_path, "w") as f:
            json.dump(RECIPE, f)
        out_dir = os.path.join(tmp, "out")

        # A failing step must not abort the run: rc is 0 and the output is written.
        rc = cli.main(["--parser", "zarr", "--input", DATA, "--name", "cli_result",
                       "--session-name", SESSION_NAME,
                       "--recipe", recipe_path, "--output", out_dir,
                       "--display-color-by", "obs:leiden",
                       "--display-render-mode", "points+shapes"])
        assert rc == 0, f"cli returned {rc}"

        out_zip = written_checkpoint(out_dir, "cli_result")
        assert os.path.getsize(out_zip) > 10_000, \
            f"output zip missing/too small: {out_zip}"
        print(f"[ok] wrote {out_zip} ({os.path.getsize(out_zip)/1e6:.1f} MB)")

        plot_dir = os.path.join(out_dir, "plots", f"{PLOT_STEP:02d}_pl.nhood_enrichment")
        svg = os.path.join(plot_dir, "figure.svg")
        pdf = os.path.join(plot_dir, "figure.pdf")
        assert os.path.exists(svg) and os.path.exists(pdf), f"missing plot files in {plot_dir}"
        with open(svg, "rb") as f:
            head = f.read(5)
        assert head in (b"<?xml", b"<svg "), head
        print(f"[ok] plot written: {plot_dir}/figure.{{svg,pdf}}")

        # the saved store reloads with the recipe's compute history + plot record
        from app.persistence.store import load_spatialdata, read_log
        sdata, app_state, _newer, extract, hash_result = load_spatialdata(out_zip)
        assert hash_result["ok"], hash_result["message"]
        assert app_state["name"] == SESSION_NAME, app_state.get("name")
        print(f"[ok] content hash verified and name recorded: {app_state['name']!r}")
        history = app_state["compute_history"]
        fns = [c["function"] for c in history]
        assert fns == ["spatial_neighbors", "nhood_enrichment", "nhood_enrichment", "pca"], fns
        statuses = [c["status"] for c in history]
        assert statuses == ["completed", "completed", "failed", "failed"], statuses
        assert any(p["function"] == "nhood_enrichment" for p in app_state["plots"]), app_state["plots"]
        # the computed graph survived the round trip
        assert "spatial_distances" in sdata.tables[next(iter(sdata.tables))].obsp, "obsp not persisted"
        print(f"[ok] reloaded: compute_history={fns}, plot record + obsp survived")

        # the display flags reached every saved display; render mode is spatial-only
        displays = app_state["displays"]
        assert displays and all(d["encoding"]["color_by"] == "obs:leiden" for d in displays), \
            [d["encoding"]["color_by"] for d in displays]
        modes = {d["type"]: d["encoding"].get("render_mode") for d in displays}
        assert modes["spatial_canvas"] == "points+shapes", modes
        assert modes.get("embedding_canvas") is None, modes
        # the embedding canvas opens on the UMAP, not the X_pca it was built from
        emb = next(d for d in displays if d["type"] == "embedding_canvas")
        assert emb["encoding"]["obsm_key"] == "X_umap", emb["encoding"]["obsm_key"]
        print(f"[ok] display settings persisted: color_by=obs:leiden, {modes}, "
              f"embedding on {emb['encoding']['obsm_key']}")

        # each failure kept its log in the checkpoint, so reopening the store in the app
        # shows the same log the live session would have
        for step_no, rec in ((BAD_OBS_STEP, history[2]), (BAD_COMPUTE_STEP, history[3])):
            log = read_log(extract or out_zip, rec["id"])
            assert log, f"step {step_no} ({rec['function']}) failed with no persisted log"
            print(f"[ok] step {step_no} ({rec['function']}) failed, log kept "
                  f"({len(log)} chars): {log.splitlines()[-1][:80]}")

    check_embedding_display(cli)
    check_foreign_store(cli)

    print("\nCLI E2E CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
