"""End-to-end backend test against the real visium_hne dataset (no Docker/frontend).
Exercises: load -> compute -> compute -> Arrow fetch -> plot -> save -> reload.
"""
import contextlib
import datetime
import errno
import importlib.util
import io
import json
import os
import pathlib
import re
import shutil
import signal
import sys
import tempfile
import threading
import time

import pyarrow.ipc as ipc
from fastapi.testclient import TestClient

os.environ.setdefault("SDS_CONTAINER_MEM_MB", "32768")
# The feature flows below each open a few short-lived sessions (and reload
# checkpoints into fresh ones); lift the default 8-session cap so the run isn't
# bounded by it. Real deployments keep the low default.
os.environ.setdefault("SDS_MAX_SESSIONS", "64")
_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
# Single data dir: the input datasets and the saved checkpoints/snapshots share
# test-data/. `_cleanup_new_artifacts` (called from main) removes whatever the run
# writes there so the datasets stay pristine.
os.environ.setdefault("SDS_DATA_DIR", os.path.join(_REPO_ROOT, "test-data"))
from app.main import app  # noqa: E402
from app.config import config  # noqa: E402

DATA = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "test-data", "visium_hne.zarr"))
XENIUM_TMA = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "test-data", "xenium_tma.zarr"))
XENIUM = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "test-data", "xenium.zarr"))


def have_fixture(path, flow):
    """Whether a fixture dataset is present. The Xenium fixtures (xenium.zarr,
    xenium_tma.zarr) are heavy to build, so CI skips their flows; local runs that
    regenerated them via scripts/prepare_xenium_*.py exercise the full suite."""
    if os.path.exists(path):
        return True
    print(f"[skip] {flow}: missing fixture {os.path.basename(path)} "
          f"(regenerate via scripts/prepare_xenium_*.py)")
    return False


def have_modules(modules, flow, hint):
    """Whether every import in `modules` resolves — the same visible-skip contract as
    `have_fixture`, for a flow whose subject is an optional analysis dependency rather
    than a dataset. `pydeseq2` is the DE engine `custom.pseudobulk_deseq2` raises
    ImportError without, so a slim install skips the flow with a reason printed instead
    of failing on an import the app itself treats as optional."""
    missing = [m for m in modules if importlib.util.find_spec(m) is None]
    if not missing:
        return True
    print(f"[skip] {flow}: missing module(s) {', '.join(missing)} ({hint})")
    return False


def poll(client, sid, predicate, timeout=180):
    t0 = time.time()
    st = {}
    while time.time() - t0 < timeout:
        r = client.get(f"/api/sessions/{sid}")
        if r.status_code == 503:
            # "session busy: compute in progress, retry" — deps.read_locked gives up
            # after READ_LOCK_TIMEOUT_S when a writer holds the session lock (a load's
            # write-locked raster adoption can exceed it on a slow machine) and
            # documents the 503 as retryable; the frontend re-issues exactly this
            # (fetchWhenIdle), so the poll retries too instead of crashing on a body
            # that has no "summary". The blocked request already consumed the lock
            # timeout, so no extra sleep before the next attempt.
            continue
        st = r.json()
        if predicate(st):
            return st
        time.sleep(0.5)
    raise TimeoutError(f"timed out; last state queue={st.get('queue')}")


def hist_status(st, fn):
    for r in st["app_state"]["compute_history"]:
        if r["function"] == fn:
            return r["status"], r.get("structural_diff")
    return None, None


def run_custom_methods_flow(client):
    """Chains one session through normalize/PCA/cluster and all 8 custom.* compute
    + plot pairs via the real job API, then a save/reload round trip. Exercises
    the cellular-neighborhoods, Milo, LISI, proximity, region-boundary /
    infiltration, pseudobulk-DESeq2, and region-feature-Kruskal methods end to end
    (not just unit-level FakeSession smoke tests)."""
    import pandas as pd
    from app.deps import MANAGER

    sid = new_session(client, XENIUM_TMA)
    print(f"[ok] custom-methods session created {sid[:8]}")

    def run_job(namespace, function, params, timeout=180):
        client.post(f"/api/sessions/{sid}/jobs",
                    json={"namespace": namespace, "function": function, "params": params})
        poll(client, sid, lambda s: hist_status(s, function)[0] == "completed", timeout=timeout)
        print(f"[ok] {namespace}.{function} completed")

    def run_plot(namespace, function, params, timeout=180):
        client.post(f"/api/sessions/{sid}/jobs",
                    json={"namespace": namespace, "function": function, "params": params})
        st = poll(client, sid, lambda s: any(p["function"] == function and p["status"] in ("drawn", "failed")
                  for p in s["app_state"]["plots"]), timeout=timeout)
        plot = next(p for p in st["app_state"]["plots"] if p["function"] == function)
        assert plot["status"] == "drawn", f"{namespace}.{function} plot failed"
        print(f"[ok] {namespace}.{function} drawn")

    # snapshot raw counts before normalize_total/log1p overwrite .X in place --
    # pseudobulk_deseq2 needs raw integer counts and there's no other layer for it.
    adata = MANAGER.get(sid).active_table()
    adata.layers["counts"] = adata.X.copy()

    run_job("sc.pp", "normalize_total", {})
    run_job("sc.pp", "log1p", {})
    run_job("sc.pp", "pca", {})
    run_job("sc.pp", "neighbors", {})
    run_job("custom", "leiden", {"key_added": "cell_type", "n_iterations": 2})

    # marker genes that differentiate the clusters, then the scanpy dotplot of them
    run_job("sc.tl", "rank_genes_groups", {"groupby": "cell_type", "method": "wilcoxon"})
    run_plot("sc.pl", "rank_genes_groups_dotplot", {"groupby": "cell_type", "n_genes": 5})

    run_job("custom", "identify_tmas", {})

    adata = MANAGER.get(sid).active_table()
    tma_cores = sorted(adata.obs["tma_core"].astype(str).unique())
    print(f"[ok] identify_tmas found {len(tma_cores)} cores: {tma_cores}")

    # synthetic test fixture, not a real biological condition: split cores by
    # parity of their sort order so Milo/pseudobulk have two balanced groups.
    condition_by_core = {core: ("A" if i % 2 == 0 else "B") for i, core in enumerate(tma_cores)}
    adata.obs["condition"] = pd.Categorical(adata.obs["tma_core"].astype(str).map(condition_by_core))
    print(f"[ok] synthetic condition fixture: {adata.obs['condition'].value_counts().to_dict()}")

    cell_type_counts = adata.obs["cell_type"].value_counts()
    interior_label, target_label = cell_type_counts.index[0], cell_type_counts.index[1]
    print(f"[ok] cell_type counts (top 2 used below): {cell_type_counts.head(2).to_dict()}")

    run_job("custom", "cellular_neighborhoods", {"cell_type_key": "cell_type", "resolution": 0.2})
    run_plot("custom", "cellular_neighborhoods_plot", {})

    run_job("custom", "proximity_test", {"cell_type_key": "cell_type", "n_perm": 30})
    run_plot("custom", "proximity_test_plot", {})

    run_job("custom", "region_boundary", {"cell_type_key": "cell_type", "interior_labels": [interior_label]})
    run_plot("custom", "region_boundary_plot", {})

    run_job("custom", "infiltration_profile", {"cell_type_key": "cell_type", "target_labels": [target_label]})
    run_plot("custom", "infiltration_profile_plot", {})

    run_job("custom", "milo_differential_abundance",
            {"sample_key": "tma_core", "condition_key": "condition", "cell_type_key": "cell_type"}, timeout=300)
    run_plot("custom", "milo_differential_abundance_plot", {})

    run_job("custom", "lisi_scores", {"batch_key": "tma_core", "label_key": "cell_type"})
    run_plot("custom", "lisi_scores_plot", {})

    run_job("custom", "pseudobulk_deseq2",
            {"sample_key": "tma_core", "condition_key": "condition", "celltype_key": "cell_type",
             "layer": "counts"}, timeout=300)

    adata = MANAGER.get(sid).active_table()
    pb_cell_types = sorted(adata.uns["pseudobulk_de"]["per_celltype"])
    assert pb_cell_types, "no cell type had >=2 pseudobulk samples per condition"
    pb_cell_type = pb_cell_types[0]
    print(f"[ok] pseudobulk_deseq2 produced DE results for: {pb_cell_types}")
    run_plot("custom", "pseudobulk_deseq2_plot", {"cell_type": pb_cell_type})

    # region feature differences (Kruskal-Wallis) by region, per cell type — the
    # TMA cores stand in for annotated regions here.
    run_job("custom", "region_feature_kruskal", {"celltype_key": "cell_type", "region_key": "tma_core"})
    adata = MANAGER.get(sid).active_table()
    rk_cell_types = sorted(adata.uns["region_kruskal"]["per_celltype"])
    assert rk_cell_types, "no cell type had >=2 regions for the Kruskal-Wallis test"
    print(f"[ok] region_feature_kruskal produced results for: {rk_cell_types}")
    run_plot("custom", "region_feature_kruskal_plot", {})

    # persistence round-trip: confirm the new .uns payloads (mask arrays,
    # per-celltype tables) actually survive the zarr checkpoint, not just json.dumps.
    out = os.path.join(str(config.DATA_DIR), "custom_methods_session.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()
    t0 = time.time()
    while time.time() - t0 < 180:
        js = client.get(f"/api/sessions/{sid}/jobs/{sv['job_id']}").json()
        if js["status"] in ("completed", "failed"):
            break
        time.sleep(0.5)
    assert js["status"] == "completed", f"save status {js['status']}"
    print(f"[ok] saved custom-methods session {out} ({os.path.getsize(out)/1e6:.1f} MB)")

    # Load runs on the worker now (fix for the CloudFront 504): the POST returns a
    # `loading` shell immediately and completion arrives on the terminal `session.loading`
    # event the New Session dialog follows. Spy the bus to assert that contract, mirroring
    # the import flow's job.log spy.
    from app.transport.sse import BUS
    loading_events = []
    orig_publish = BUS.publish
    def _spy(event_type, data, _orig=orig_publish):
        if event_type == "session.loading":
            loading_events.append(data)
        return _orig(event_type, data)
    BUS.publish = _spy
    try:
        r2 = client.post("/api/sessions", json={"source": {"kind": "load", "path": out},
                                                "load_id": "e2e-load"})
        assert r2.status_code == 200, r2.text
        sid2 = r2.json()["id"]
        st2 = poll(client, sid2, lambda s: s["summary"]["status"] in ("ready", "errored"))
    finally:
        BUS.publish = orig_publish
    assert st2["summary"]["status"] == "ready", "reloaded session errored"
    terminal = [e for e in loading_events if e.get("done")]
    assert terminal and terminal[-1]["status"] == "ready", f"no terminal load event: {loading_events}"
    print(f"[ok] async load emitted {len(loading_events)} session.loading events (terminal status=ready)")
    ch = st2["app_state"]["compute_history"]
    fn_names = [c["function"] for c in ch]
    expected = ["read_zarr", "normalize_total", "log1p", "pca", "neighbors", "leiden", "rank_genes_groups",
                "identify_tmas", "cellular_neighborhoods", "proximity_test", "region_boundary",
                "infiltration_profile", "milo_differential_abundance", "lisi_scores", "pseudobulk_deseq2",
                "region_feature_kruskal"]
    assert fn_names == expected, fn_names
    print(f"[ok] reloaded: compute_history={fn_names}")

    for fp in ("obs:cell_type", "obs:tma_core", "obs:condition"):
        resp = client.get(f"/api/sessions/{sid2}/data/{fp}")
        assert resp.status_code == 200, f"{fp}: {resp.text}"
    print("[ok] obs:cell_type, obs:tma_core, obs:condition survived reload")
    assert "milo_differential_abundance" in fn_names and "pseudobulk_deseq2" in fn_names
    print("[ok] milo_differential_abundance and pseudobulk_deseq2 uns payloads round-tripped")

    # Every plot still drawn at save time comes back drawn, with all three rendered
    # formats — nine custom-method figures over one save/reload (DESIGN §13.2).
    drawn2 = [p for p in st2["app_state"]["plots"] if p["status"] == "drawn"]
    assert drawn2, [(p["function"], p["status"]) for p in st2["app_state"]["plots"]]
    missing = [p["function"] for p in drawn2
               if set(st2["figures"].get(p["id"], {})) != {"svg", "pdf", "png"}]
    assert not missing, f"reloaded drawn plots with no figure: {missing}"
    kept_mb = sum(sum(f.values()) for f in st2["figures"].values()) / 1e6
    print(f"[ok] {len(drawn2)} drawn plots reloaded with their figures ({kept_mb:.1f} MB)")

    print("\nCUSTOM METHODS E2E CHECKS PASSED")


def make_synthetic_pseudobulk(n_genes=2000, n_de=200, n_samples_per_cond=4, cells_per_sample=300,
                              lfc=1.5, dispersion=0.3, seed=0):
    """Planted-DE per-cell counts for two conditions, one cell type — the ground truth
    `run_pseudobulk_acceptance_flow` scores the method against.

    `n_de` genes carry a real log2 fold-change `lfc` between "control" and "treated"; a
    disjoint tenth of the genes carries a fixed batch effect, so a method that ignores
    the `~batch + condition` design pays for it in false positives. Counts are drawn at
    single-cell resolution (not pre-aggregated), so summing them within a sample is the
    ground-truth pseudobulk profile and `aggregate_pseudobulk` is exactly checkable
    against a direct groupby-sum.

    Per gene, a lognormal baseline per-cell mean; per sample, a lognormal size factor
    standing in for replicate-to-replicate depth variation. Each cell's count is drawn
    negative-binomial with that mean and a fixed `dispersion` — sums of iid NB(r, p)
    draws are themselves NB(n*r, p), so the aggregated profiles stay inside the count
    model DESeq2 assumes rather than only approximating it.

    Returns (counts DataFrame (n_cells x n_genes), obs DataFrame with
    sample_id/condition/batch, is_de bool mask, true_lfc planted fold-changes).
    """
    import numpy as np
    import pandas as pd

    rng = np.random.default_rng(seed)
    baseline = rng.lognormal(mean=1.0, sigma=1.2, size=n_genes)  # baseline = per-cell mean count, one per gene

    de_idx = rng.choice(n_genes, size=n_de, replace=False)       # de_idx = genes carrying the planted fold-change
    sign = rng.choice([-1.0, 1.0], size=n_de)
    true_lfc = np.zeros(n_genes)
    true_lfc[de_idx] = sign * lfc

    n_batch_genes = max(1, n_genes // 10)                        # n_batch_genes = genes carrying a batch effect
    batch_idx = rng.choice(np.setdiff1d(np.arange(n_genes), de_idx), size=n_batch_genes, replace=False)
    batch_lfc = np.zeros(n_genes)
    batch_lfc[batch_idx] = 1.0

    n_samples = 2 * n_samples_per_cond
    counts_chunks, sample_ids, conditions, batches = [], [], [], []
    for s in range(n_samples):
        condition = "control" if s < n_samples_per_cond else "treated"
        batch = "b0" if s % 2 == 0 else "b1"
        size_factor = rng.lognormal(0.0, 0.15)                   # size_factor = per-sample depth multiplier
        mean = baseline.copy()
        if condition == "treated":
            mean = mean * (2.0 ** true_lfc)
        if batch == "b1":
            mean = mean * (2.0 ** batch_lfc)
        mean = mean * size_factor                                # mean = per-cell NB mean for this sample
        r = 1.0 / dispersion                                     # r = NB "number of successes" (fixed dispersion)
        p = r / (r + mean)                                       # p = per-gene NB success probability
        cells = rng.negative_binomial(r, p, size=(cells_per_sample, n_genes))
        counts_chunks.append(cells)
        sample_id = f"sample{s}"
        sample_ids.extend([sample_id] * cells_per_sample)
        conditions.extend([condition] * cells_per_sample)
        batches.extend([batch] * cells_per_sample)

    counts = pd.DataFrame(np.vstack(counts_chunks), columns=[f"gene{i}" for i in range(n_genes)])
    obs = pd.DataFrame({"sample_id": sample_ids, "condition": conditions, "batch": batches})
    is_de = np.zeros(n_genes, dtype=bool)
    is_de[de_idx] = True
    return counts, obs, is_de, true_lfc


def _write_pseudobulk_store(store, counts, obs):
    """Write per-cell synthetic counts as the smallest SpatialData store a session will
    open: one circles element the table annotates, and raw integer counts in `.X` (no
    layer), which is the state `custom.pseudobulk_deseq2` is meant to be run in — the
    step has to precede normalization, and its raw-counts gate reads `.X` by default."""
    import anndata as ad
    import geopandas as gpd
    import numpy as np
    import pandas as pd
    import shapely
    from spatialdata import SpatialData
    from spatialdata.models import ShapesModel, TableModel

    n_cells = counts.shape[0]
    cell_ids = [f"cell{i}" for i in range(n_cells)]
    table_obs = pd.DataFrame({
        "sample_id": pd.Categorical(obs["sample_id"].values),
        "condition": pd.Categorical(obs["condition"].values),
        "batch": pd.Categorical(obs["batch"].values),
        # one cell type: the acceptance criteria are about the DE fit, so the per-cell-type
        # loop must run but must not split the 8 pseudobulk samples into underpowered halves.
        "cell_type": pd.Categorical(["T"] * n_cells),
        "region": pd.Categorical(["cells"] * n_cells),
        "instance_id": np.arange(n_cells),
    }, index=cell_ids)
    adata = ad.AnnData(X=counts.values.astype(np.int32), obs=table_obs,
                       var=pd.DataFrame(index=list(counts.columns)))
    # Coordinates are irrelevant to pseudobulk DE but a session needs a spatial key to
    # build its canvas; a deterministic lattice keeps the store reproducible.
    side = int(np.ceil(np.sqrt(n_cells)))
    xy = np.column_stack(np.divmod(np.arange(n_cells), side)).astype(float)
    adata.obsm["spatial"] = xy
    table = TableModel.parse(adata, region="cells", region_key="region", instance_key="instance_id")
    shapes = ShapesModel.parse(
        gpd.GeoDataFrame({"radius": np.full(n_cells, 0.4)},
                         geometry=[shapely.Point(x, y) for x, y in xy], index=cell_ids))
    SpatialData(shapes={"cells": shapes}, tables={"table": table}).write(store)


def run_pseudobulk_acceptance_flow(client):
    """Score `custom.pseudobulk_deseq2` against planted ground truth: does the shipped
    step actually recover known differential expression, at the effect size and the error
    rate the method claims?

    Every other flow asserts that the step ran and wrote its uns payload; this one asserts
    the numbers in that payload are right. The criteria and their thresholds are the
    method's stated acceptance bar (recall >= 0.80 of planted DE genes with the correct
    sign, estimated-vs-true log-fold-change correlation > 0.80, empirical false-positive
    rate among null genes <= 0.10 against a nominal alpha of 0.05, PCA/condition adjusted
    Rand index > 0.5) — they were only ever checked by a `__main__` block in the vendored
    module, so nothing ran them against the code as shipped.

    Criteria 1 and 2 are scored on the table the *registry entry* wrote through the job
    API, so a regression in the app's wiring (wrong contrast direction, a dropped batch
    covariate, the raw-counts gate) fails the flow, not just a regression in the vendored
    math. Criteria 3, 4 and 5 have no app surface — aggregation exactness, the
    min_cells/min_count filters and the pseudobulk PCA are internal to the step — so those
    call the vendored functions with the parameters the registry entry passes, and the
    resulting fold-changes are compared against the app's to prove the two agree."""
    import numpy as np
    import pandas as pd
    from sklearn.cluster import KMeans
    from sklearn.decomposition import PCA
    from sklearn.metrics import adjusted_rand_score

    from app.deps import MANAGER
    from app.registry.custom._vendor import pb_compute

    t_flow = time.time()
    counts, obs, is_de, true_lfc = make_synthetic_pseudobulk()
    gene_to_idx = {g: i for i, g in enumerate(counts.columns)}
    print(f"[ok] synthetic fixture: {counts.shape[0]} cells x {counts.shape[1]} genes, "
          f"{int(is_de.sum())} planted DE genes, {obs['sample_id'].nunique()} samples")

    # [3] aggregation correctness: G @ counts must equal a direct groupby sum, or every
    # downstream statistic is testing the wrong numbers.
    pb = pb_compute.aggregate_pseudobulk(counts.values, obs, sample_key="sample_id",
                                         condition_key="condition", batch_key="batch",
                                         genes=list(counts.columns))
    direct = counts.groupby(obs["sample_id"].values).sum().loc[pb.counts.index]
    max_dev = float(np.max(np.abs(pb.counts.values - direct.values)))
    assert np.allclose(pb.counts.values, direct.values), "aggregation mismatch vs. direct groupby sum"
    direct_n = obs.groupby("sample_id").size().loc[pb.counts.index]
    assert (pb.metadata["n_cells"].values == direct_n.values).all(), "n_cells mismatch"
    print(f"[3] aggregate_pseudobulk == direct groupby sum (max deviation {max_dev:g}), "
          f"n_cells matches for all {pb.counts.shape[0]} pseudobulk samples")

    # [5] the QC filters drop what they claim to: min_cells above the cell count leaves no
    # pseudobulk group at all, and an unsatisfiable gene filter cannot keep every gene.
    dropped = pb_compute.aggregate_pseudobulk(counts.values, obs, sample_key="sample_id",
                                              condition_key="condition", batch_key="batch",
                                              genes=list(counts.columns), min_cells=counts.shape[0] + 1)
    assert dropped.counts.shape[0] == 0, "min_cells should have dropped every pseudobulk group"
    over_filtered = pb_compute.filter_genes(pb, min_count=10**9, min_samples=10**9)
    assert over_filtered.counts.shape[1] < pb.counts.shape[1], "filter_genes kept every gene"
    print(f"[5] min_cells={counts.shape[0] + 1} dropped all {pb.counts.shape[0]} groups; "
          f"unsatisfiable filter_genes kept {over_filtered.counts.shape[1]} of {pb.counts.shape[1]} genes")

    staging = tempfile.mkdtemp(dir=str(config.DATA_DIR))  # sessions only read under DATA_DIR
    try:
        store = os.path.join(staging, "pseudobulk_synthetic.zarr")
        _write_pseudobulk_store(store, counts, obs)
        sid = new_session(client, store)
        print(f"[ok] pseudobulk acceptance session created {sid[:8]}")

        # Left to auto-infer: two condition levels sort to ref="control", tested="treated",
        # so a positive log2FoldChange means higher in treated — the sign convention the
        # planted `true_lfc` is written in.
        client.post(f"/api/sessions/{sid}/jobs", json={
            "namespace": "custom", "function": "pseudobulk_deseq2",
            "params": {"sample_key": "sample_id", "condition_key": "condition",
                       "celltype_key": "cell_type", "batch_key": "batch",
                       "min_cells": 10, "min_count": 10, "shrink": True, "alpha": 0.05}})
        st = poll(client, sid, lambda s: hist_status(s, "pseudobulk_deseq2")[0] in ("completed", "failed"),
                  timeout=300)
        status, _ = hist_status(st, "pseudobulk_deseq2")
        assert status == "completed", f"custom.pseudobulk_deseq2 {status}"
        record = next(r for r in st["app_state"]["compute_history"] if r["function"] == "pseudobulk_deseq2")
        assert record["library_versions"]["custom.pseudobulk_deseq2"] == "2", record["library_versions"]

        def warned(tool, **arguments):
            """Whether the assistant is told that an earlier version made what it reads."""
            answer, content = mcp_call(client, tool, {"session_id": sid, **arguments})
            return "run by an earlier release" in (json.dumps(answer) if answer else content[-1]["text"])

        # A figure an earlier version drew is this one's once it is redrawn.
        client.post(f"/api/sessions/{sid}/jobs", json={
            "namespace": "custom", "function": "pseudobulk_deseq2_plot", "params": {"key_added": "pseudobulk_de"}})
        plot = MANAGER.get(sid).app_state["plots"][-1]
        assert wait_job(client, sid, plot["id"])["status"] == "drawn"
        assert not any(warned(tool) for tool in ("get_session", "list_jobs", "list_plots"))
        # An earlier version ran it with shrinkage, against the condition's first level, which
        # is right while that is the reference.
        cells = MANAGER.get(sid).active_table().obs
        by_name, reversed_order = (cells["condition"].astype("category").cat.reorder_categories(order)
                                   for order in (["control", "treated"], ["treated", "control"]))
        run = MANAGER.get(sid).app_state["compute_history"][-1]
        del plot["library_versions"]["custom.pseudobulk_deseq2_plot"], run["library_versions"]["custom.pseudobulk_deseq2"]
        cells["condition"] = by_name
        assert not any(warned(tool) for tool in ("get_session", "list_jobs", "list_plots"))
        cells["condition"] = reversed_order
        run["params"]["shrink"] = False
        assert not any(warned(tool) for tool in ("get_session", "list_jobs", "list_plots"))
        run["params"]["shrink"] = True
        # The plot reads the default key when it names none.
        plot["params"] = {**plot["params"], "key_added": None}
        assert all(warned(tool) for tool in ("get_session", "list_jobs", "list_plots"))
        assert warned("get_job", job_id=plot["id"]) and warned("view_plot", plot_id=plot["id"])
        cells["condition"] = by_name
        assert client.post(f"/api/sessions/{sid}/plots/{plot['id']}/redraw").status_code == 200
        assert wait_job(client, sid, plot["id"])["status"] == "drawn"
        assert plot["library_versions"]["custom.pseudobulk_deseq2_plot"] == "2", plot["library_versions"]
        assert not warned("view_plot", plot_id=plot["id"])
        cells["condition"] = reversed_order
        assert warned("view_plot", plot_id=plot["id"])
        cells["condition"] = by_name
        run["library_versions"]["custom.pseudobulk_deseq2"] = "2"
        print("[ok] the assistant is warned of an earlier version's result where it is wrong, and only there")

        stored = MANAGER.get(sid).active_table().uns["pseudobulk_de"]
        assert list(stored["contrast"]) == ["condition", "treated", "control"], stored["contrast"]
        assert list(stored["per_celltype"]) == ["T"], list(stored["per_celltype"])
        ct_table = stored["per_celltype"]["T"]
        results = pd.DataFrame(ct_table["values"], index=ct_table["gene"])
        print(f"[ok] registry entry wrote {results.shape[0]} genes x {list(results.columns)} "
              f"for contrast {list(stored['contrast'])}")
    finally:
        shutil.rmtree(staging, ignore_errors=True)

    kept_idx = np.array([gene_to_idx[g] for g in results.index])
    kept_is_de = is_de[kept_idx]
    kept_true_lfc = true_lfc[kept_idx]

    # [1] recovery of the planted signal. `recall` counts a DE gene as recovered only if it
    # is significant AND moved in the planted direction, so a sign flip anywhere in the
    # contrast plumbing reads as zero recall rather than as a pass.
    sig = results["padj"].values < 0.05
    correct_sign = np.sign(results["log2FoldChange"].values) == np.sign(kept_true_lfc)
    recall = np.mean(sig[kept_is_de] & correct_sign[kept_is_de])
    corr = np.corrcoef(results["log2FoldChange"].values[kept_is_de], kept_true_lfc[kept_is_de])[0, 1]
    print(f"[1] recall={recall:.4f} (expect >=0.80), LFC correlation={corr:.4f} (expect >0.80)")
    assert recall >= 0.8, f"recovered only {recall:.2%} of planted DE genes"
    assert corr > 0.8, f"estimated vs. true LFC correlation {corr:.4f} too low"

    # [2] FDR control. The null genes include the batch-effect genes, so a design that
    # dropped the batch covariate inflates this well past the nominal 0.05; the 0.10 bar is
    # the sampling slack around 0.05 at this fixture size, not a licence to be
    # anti-conservative.
    non_de = ~kept_is_de
    fpr = np.mean(results["pvalue"].values[non_de] < 0.05)
    print(f"[2] false-positive rate among {int(non_de.sum())} non-DE genes = {fpr:.4f} "
          f"(nominal 0.05, expect <=0.10)")
    assert fpr <= 0.10, f"false-positive rate {fpr:.4f} not controlled near nominal alpha"

    # [4] the pseudobulk profiles themselves separate the conditions. Scored on the same
    # aggregation the app ran, refit here because the live DeseqDataSet (which carries the
    # variance-stabilizing transform) is deliberately not persisted into uns.
    pb_filtered = pb_compute.filter_genes(pb, min_count=10)
    assert list(pb_filtered.genes) == list(results.index), \
        "direct filter_genes kept a different gene set than the registry entry did"
    # n_cpus=1: the app runs its fit inside the compute pool, where PyDESeq2 may spin up its
    # own joblib workers; asking for them here instead — in the API process, which already
    # holds a reusable joblib executor — trips joblib's pool reuse. The fit is per-gene
    # independent, so the worker count changes only the wall clock, as the LFC check below
    # asserts against the app's own result.
    de = pb_compute.run_deseq2(pb_filtered, condition_key="condition",
                               contrast=["condition", "treated", "control"], batch_key="batch",
                               shrink=True, alpha=0.05, n_cpus=1)
    lfc_gap = float(np.max(np.abs(de.results.loc[results.index, "log2FoldChange"].values
                                  - results["log2FoldChange"].values)))
    assert lfc_gap < 1e-6, f"registry entry and direct vendored call disagree by {lfc_gap:g} in LFC"
    de.dds.vst()
    vst = de.dds.layers["vst_counts"]
    pcs = PCA(n_components=2, random_state=0).fit_transform(vst - vst.mean(axis=0))
    km = KMeans(n_clusters=2, n_init=10, random_state=0).fit_predict(pcs)
    ari = adjusted_rand_score(de.dds.obs["condition"].values, km)
    print(f"[4] PCA/condition adjusted Rand index = {ari:.4f} (expect >0.5); registry vs. direct "
          f"LFC agree to {lfc_gap:g}")
    assert ari > 0.5, f"pseudobulk PCA does not separate conditions (ARI {ari:.4f})"

    print(f"[ok] pseudobulk acceptance criteria all met in {time.time() - t_flow:.1f}s")


def run_condition_comparison_checks():
    """The steps that compare samples or regions, on simulated counts whose answer is read
    straight off the cells: `custom.pseudobulk_deseq2` gives the asked contrast's direction
    and size whatever the levels and the column are called, and refuses a sample that holds
    two conditions; its plot refuses a result an earlier version saved the wrong way round;
    `custom.region_feature_kruskal` compares regions only; and Milo's fold changes stay at
    zero when samples of different sizes don't differ."""
    import types
    import anndata as ad
    import numpy as np
    import pandas as pd
    from app.registry.custom.milo_da import MiloDifferentialAbundance
    from app.registry.custom.pseudobulk_deseq2 import PseudobulkDESeq2, PseudobulkDESeq2Plot
    from app.registry.custom.region_feature_kruskal import RegionFeatureKruskal

    rng = np.random.default_rng(0)
    n_genes, changed, per_sample = 200, slice(0, 10), 60
    base = rng.gamma(2, 0.6, n_genes) + 0.3

    def session_of(adata):
        return types.SimpleNamespace(active_table=lambda: adata, sdata=None)

    def table(groups, fold):
        """One block of cells per (sample, group); the first ten genes are `fold[group]`
        times the baseline."""
        rows, obs = [], []
        for sample, group in groups:
            mean = base * rng.lognormal(0, 0.1, n_genes)
            mean[changed] *= fold[group]
            rows.append(rng.poisson(mean, (per_sample, n_genes)))
            obs += [(sample, group, "T")] * per_sample
        frame = pd.DataFrame(obs, columns=["patient", "group", "type"], index=[str(i) for i in range(len(obs))])
        return ad.AnnData(np.vstack(rows).astype("float32"), obs=frame.astype("category"),
                          var=pd.DataFrame(index=[f"g{i}" for i in range(n_genes)]))

    def raw_log2_ratio(adata, tested, ref):
        mean = {g: adata.X[(adata.obs["group"] == g).to_numpy()][:, changed].mean() for g in (tested, ref)}
        return float(np.log2(mean[tested] / mean[ref]))

    def run_de(adata, tested, ref, column="group"):
        return PseudobulkDESeq2().execute({"sample_key": "patient", "condition_key": column, "celltype_key": "type",
                                           "tested_level": tested, "ref_level": ref}, session_of(adata))

    two = table([(f"s{i}", "case" if i < 4 else "control") for i in range(8)], {"case": 4, "control": 1})
    three = table([(f"s{i}", "ABC"[i // 4]) for i in range(12)], {"A": 1, "B": 4, "C": 8})
    two.obs["condition"] = two.obs["group"]
    for adata, tested, ref, column in ((two, "case", "control", "condition"), (two, "case", "control", "group"),
                                       (two, "control", "case", "group"), (three, "C", "B", "group"), (three, "A", "B", "group")):
        result = run_de(adata, tested, ref, column)
        assert result.status == "completed", result.error
        stored = result.changed_facets["uns"]["pseudobulk_de"]
        values = stored["per_celltype"]["T"]["values"]
        found, expected = float(np.median(values["log2FoldChange"][changed])), raw_log2_ratio(adata, tested, ref)
        assert abs(found - expected) < 0.25, f"{tested} vs {ref}: log2 fold change {found:.2f}, means give {expected:.2f}"
        assert np.sign(np.median(values["stat"][changed])) == np.sign(expected), (tested, ref)
    print("[ok] pseudobulk fold changes have the asked contrast's direction and size, for two and three levels")

    old = {**run_de(two, "case", "control").changed_facets["uns"]["pseudobulk_de"]}
    del old["revision"]
    two.uns["pseudobulk_de"] = old
    drawn = PseudobulkDESeq2Plot().execute({}, session_of(two))
    assert drawn.status == "failed" and "against 'case' instead of 'control'" in drawn.error, drawn.error
    two.uns["pseudobulk_de"] = {**old, "contrast": ["group", "control", "case"]}
    drawn = PseudobulkDESeq2Plot().execute({}, session_of(two))
    assert drawn.status == "drawn", drawn.error
    # The column's own order decided it, not the names'.
    two.obs["group"] = two.obs["group"].cat.reorder_categories(["control", "case"])
    two.uns["pseudobulk_de"] = old
    drawn = PseudobulkDESeq2Plot().execute({}, session_of(two))
    assert drawn.status == "drawn", drawn.error
    unknown = two.copy()
    del unknown.obs["group"]
    drawn = PseudobulkDESeq2Plot().execute({}, session_of(unknown))
    assert drawn.status == "failed" and "doesn't say whether" in drawn.error, drawn.error
    print("[ok] the pseudobulk plot refuses a saved result whose fold changes are the wrong way round, and only that")

    within = table([(f"s{i}", region) for i in range(4) for region in ("core", "margin")], {"core": 4, "margin": 1})
    refused = run_de(within, "core", "margin")
    assert refused.status == "failed" and "4 of 4 'patient' samples" in refused.error, refused.error
    refused = MiloDifferentialAbundance().execute({"sample_key": "patient", "condition_key": "group"}, session_of(within))
    assert refused.status == "failed" and "4 of 4 'patient' samples" in refused.error, refused.error
    print("[ok] pseudobulk and Milo refuse a sample that holds two conditions")

    # Ten genes differ only in the cells outside both regions.
    regions = table([("s0", "core"), ("s1", "margin"), ("s2", "outside")], {"core": 1, "margin": 1, "outside": 8})
    regions.obs["drawn"] = regions.obs["group"].cat.rename_categories({"outside": "unassigned"})
    regions.obs["labelled"] = regions.obs["group"].where(regions.obs["group"] != "outside")
    for column, extra, expected in (("drawn", {}, ["core", "margin"]), ("labelled", {}, ["core", "margin"]),
                                    ("drawn", {"include_unassigned": True}, ["core", "margin", "unassigned"])):
        result = RegionFeatureKruskal().execute({"celltype_key": "type", "region_key": column, **extra}, session_of(regions))
        assert result.status == "completed", result.error
        compared = list(result.changed_facets["uns"]["region_kruskal"]["per_celltype"]["T"]["regions"])
        assert compared == expected, (column, extra, compared)
    print("[ok] the region test leaves out cells with no region, and unassigned ones unless asked")

    sizes = [400] * 3 + [2000] * 3
    blob = ad.AnnData(obs=pd.DataFrame({
        "patient": np.repeat([f"s{i}" for i in range(6)], sizes),
        "group": np.repeat(["control"] * 3 + ["treated"] * 3, sizes)}, index=[str(i) for i in range(sum(sizes))]))
    blob.obsm["X_pca"] = rng.normal(size=(blob.n_obs, 10))
    result = MiloDifferentialAbundance().execute({"sample_key": "patient", "condition_key": "group"}, session_of(blob))
    assert result.status == "completed", result.error
    drift = float(np.median(result.changed_facets["uns"]["milo"]["results"]["logFC"]))
    assert abs(drift) < 0.1, f"Milo's median log2 fold change is {drift:.2f} where nothing differs"
    print(f"[ok] Milo's fold changes stay at zero for samples of 400 and 2,000 cells (median {drift:+.3f})")


def run_zarr_import_flow(client):
    """SpatialData-zarr importer (io.read_zarr): exercises the underlying archive
    reader on a .zarr dir, a .zarr.zip, and a .zarr.tar.gz, then an API import
    round-trip for each archive (placed under the data dir) into a ready session."""
    import tarfile
    import zipfile

    from app.persistence.store import read_spatialdata_archive

    staging = tempfile.mkdtemp(dir=str(config.DATA_DIR))  # archives must live under DATA_DIR
    zip_path = os.path.join(staging, "xenium_tma.zarr.zip")
    targz_path = os.path.join(staging, "xenium_tma.zarr.tar.gz")
    try:
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_STORED) as zf:
            for root, _, files in os.walk(XENIUM_TMA):
                for f in files:
                    full = os.path.join(root, f)
                    zf.write(full, os.path.relpath(full, XENIUM_TMA))
        with tarfile.open(targz_path, "w:gz") as tf:
            tf.add(XENIUM_TMA, arcname=os.path.basename(XENIUM_TMA))

        # underlying method: every format reads to a SpatialData with tables; only
        # archives allocate a temp extract dir (the caller owns its cleanup).
        for label, p, expect_tmp in [("dir", XENIUM_TMA, False), ("zip", zip_path, True),
                                     ("tar.gz", targz_path, True)]:
            sdata, extract_dir, _ = read_spatialdata_archive(p)
            assert list(getattr(sdata, "tables", {}).keys()), f"{label}: no tables read"
            assert (extract_dir is not None) == expect_tmp, f"{label}: extract_dir={extract_dir}"
            if extract_dir:
                shutil.rmtree(extract_dir, ignore_errors=True)
            print(f"[ok] read_spatialdata_archive({label}) -> tables={list(sdata.tables.keys())}")

        # API import round-trip: each archive bootstraps a ready session via io.read_zarr.
        # The zip import also asserts the reader's log streams live as `job.log` events
        # (transport/livelog.py) so the import UI shows progress instead of a frozen
        # spinner; the tar.gz import just confirms the plain round-trip.
        from app.transport.sse import BUS
        for label, p in [("zip", zip_path), ("tar.gz", targz_path)]:
            streamed = []
            orig_publish = BUS.publish
            def _spy(event_type, data, _orig=orig_publish):
                if event_type == "job.log":
                    streamed.append(data)
                return _orig(event_type, data)
            BUS.publish = _spy
            try:
                r = client.post("/api/sessions", json={"source": {
                    "kind": "read", "namespace": "io", "function": "read_zarr", "params": {"store": p}}})
                assert r.status_code == 200, r.text
                sid = r.json()["id"]
                st = poll(client, sid, lambda s: s["summary"]["status"] in ("ready", "errored"))
            finally:
                BUS.publish = orig_publish
            assert st["summary"]["status"] == "ready", f"{label} import errored"
            assert [c["function"] for c in st["app_state"]["compute_history"]] == ["read_zarr"]
            assert st["fields"]["obs"], f"{label}: no obs fields after import"
            if label == "zip":
                mine = [d for d in streamed if d["session_id"] == sid]
                assert mine, "no job.log events streamed during import"
                assert all(set(d) == {"session_id", "job_id", "chunk"} for d in mine)
                print(f"[ok] import streamed {len(mine)} live job.log chunks")
            assert client.delete(f"/api/sessions/{sid}").status_code == 200
            print(f"[ok] imported {label} archive -> ready session {sid[:8]}")
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    print("[ok] SpatialData-zarr import flow passed")


def run_version_flow(client):
    """A version saved by the Cirro app (docs/LAYER_FORMAT.md), opened as in a Cirro
    workspace: the base store and the version each sit in a read-only dataset folder named
    for the dataset, and the parent is found through the workspace's folder map
    (`config.CIRRO_DATASETS`, from SDS_CIRRO_DATASETS). The version is written here by
    hand to the format, over the Visium fixture: it replaces the `cluster` obs column (a
    whiteout of the node plus the new column's objects) and adds `margin_score`.

    Checks that the open dialog's list and the folder browser offer the version, that
    opening it yields both columns from a private copy (no links into the base), that a
    save writes a new checkpoint while refusing to write over the version, that neither
    dataset folder changes, and that a parent which isn't attached fails with a plain
    message."""
    import zipfile

    import anndata as ad
    import numpy as np
    import pandas as pd
    import zarr

    from app import datasets
    from app.deps import MANAGER
    from app.persistence import store
    from app.persistence.sds_layers import LAYER_FORMAT, LAYER_FORMAT_VERSION, LAYER_MANIFEST

    # Resolved: the data dir may be reached through a link, and the listings report
    # resolved paths.
    staging = pathlib.Path(tempfile.mkdtemp(dir=str(config.DATA_DIR))).resolve()
    mounts = staging / "datasets"
    base_dir = mounts / "Visium base store"
    version_dir = mounts / "Tumor margin regions"
    orphan_dir = mounts / "Orphan version"
    base_store = base_dir / "data" / "visium_hne.zarr"  # one dataset with a data/ level...
    overlay = version_dir / "overlay"                    # ...and one without
    obs_path = "tables/adata/obs"
    replaced = f"{obs_path}/cluster/"
    folders = {"base-0001": base_dir.name, "ver-0002": version_dir.name}
    workspace_map = config.CIRRO_DATASETS
    sids = []
    try:
        shutil.copytree(DATA, base_store)

        # Edit a hard-linked copy of the base with anndata, then take every object that
        # differs from the base as the overlay. zarr writes by replacing a file, never in
        # place, so the links leave the base alone (asserted below).
        scratch = staging / "scratch.zarr"
        shutil.copytree(base_store, scratch, copy_function=os.link)
        obs = zarr.open_group(str(scratch / obs_path), mode="r+")
        n = obs["_index"].shape[0]
        is_margin = np.arange(n) % 3 == 0
        score = np.arange(n, dtype="float64") / n
        ad.io.write_elem(obs, "cluster", pd.Categorical(np.where(is_margin, "margin", "core")))
        ad.io.write_elem(obs, "margin_score", score)
        obs.attrs["column-order"] = [*obs.attrs["column-order"], "margin_score"]
        store._consolidate(str(scratch))

        def objects(root):
            return {p.relative_to(root).as_posix(): p for p in root.rglob("*") if p.is_file()}
        before, after = objects(base_store), objects(scratch)
        # A whiteout hides the node in the layers below, so the version must carry every
        # object of the column it replaces, changed or not.
        keys = sorted(k for k, p in after.items()
                      if k.startswith(replaced) or k not in before
                      or p.stat().st_ino != before[k].stat().st_ino)
        gone = sorted(k for k in before if k not in after and not k.startswith(replaced))
        for key in keys:
            (overlay / key).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(after[key], overlay / key)
        shutil.rmtree(scratch)
        base_obs = zarr.open_group(str(base_store / obs_path), mode="r")
        assert "margin_score" not in base_obs.attrs["column-order"], "building the version wrote into the base"
        assert "margin" not in set(ad.io.read_elem(base_obs["cluster"]).categories)
        assert f"{obs_path}/margin_score/zarr.json" in keys and "zarr.json" in keys, keys

        ref = "cirro:::dataset:base-0001/visium_hne.zarr"
        manifest = {
            "format": LAYER_FORMAT, "format_version": LAYER_FORMAT_VERSION,
            "parent": ref, "base": ref, "depth": 1,
            "title": "Margin labels", "message": "", "created_at": "2026-10-21T00:00:00.000Z",
            "created_by": "test", "app": {"id": "spatial-data-studio", "version": "test"},
            "overlay": "overlay",
            "files": [{"key": k, "size": (overlay / k).stat().st_size} for k in keys],
            "deleted": [replaced, *gone],
            "changes": [{"op": "set-obs", "table": "adata", "column": "cluster", "kind": "categorical"},
                        {"op": "set-obs", "table": "adata", "column": "margin_score", "kind": "numeric"}],
        }
        (version_dir / LAYER_MANIFEST).write_text(json.dumps(manifest))
        orphan_dir.mkdir()
        (orphan_dir / LAYER_MANIFEST).write_text(json.dumps({
            **manifest, "parent": "cirro:::dataset:gone-9999/layer.json", "title": "Orphan",
            "files": [], "deleted": []}))
        print(f"[ok] wrote a version of {len(keys)} objects and {len(manifest['deleted'])} "
              f"whiteouts over the Visium store")

        # Mounted read-only, as a workspace mounts every attached dataset.
        for p in [mounts, *mounts.rglob("*")]:
            p.chmod(0o555 if p.is_dir() else 0o444)

        def snapshot():
            return {p.relative_to(mounts).as_posix(): (p.stat().st_size, p.stat().st_mtime_ns)
                    for p in mounts.rglob("*")}
        untouched = snapshot()
        config.CIRRO_DATASETS = folders

        datasets.invalidate()
        listed = [d for d in client.get("/api/fs/datasets").json()["datasets"]
                  if d["path"].startswith(str(mounts))]
        assert {d["path"] for d in listed} == {str(version_dir), str(orphan_dir)}, listed
        entry = next(d for d in listed if d["path"] == str(version_dir))
        assert entry["name"] == f"{staging.name}/datasets/Tumor margin regions — Margin labels", entry
        kinds = {e["name"]: e["kind"] for e in
                 client.get("/api/fs/browse", params={"path": str(mounts)}).json()["entries"]}
        assert kinds == {"Orphan version": "dataset", "Tumor margin regions": "dataset",
                         "Visium base store": "dir"}, kinds
        print(f"[ok] the open dialog lists the version as {entry['name']!r}; browse offers it as a dataset")

        # Sized by its base, as an archive of the same bytes is, not by its overlay alone.
        estimate = store.estimate_resident_mb(str(version_dir))
        assert estimate >= round(store._dir_bytes(base_store) * 4.0 * 0.3 / 1e6, 1), estimate
        print(f"[ok] admission sizes the version at {estimate} MB, by its base")

        r = client.post("/api/sessions", json={"source": {"kind": "load", "path": str(version_dir)}})
        assert r.status_code == 200, r.text
        sid = r.json()["id"]
        sids.append(sid)
        st = poll(client, sid, lambda s: s["summary"]["status"] in ("ready", "errored"))
        assert st["summary"]["status"] == "ready", st["summary"]
        sess = MANAGER.get(sid)
        assert sess.name == version_dir.name, sess.name
        links = [p for p in pathlib.Path(sess.extract_dir).rglob("*") if p.is_symlink()]
        assert not links, f"the flattened version links into the base: {links[:3]}"
        counts = {v["value"]: v["count"] for v in
                  client.get(f"/api/sessions/{sid}/obs/cluster/values").json()["values"]}
        assert counts == {"margin": int(is_margin.sum()), "core": int((~is_margin).sum())}, counts
        got = fetch_arrow(client, sid, "obs:margin_score").column("value").to_pylist()
        assert np.allclose(got, score), "margin_score differs from the version's"
        print(f"[ok] opened the version: cluster replaced ({counts}), margin_score added")

        try:
            store.save_spatialdata(sess.sdata, str(version_dir), sess.app_state)
        except RuntimeError as e:
            assert "saved version" in str(e), e
        else:
            raise AssertionError("a save over the version's folder went through")
        sv = client.post(f"/api/sessions/{sid}/save",
                         json={"folder": f"{staging.name}/saved", "prefix": "margins"}).json()
        assert wait_job(client, sid, sv["job_id"])["status"] == "completed"
        with zipfile.ZipFile(sess.store_path) as zf:
            assert f"{obs_path}/margin_score/zarr.json" in zf.namelist()
        print(f"[ok] saved as a new checkpoint {os.path.basename(sess.store_path)}; "
              "a save over the version is refused")

        assert snapshot() == untouched, "a dataset folder changed"
        print("[ok] the read-only base and version are as they were")

        attached = "This version is built on dataset gone-9999, which isn't attached to this workspace"
        r = client.post("/api/sessions", json={"source": {"kind": "load", "path": str(orphan_dir)}})
        assert r.status_code == 400 and r.json()["detail"] == attached, r.text
        r = client.post("/api/sessions", json={"source": {
            "kind": "read", "namespace": "io", "function": "read_zarr", "params": {"store": str(orphan_dir)}}})
        sids.append(r.json()["id"])
        st = poll(client, sids[-1], lambda s: s["summary"]["status"] in ("ready", "errored"))
        assert st["summary"]["status"] == "errored" and attached in st["summary"]["error"], st["summary"]
        config.CIRRO_DATASETS = None
        r = client.post("/api/sessions", json={"source": {"kind": "load", "path": str(orphan_dir)}})
        assert r.status_code == 400 and "dataset gone-9999 is not at" in r.json()["detail"], r.text
        config.CIRRO_DATASETS = {**folders, "base-0001": "../saved"}
        r = client.post("/api/sessions", json={"source": {"kind": "load", "path": str(version_dir)}})
        assert r.status_code == 400 and "not a version the Studio can open" in r.json()["detail"], r.text
        print("[ok] a parent that isn't attached, or a map leading out of the datasets "
              "folder, fails with a plain 400")

        extract_dir = sess.extract_dir
        for s in sids:
            assert client.delete(f"/api/sessions/{s}").status_code == 200
        sids.clear()
        assert not os.path.exists(extract_dir), "closing the session left its flattened copy"
    finally:
        config.CIRRO_DATASETS = workspace_map
        for s in sids:
            client.delete(f"/api/sessions/{s}")
        if mounts.exists():
            for p in [mounts, *mounts.rglob("*")]:
                p.chmod(0o755 if p.is_dir() else 0o644)
        shutil.rmtree(staging, ignore_errors=True)
        datasets.invalidate()
    print("[ok] version flow passed")


def new_session(client, path=DATA):
    """Open a saved checkpoint (`.zarr.zip`/`.sdata.zarr.zip`) via `load`, or bootstrap
    a raw `.zarr` dataset via the `read_zarr` reader. Both live under the single
    DATA_DIR now; the file kind (zipped checkpoint vs raw dir) picks the path. Both run
    on the session's worker — the load unzips/re-tiles, the read bootstraps — so the POST
    returns a `loading` shell immediately; wait for the session to become ready."""
    if str(path).endswith(".zarr.zip"):
        source = {"kind": "load", "path": path}
    else:
        source = {"kind": "read", "namespace": "io", "function": "read_zarr", "params": {"store": path}}
    r = client.post("/api/sessions", json={"source": source})
    assert r.status_code == 200, r.text
    sid = r.json()["id"]
    st = poll(client, sid, lambda s: s["summary"]["status"] in ("ready", "errored"))
    if st["summary"]["status"] == "errored":
        raise RuntimeError(f"session {sid} errored")
    return sid


def wait_job(client, sid, job_id, timeout=180):
    t0 = time.time()
    while time.time() - t0 < timeout:
        js = client.get(f"/api/sessions/{sid}/jobs/{job_id}").json()
        if js["status"] in ("completed", "drawn", "failed", "cancelled"):
            return js
        time.sleep(0.5)
    raise TimeoutError(f"job {job_id} did not finish")


def job_log(client, sid, job_id):
    """What a job left to read, the reason when it failed: its status alone doesn't say."""
    return client.get(f"/api/sessions/{sid}/jobs/{job_id}/log").text


def fetch_arrow(client, sid, field):
    resp = client.get(f"/api/sessions/{sid}/data/{field}")
    assert resp.status_code == 200, f"{field}: {resp.text}"
    return ipc.open_stream(io.BytesIO(resp.content)).read_all()


def n_obs_of(client, sid):
    inv = client.get(f"/api/sessions/{sid}/elements").json()
    return inv["tables"][0]["n_obs"]


def run_staging_flow(client):
    """Staged (PENDING) recipe steps + preflight (recent 'Recipes: staged steps,
    preflight, run-all' commit): stage -> edit params -> run-all -> completed, plus
    the preflight validator and the pending-endpoint 409s."""
    sid = new_session(client)

    # preflight: an unknown function is reported; a referenced key nothing produces
    # is flagged as unresolved.
    pf = client.post(f"/api/sessions/{sid}/recipe/preflight", json={"steps": [
        {"namespace": "gr", "function": "does_not_exist", "params": {}}]}).json()
    assert "gr.does_not_exist" in pf["unknown_functions"], pf
    pf = client.post(f"/api/sessions/{sid}/recipe/preflight", json={"steps": [
        {"namespace": "gr", "function": "nhood_enrichment",
         "params": {"cluster_key": "no_such_col"}}]}).json()
    assert any(u["ref"] == "no_such_col" for u in pf["unresolved"]), pf
    print("[ok] preflight flags unknown functions and unresolved key references")

    # stage a step -> it shows up as pending, not queued
    step_id = client.post(f"/api/sessions/{sid}/jobs/stage", json={
        "namespace": "gr", "function": "spatial_neighbors",
        "params": {"coord_type": "generic", "n_neighs": 4}}).json()["step_id"]
    st = client.get(f"/api/sessions/{sid}").json()
    rec = next(r for r in st["app_state"]["compute_history"] if r["id"] == step_id)
    assert rec["status"] == "pending" and rec["params"]["n_neighs"] == 4, rec
    print("[ok] staged step is pending")

    # edit the pending step's params in place
    assert client.put(f"/api/sessions/{sid}/pending/{step_id}",
                      json={"params": {"coord_type": "generic", "n_neighs": 6}}).status_code == 200
    st = client.get(f"/api/sessions/{sid}").json()
    rec = next(r for r in st["app_state"]["compute_history"] if r["id"] == step_id)
    assert rec["params"]["n_neighs"] == 6, rec
    print("[ok] pending step params editable")

    # negatives: running/editing a nonexistent pending step is a 409
    assert client.post(f"/api/sessions/{sid}/pending/nope/run").status_code == 409
    assert client.put(f"/api/sessions/{sid}/pending/nope", json={"params": {}}).status_code == 409

    # run-all submits every staged step; it then completes
    assert client.post(f"/api/sessions/{sid}/pending/run-all").json()["queued"] == 1
    poll(client, sid, lambda s: hist_status(s, "spatial_neighbors")[0] == "completed")
    # editing an already-run (non-pending) step is refused
    assert client.put(f"/api/sessions/{sid}/pending/{step_id}",
                      json={"params": {"n_neighs": 8}}).status_code == 409
    print("[ok] run-all completes staged step; editing a completed step is refused")


def run_recipe_params_flow(client):
    """Recipe-level parameters: every bundled recipe declares valid param specs and
    dangling-free $param references; caller param_values override a step's value on
    stage; declared defaults apply when no value is given."""
    recipes = client.get("/api/recipes").json()["recipes"]

    # invariant: each declared param is well-formed; each $param reference names one.
    for r in recipes:
        declared = {p["name"] for p in r["params"]}
        for p in r["params"]:
            assert p.get("name") and p.get("widget") and p.get("schema"), (r["name"], p)
        for step in r["steps"]:
            for val in step["params"].values():
                if isinstance(val, dict) and list(val.keys()) == ["$param"]:
                    assert val["$param"] in declared, (r["name"], step["function"], val)
    print(f"[ok] {len(recipes)} recipes: param specs valid, no dangling $param references")

    recipe = next(r for r in recipes if r["name"] == "Neighborhood enrichment")
    body = {"steps": recipe["steps"], "params": recipe["params"]}

    def staged_params(sid, fn):
        st = client.get(f"/api/sessions/{sid}").json()
        rec = next(r for r in st["app_state"]["compute_history"]
                   if r["function"] == fn and r["status"] == "pending")
        return rec["params"]

    # override: n_neighs -> 4 lands in the resolved spatial_neighbors step
    sid = new_session(client)
    assert client.post(f"/api/sessions/{sid}/recipe/run",
                       json={**body, "param_values": {"n_neighs": 4}, "mode": "stage"}).json()["staged"] == 3
    assert staged_params(sid, "spatial_neighbors")["n_neighs"] == 4, staged_params(sid, "spatial_neighbors")

    # default: no param_values -> the declared default (6) applies
    sid = new_session(client)
    assert client.post(f"/api/sessions/{sid}/recipe/run",
                       json={**body, "mode": "stage"}).json()["staged"] == 3
    assert staged_params(sid, "spatial_neighbors")["n_neighs"] == 6, staged_params(sid, "spatial_neighbors")
    print("[ok] recipe param_values override step params; defaults apply otherwise")


def run_csc_mirror_check(client, sid, checkpoint_path):
    """The `viewer/tables/<t>/X_csc` mirror is what the serverless viewer reads to color
    by a gene, in place of `/data/X:<gene>`. Densify a few of its columns straight from
    the zip and require them to equal what the live endpoint serves from the CSR `X`,
    including a gene whose column is empty."""
    import zipfile as _zip

    import numpy as np
    import zarr

    with tempfile.TemporaryDirectory() as tmp:
        with _zip.ZipFile(checkpoint_path) as zf:
            zf.extractall(tmp)
        group = zarr.open_group(tmp, mode="r")
        csc = group["viewer/tables/adata/X_csc"]
        data, indices, indptr = csc["data"][:], csc["indices"][:], csc["indptr"][:]
        n_cells, n_genes = csc.attrs["shape"]
        # Gene order is `var/_index`, not duplicated into the sidecar — the same
        # lookup the viewer does to turn a gene name into a column index.
        var_names = [str(v) for v in group["tables/adata/var/_index"][:]]

    assert len(var_names) == n_genes, f"CSC gene count {n_genes} != var/_index {len(var_names)}"
    # Densest and sparsest columns plus a spread of others: an empty column is the case
    # a naive reader gets wrong (indptr[g] == indptr[g+1]).
    lengths = np.diff(indptr)
    probes = {int(lengths.argmax()), int(lengths.argmin()), 0, n_genes - 1, n_genes // 2}
    for gene_index in sorted(probes):
        gene = var_names[gene_index]
        column = np.zeros(n_cells, dtype=np.float64)
        span = slice(indptr[gene_index], indptr[gene_index + 1])
        column[indices[span]] = data[span]
        served = fetch_arrow(client, sid, f"X:{gene}").column("value").to_numpy()
        assert np.allclose(column, served, rtol=1e-5, atol=1e-6), \
            f"CSC column for {gene} (index {gene_index}, nnz {lengths[gene_index]}) != /data/X:{gene}"
    print(f"[ok] CSC mirror matches /data/X:<gene> for {len(probes)} genes "
          f"(nnz {lengths.min()}..{lengths.max()}, chunk {csc['data'].chunks[0]})")


def _probe_square(cx, cy, r=2.0, z=None):
    """A small square polygon for the shape-index edge-case probes; `z` makes it 3-D."""
    from shapely.geometry import Polygon
    corners = [(cx - r, cy - r), (cx + r, cy - r), (cx + r, cy + r), (cx - r, cy + r)]
    return Polygon([(x, y, z) for x, y in corners] if z is not None else corners)


def run_shape_index_check(client, sid, checkpoint_path):
    """The `shapes/<el>/shapes.parquet` spatial index is what lets the serverless viewer
    range-read a viewport's boundaries instead of downloading every polygon in the
    sample. Assert the file is actually queryable — not merely well-formed — and that the
    sidecar report and `cell_index` mirror the browser plans from agree with it.

    The load-bearing check is the pruning one: covering statistics that are subtly wrong
    (a min where a max belongs) still produce a valid file and still render, just with
    cells silently missing. So the row groups the statistics keep are compared against a
    brute-force scan of every row's true bounds."""
    import zipfile as _zip

    import anndata
    import geopandas as gpd
    import numpy as np
    import pyarrow.parquet as pq
    import zarr

    from app.persistence import store
    from app.sessions import shape_annotations
    from app.transport import geometry

    with tempfile.TemporaryDirectory() as tmp:
        with _zip.ZipFile(checkpoint_path) as zf:
            zf.extractall(tmp)
        group = zarr.open_group(tmp, mode="r")
        sidecar = dict(group[store.VIEWER_GROUP].attrs)
        assert sidecar["sidecar_version"] == store.VIEWER_SIDECAR_VERSION, sidecar["sidecar_version"]
        report = sidecar["shapes"]
        assert "cell_boundaries" in report, f"no shape index written: {list(report)}"
        # Point shapes are scatter, not outlines, and `annotations` row order is what the
        # annotation list shows — neither is indexed.
        for element in report:
            assert element != shape_annotations.ELEMENT, element

        path = os.path.join(tmp, "shapes", "cell_boundaries", "shapes.parquet")
        md = pq.ParquetFile(path).metadata
        geo = json.loads(md.metadata[b"geo"])
        column = geo["columns"][geo["primary_column"]]
        assert geo["version"].startswith("1.1"), geo["version"]
        assert "covering" in column, f"no covering column: {list(column)}"
        assert md.num_row_groups > 1, "one row group leaves nothing to prune"
        # The browser pays the footer on every query, and one row group per request.
        assert md.serialized_size < 1_000_000, f"footer too large: {md.serialized_size}"
        largest = max(md.row_group(i).total_byte_size for i in range(md.num_row_groups))
        assert largest < 32 << 20, f"row group too large: {largest}"

        entry = report["cell_boundaries"]
        for key, actual in (("num_rows", md.num_rows), ("row_groups", md.num_row_groups),
                            ("footer_bytes", md.serialized_size),
                            ("file_bytes", os.path.getsize(path))):
            assert entry[key] == actual, f"sidecar {key} {entry[key]} != file {actual}"
        print(f"[ok] shape index: {entry['num_rows']} rows, {entry['row_groups']} row groups, "
              f"{entry['file_bytes'] / 1e6:.1f} MB, footer {entry['footer_bytes'] / 1024:.1f} KiB")

        # --- pruning vs brute force -------------------------------------------------
        gdf = gpd.read_parquet(path)
        x0, y0, x1, y1 = (float(v) for v in gdf.total_bounds)
        assert np.allclose(entry["bounds"], [x0, y0, x1, y1]), (entry["bounds"], gdf.total_bounds)
        rows = gdf.bounds.to_numpy()  # minx, miny, maxx, maxy per row, read independently
        boxes = [(s["xmin"].min, s["ymin"].min, s["xmax"].max, s["ymax"].max)
                 for s in store._covering_stats(md)]
        starts = np.cumsum([0] + [md.row_group(i).num_rows for i in range(md.num_row_groups)])

        rng = np.random.default_rng(0)
        checked = 0
        for _ in range(200):
            wx = np.sort(rng.uniform(x0, x1, 2))
            wy = np.sort(rng.uniform(y0, y1, 2))
            window = (wx[0], wy[0], wx[1], wy[1])
            kept = {i for i, b in enumerate(boxes)
                    if b[0] <= window[2] and b[2] >= window[0]
                    and b[1] <= window[3] and b[3] >= window[1]}
            hit_rows = np.nonzero((rows[:, 0] <= window[2]) & (rows[:, 2] >= window[0])
                                  & (rows[:, 1] <= window[3]) & (rows[:, 3] >= window[1]))[0]
            needed = {int(np.searchsorted(starts, r, side="right") - 1) for r in hit_rows}
            # Superset, never equal: a row group's box is the union of its rows', so it
            # may intersect a window none of its rows do. Missing one is the bug.
            assert needed <= kept, \
                f"pruning dropped row groups {sorted(needed - kept)} for window {window}"
            checked += len(hit_rows)
        print(f"[ok] row-group pruning is a superset of a brute-force row scan over 200 "
              f"random windows ({checked} row hits)")

        # --- selectivity: the number that decides whether pruning pays --------------
        # Measured *relative* to what this file could achieve, not against an absolute
        # threshold: the ideal is 1/num_row_groups, so a small element with a handful of
        # row groups is capped low however well it is sorted, and only the ratio says
        # whether the sort worked. Measured ratios are 1.14x on the 11.9k-cell element
        # and 1.27x on a 428k-cell one, so 2.5x leaves room for dataset variation while
        # still failing an unsorted file (which lands at 1/ideal, i.e. num_row_groups).
        ideal = 1 / md.num_row_groups
        assert entry["selectivity"] < ideal * 2.5, \
            f"selectivity {entry['selectivity']:.4f} vs ideal {ideal:.4f} " \
            f"({entry['selectivity'] / ideal:.1f}x): rows are not spatially sorted"
        # An unsorted copy of the same rows, as the regression baseline: every row group
        # then spans the whole extent (selectivity 1.0), and this is what would silently
        # regress if a writer upgrade dropped the sort.
        unsorted_path = os.path.join(tmp, "unsorted.parquet")
        gdf.sample(frac=1.0, random_state=0).to_parquet(
            unsorted_path, write_covering_bbox=True, schema_version="1.1.0",
            row_group_size=store._row_group_rows(len(gdf)))
        unsorted = store._selectivity(pq.ParquetFile(unsorted_path).metadata)
        assert entry["selectivity"] < unsorted / 2, \
            f"sorted selectivity {entry['selectivity']:.4f} not better than unsorted {unsorted:.4f}"
        print(f"[ok] selectivity {entry['selectivity']:.4f} = {entry['selectivity'] / ideal:.2f}x "
              f"ideal {ideal:.4f} (unsorted would be {unsorted:.4f}) — pruning is effective")

        # --- cell_index mirror ------------------------------------------------------
        # It must be aligned with the *file's* row order, which the Hilbert sort changed,
        # and carry the same label-based mapping the live route computes.
        table_key = sidecar["table_keys"][0]
        mirror = group[f"{store.VIEWER_GROUP}/shapes/cell_boundaries/{table_key}/cell_index"][:]
        assert len(mirror) == md.num_rows, (len(mirror), md.num_rows)
        expected = geometry.cell_index(
            anndata.read_zarr(os.path.join(tmp, "tables", table_key)), list(gdf.index))
        assert np.array_equal(mirror, expected), "cell_index mirror is out of order with the parquet"
        served = client.get(f"/api/sessions/{sid}/shapes/cell_boundaries/geoarrow",
                            params={"bbox": f"{x0},{y0},{x1},{y1}"})
        live = np.asarray(ipc.open_stream(io.BytesIO(served.content)).read_all().column("cell_index"))
        assert sorted(mirror.tolist()) == sorted(live.tolist()), \
            "cell_index mirror disagrees with what /geoarrow serves"
        print(f"[ok] cell_index mirror ({len(mirror)} rows, chunk "
              f"{group[f'{store.VIEWER_GROUP}/shapes/cell_boundaries/{table_key}/cell_index'].chunks[0]}) "
              f"matches the parquet order and /geoarrow")

        # --- idempotence, and the report describing the FILE ------------------------
        # The incremental save path re-runs this over a store it already indexed; a
        # rewrite there would be wasted work on every save.
        before = os.stat(path).st_mtime_ns
        again = store._index_shape_parquet(path, gdf)
        assert os.stat(path).st_mtime_ns == before, "re-indexing rewrote an indexed file"
        assert again == entry, (again, entry)
        # That skip is exactly why the report must be read from the file and never from
        # the live GeoDataFrame: the file is deliberately left alone, so a report taken
        # from the object would describe geometry that isn't there. Re-run with an object
        # that contradicts the file on both counts a reader acts on — extent (a narrower
        # one silently blanks viewports outside it) and geometry kind (the wrong one makes
        # the reader build the wrong GeoArrow nesting).
        from shapely.geometry import MultiPolygon, Polygon
        square = Polygon([(0, 0), (1, 0), (1, 1), (0, 1)])
        decoy = gpd.GeoDataFrame(
            geometry=[MultiPolygon([square]), square], index=list(gdf.index[:2]))
        assert store._index_shape_parquet(path, decoy) == entry, \
            "the shape index report follows the in-memory GeoDataFrame, not the file"
        print("[ok] re-indexing an indexed parquet is a no-op, and its report still "
              "describes the file rather than the live object")

        # --- geometry a Hilbert sort can't place, and 3-D geometry -------------------
        # An empty or missing polygon has no centroid, and `hilbert_distance` refuses a
        # GeoSeries containing one — so a single filtered cell must not fail the whole
        # save. And GeoParquet spells a 3-D kind "Polygon Z", which neither the reader
        # nor the boundary picker matches, so the report has to publish the bare name.
        from shapely import wkt
        mixed = gpd.GeoDataFrame(
            geometry=[_probe_square(100, 100), None, _probe_square(10, 10),
                      wkt.loads("POLYGON EMPTY"), _probe_square(50, 50)],
            index=list("abcde"))
        mixed_path = os.path.join(tmp, "mixed.parquet")
        mixed.to_parquet(mixed_path)
        mixed_entry = store._index_shape_parquet(mixed_path, mixed)
        mixed_labels = store._parquet_row_labels(mixed_path)
        assert mixed_entry is not None, "one bad geometry disabled the whole element"
        assert mixed_labels[-2:] == ["b", "d"], \
            f"unplaceable geometry must sort to the end, got {mixed_labels}"
        assert len(gpd.read_parquet(mixed_path)) == len(mixed), "a row was dropped"
        # The extent must come from the drawable rows only; a null bbox contributes none.
        assert mixed_entry["bounds"] == [8.0, 8.0, 102.0, 102.0], mixed_entry["bounds"]

        allbad = gpd.GeoDataFrame(geometry=[None, wkt.loads("POLYGON EMPTY")], index=["x", "y"])
        allbad_path = os.path.join(tmp, "allbad.parquet")
        allbad.to_parquet(allbad_path)
        assert store._index_shape_parquet(allbad_path, allbad) is None, \
            "an element with nothing drawable must be omitted, not published with a zero extent"

        three_d = gpd.GeoDataFrame(
            geometry=[_probe_square(1, 1, z=0.0), _probe_square(9, 9, z=1.0)], index=["p", "q"])
        three_d_path = os.path.join(tmp, "three_d.parquet")
        three_d.to_parquet(three_d_path)
        three_d_entry = store._index_shape_parquet(three_d_path, three_d)
        assert three_d_entry["geometry_types"] == ["Polygon"], \
            f"3-D geometry must report the bare kind, got {three_d_entry['geometry_types']}"
        print("[ok] unplaceable geometry sorts to the end (element still indexed), an "
              "all-empty element is omitted, and 3-D geometry reports as 'Polygon'")

    run_shape_placement_check(client, sid, sidecar, gdf)

    print("\nSHAPE INDEX CHECKS PASSED")


def run_multiregion_boundary_placement(client, sid, staging):
    """The case the Xenium fixture cannot show: boundaries on a multi-region table, where
    placing them by the table's region affine and by their own element's transform give
    different answers. The sidecar must carry the element's own.

    A table annotating several regions has no region affine (`coords_transform` is
    identity), so a checkpoint that baked it — every sidecar up to v1 — would leave these
    polygons at half their true coordinates, stacked on the first FOV rather than spread
    over the section. The round trip against `/geoarrow` then pins that the browser's
    numbers and the live route's agree."""
    from app.sessions import transform

    sidecar, gdf = _save_boundaries(client, sid, os.path.join(staging, "cosmx_boundaries.zarr.zip"))
    table_key = sidecar["table_keys"][0]
    assert transform.is_identity(sidecar["coords_transform"][table_key]), \
        "fixture no longer exercises the divergence: the table has a region affine"
    scale = _COSMX_BOUNDARY_SCALE
    assert sidecar["shapes_transform"]["cell_boundaries"][table_key] == \
        [scale, 0.0, 0.0, 0.0, scale, 0.0], sidecar["shapes_transform"]
    print(f"[ok] multi-region boundaries are baked with their own {scale:g}x transform, "
          f"not the table's identity coords_transform")
    run_shape_placement_check(client, sid, sidecar, gdf)


def _save_boundaries(client, sid, out):
    """Save the session to `out` and read back the viewer sidecar's attrs and the
    `cell_boundaries` parquet as written."""
    import zipfile as _zip

    import geopandas as gpd
    import zarr

    from app.persistence.store import VIEWER_GROUP

    sv = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()
    assert wait_job(client, sid, sv["job_id"], timeout=300)["status"] == "completed", sv
    with tempfile.TemporaryDirectory() as tmp:
        with _zip.ZipFile(out) as zf:
            zf.extractall(tmp)
        sidecar = dict(zarr.open_group(tmp, mode="r")[VIEWER_GROUP].attrs)
        gdf = gpd.read_parquet(os.path.join(tmp, "shapes", "cell_boundaries", "shapes.parquet"))
    return sidecar, gdf


def run_shape_placement_check(client, sid, sidecar, gdf):
    """Where the serverless viewer draws a boundary element must be where `/geoarrow`
    draws it. The two get there by different routes: the live route calls
    `geometry.element_to_world` per request, while the browser reads the affine the
    checkpoint writer baked into `viewer/shapes_transform[element][table]` and applies it
    to the parquet's intrinsic vertices (`parquetShapes.ts`, `applyAffineXy`). This walks
    the browser's route on the numbers actually in the file and compares the result,
    polygon by polygon, against what the backend serves for the same cells.

    That comparison is the whole point of baking a per-element affine. Until sidecar v2
    the writer baked `coords_transform` — the table's *region* affine, which is the
    boundary element's own transform only by coincidence — so the two placements
    disagreed for any store where the boundaries carry a transform the region does not.

    `gdf` is the checkpoint's `shapes.parquet` as written (Hilbert-sorted, intrinsic
    coordinates); rows are matched to served polygons by `cell_index`, since neither
    ordering survives the other."""
    import geoarrow.pyarrow as ga
    import numpy as np
    from shapely.affinity import affine_transform

    from app.deps import MANAGER
    from app.transport import geometry

    table_key = sidecar["table_keys"][0]
    # Every indexed element must be placeable against every table, or the reader hides
    # boundaries it cannot honestly draw (`checkpointSource.ts` drops such an element).
    for element in sidecar["shapes"]:
        assert set(sidecar["shapes_transform"].get(element, {})) == set(sidecar["table_keys"]), \
            f"no baked placement for shapes '{element}': {sidecar['shapes_transform']}"
    a, b, c, d, e, f = sidecar["shapes_transform"]["cell_boundaries"][table_key]
    shapely_affine = (a, b, d, e, c, f)  # shapely wants a, b, d, e, xoff, yoff

    # World bbox from the placement, not from the intrinsic bounds: the two are the same
    # only when the affine is identity, which is exactly what must not be assumed.
    corners = np.array([[x, y, 1.0] for x in gdf.total_bounds[::2] for y in gdf.total_bounds[1::2]])
    world = corners @ np.array([[a, d], [b, e], [c, f]])
    bbox = (f"{world[:, 0].min()},{world[:, 1].min()},"
            f"{world[:, 0].max()},{world[:, 1].max()}")
    served = client.get(f"/api/sessions/{sid}/shapes/cell_boundaries/geoarrow",
                        params={"bbox": bbox})
    assert served.status_code == 200, served.text
    tbl = ipc.open_stream(io.BytesIO(served.content)).read_all()
    assert tbl.num_rows > 0, f"the placed world bbox {bbox} served no polygons"
    live_geoms = ga.to_geopandas(tbl.column("geometry"))
    live_cells = np.asarray(tbl.column("cell_index"))
    by_cell = {int(cell): live_geoms.iloc[i]
               for i, cell in enumerate(live_cells) if cell >= 0}

    cells = geometry.cell_index(MANAGER.get(sid).active_table(), list(gdf.index))
    rows = np.flatnonzero(np.isin(cells, list(by_cell)))
    assert len(rows) > 0, "no parquet row maps to a served polygon"
    sample = np.random.default_rng(0).choice(rows, size=min(200, len(rows)), replace=False)
    # /geoarrow rounds its coordinates to `geometry._COORD_DECIMALS` for the wire, which
    # is the only difference the comparison may absorb.
    tolerance = 10.0 ** -geometry._COORD_DECIMALS
    worst = 0.0
    for row in sample:
        placed = affine_transform(gdf.geometry.iloc[row], shapely_affine)
        worst = max(worst, float(np.abs(
            np.asarray(placed.bounds) - np.asarray(by_cell[int(cells[row])].bounds)).max()))
    assert worst <= tolerance, (
        f"the baked placement puts boundaries {worst:.4f} from where /geoarrow serves "
        f"them (tolerance {tolerance})")
    same_as_points = np.allclose([a, b, c, d, e, f], sidecar["coords_transform"][table_key])
    print(f"[ok] baked shapes_transform places {len(sample)} boundaries within "
          f"{worst:.4f} of /geoarrow (element affine [{a:.4g},{b:.4g},{c:.4g},"
          f"{d:.4g},{e:.4g},{f:.4g}]; "
          f"{'coincides with' if same_as_points else 'differs from'} coords_transform, so "
          f"this store {'does not' if same_as_points else 'does'} distinguish the two rules)")


def run_snapshot_flow(client, sid):
    """A snapshot is now a rendered figure (vector PDF + raster PNG) of a display, with
    provenance metadata embedded in each file and a sidecar `.figure.json`. Verify
    preview -> render (both formats) -> list (with thumbnail) -> download PDF/PNG ->
    embedded metadata -> delete removes every artifact."""
    disp = client.get(f"/api/sessions/{sid}").json()["app_state"]["displays"]
    spatial = next((d for d in disp if d["type"] == "spatial_canvas"), None)
    assert spatial, "no spatial display to snapshot"
    spec = {"label": "e2e-snap", "viewport": {"target": [100, 100], "zoom": -2},
            "width_px": 800, "height_px": 600, "dpi": 100,
            "formats": ["pdf", "png"], "display_id": spatial["id"],
            "include_minimap": True}

    prev = client.post(f"/api/sessions/{sid}/snapshot/preview", json=spec)
    assert prev.status_code == 200 and prev.headers["content-type"] == "image/png", prev.text
    assert prev.content[:8] == b"\x89PNG\r\n\x1a\n", "preview is not a PNG"

    r = client.post(f"/api/sessions/{sid}/snapshot", json=spec)
    assert r.status_code == 200, r.text
    snap = r.json()
    assert snap["name"].endswith(".figure.json") and snap["formats"] == ["pdf", "png"], snap

    listing = client.get("/api/snapshots").json()["snapshots"]
    entry = next((s for s in listing if s["name"] == snap["name"]), None)
    assert entry and entry["kind"] == "spatial" and entry["label"] == "e2e-snap", f"not listed: {listing}"
    assert entry["thumbnail_url"] and entry["metadata"]["recipe"] is not None, entry
    thumb = client.get(entry["thumbnail_url"])
    assert thumb.status_code == 200 and thumb.content[:8] == b"\x89PNG\r\n\x1a\n", "thumbnail missing"

    pdf = client.get(f"/api/snapshots/{snap['name']}/file", params={"fmt": "pdf"})
    assert pdf.status_code == 200 and pdf.content[:5] == b"%PDF-", "PDF download bad"
    assert b"e2e-snap" in pdf.content, "PDF is missing its embedded metadata"
    png = client.get(f"/api/snapshots/{snap['name']}/file", params={"fmt": "png"})
    assert png.status_code == 200 and png.content[:8] == b"\x89PNG\r\n\x1a\n", "PNG download bad"
    assert b"sds-snapshot" in png.content, "PNG is missing its embedded metadata chunk"

    # Metadata carries the framing + full display encoding for reproducibility.
    meta = entry["metadata"]
    assert meta["output"] == {"width_px": 800, "height_px": 600, "dpi": 100}, meta["output"]
    assert meta["encoding"] == spatial["encoding"], "figure metadata lost the display encoding"
    assert meta["render"]["minimap"] is True, "include_minimap did not draw the overview inset"

    assert client.delete(f"/api/snapshots/{snap['name']}").status_code == 200
    listing2 = client.get("/api/snapshots").json()["snapshots"]
    assert not any(s["name"] == snap["name"] for s in listing2), "delete left the snapshot listed"
    assert client.get(f"/api/snapshots/{snap['name']}/file", params={"fmt": "pdf"}).status_code == 404
    print(f"[ok] snapshot {snap['name']} rendered (pdf+png), metadata embedded, deleted cleanly")


def run_regions_flow(client):
    """Region annotate round-trip and its registry persistence (recent
    'Region composition' work)."""
    sid = new_session(client)
    n_obs = n_obs_of(client, sid)

    # annotate: label every cell inside a polygon covering the full spatial extent
    spatial = fetch_arrow(client, sid, "obsm:spatial")
    xs, ys = spatial.column("d0").to_pylist(), spatial.column("d1").to_pylist()
    pad_x, pad_y = (max(xs) - min(xs)) * 0.1 + 1, (max(ys) - min(ys)) * 0.1 + 1
    x0, y0, x1, y1 = min(xs) - pad_x, min(ys) - pad_y, max(xs) + pad_x, max(ys) + pad_y
    poly = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
    job = client.post(f"/api/sessions/{sid}/annotate", json={
        "polygons": [poly], "region_set": "my_regions", "category": "tumor", "color": "#ff0000"}).json()
    assert wait_job(client, sid, job["job_id"])["status"] == "completed"
    regions = client.get(f"/api/sessions/{sid}").json()["app_state"]["regions"]
    my_set = next(r for r in regions if r["obs_column"] == "my_regions")
    tumor = next(c for c in my_set["categories"] if c["label"] == "tumor")
    assert tumor["n_cells"] == n_obs, f"full-extent polygon should capture all {n_obs} cells, got {tumor['n_cells']}"
    assert fetch_arrow(client, sid, "obs:my_regions").num_rows == n_obs
    print(f"[ok] annotate labeled all {n_obs} cells 'tumor' in a new region set")

    # persistence: the regions registry survives save + reload
    out = os.path.join(str(config.DATA_DIR), "regions_session.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"
    st2 = client.get(f"/api/sessions/{new_session(client, out)}").json()
    cols = {r["obs_column"] for r in st2["app_state"]["regions"]}
    assert "my_regions" in cols, cols
    print("[ok] regions registry survives save + reload")


def run_shape_annotations_flow(client):
    """Shape-annotation editor round trip: create a line/box/text label, update one's
    geometry + style, delete another, and confirm the `sdata.shapes["annotations"]`
    element persists across save + reload (spec: shape annotations editor)."""
    sid = new_session(client)

    def stroke(**over):
        base = {"color": "#3388ff", "width": 2, "dash": "solid",
                "arrowStart": False, "arrowEnd": False, "arrowSize": 10, "z": 0}
        return {**base, **over}

    def fill(**over):
        base = {"enabled": True, "color": "#3388ff", "alpha": 0.25, "z": 0}
        return {**base, **over}

    line = {"geometry": {"kind": "line", "vertices": [[0, 0], [10, 0]]},
            "stroke": stroke(arrowEnd=True)}
    job = client.post(f"/api/sessions/{sid}/shape-annotations", json=line).json()
    assert wait_job(client, sid, job["job_id"])["status"] == "completed"

    box = {"geometry": {"kind": "box", "vertices": [[0, 0], [5, 0], [5, 5], [0, 5]]},
           "stroke": stroke(color="#00ff00", dash="dashed"), "fill": fill(color="#00ff00")}
    job = client.post(f"/api/sessions/{sid}/shape-annotations", json=box).json()
    assert wait_job(client, sid, job["job_id"])["status"] == "completed"

    # a free-form polygon (5 vertices) exercises the variable-length ring
    poly_verts = [[0, 0], [8, 0], [10, 4], [4, 8], [-2, 4]]
    polygon = {"geometry": {"kind": "polygon", "vertices": poly_verts},
               "stroke": stroke(color="#a05ce0"), "fill": fill(color="#a05ce0")}
    job = client.post(f"/api/sessions/{sid}/shape-annotations", json=polygon).json()
    assert wait_job(client, sid, job["job_id"])["status"] == "completed"

    text = {"geometry": {"kind": "text", "position": [3, 7], "text": "Tumor region",
                         "fontSize": 18, "rotation": 0.5},
            "stroke": stroke(color="#e05c5c")}
    job = client.post(f"/api/sessions/{sid}/shape-annotations", json=text).json()
    assert wait_job(client, sid, job["job_id"])["status"] == "completed"

    shapes = client.get(f"/api/sessions/{sid}/shape-annotations").json()["shapes"]
    assert len(shapes) == 4, shapes
    line_id = next(s["id"] for s in shapes if s["geometry"]["kind"] == "line")
    box_id = next(s["id"] for s in shapes if s["geometry"]["kind"] == "box")
    text_id = next(s["id"] for s in shapes if s["geometry"]["kind"] == "text")
    assert shapes[0]["stroke"]["z"] == 0 and "fill" not in next(s for s in shapes if s["id"] == line_id)
    poly_shape = next(s for s in shapes if s["geometry"]["kind"] == "polygon")
    poly_id = poly_shape["id"]
    assert poly_shape["geometry"]["vertices"] == [[float(x), float(y)] for x, y in poly_verts], poly_shape
    text_shape = next(s for s in shapes if s["id"] == text_id)
    assert text_shape["geometry"]["position"] == [3.0, 7.0], text_shape
    assert text_shape["geometry"]["text"] == "Tumor region", text_shape
    assert text_shape["geometry"]["fontSize"] == 18, text_shape
    assert text_shape["geometry"]["rotation"] == 0.5, text_shape
    assert "fill" not in text_shape, text_shape  # text has no interior to fill
    print(f"[ok] created line + box + text shape annotations ({len(shapes)} total)")

    # update: move the line's endpoint and restyle it
    updated_line = {"geometry": {"kind": "line", "vertices": [[0, 0], [20, 0]]},
                    "stroke": stroke(color="#ff0000", width=4, arrowEnd=True, arrowStart=True, arrowSize=24)}
    job = client.put(f"/api/sessions/{sid}/shape-annotations/{line_id}", json=updated_line).json()
    assert wait_job(client, sid, job["job_id"])["status"] == "completed"
    shapes = client.get(f"/api/sessions/{sid}/shape-annotations").json()["shapes"]
    line_shape = next(s for s in shapes if s["id"] == line_id)
    assert line_shape["geometry"]["vertices"] == [[0.0, 0.0], [20.0, 0.0]], line_shape
    assert line_shape["stroke"]["color"] == "#ff0000" and line_shape["stroke"]["arrowStart"], line_shape
    assert line_shape["stroke"]["arrowSize"] == 24, line_shape
    print("[ok] updated line geometry + stroke style")

    # delete: the box is removed, the polygon + line + text remain. Updating the line
    # above re-appended it (drop + concat), so it now sorts after the untouched
    # polygon + text.
    job = client.delete(f"/api/sessions/{sid}/shape-annotations/{box_id}").json()
    assert wait_job(client, sid, job["job_id"])["status"] == "completed"
    shapes = client.get(f"/api/sessions/{sid}/shape-annotations").json()["shapes"]
    assert [s["id"] for s in shapes] == [poly_id, text_id, line_id], shapes
    print("[ok] deleted box shape, polygon + line + text shapes remain")

    # persistence: the annotations element survives save + reload
    out = os.path.join(str(config.DATA_DIR), "shape_annotations_session.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"
    sid2 = new_session(client, out)
    shapes2 = client.get(f"/api/sessions/{sid2}/shape-annotations").json()["shapes"]
    assert [s["id"] for s in shapes2] == [poly_id, text_id, line_id], shapes2
    reloaded_text = next(s for s in shapes2 if s["id"] == text_id)
    assert reloaded_text["geometry"]["text"] == "Tumor region", reloaded_text
    print("[ok] shape-annotations element survives save + reload")


def run_transform_flow(client):
    """Editable points->global transform get/set + persistence, and the affine
    applied to the obsm:spatial Arrow fetch (recent 'editable points transform')."""
    sid = new_session(client)
    a0 = client.get(f"/api/sessions/{sid}/points-transform").json()["affine"]
    before = fetch_arrow(client, sid, "obsm:spatial")
    bx, by = before.column("d0").to_pylist(), before.column("d1").to_pylist()

    # translate +100/+50 on top of the current affine; the fetched coords must shift
    a1 = [a0[0], a0[1], a0[2] + 100, a0[3], a0[4], a0[5] + 50]
    job = client.post(f"/api/sessions/{sid}/points-transform", json={"affine": a1}).json()
    assert wait_job(client, sid, job["job_id"])["status"] == "completed"
    after = fetch_arrow(client, sid, "obsm:spatial")
    ax, ay = after.column("d0").to_pylist(), after.column("d1").to_pylist()
    assert abs((ax[0] - bx[0]) - 100) < 1e-3 and abs((ay[0] - by[0]) - 50) < 1e-3, \
        f"expected +100/+50 shift, got {ax[0]-bx[0]:.3f}/{ay[0]-by[0]:.3f}"
    assert client.get(f"/api/sessions/{sid}/points-transform").json()["affine"][2] == a1[2]
    print("[ok] set points-transform shifts the obsm:spatial fetch and round-trips")

    # persistence: the new affine survives the reload of the checkpoint it wrote
    from app.deps import MANAGER  # bound at startup, so import inside the client context
    store_path = MANAGER.get(sid).store_path
    a_reload = client.get(f"/api/sessions/{new_session(client, store_path)}/points-transform").json()["affine"]
    assert abs(a_reload[2] - a1[2]) < 1e-3 and abs(a_reload[5] - a1[5]) < 1e-3, a_reload
    print("[ok] points-transform persists across reload")

    # a malformed affine is rejected up front
    assert client.post(f"/api/sessions/{sid}/points-transform", json={"affine": [1, 2, 3]}).status_code == 400


def run_incremental_save_flow(client, checkpoint_path):
    """Loading a checkpoint we wrote yields an incremental-capable session: a
    table-only compute then saves by rewriting just the table element and reusing the
    on-disk rasters untouched. Asserts the incremental branch is taken, the raster
    files are left untouched, and the change round-trips."""
    import numpy as np
    from app.deps import MANAGER
    from app.persistence import store
    sid = new_session(client, checkpoint_path)
    sess = MANAGER.get(sid)
    assert store.can_update_incrementally(sess.sdata, sess.extract_dir), \
        "a checkpoint-loaded session should be incremental-capable"

    # normalize_total changes only X, which stays out of the structural diff — the
    # active table must still be marked dirty, or the incremental save would skip it.
    client.post(f"/api/sessions/{sid}/jobs", json={
        "namespace": "sc.pp", "function": "normalize_total", "params": {}})
    st = poll(client, sid, lambda s: hist_status(s, "normalize_total")[0] == "completed")
    assert not hist_status(st, "normalize_total")[1], "expected an empty structural_diff for X-only op"
    assert not sess.force_full and sess.active_table_key in sess.dirty_tables, \
        f"X-only compute not marked dirty: force_full={sess.force_full} tables={sess.dirty_tables}"
    # Every expressing cell now sums to one shared total, which raw counts never do.
    totals = np.asarray(sess.active_table().X.sum(axis=1)).ravel()
    totals = totals[totals > 0]
    assert np.allclose(totals, totals[0], rtol=1e-3), \
        f"normalize_total left the live X unnormalized: totals {totals.min()}..{totals.max()}"

    def raster_mtimes():
        base = os.path.join(str(sess.sdata.path), "images")
        return {os.path.join(r, f): os.path.getmtime(os.path.join(r, f))
                for r, _, fs in os.walk(base) for f in fs}

    before = raster_mtimes()
    out = os.path.join(str(config.DATA_DIR), "incremental_session.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"
    assert raster_mtimes() == before, "images were rewritten during an incremental save"
    assert not sess.dirty_tables and not sess.force_full, "dirty state not cleared after save"
    print(f"[ok] incremental save reused {len(before)} raster files untouched")
    # The gene-major mirror is rebuilt from the dirty table, so it has to densify to
    # the normalized values the live session serves, not the counts it was loaded with.
    run_csc_mirror_check(client, sid, out)

    sid2 = new_session(client, out)
    r = client.get(f"/api/sessions/{sid2}/data/obsp:spatial_distances")
    assert r.status_code == 200, r.text
    assert (MANAGER.get(sid2).active_table().X != sess.active_table().X).nnz == 0, \
        "the incremental save did not write the normalized X"
    print("[ok] incremental-saved table change survived reload")


def run_display_edit_during_save_flow(client, checkpoint_path):
    """A display edited while a save is writing lands at once and holds back no read; the
    file keeps the display list it started with, and the next save writes the edit. Like
    any display edit, it leaves `saved` alone: the browser stores the camera on every pan."""
    from app.persistence import store

    sid = new_session(client, checkpoint_path)
    out = os.path.join(str(config.DATA_DIR), "display_edit_session.zarr.zip")

    def displays_in_file():
        sdata, app_state, _, extract_dir, _ = store.load_spatialdata(out)
        shutil.rmtree(extract_dir)
        return app_state["displays"]

    def state():
        return client.get(f"/api/sessions/{sid}").json()

    writing, release = threading.Event(), threading.Event()
    stringify = store._stringify_uns_recarrays

    def held_before_write(sdata):
        writing.set()
        assert release.wait(60), "the save was never released"
        return stringify(sdata)

    original = state()["app_state"]["displays"]
    edited = {**original[0], "encoding": {**original[0]["encoding"], "point_size": 11.5}}
    done = []

    def edit_then_read():
        done.append(client.put(f"/api/sessions/{sid}/displays/{edited['id']}", json=edited))
        done.append(client.get(f"/api/sessions/{sid}/data/obsm:spatial"))

    store._stringify_uns_recarrays = held_before_write
    try:
        job = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()["job_id"]
        assert writing.wait(60), "the save never started writing"
        # In a thread: a regression blocks these until the save is released.
        requests = threading.Thread(target=edit_then_read)
        requests.start()
        requests.join(15)
        assert [r.status_code for r in done] == [200, 200], \
            f"a display edit and a read waited on the save: {done}"
        assert state()["app_state"]["displays"][0] == edited
        assert client.get(f"/api/sessions/{sid}/jobs/{job}").json()["status"] == "running"
    finally:
        release.set()
        store._stringify_uns_recarrays = stringify
    assert wait_job(client, sid, job)["status"] == "completed"
    assert displays_in_file() == original, "the save mixed in an edit made while it wrote"
    st = state()
    assert st["app_state"]["displays"] == [edited, *original[1:]], "the edit was lost"
    assert st["summary"]["saved"] is True, "a display edit marked the session unsaved"

    job = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()["job_id"]
    assert wait_job(client, sid, job)["status"] == "completed"
    assert displays_in_file() == [edited, *original[1:]]
    assert client.delete(f"/api/sessions/{sid}").status_code == 200
    print("[ok] a display edit during a save blocked no read and went into the next save")


@contextlib.contextmanager
def hold_or_kill_workers(gate, *, hold=(), kill=()):
    """In the compute worker, ahead of a library call: a path in `kill` kills the worker,
    and one in `hold` creates the file `gate` and waits for the test to delete it."""
    from app.registry import kernel
    child_library_call = kernel._child_library_call

    def hooked(library, path, *args):
        from app.registry import kernel  # the worker's own copy, which is not patched
        if path in kill:
            os.kill(os.getpid(), signal.SIGKILL)
        if path in hold:
            pathlib.Path(gate).touch()
            while os.path.exists(gate):
                time.sleep(0.05)
        return kernel._child_library_call(library, path, *args)

    kernel._child_library_call = hooked
    try:
        yield
    finally:
        kernel._child_library_call = child_library_call


def wait_for_gate(gate, timeout=60):
    deadline = time.time() + timeout
    while not os.path.exists(gate):
        assert time.time() < deadline, "the job never reached its worker"
        time.sleep(0.05)


def run_work_dir_flow():
    """A server clears the working files of one that was killed, and its own when it stops,
    but nothing it can't be sure of: those of a server that runs, of another machine, of one
    that got no lock, or a folder that only has the name. Without a setting they are kept
    where the system doesn't clear old files."""
    import signal
    import subprocess
    import tempfile
    from pathlib import Path
    from unittest import mock
    from app import workdir

    server = ("import time; from app.config import config; from app.workdir import own_work_dir\n"
              "with own_work_dir():\n (config.WORK_DIR / 'x.zarr').mkdir(); print(config.WORK_DIR, flush=True); time.sleep(600)")
    with tempfile.TemporaryDirectory() as base:
        def start():
            process = subprocess.Popen([sys.executable, "-c", server], stdout=subprocess.PIPE, text=True,
                                       cwd=os.path.dirname(os.path.abspath(__file__)), env={**os.environ, "SDS_WORK_DIR": base})
            return process, Path(process.stdout.readline().strip())

        (killed, left), (running, used) = start(), start()
        machine = workdir._machine()
        assert machine and left.name.startswith(f"sds-server-{machine}-"), left
        named_alike = Path(base, f"sds-server-{machine}-notes")
        named_alike.mkdir()
        elsewhere = Path(base, "sds-server-another-machine-1")
        elsewhere.mkdir()
        (elsewhere / workdir._MARKER).touch()  # its lock can't be seen from here
        os.utime(elsewhere / workdir._MARKER, (0, 0))  # however old it looks
        before, config.WORK_DIR = config.WORK_DIR, Path(base)
        setting = mock.patch.dict(os.environ, {"SDS_WORK_DIR": base})
        setting.start()
        try:
            killed.send_signal(signal.SIGKILL)
            killed.wait()
            assert (left / "x.zarr").is_dir() and left != used
            with workdir.own_work_dir():
                own = config.WORK_DIR
                assert not left.exists(), "a killed server's working files were left"
                assert (used / "x.zarr").is_dir(), "a running server's working files were removed"
                assert named_alike.is_dir() and elsewhere.is_dir()
                assert own.parent == Path(base) and os.environ["SDS_WORK_DIR"] == str(own)
            assert config.WORK_DIR == Path(base) and not own.exists(), "the server left its own working files"

            for lacking in (mock.patch.object(workdir, "_lock", return_value=False),
                            mock.patch.object(workdir, "_machine", return_value=None)):
                with lacking:
                    unsure = workdir.own_work_dir()
                    unsure.__enter__()
                folder, config.WORK_DIR = config.WORK_DIR, Path(base)
                with workdir.own_work_dir():
                    assert folder.is_dir(), "a server without a lock lost its working files"
                unsure.__exit__(None, None, None)
                assert not folder.exists() and config.WORK_DIR == Path(base)

            with mock.patch.dict(os.environ, {"XDG_CACHE_HOME": base}):
                del os.environ["SDS_WORK_DIR"]
                with workdir.own_work_dir():
                    assert config.WORK_DIR.parent == Path(base, "spatial-data-studio"), config.WORK_DIR
                assert "SDS_WORK_DIR" not in os.environ and config.WORK_DIR == Path(base)
        finally:
            setting.stop()
            config.WORK_DIR = before
            running.kill()
            running.wait()
    print("[ok] a server clears the working files of one that was killed, its own, and nobody else's")


def run_stop_waits_for_save_flow(client):
    """A server that stops lets a running save finish before its working files go."""
    from unittest import mock
    from app.deps import MANAGER
    from app.persistence import store
    from app.registry.introspect import REGISTRY
    from app.sessions.manager import SessionManager
    sid = new_session(client)
    sess = MANAGER.get(sid)
    # A manager of its own, so that stopping it leaves the other sessions running.
    sess.manager = SessionManager(REGISTRY)
    sess.manager.sessions[sid] = sess
    zipping, finish, zip_dir = threading.Event(), threading.Event(), store._zip_dir

    def held_zip(*args):
        zipping.set()
        assert finish.wait(60)
        return zip_dir(*args)

    out = os.path.join(str(config.DATA_DIR), "stopping.zarr.zip")
    with mock.patch.object(store, "_zip_dir", held_zip):
        client.post(f"/api/sessions/{sid}/save", json={"path": out})
        assert zipping.wait(120)
        stopping = threading.Thread(target=sess.manager.stop)
        stopping.start()
        stopping.join(1)
        assert stopping.is_alive(), "the server stopped during a save"
        finish.set()
        stopping.join(120)
    assert not stopping.is_alive() and os.path.exists(out)
    os.remove(out)
    client.delete(f"/api/sessions/{sid}")
    print("[ok] a server that stops lets a running save finish first")


def run_killed_worker_flow(client):
    """The OS killing a compute worker fails the job it was running and no other, and an
    import that loses its worker ends as an errored session."""
    a, b = new_session(client), new_session(client)

    def submit(sid, function):
        return client.post(f"/api/sessions/{sid}/jobs", json={
            "namespace": "sc.pp", "function": function, "params": {}}).json()["job_id"]

    with tempfile.TemporaryDirectory() as tmp:
        gate = os.path.join(tmp, "gate")
        with hold_or_kill_workers(gate, hold=("pp.log1p",),
                                  kill=("pp.normalize_total", "xenium")):
            held = submit(a, "log1p")
            wait_for_gate(gate)
            killed = submit(b, "normalize_total")
            assert wait_job(client, b, killed)["status"] == "failed"
            os.unlink(gate)
            assert wait_job(client, a, held)["status"] == "completed", \
                "a killed worker took another session's job with it"
            log = client.get(f"/api/sessions/{b}/jobs/{killed}/log").text
            assert "ran out of memory" in log, log

            sid = client.post("/api/sessions", json={"source": {
                "kind": "read", "namespace": "io", "function": "xenium",
                "params": {"path": DATA}}}).json()["id"]
            st = poll(client, sid, lambda s: s["summary"]["status"] != "loading", timeout=60)
            assert st["summary"]["status"] == "errored", st["summary"]
            assert "ran out of memory" in st["summary"]["error"], st["summary"]
    assert wait_job(client, b, submit(b, "normalize_total"))["status"] == "completed"
    for s in (a, b, sid):
        assert client.delete(f"/api/sessions/{s}").status_code == 200
    print("[ok] a killed worker failed only its own job, and its import ended errored")


def run_worker_killed_sending_check():
    """A worker the OS kills while it is sending a result back fails its call, like one
    killed at any other time, and the next call gets another worker."""
    from concurrent.futures import BrokenExecutor

    from app.sessions import compute_pool

    def die_sending():
        from multiprocessing.connection import Connection

        def send_part(self, buf, write=os.write):
            write(self._handle, bytes(buf[:len(buf) // 2]))
            os.kill(os.getpid(), signal.SIGKILL)

        Connection._send = send_part

    ended = []

    def call():
        try:
            ended.append(compute_pool.run(die_sending))
        except BrokenExecutor as e:
            ended.append(str(e))

    waiting = threading.Thread(target=call, daemon=True)
    waiting.start()
    waiting.join(60)
    assert ended, "the call never ended"
    assert "ran out of memory" in ended[0], ended
    assert compute_pool.run(os.getpid) != os.getpid()
    print("[ok] a worker killed while sending its result failed its call")


def run_compute_worker_reuse_check():
    """One caller stays on one worker, which starts every job with its full thread budget
    and leaves a job's own processes to divide it, and a worker over the size limit is
    replaced."""
    from app.sessions import compute_pool

    def threads():
        import numba
        from threadpoolctl import threadpool_info
        return (os.getpid(), numba.get_num_threads(),
                [pool["num_threads"] for pool in threadpool_info()], os.environ.get("OMP_NUM_THREADS"))

    def use_one_thread():
        import numba
        numba.set_num_threads(1)

    before = compute_pool.run(threads)
    worker, n_threads, pools, inherited = before
    assert n_threads == int(os.environ.get("NUMBA_NUM_THREADS", config.CPU_COUNT))
    assert all(n <= config.CPU_COUNT for n in pools), pools
    assert inherited == os.environ.get("OMP_NUM_THREADS")
    compute_pool.run(use_one_thread)
    assert compute_pool.run(threads) == before, \
        "a job inherited the last one's worker or threads wrongly"

    limit = compute_pool._MAX_IDLE_WORKER_BYTES
    compute_pool._MAX_IDLE_WORKER_BYTES = 0
    try:
        assert compute_pool.run(os.getpid) == worker
    finally:
        compute_pool._MAX_IDLE_WORKER_BYTES = limit
    assert compute_pool.run(os.getpid) != worker, "a worker over the limit was kept"
    print("[ok] a compute worker is reused at full threads, and replaced once too large")


def run_idle_workers_released_flow(client, checkpoint_path):
    """Memory held only by idle compute workers holds back no job, import or load: the
    workers are stopped first. One that is running a job is left alone."""
    import psutil
    from app.deps import MANAGER

    def worker_exists():
        for child in psutil.Process().children():
            with contextlib.suppress(psutil.Error):  # it exited since it was listed
                if "popen_loky_posix" in " ".join(child.cmdline()):
                    return True
        return False

    sid, other = new_session(client), new_session(client)

    def submit(session_id):
        return client.post(f"/api/sessions/{session_id}/jobs", json={
            "namespace": "sc.pp", "function": "log1p", "params": {}}).json()["job_id"]

    opened = []
    MANAGER._effective_mb = lambda: float(config.CONTAINER_MEM_MB if worker_exists() else 0)
    try:
        with tempfile.TemporaryDirectory() as tmp:
            gate = os.path.join(tmp, "gate")
            with hold_or_kill_workers(gate, hold=("pp.log1p",)):
                running = submit(sid)
                wait_for_gate(gate)
                waiting = submit(other)
                time.sleep(3)  # past one retry of the admission check
                status = client.get(f"/api/sessions/{other}/jobs/{waiting}").json()["status"]
                assert status == "queued", f"a job was admitted past the boundary: {status}"
                os.unlink(gate)
                assert wait_job(client, sid, running)["status"] == "completed", \
                    "freeing memory stopped a worker that was running a job"
                wait_for_gate(gate)
                os.unlink(gate)
                assert wait_job(client, other, waiting)["status"] == "completed"
        for path in (DATA, checkpoint_path):
            assert worker_exists(), "the last job's worker should still be loaded"
            opened.append(new_session(client, path))
            assert wait_job(client, sid, submit(sid))["status"] == "completed"
    finally:
        del MANAGER._effective_mb
    for s in (sid, other, *opened):
        assert client.delete(f"/api/sessions/{s}").status_code == 200
    print("[ok] idle workers gave their memory back to a job, an import and a load")


def run_full_save_stays_full_flow(client, checkpoint_path):
    """Once a save of a loaded checkpoint has taken the full route, every later save does
    too. The full write leaves the live object backed by the store it was unpacked from,
    which lacks what that write added, so an incremental save over it would drop those
    changes: here a shape annotation (which forces the full route) made before the first
    save must survive a second save that only changed a table. Both files must also keep
    the logs of the records loaded from the checkpoint, which no inline `_log` carries."""
    from app.deps import MANAGER
    from app.persistence import store
    sid = new_session(client, checkpoint_path)
    sess = MANAGER.get(sid)
    assert store.can_update_incrementally(sess.sdata, sess.extract_dir), \
        "a checkpoint-loaded session should be incremental-capable"
    st = client.get(f"/api/sessions/{sid}").json()
    logged = [r["id"] for r in st["app_state"]["compute_history"] + st["app_state"]["plots"]
              if client.get(f"/api/sessions/{sid}/jobs/{r['id']}/log").status_code == 200]
    assert logged, "the source checkpoint carries no logs to follow"

    shape = {"geometry": {"kind": "box", "vertices": [[0, 0], [5, 0], [5, 5], [0, 5]]},
             "stroke": {"color": "#00ff00", "width": 2, "dash": "solid", "arrowStart": False,
                        "arrowEnd": False, "arrowSize": 10, "z": 0},
             "fill": {"enabled": True, "color": "#00ff00", "alpha": 0.25, "z": 0}}
    job = client.post(f"/api/sessions/{sid}/shape-annotations", json=shape).json()
    assert wait_job(client, sid, job["job_id"])["status"] == "completed"
    first = os.path.join(str(config.DATA_DIR), "full_route_first.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save", json={"path": first}).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"
    assert sess.force_full, "a full save left the next save free to go incremental"

    client.post(f"/api/sessions/{sid}/jobs", json={
        "namespace": "sc.pp", "function": "normalize_total", "params": {}})
    poll(client, sid, lambda s: hist_status(s, "normalize_total")[0] == "completed")
    second = os.path.join(str(config.DATA_DIR), "full_route_second.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save", json={"path": second}).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"

    for path in (first, second):
        name = os.path.basename(path)
        rid = new_session(client, path)
        shapes = client.get(f"/api/sessions/{rid}/shape-annotations").json()["shapes"]
        assert len(shapes) == 1, f"{name} lost the shape annotation: {shapes}"
        missing = [i for i in logged
                   if client.get(f"/api/sessions/{rid}/jobs/{i}/log").status_code != 200]
        assert not missing, f"{name} dropped the logs of records it was loaded with: {missing}"
        if path == second:
            assert hist_status(client.get(f"/api/sessions/{rid}").json(),
                               "normalize_total")[0] == "completed"
        assert client.delete(f"/api/sessions/{rid}").status_code == 200
    assert client.delete(f"/api/sessions/{sid}").status_code == 200
    print(f"[ok] a full save kept later saves full: the annotation and {len(logged)} loaded "
          "logs survived a second, table-only save")


def run_selective_save_flow(client, checkpoint_path):
    """A save can name which elements go in the file, at what resolution, and which
    slots of a table. Asserts the per-element (and per pyramid level, per table slot)
    size breakdown, that a filtered write drops exactly what was deselected (file,
    sidecar and the displays pointing at it), that a level-trimmed image comes back
    smaller but in the same place, that a table saved without X reloads valid and
    matrix-less, that none of those writes takes the incremental path or rewrites the
    source rasters, and that the live session keeps everything."""
    import zipfile
    import zarr
    from app.deps import MANAGER
    from app.persistence import store
    sid = new_session(client, checkpoint_path)
    sess = MANAGER.get(sid)
    assert store.can_update_incrementally(sess.sdata, sess.extract_dir), \
        "expected an incremental-capable session to prove the filtered save opts out"

    inv = client.get(f"/api/sessions/{sid}/elements").json()
    assert "size_mb" not in inv["tables"][0], "sizes must stay opt-in for the inspector"
    sized = client.get(f"/api/sessions/{sid}/elements?sizes=1").json()
    for facet in ("tables", "images", "labels", "points", "shapes"):
        for e in sized[facet]:
            assert "size_mb" in e, f"{facet}/{e['name']} missing size_mb"
    assert sized["tables"][0]["size_mb"] > 0, "the active table should have a measurable size"
    images = [i["name"] for i in sized["images"]]
    assert images and all(i["size_mb"] > 0 for i in sized["images"]), f"no sized images: {sized['images']}"
    print(f"[ok] element sizes: table={sized['tables'][0]['size_mb']}MB "
          f"images={[(i['name'], i['size_mb']) for i in sized['images']]}")

    # The resolution slider is drawn from `levels`: finest first, shrinking, and adding
    # up to the whole-element number so dropping levels can be subtracted from the total.
    levels = sized["images"][0]["levels"]
    assert len(levels) > 1, f"expected a multiscale test image, got {levels}"
    assert [lv["level"] for lv in levels] == list(range(len(levels))), f"levels misindexed: {levels}"
    assert all(a["width"] > b["width"] and a["height"] > b["height"]
               for a, b in zip(levels, levels[1:])), f"levels not finest-first: {levels}"
    drift = abs(sum(lv["size_mb"] for lv in levels) - sized["images"][0]["size_mb"])
    assert drift <= 0.1 * (len(levels) + 1), f"level sizes don't sum to the element size: {levels}"
    print(f"[ok] image pyramid: {[(lv['width'], lv['size_mb']) for lv in levels]}")

    # Point a display at an image so the reference-rewrite has something to clear.
    disp = client.get(f"/api/sessions/{sid}").json()["app_state"]["displays"][0]
    disp["encoding"]["image_layer"] = images[0]
    assert client.put(f"/api/sessions/{sid}/displays/{disp['id']}", json=disp).status_code == 200

    def raster_mtimes():
        base = os.path.join(str(sess.sdata.path), "images")
        return {os.path.join(r, f): os.path.getmtime(os.path.join(r, f))
                for r, _, fs in os.walk(base) for f in fs}

    before_mtimes = raster_mtimes()
    before_store, before_saved = sess.store_path, sess.saved
    out = os.path.join(str(config.DATA_DIR), "selective_session.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save",
                     json={"path": out, "include": {"images": []}}).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"

    with zipfile.ZipFile(out) as z:
        names = z.namelist()
    assert not any(n.startswith("images/") and n.count("/") > 1 for n in names), \
        f"filtered save still wrote image arrays: {[n for n in names if n.startswith('images/')][:5]}"
    assert any(n.startswith("tables/") for n in names), "filtered save dropped the tables too"

    # A filtered write is an export: the session still holds the images the file lacks,
    # so it must not adopt the result as its own checkpoint.
    assert sess.store_path == before_store and sess.saved == before_saved, \
        f"filtered save adopted the export: store_path={sess.store_path} saved={sess.saved}"
    assert raster_mtimes() == before_mtimes, "filtered save rewrote the source rasters"
    assert [i["name"] for i in client.get(f"/api/sessions/{sid}/elements").json()["images"]] == images, \
        "filtered save mutated the live session's images"

    sdata, extract_dir, _ = store.read_spatialdata_archive(out)
    assert not list(sdata.images), f"reloaded filtered checkpoint still has images: {list(sdata.images)}"
    assert list(sdata.tables), "reloaded filtered checkpoint has no tables"
    reloaded = sdata.attrs["app_state"]["displays"][0]["encoding"]["image_layer"]
    assert reloaded is None, f"display still references a dropped image: {reloaded!r}"
    root = zarr.open_group(store._zarr_root(extract_dir), mode="r")
    assert dict(root["viewer"].attrs)["images"] == {}, "viewer sidecar still advertises images"
    print("[ok] filtered save dropped images from file, sidecar and displays")

    # Resolution trim: same image, minus its finest level. The file has to shrink, and
    # the coarser level that becomes level 0 has to keep the image's place in the world.
    from app import imaging
    img = images[0]
    coarse = os.path.join(str(config.DATA_DIR), "coarse_session.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save",
                     json={"path": coarse, "levels": {img: 1}}).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"
    assert sess.store_path == before_store and sess.saved == before_saved, \
        f"level-trimmed save adopted the export: store_path={sess.store_path} saved={sess.saved}"
    assert raster_mtimes() == before_mtimes, "level-trimmed save rewrote the source rasters"
    assert os.path.getsize(coarse) < os.path.getsize(checkpoint_path), \
        f"level-trimmed save is no smaller: {os.path.getsize(coarse)} vs {os.path.getsize(checkpoint_path)}"

    trimmed, trimmed_dir, _ = store.read_spatialdata_archive(coarse)
    got, want = imaging.image_info(trimmed, img), imaging.image_info(sess.sdata, img)
    assert len(got["levels"]) == len(levels) - 1, f"pyramid not trimmed: {got['levels']}"
    assert (got["width"], got["height"]) == (levels[1]["width"], levels[1]["height"]), \
        f"trimmed image's level 0 isn't the old level 1: {got['width']}x{got['height']}"
    assert all(abs(a - b) < 1e-6 for a, b in zip(got["bounds"], want["bounds"])), \
        f"trimmed image moved: {got['bounds']} vs {want['bounds']}"
    assert got["channel_names"] == want["channel_names"], "trimmed image lost its channel names"
    # The sidecar manifest is keyed [element][table_key] — every entry has to describe
    # the trimmed pyramid, or the browser reader asks for a level that isn't there.
    sidecar = dict(zarr.open_group(store._zarr_root(trimmed_dir), mode="r")["viewer"].attrs)
    assert all(len(info["levels"]) == len(got["levels"])
               for info in sidecar["images"][img].values()), \
        f"viewer sidecar advertises a pyramid the file doesn't have: {sidecar['images'][img]}"
    print(f"[ok] resolution trim: {len(levels)} levels -> {len(got['levels'])}, "
          f"{os.path.getsize(checkpoint_path) // 1000}kB -> {os.path.getsize(coarse) // 1000}kB")

    bad = client.post(f"/api/sessions/{sid}/save", json={"levels": {img: len(levels)}})
    assert bad.status_code == 400, f"out-of-range level accepted: {bad.status_code}"
    bad = client.post(f"/api/sessions/{sid}/save", json={"levels": {"nope": 1}})
    assert bad.status_code == 400, f"unknown image in levels accepted: {bad.status_code}"
    print("[ok] resolution trim rejects out-of-range levels and unknown images")

    # Per-table slots: the same contract one level down, drawn from `slots` in the sized
    # inventory and summing to the table's own number the way the pyramid levels do.
    table = sized["tables"][0]
    slots = table["slots"]
    paths = [s["path"] for s in slots]
    assert "X" in paths and {"obs", "var", "uns"} <= set(paths), f"slot breakdown incomplete: {paths}"
    assert all(s["required"] == (s["path"] in ("obs", "var", "uns")) for s in slots), \
        f"wrong slots marked required: {slots}"
    drift = abs(sum(s["size_mb"] for s in slots) - table["size_mb"])
    assert drift <= 0.1 * (len(slots) + 1), f"slot sizes don't sum to the table size: {slots}"
    print(f"[ok] table slots: {[(s['path'], s['size_mb']) for s in slots]}")

    # Dropping X is the headline case: the file has to stay a valid SpatialData object
    # with the table's shape intact, hold no matrix (nor its CSC mirror), and neutralise
    # the coloring that read it.
    disp = client.get(f"/api/sessions/{sid}").json()["app_state"]["displays"][0]
    gene = client.get(f"/api/sessions/{sid}").json()["fields"]["var_names_sample"][0]
    disp["encoding"]["color_by"] = f"X:{gene}"
    assert client.put(f"/api/sessions/{sid}/displays/{disp['id']}", json=disp).status_code == 200
    noX = os.path.join(str(config.DATA_DIR), "no_x_session.zarr.zip")
    keep = [p for p in paths if p != "X"]
    sv = client.post(f"/api/sessions/{sid}/save",
                     json={"path": noX, "slots": {table["name"]: keep}}).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"
    assert sess.store_path == before_store and sess.saved == before_saved, \
        f"slot-trimmed save adopted the export: store_path={sess.store_path} saved={sess.saved}"

    with zipfile.ZipFile(noX) as z:
        names = z.namelist()
    assert not any(n.startswith(f"tables/{table['name']}/X/") for n in names), \
        "table saved without X still wrote the matrix"
    assert not any("X_csc" in n for n in names), "table saved without X still wrote the CSC mirror"
    trimmed_table, _, _ = store.read_spatialdata_archive(noX)
    tb = trimmed_table.tables[table["name"]]
    assert tb.X is None, f"expected no X, got {type(tb.X)}"
    assert (tb.n_obs, tb.n_vars) == (table["n_obs"], table["n_vars"]), \
        f"table lost its shape without X: {tb.shape}"
    assert tb.uns.get("spatialdata_attrs"), "table saved without X lost its SpatialData linkage"
    assert trimmed_table.attrs["app_state"]["displays"][0]["encoding"]["color_by"] is None, \
        "a gene coloring survived the save that dropped X"
    assert sess.active_table().X is not None, "slot-trimmed save mutated the live table"
    print(f"[ok] table saved without X: {os.path.getsize(noX) // 1000}kB, shape {tb.shape} kept")

    bad = client.post(f"/api/sessions/{sid}/save",
                      json={"slots": {table["name"]: [p for p in paths if p != "obs"]}})
    assert bad.status_code == 400, f"dropping a required slot accepted: {bad.status_code}"
    bad = client.post(f"/api/sessions/{sid}/save", json={"slots": {table["name"]: paths + ["nope"]}})
    assert bad.status_code == 400, f"unknown slot accepted: {bad.status_code}"
    bad = client.post(f"/api/sessions/{sid}/save", json={"slots": {"nosuch": paths}})
    assert bad.status_code == 400, f"unknown table in slots accepted: {bad.status_code}"
    coords = disp["encoding"]["coords"].split(":", 1)
    if coords[0] == "obsm":
        bad = client.post(f"/api/sessions/{sid}/save", json={
            "slots": {table["name"]: [p for p in paths if p != f"obsm/{coords[1]}"]}})
        assert bad.status_code == 400, f"dropping a display's coordinates accepted: {bad.status_code}"
    print("[ok] slot selection rejects required slots, unknown slots and a display's coordinates")

    bad = client.post(f"/api/sessions/{sid}/save", json={"include": {"images": ["nope"]}})
    assert bad.status_code == 400, f"unknown element name accepted: {bad.status_code}"
    bad = client.post(f"/api/sessions/{sid}/save", json={"include": {"tables": []}})
    assert bad.status_code == 400, f"dropping the active table accepted: {bad.status_code}"
    bad = client.post(f"/api/sessions/{sid}/save", json={"include": {"nosuch": []}})
    assert bad.status_code == 400, f"unknown facet accepted: {bad.status_code}"
    print("[ok] selective save rejects unknown elements, unknown facets and a table-less selection")


def run_content_hash_flow(client):
    """Default-path save writes a content-hashed filename that reloads, and a second
    save doesn't stack a second hash suffix (recent 'Content-hash checkpoint names')."""
    from app.persistence.store import strip_content_hash
    from app.deps import MANAGER
    import re
    sid = new_session(client)
    clean = strip_content_hash(MANAGER.get(sid).name)

    sv = client.post(f"/api/sessions/{sid}/save", json={}).json()  # no path -> hash-named
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"
    p1 = MANAGER.get(sid).store_path
    base = os.path.basename(p1)
    assert re.fullmatch(rf"{re.escape(clean)}-[0-9a-f]+\.sdata\.zarr\.zip", base), base
    assert os.path.exists(p1)
    print(f"[ok] default save wrote content-hashed {base}")

    # the hashed file reloads cleanly (content-hash check passes, doesn't raise)
    assert client.get(f"/api/sessions/{new_session(client, p1)}").json()["app_state"] is not None
    # saving again must not stack a second -hash segment
    sv2 = client.post(f"/api/sessions/{sid}/save", json={}).json()
    assert wait_job(client, sid, sv2["job_id"])["status"] == "completed"
    base2 = os.path.basename(MANAGER.get(sid).store_path)
    assert re.fullmatch(rf"{re.escape(clean)}-[0-9a-f]+\.sdata\.zarr\.zip", base2), f"hash stacked: {base2}"
    print("[ok] hashed checkpoint reloads; re-save doesn't stack a second hash")


def run_save_destination_flow(client):
    """The Save dialog's three destination options: the folder the file lands in (created
    if new), the filename prefix the content hash is appended to, and the session name the
    file records — which a reload adopts in place of the filename."""
    import re
    from app.deps import MANAGER
    sid = new_session(client)
    folder, prefix, name = "runs/pass-2", "cluster-pass2", "Cluster pass 2"

    sv = client.post(f"/api/sessions/{sid}/save",
                     json={"folder": folder, "prefix": prefix, "name": name}).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"
    written = MANAGER.get(sid).store_path
    assert os.path.dirname(written) == str(config.DATA_DIR / folder), written
    base = os.path.basename(written)
    assert re.fullmatch(rf"{re.escape(prefix)}-[0-9a-f]+\.sdata\.zarr\.zip", base), base
    # The name is the session's now, and it is not what the file is called.
    assert MANAGER.get(sid).name == name, MANAGER.get(sid).name
    print(f"[ok] save wrote {folder}/{base} and renamed the session to {name!r}")

    # ...so reopening the file shows the recorded name rather than the prefix.
    sid2 = new_session(client, written)
    assert MANAGER.get(sid2).name == name, MANAGER.get(sid2).name
    assert client.get("/api/sessions").json()["sessions"], "session list went empty"
    print("[ok] reloaded checkpoint adopted its recorded name over its filename")
    # An explicitly named load keeps the caller's name instead.
    r = client.post("/api/sessions", json={"source": {"kind": "load", "path": written},
                                           "name": "explicit"})
    poll(client, r.json()["id"], lambda s: s["summary"]["status"] in ("ready", "errored"))
    assert MANAGER.get(r.json()["id"]).name == "explicit"
    print("[ok] an explicitly named load ignores the file's recorded name")

    for body, why in [({"folder": "../escape"}, "folder escaping the data dir"),
                      ({"prefix": "sub/dir"}, "prefix with a path separator"),
                      ({"prefix": "  "}, "blank prefix"),
                      ({"prefix": ".hidden"}, "dot-prefixed (scanner-invisible) prefix"),
                      ({"name": ""}, "blank name"),
                      ({"path": "/tmp/x.zarr.zip", "prefix": "x"}, "path plus prefix")]:
        bad = client.post(f"/api/sessions/{sid}/save", json=body)
        assert bad.status_code == 400, f"{why} accepted: {bad.status_code}"
    print("[ok] save rejects an escaping folder, a bad prefix, a blank name, path+prefix")


def run_close_save_failure_flow(client):
    """A close-with-save whose save fails leaves the session open rather than half
    closed: the DELETE answers 409 with the reason, the session stays listed with its
    unpacked checkpoint, raster cache and edit lock, and no `session.removed` goes out.
    Its worker still runs jobs, so it can be saved somewhere writable — after which the
    same close-with-save succeeds and removes all of it."""
    from app.deps import MANAGER
    from app.sessions.presence import PRESENCE
    from app.transport.sse import BUS
    folder = "close-save-failure"
    viewer_id = "close-save-viewer"
    viewer = {"X-SDS-Client-Id": viewer_id}

    src = new_session(client)
    sv = client.post(f"/api/sessions/{src}/save", json={"folder": folder}).json()
    assert wait_job(client, src, sv["job_id"])["status"] == "completed"
    checkpoint = MANAGER.get(src).store_path
    assert client.delete(f"/api/sessions/{src}").status_code == 200

    sid = new_session(client, checkpoint)
    sess = MANAGER.get(sid)
    # A loaded checkpoint is always unpacked into extract_dir; a raster cache exists only
    # when an image needed re-tiling (this Visium H&E doesn't), and close removes both alike.
    assert sess.extract_dir and os.path.isdir(sess.extract_dir), sess.extract_dir
    temp_dirs = [d for d in (sess.extract_dir, sess.raster_cache_dir) if d]

    def attach():
        client.post("/api/presence", json={"client_id": viewer_id, "name": "close tester",
                                           "session_id": sid})

    def close_with_save():
        removed = []
        orig_publish = BUS.publish
        def _spy(event_type, data, _orig=orig_publish):
            if event_type == "session.removed":
                removed.append(data)
            return _orig(event_type, data)
        BUS.publish = _spy
        try:
            r = client.request("DELETE", f"/api/sessions/{sid}", json={"save": True}, headers=viewer)
        finally:
            BUS.publish = orig_publish
        return r, removed

    # A regular file where the checkpoint's folder was fails the save with a real
    # OSError under any uid (root writes through a chmod'ed read-only folder).
    folder_path = config.DATA_DIR / folder
    shutil.rmtree(folder_path)
    folder_path.write_text("")
    attach()
    r, removed = close_with_save()
    assert r.status_code == 409, f"{r.status_code}: {r.text}"
    assert "still open" in r.json()["detail"], r.json()
    assert not removed, f"session.removed sent for a session left open: {removed}"
    assert MANAGER.get(sid) is sess
    assert sid in [s["id"] for s in client.get("/api/sessions").json()["sessions"]]
    assert all(os.path.isdir(d) for d in temp_dirs), "a failed close removed the session's temp dirs"
    assert PRESENCE.view()["sessions"][sid]["lock"]["client_id"] == viewer_id
    print(f"[ok] failed close-with-save answered 409 and left the session open: {r.json()['detail']}")

    os.remove(folder_path)
    sv = client.post(f"/api/sessions/{sid}/save", json={"folder": folder}, headers=viewer).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"
    print("[ok] the reopened session's worker ran a save to a writable folder")

    attach()
    r, removed = close_with_save()
    assert r.status_code == 200, f"{r.status_code}: {r.text}"
    assert removed == [{"session_id": sid, "reason": "closed", "warning": None}], removed
    assert MANAGER.get(sid) is None
    assert not any(os.path.exists(d) for d in temp_dirs), "close left temp dirs behind"
    assert sid not in PRESENCE.view()["sessions"], "close left a presence entry behind"
    print("[ok] close-with-save then succeeded and removed temp dirs, presence and the session")


def run_lost_working_files_flow(client, checkpoint_path):
    """Working files that go missing under an open session, as when a system clears old
    files from its temp folder, never pass for blanks. However much of an image has gone,
    its readers get an error, and a save and a close-with-save fail before either touches
    its target; the rest of the session can still be saved without the image. An empty
    chunk, which has no file either, still reads as one. Lost tables and shapes are written
    from memory."""
    import numpy as np
    import spatialdata as sd
    from spatialdata.models import Image2DModel
    from app import imaging
    from app.deps import MANAGER
    from app.persistence import store
    from app.persistence.working_files import LostWorkingFiles
    target = os.path.join(str(config.DATA_DIR), "lost_files.sdata.zarr.zip")
    shutil.copyfile(checkpoint_path, target)
    good = pathlib.Path(target).read_bytes()

    def save(sid, **body):
        sv = client.post(f"/api/sessions/{sid}/save", json={"path": target, **body}).json()
        return wait_job(client, sid, sv["job_id"])["status"]

    def largest(folder):
        return max((p for p in folder.rglob("*") if p.is_file()), key=lambda p: p.stat().st_size)

    def cut_short(level):
        chunk = largest(level)
        chunk.write_bytes(chunk.read_bytes()[:-100])

    losses = {
        "a chunk": lambda root, level: largest(level).unlink(),
        "part of a chunk": lambda root, level: cut_short(level),
        "a pyramid level": lambda root, level: shutil.rmtree(level),
        "everything": lambda root, level: shutil.rmtree(root),
    }
    for lost, lose in losses.items():
        sid = new_session(client, checkpoint_path)
        sess = MANAGER.get(sid)
        image = next(iter(sess.sdata.images))
        root = pathlib.Path(sess.extract_dir)
        levels = sorted((root / "images" / image).glob("s[0-9]*"))
        assert len(levels) > 1, levels
        chunk = largest(levels[-1]).relative_to(root)
        lose(root, levels[-1])
        if lost != "part of a chunk":
            r = client.get(f"/api/sessions/{sid}/raster/{image}/{chunk}")
            assert r.status_code == 410 and image in r.json()["detail"], (lost, r.text)
            r = client.get(f"/api/sessions/{sid}/image/{image}/thumbnail")
            assert r.status_code == 410 and image in r.json()["detail"], (lost, r.text)
            try:
                imaging.level_array(sess.sdata.images[image], len(levels) - 1).data.compute()
            except LostWorkingFiles:
                pass
            else:
                raise AssertionError(f"an image that lost {lost} was read as if whole")
        assert save(sid) == "failed", lost
        log = client.get(f"/api/sessions/{sid}/jobs/{list(sess.job_ids())[-1]}/log").json()["log"]
        assert "Nothing was saved" in log and image in log, log
        assert pathlib.Path(target).read_bytes() == good, "a failed save changed its target"
        sess.store_path = target
        r = client.request("DELETE", f"/api/sessions/{sid}", json={"save": True})
        assert r.status_code == 409 and "Nothing was saved" in r.json()["detail"], r.text
        assert pathlib.Path(target).read_bytes() == good, "a failed close-with-save changed its target"
        out = target + ".without.sdata.zarr.zip"
        assert save(sid, path=out, include={"images": []}) == "completed", lost
        saved, unpacked, _ = store.read_spatialdata_archive(out)
        assert not saved.images and set(saved.tables) == set(sess.sdata.tables)
        shutil.rmtree(unpacked)
        os.remove(out)
        client.delete(f"/api/sessions/{sid}")
    print("[ok] an image that lost files fails every read and save, and leaves the target alone")

    sid = new_session(client, checkpoint_path)
    sess = MANAGER.get(sid)
    image = next(iter(sess.sdata.images))
    largest(pathlib.Path(sess.extract_dir, "images", image)).unlink()
    crop = sd.bounding_box_query(sess.sdata[image], axes=("y", "x"), min_coordinate=[0, 0],
                                 max_coordinate=[300, 300], target_coordinate_system="global")
    for name in ("crop.zarr", "crop.zarr.zip"):
        path = os.path.join(str(config.DATA_DIR), name)
        try:
            store.save_spatialdata(sd.SpatialData(images={image: crop}), path, sess.app_state,
                                   source_files=sess.source_files)
        except LostWorkingFiles as e:
            assert "Nothing was saved" in str(e), e
        else:
            raise AssertionError("an image computed from one with lost files was saved")
        assert not os.path.exists(path)
    client.delete(f"/api/sessions/{sid}")
    print("[ok] an image computed from one that lost files isn't saved either")

    with tempfile.TemporaryDirectory(dir=str(config.DATA_DIR)) as folder:
        pixels = np.zeros((1, 6000, 6000), dtype="uint8")
        pixels[:, :50, :50] = 7
        path = os.path.join(folder, "mostly_empty.zarr")
        sd.SpatialData(images={"dark": Image2DModel.parse(pixels, dims=("c", "y", "x"))}).write(path)
        sid = new_session(client, path)
        sess = MANAGER.get(sid)
        served = pathlib.Path(sess.raster_stores["dark"], "images", "dark", "s0")
        here = {str(p.relative_to(served)) for p in served.glob("c/**/*") if p.is_file()}
        assert here == {"c/0/0/0"}, here
        url = f"/api/sessions/{sid}/raster/dark/images/dark/s0"
        assert client.get(f"{url}/c/0/0/0").status_code == 200
        assert client.get(f"{url}/c/0/0/1").status_code == 404, "an empty chunk is not a lost one"
        assert np.array_equal(imaging.level_array(sess.sdata.images["dark"], 0).data.compute(), pixels)
        assert save(sid) == "completed"
        client.delete(f"/api/sessions/{sid}")
    print("[ok] an image with empty chunks reads and saves as before")

    for part in ("X", "obs/total_counts"):
        shutil.copyfile(checkpoint_path, target)
        sid = new_session(client, checkpoint_path)
        sess = MANAGER.get(sid)
        for _ in range(2):
            assert save(sid) == "completed"
            assert not sess.force_full, "a whole store was not saved incrementally"
        table = sess.active_table_key
        root = pathlib.Path(sess.extract_dir)
        for folder in (f"tables/{table}/{part}", *(f"shapes/{s}" for s in sess.sdata.shapes)):
            largest(root / folder).unlink()
        assert save(sid) == "completed"
        back, unpacked, _ = store.read_spatialdata_archive(target)
        assert (back.tables[table].X != sess.active_table().X).nnz == 0
        assert back.tables[table].obs.equals(sess.active_table().obs)
        for name, shapes in sess.sdata.shapes.items():
            assert np.array_equal(np.sort(back.shapes[name].index), np.sort(shapes.index))
        client.delete(f"/api/sessions/{sid}")
        shutil.rmtree(unpacked)
    os.remove(target)
    print("[ok] lost table and shape files are written again from memory")


def run_damaged_store_flow(client):
    """Whatever kind of file goes missing from an unpacked store, is cut short or is
    overwritten at its own length, a save either writes what it held or fails and leaves
    its target alone. A figure is the one thing left out, and the save names it."""
    import tarfile
    import zipfile
    from unittest import mock

    import anndata as ad
    import dask.dataframe as dd
    import geopandas as gpd
    import numpy as np
    import pandas as pd
    import scipy.sparse as sp
    import spatialdata as sd
    from shapely import Point, box
    from spatialdata.models import Image2DModel, PointsModel, ShapesModel, TableModel
    from app.deps import MANAGER
    from app.persistence import store
    from app.sessions import appstate

    rng = np.random.default_rng(0)
    at = rng.uniform(0, 600, (300, 2))
    table = ad.AnnData(sp.csr_matrix(rng.poisson(1.0, (300, 40)).astype("float32")),
                       obs=pd.DataFrame({"kind": pd.Categorical(["a", "b", "c"] * 100)},
                                        index=[f"c{i}" for i in range(300)]),
                       obsm={"spatial": at})
    source = sd.SpatialData(
        images={"tissue": Image2DModel.parse(rng.integers(1, 255, (3, 700, 700), dtype="uint8"),
                                             dims=("c", "y", "x"), scale_factors=[2])},
        points={"transcripts": PointsModel.parse(dd.from_pandas(pd.DataFrame(
            {"x": at[:, 0], "y": at[:, 1], "gene": ["g"] * 300}), npartitions=2))},
        shapes={"outlines": ShapesModel.parse(gpd.GeoDataFrame(geometry=[box(x, y, x + 5, y + 5) for x, y in at])),
                "spots": ShapesModel.parse(gpd.GeoDataFrame({"radius": [3.0] * 300}, geometry=[Point(p) for p in at]))},
        tables={"table": TableModel.parse(table)})
    figures = {pid: {fmt: f"{pid} {fmt} ".encode() * 5000 for fmt in store.FIGURE_FORMATS}
               for pid in ("first", "second")}
    state = appstate.fresh()
    state["plots"] = [
        {"id": pid, "namespace": "sc.pl", "function": function, "params": {}, "status": "drawn", "references": [],
         "library_versions": {}, "_log": f"{function} log"}
        for pid, function in (("first", "umap"), ("second", "violin"))]
    home = tempfile.mkdtemp(dir=str(config.DATA_DIR))
    made = os.path.join(home, "made.sdata.zarr.zip")
    store.save_spatialdata(source, made, state, figures=figures)
    target = os.path.join(home, "target.sdata.zarr.zip")

    def opened(path=made):
        shutil.copyfile(made, target)
        r = client.post("/api/sessions", json={"source": {"kind": "load", "path": path}})
        poll(client, r.json()["id"], lambda s: s["summary"]["status"] == "ready")
        sess = MANAGER.get(r.json()["id"])
        return sess, pathlib.Path(sess.sdata.path)

    def save(sess, **body):
        job = client.post(f"/api/sessions/{sess.id}/save", json={"path": target, **body}).json()["job_id"]
        return wait_job(client, sess.id, job)["status"], sess.job_warning(job), sess._failed_logs.get(job)

    def largest(folder):
        return max((p for p in folder.rglob("*") if p.is_file()), key=lambda p: p.stat().st_size)

    def cut(path):
        path.write_bytes(path.read_bytes()[:-20])

    def blank(path):
        path.write_bytes(bytes(path.stat().st_size))

    def remove(path):
        path.unlink()

    def matches(back):
        assert (back.tables["table"].X != table.X).nnz == 0
        assert list(back.tables["table"].obs["kind"]) == list(table.obs["kind"])
        for name in ("outlines", "spots"):
            assert back.shapes[name].sort_index().geometry.geom_equals(source.shapes[name].geometry).all()

    for part in ("images/tissue/s1/c", "images/tissue/s0/c", "points/transcripts",
                 "shapes/outlines", "shapes/spots", "tables/table/X/data", "tables/table/obs"):
        for damage in (remove, cut, blank):
            sess, root = opened()
            damage(largest(root / part))
            good = pathlib.Path(target).read_bytes()
            status, _, log = save(sess)
            case = f"{part}, {damage.__name__}: {status} {log}"
            if part.startswith(("images", "points")):
                assert status == "failed" and pathlib.Path(target).read_bytes() == good, case
                if damage is not blank:  # whose reader may be the first to notice
                    assert "Nothing was saved" in log and part.split("/")[1] in log, case
                assert save(sess, include={part.split("/")[0]: []})[0] == "completed", case
            else:
                assert status == "completed", case
            back, unpacked, _ = store.read_spatialdata_archive(target)
            matches(back)
            shutil.rmtree(unpacked)
            client.delete(f"/api/sessions/{sess.id}")
    print("[ok] a missing, cut or overwritten file of any element is never saved")

    def whole_figure(root):
        shutil.rmtree(root / "viewer/figures/first")

    def every_figure(root):
        shutil.rmtree(root / "viewer")

    def one_format(damage, name="c/0"):
        return lambda root: damage(root / "viewer/figures/first/png" / name)

    losses = [(one_format(damage), "sc.pl.umap (PNG)") for damage in (remove, cut, blank)]
    losses += [(one_format(remove, "zarr.json"), "sc.pl.umap (PNG)"), (whole_figure, "sc.pl.umap."),
               (every_figure, "sc.pl.umap, sc.pl.violin.")]
    for lose, named in losses:
        for full in (False, True):
            sess, root = opened()
            sess.force_full = full
            lose(root)
            url = f"/api/sessions/{sess.id}/plots/first/figure?fmt=png"
            assert client.get(url).status_code == 410, named
            for _ in range(2):  # and again once the unpacked store lacks the figure
                status, warning, log = save(sess)
                assert status == "completed" and named in warning, (named, full, warning, log)
                with zipfile.ZipFile(target) as zf:
                    kept = {"/".join(n.split("/")[2:4]) for n in zf.namelist()
                            if n.startswith("viewer/figures/") and "/c/" in n}
                lost = {"first/png"} if "PNG" in named else {
                    f"{pid}/{fmt}" for pid in (("first",) if named == "sc.pl.umap." else figures)
                    for fmt in store.FIGURE_FORMATS}
                assert kept == {f"{pid}/{fmt}" for pid in figures for fmt in store.FIGURE_FORMATS} - lost, kept
            sess.store_path = target
            r = client.request("DELETE", f"/api/sessions/{sess.id}", json={"save": True})
            assert r.status_code == 200 and named in r.json()["warning"], r.text
    sess, _ = opened()
    assert save(sess)[:2] == ("completed", None)
    client.delete(f"/api/sessions/{sess.id}")
    print("[ok] a save names every figure it leaves out because its file is damaged")

    # A folder opened in place, then saved elsewhere: its figures are still read from it.
    folder = os.path.join(home, "in_place.zarr")
    store.save_spatialdata(source, folder, state, figures=figures)
    sess, _ = opened(folder)
    for path, keep in ((target, None), (target, None), (folder, ["second"]), (folder, None)):
        status, warning, log = save(sess, path=path, **({"figures": keep} if keep else {}))
        assert (status, warning) == ("completed", None), (warning, log)
        if path == target:
            with zipfile.ZipFile(path) as zf:
                assert any(n.startswith("viewer/figures/first/") for n in zf.namelist())
    assert store.read_figure(folder, "first", "svg") == figures["first"]["svg"]
    client.delete(f"/api/sessions/{sess.id}")

    # An archive whose store is one folder down, which zipping a store's folder makes.
    nested = os.path.join(home, "nested.zarr.zip")
    tarred = os.path.join(home, "nested.zarr.tar.gz")

    def nest():
        with (zipfile.ZipFile(made) as src, zipfile.ZipFile(nested, "w") as dst,
              tarfile.open(tarred, "w:gz") as tar):
            for name in src.namelist():
                dst.writestr(f"store.zarr/{name}", src.read(name))
                member = tarfile.TarInfo(f"store.zarr/{name}")
                member.size = src.getinfo(name).file_size
                tar.addfile(member, src.open(name))

    def keeps_everything(path):
        back, plots, _, unpacked, _ = store.load_spatialdata(path)
        matches(back)
        assert [p["status"] for p in plots["plots"]] == ["drawn", "drawn"], plots["plots"]
        for pid, function in (("first", "umap"), ("second", "violin")):
            assert store.read_log(str(back.path), pid) == f"{function} log"
            for fmt in store.FIGURE_FORMATS:
                assert store.read_figure(str(back.path), pid, fmt) == figures[pid][fmt]
        shutil.rmtree(unpacked)

    for archive in (nested, tarred):
        for route in ("quick", "full", "close"):
            nest()
            sess, _ = opened(archive)
            assert sess.drawn_plot_ids() == {"first", "second"}
            assert client.get(f"/api/sessions/{sess.id}/plots/first/figure?fmt=png").content == figures["first"]["png"]
            assert sess.get_log("first") == ("umap log", "drawn")
            sess.force_full = route == "full"
            if route == "close":
                saved = nested if archive == nested else target  # a save can't write a .tar.gz
                sess.store_path = saved
                r = client.request("DELETE", f"/api/sessions/{sess.id}", json={"save": True})
                assert r.status_code == 200 and r.json()["warning"] is None, r.text
                keeps_everything(saved)
                continue
            for _ in range(2):
                sess.dirty_tables.add("table")
                assert save(sess)[:2] == ("completed", None)
                assert sess.force_full == (route == "full")
                keeps_everything(target)
            client.delete(f"/api/sessions/{sess.id}")
    print("[ok] an archive with its store one folder down keeps its figures and logs in every save")

    read_store = store._read_store

    def losing_one(root, selection):
        sdata = read_store(root, selection)
        largest(pathlib.Path(root, "images")).unlink()
        return sdata

    with mock.patch.object(store, "_read_store", losing_one):
        r = client.post("/api/sessions", json={"source": {"kind": "load", "path": made}})
        st = poll(client, r.json()["id"], lambda s: s["summary"]["status"] in ("ready", "errored"))
    assert st["summary"]["status"] == "errored" and "Open it again" in st["summary"]["error"], st["summary"]
    client.delete(f"/api/sessions/{r.json()['id']}")
    shutil.rmtree(home)
    print("[ok] a file that goes missing while a store is opened fails the opening")


def run_save_read_back_flow(client, checkpoint_path):
    """A save is read back before it replaces anything: one that didn't reach the disk
    whole, or that can't be moved into place, fails and leaves the target as it was."""
    from unittest import mock

    from app.deps import MANAGER
    from app.persistence import store
    from app.sessions import appstate
    target = os.path.join(str(config.DATA_DIR), "read_back.sdata.zarr.zip")
    shutil.copyfile(checkpoint_path, target)
    good = pathlib.Path(target).read_bytes()
    zip_dir = store._zip_dir

    def damaged(src, dst):
        digest = zip_dir(src, dst)
        with open(dst, "r+b") as f:
            f.seek(os.path.getsize(dst) // 2)
            byte = f.read(1)
            f.seek(-1, os.SEEK_CUR)
            f.write(bytes([byte[0] ^ 255]))
        return digest

    sid = new_session(client, checkpoint_path)
    sess = MANAGER.get(sid)
    sess.store_path = target
    for full in (False, True):
        sess.force_full = full
        with mock.patch.object(store, "_zip_dir", damaged):
            r = client.request("DELETE", f"/api/sessions/{sid}", json={"save": True})
        assert r.status_code == 409 and "did not read back whole" in r.json()["detail"], r.text
        assert pathlib.Path(target).read_bytes() == good, "a damaged save replaced its target"
    client.delete(f"/api/sessions/{sid}")
    os.remove(target)

    folder = pathlib.Path(str(config.DATA_DIR), "read_back.zarr")
    sid = new_session(client)
    sdata = MANAGER.get(sid).sdata
    store.save_spatialdata(sdata, str(folder), appstate.fresh())

    def files():
        return {p.relative_to(folder): p.read_bytes() for p in folder.rglob("*") if p.is_file()}

    good_files, write_store, replace = files(), store._write_store, os.replace

    def without_table(sdata, path, *args):
        write_store(sdata, path, *args)
        shutil.rmtree(os.path.join(path, "tables"))

    def refuse_the_new_one(src, dst):
        if str(src).endswith(".tmp"):
            raise OSError("no space left")
        replace(src, dst)

    for broken in (mock.patch.object(store, "_write_store", without_table),
                   mock.patch.object(store.os, "replace", refuse_the_new_one)):
        with broken:
            try:
                store.save_spatialdata(sdata, str(folder), appstate.fresh())
            except (RuntimeError, OSError):
                pass
            else:
                raise AssertionError("a store that was not written whole was saved")
        assert files() == good_files, "a failed save changed the folder it was saving over"
    client.delete(f"/api/sessions/{sid}")
    left = list(folder.parent.glob("read_back.zarr.*"))
    shutil.rmtree(folder)
    for extra in left:
        shutil.rmtree(extra)
    assert not left, left
    print("[ok] a save that doesn't read back whole leaves its target alone")


def run_archive_save_back_flow(client, checkpoint_path):
    """A session opened from a `.zarr.tar.gz` can't be saved back into it: nothing
    writes that archive, and the directory-store swap would move it aside and leave a
    directory under its name. A close-with-save answers 409 telling the user to save a
    new checkpoint, the archive is untouched, and a plain close still works."""
    import tarfile
    import zipfile
    archive = os.path.join(str(config.DATA_DIR), "archive_session.zarr.tar.gz")
    unpacked = tempfile.mkdtemp()
    try:
        with zipfile.ZipFile(checkpoint_path) as zf:
            zf.extractall(unpacked)
        with tarfile.open(archive, "w:gz") as tf:
            tf.add(unpacked, arcname="archive_session.zarr")
    finally:
        shutil.rmtree(unpacked, ignore_errors=True)
    size = os.path.getsize(archive)

    r = client.post("/api/sessions", json={"source": {"kind": "load", "path": archive}})
    assert r.status_code == 200, r.text
    sid = r.json()["id"]
    st = poll(client, sid, lambda s: s["summary"]["status"] in ("ready", "errored"))
    assert st["summary"]["status"] == "ready", st["summary"]
    r = client.request("DELETE", f"/api/sessions/{sid}", json={"save": True})
    assert r.status_code == 409 and "new checkpoint" in r.json()["detail"], f"{r.status_code}: {r.text}"
    assert os.path.isfile(archive) and tarfile.is_tarfile(archive) \
        and os.path.getsize(archive) == size, "a refused save-back changed the archive"
    assert not os.path.exists(archive + ".bak"), "a refused save-back left a .bak behind"
    assert client.delete(f"/api/sessions/{sid}").status_code == 200
    os.remove(archive)
    print(f"[ok] close-with-save over a .zarr.tar.gz refused (409) and left it intact: "
          f"{r.json()['detail']}")


def run_loading_lifecycle_flow(client, checkpoint_path):
    """The window between creating a session and its first object landing. A checkpoint
    load replaces app_state wholesale when it lands, so every route that writes history
    or displays answers 409 until then, and accepts once the session is ready; a read
    bootstrap keeps app_state, so only display writes are refused during it. Closing a
    session mid-load discards the archive the load unpacked and never re-announces the
    session; a read bootstrap closed mid-call adopts nothing, so no raster cache appears
    in WORK_DIR. A bootstrap whose adoption raises, or that is cancelled while held at
    the memory boundary, ends `errored`, not `loading` forever. The load and the
    bootstrap are held at a gate so the window can be acted in."""
    import threading
    from app.deps import MANAGER
    from app.persistence import store
    from app.sessions.adapter import ADAPTER
    from app.transport.sse import BUS

    events = []
    orig_publish = BUS.publish

    def _spy(event_type, data, _orig=orig_publish):
        events.append((event_type, data))
        return _orig(event_type, data)

    def wait_for(predicate, what, timeout=180):
        t0 = time.time()
        while time.time() - t0 < timeout:
            if predicate():
                return
            time.sleep(0.2)
        raise TimeoutError(what)

    def announced_after(sid, mark):
        return [d for e, d in events[mark:] if e == "session.updated" and d["session_id"] == sid]

    def raster_caches():
        return {e for e in os.listdir(config.WORK_DIR) if e.endswith(".rasters")}

    real_load = store.load_spatialdata
    load_gate = threading.Event()
    staged = []

    def gated_load(path, *args):
        loaded = real_load(path, *args)
        staged.append(loaded[3])  # the extract dir the archive was unpacked into
        load_gate.wait(180)
        return loaded

    load_source = {"kind": "load", "path": checkpoint_path}
    read_source = {"kind": "read", "namespace": "io", "function": "read_zarr", "params": {"store": DATA}}
    desc = {"namespace": "sc.pp", "function": "normalize_total", "params": {}}
    display = {"type": "spatial_canvas", "encoding": {}, "viewport": None}
    BUS.publish = _spy
    store.load_spatialdata = gated_load
    try:
        r = client.post("/api/sessions", json={"source": load_source, "load_id": "e2e-lifecycle"})
        assert r.status_code == 200, r.text
        assert "hash_check" not in r.json(), r.json()
        sid = r.json()["id"]
        sess = MANAGER.get(sid)
        wait_for(lambda: staged, "the gated load never unpacked the checkpoint")
        assert sess.status == "loading"
        refused = {
            "POST /jobs": client.post(f"/api/sessions/{sid}/jobs", json=desc),
            "POST /jobs/stage": client.post(f"/api/sessions/{sid}/jobs/stage", json=desc),
            "POST /pending/run-all": client.post(f"/api/sessions/{sid}/pending/run-all"),
            "POST /displays": client.post(f"/api/sessions/{sid}/displays", json=display),
            "PUT /displays/{id}": client.put(f"/api/sessions/{sid}/displays/any", json=display),
            "POST /recipe/run": client.post(f"/api/sessions/{sid}/recipe/run", json={"steps": [desc]}),
        }
        for route, resp in refused.items():
            assert resp.status_code == 409 and "still loading" in resp.json()["detail"], \
                f"{route} while loading: {resp.status_code} {resp.text}"
        assert not sess.app_state["compute_history"] and not sess.app_state["displays"]
        print(f"[ok] {len(refused)} history/display routes answer 409 while a checkpoint loads")

        mark = len(events)
        assert client.delete(f"/api/sessions/{sid}").status_code == 200
        load_gate.set()
        wait_for(lambda: any(e == "session.loading" and d.get("load_id") == "e2e-lifecycle"
                             and d.get("done") for e, d in events[mark:]),
                 "no terminal session.loading after closing mid-load")
        terminal = next(d for e, d in events[mark:] if e == "session.loading" and d.get("done"))
        assert terminal["status"] == "errored", terminal
        assert not os.path.exists(staged[0]), f"closing mid-load leaked {staged[0]}"
        assert not announced_after(sid, mark), "a session closed mid-load was re-announced"
        assert sess.sdata is None
        assert sess.status == "errored", "a session closed mid-load was left loading"
        assert sid not in [s["id"] for s in client.get("/api/sessions").json()["sessions"]]
        print("[ok] closing mid-load discarded the unpacked archive and kept the session closed")

        load_gate.clear()
        r = client.post("/api/sessions", json={"source": load_source})
        sid2 = r.json()["id"]
        wait_for(lambda: len(staged) == 2, "the second gated load never unpacked")
        assert client.post(f"/api/sessions/{sid2}/jobs", json=desc).status_code == 409
        load_gate.set()
        poll(client, sid2, lambda s: s["summary"]["status"] == "ready")
        job = client.post(f"/api/sessions/{sid2}/jobs", json=desc)
        assert job.status_code == 200, job.text
        assert wait_job(client, sid2, job.json()["job_id"])["status"] == "completed"
        assert client.delete(f"/api/sessions/{sid2}").status_code == 200
        print("[ok] the same routes accept once the load has landed")
    finally:
        store.load_spatialdata = real_load
        load_gate.set()
        BUS.publish = orig_publish

    # A bootstrap whose adoption raises (here the default displays, as `world_key` does
    # for a table annotating regions with no declared transform) must end errored.
    def failing_displays(_sess):
        raise ValueError("table annotates regions with no declared transform")
    MANAGER.auto_displays = failing_displays
    try:
        sid3 = client.post("/api/sessions", json={"source": read_source}).json()["id"]
        st = poll(client, sid3, lambda s: s["summary"]["status"] != "loading")
    finally:
        del MANAGER.auto_displays
    assert st["summary"]["status"] == "errored" and "declared transform" in st["summary"]["error"], \
        st["summary"]
    sess3 = MANAGER.get(sid3)
    owned = [d for d in (sess3.extract_dir, sess3.raster_cache_dir) if d]
    assert client.delete(f"/api/sessions/{sid3}").status_code == 200
    assert not any(os.path.exists(d) for d in owned), f"close left {owned} behind"
    print("[ok] a bootstrap whose adoption raised ended errored, and closed clean")

    real_execute = ADAPTER.execute
    returned, call_gate = threading.Event(), threading.Event()

    def gated_execute(descriptor, session):
        result = real_execute(descriptor, session)
        if descriptor.get("function") == "read_zarr":
            returned.set()
            call_gate.wait(180)
        return result

    ADAPTER.execute = gated_execute
    BUS.publish = _spy
    try:
        sid4 = client.post("/api/sessions", json={"source": read_source}).json()["id"]
        sess4 = MANAGER.get(sid4)
        assert returned.wait(180), "the gated read never returned"
        # A read bootstrap keeps app_state, so history writes queue behind it; a display
        # has no table to resolve against until it lands.
        queued = client.post(f"/api/sessions/{sid4}/jobs", json=desc)
        assert queued.status_code == 200, f"POST /jobs during a read bootstrap: {queued.text}"
        assert client.post(f"/api/sessions/{sid4}/displays", json=display).status_code == 409
        bootstrap_job = sess4._first_job
        caches = raster_caches()
        mark = len(events)
        assert client.delete(f"/api/sessions/{sid4}").status_code == 200
        call_gate.set()
        sess4._worker.join(180)
    finally:
        del ADAPTER.execute
        call_gate.set()
        BUS.publish = orig_publish
    assert not sess4._worker.is_alive(), "the closed session's worker never finished the read"
    assert sess4.sdata is None, "a session closed mid-read adopted the read's object"
    assert not raster_caches() - caches, "a session closed mid-read built a raster cache"
    assert not announced_after(sid4, mark), "a session closed mid-read was re-announced"
    assert sess4.job_status(bootstrap_job) == "cancelled" and sess4.status == "errored", \
        (sess4.job_status(bootstrap_job), sess4.status)
    print("[ok] closing mid-read adopted nothing, built no raster cache, and settled the job")

    # A bootstrap held at the memory boundary is claimable by cancel(); cancelling it
    # means no object is coming, so the session must end errored, not loading forever.
    MANAGER.admit_job = lambda _sess: False
    try:
        sid5 = client.post("/api/sessions", json={"source": read_source}).json()["id"]
        sess5 = MANAGER.get(sid5)
        wait_for(lambda: sess5._first_job and sess5.job_status(sess5._first_job) == "queued",
                 "the bootstrap was never held at the memory boundary")
        assert client.delete(f"/api/sessions/{sid5}/jobs/{sess5._first_job}").status_code == 200
    finally:
        del MANAGER.admit_job
    st = poll(client, sid5, lambda s: s["summary"]["status"] != "loading")
    assert st["summary"]["status"] == "errored", st["summary"]
    assert client.delete(f"/api/sessions/{sid5}").status_code == 200
    print("[ok] cancelling a held bootstrap ended the session errored")


def run_invalidation_flow(client):
    """data_versions bump + plot invalidation + redraw, and reload turning a drawn
    plot into invalidated (recent invalidation wiring)."""
    sid = new_session(client)
    for fn, params in [("spatial_neighbors", {"coord_type": "generic", "n_neighs": 6}),
                       ("nhood_enrichment", {"cluster_key": "leiden", "seed": 0, "show_progress_bar": False})]:
        client.post(f"/api/sessions/{sid}/jobs", json={"namespace": "gr", "function": fn, "params": params})
        poll(client, sid, lambda s: hist_status(s, fn)[0] == "completed")
    client.post(f"/api/sessions/{sid}/jobs", json={
        "namespace": "pl", "function": "nhood_enrichment", "params": {"cluster_key": "leiden"}})
    st = poll(client, sid, lambda s: any(p["function"] == "nhood_enrichment" and p["status"] == "drawn"
              for p in s["app_state"]["plots"]))
    plot = next(p for p in st["app_state"]["plots"] if p["function"] == "nhood_enrichment")
    assert plot["references"], "plot recorded no references to invalidate against"
    ref = plot["references"][0]            # e.g. "obs:leiden"
    ref_col = ref.split(":", 1)[1]

    # redraw the drawn plot -> drawn again; a bogus id is refused. (Done before the
    # mutation below, which relabels leiden and would leave nothing sensible to redraw.)
    assert client.post(f"/api/sessions/{sid}/plots/{plot['id']}/redraw").status_code == 200
    poll(client, sid, lambda s: any(p["id"] == plot["id"] and p["status"] == "drawn"
         for p in s["app_state"]["plots"]))
    assert client.post(f"/api/sessions/{sid}/plots/nope/redraw").status_code == 409
    print("[ok] redraw restores a plot; bogus redraw is a 409")

    run_figure_persistence(client, sid, plot["id"])

    # Mutate a field the plot references (annotating a small region writes obs:<ref_col>),
    # which must bump its data_version and flip the dependent plot to invalidated.
    dv_before = dict(client.get(f"/api/sessions/{sid}").json()["data_versions"])
    spatial = fetch_arrow(client, sid, "obsm:spatial")
    xs, ys = spatial.column("d0").to_pylist(), spatial.column("d1").to_pylist()
    x0, y0 = min(xs), min(ys)
    x1, y1 = x0 + (max(xs) - x0) * 0.25, y0 + (max(ys) - y0) * 0.25  # lower-left quadrant only
    poly = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
    job = client.post(f"/api/sessions/{sid}/annotate", json={
        "polygons": [poly], "region_set": ref_col, "category": "perturbed", "color": "#00ff00"}).json()
    assert wait_job(client, sid, job["job_id"])["status"] == "completed"
    st = poll(client, sid, lambda s: any(p["id"] == plot["id"] and p["status"] == "invalidated"
              for p in s["app_state"]["plots"]), timeout=30)
    assert st["data_versions"].get(ref, 0) > dv_before.get(ref, 0), (ref, dv_before, st["data_versions"])
    print(f"[ok] mutating {ref} bumped its data_version and invalidated the dependent plot")

    # An invalidated plot's figure is not persisted (its bytes no longer match the data),
    # so it reloads invalidated and the session reports no figure for it — even though the
    # stale bytes are still in memory.
    assert client.get(f"/api/sessions/{sid}").json()["figures"] == {}, \
        "an invalidated plot still advertises a figure"
    out = os.path.join(str(config.DATA_DIR), "invalidation_session.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"
    st2 = client.get(f"/api/sessions/{new_session(client, out)}").json()
    assert all(p["status"] == "invalidated" for p in st2["app_state"]["plots"]), \
        [p["status"] for p in st2["app_state"]["plots"]]
    assert st2["figures"] == {}, st2["figures"]
    print("[ok] invalidated plots keep no figure and reload invalidated")


def run_gene_plot_invalidation_flow(client):
    """A plot drawn from a gene references it as `X:<gene>`, while a compute that rewrites
    the expression matrix (sc.pp.scale here) reports only the coarse `X:` field: the
    matrix is tracked as one whole. That field must still invalidate the plot, or it
    stays `drawn` over a figure of the old values."""
    sid = new_session(client)
    for namespace, fn, params in (
            ("sc.tl", "rank_genes_groups", {"groupby": "leiden"}),
            ("sc.pl", "rank_genes_groups_dotplot", {"groupby": "leiden", "var_names": ["Sox17"]})):
        client.post(f"/api/sessions/{sid}/jobs",
                    json={"namespace": namespace, "function": fn, "params": params})
    st = poll(client, sid, lambda s: any(p["status"] in ("drawn", "failed")
                                         for p in s["app_state"]["plots"]))
    plot = st["app_state"]["plots"][0]
    assert plot["status"] == "drawn", plot
    assert "X:Sox17" in plot["references"], plot["references"]

    job = client.post(f"/api/sessions/{sid}/jobs", json={
        "namespace": "sc.pp", "function": "scale", "params": {}}).json()
    assert wait_job(client, sid, job["job_id"])["status"] == "completed"
    st = client.get(f"/api/sessions/{sid}").json()
    assert st["data_versions"].get("X:"), "scale reported no X: change to invalidate against"
    status = next(p["status"] for p in st["app_state"]["plots"] if p["id"] == plot["id"])
    assert status == "invalidated", f"gene plot left {status} after X: changed"

    # A figure of genes read from a layer goes by the layer.
    from app.deps import MANAGER
    sess = MANAGER.get(sid)
    of_layer = {"id": "of-layer", "status": "drawn", "references": ["X:Sox17"], "params": {"layer": "counts"}}
    sess.app_state["plots"].append(of_layer)
    assert sess._invalidate_plots(["layers:other"]) == [] and of_layer["status"] == "drawn"
    assert sess._invalidate_plots(["layers:counts"]) == ["of-layer"] and of_layer["status"] == "invalidated"
    assert client.delete(f"/api/sessions/{sid}").status_code == 200
    print("[ok] a changed X: invalidated a plot drawn from a gene")


def run_layer_writeback_check():
    """A step told to rewrite a layer, or an embedding, does so in place, where no array
    changes identity: it must still count as changed, or the result stays in the child."""
    import anndata
    import numpy as np
    import scanpy as sc
    from scipy import sparse
    from app.registry.base import diff, keyset

    counts = np.random.default_rng(0).poisson(2, (40, 12)).astype("float32")
    adata = anndata.AnnData(sparse.csr_matrix(counts), layers={"counts": sparse.csr_matrix(counts), "dense": counts.copy()},
                            obsm={"embedding": counts.copy()})
    for target in ({"layer": "counts"}, {"layer": "dense"}, {"obsm": "embedding"}):
        before = keyset(adata, None)
        sc.pp.log1p(adata, **target)
        [(facet, name)] = target.items()
        facet = "layers" if facet == "layer" else facet
        changed, fields = diff(before, keyset(adata, None))
        assert changed.get(facet) == [name], f"log1p of {target} went unnoticed: {changed}"
        assert f"{facet}:{name}" in fields, fields
        assert "X" not in changed, changed
    print("[ok] a layer or an embedding rewritten in place counts as changed")


def run_x_writeback_flow(client):
    """A compute that rewrites the expression matrix must change the live session, not
    just its history. normalize_total and log1p rescale a sparse X's values in place,
    where no array changes identity, so the compute child has to notice the new content
    and ship the matrix back. Both used to complete while the session kept raw counts,
    and every later step (leiden, rank_genes_groups, gene coloring) silently ran on
    them. A save and reload must then keep the transformed matrix."""
    import numpy as np
    from app.deps import MANAGER

    sid = new_session(client)
    sess = MANAGER.get(sid)
    expressing = np.asarray(sess.active_table().X.sum(axis=1)).ravel() > 0
    x_version = client.get(f"/api/sessions/{sid}").json()["data_versions"].get("X:", 0)
    for fn in ("normalize_total", "log1p"):
        job = client.post(f"/api/sessions/{sid}/jobs", json={
            "namespace": "sc.pp", "function": fn, "params": {}}).json()
        assert wait_job(client, sid, job["job_id"])["status"] == "completed", fn
    st = client.get(f"/api/sessions/{sid}").json()
    assert st["data_versions"].get("X:", 0) == x_version + 2, \
        f"X: not bumped once per X-changing compute: {st['data_versions'].get('X:')}"
    assert not hist_status(st, "normalize_total")[1], "X must stay out of the structural diff"

    # normalize_total gives every cell one shared total and log1p is invertible, so
    # undoing the log must give equal per-cell sums, which raw counts never have.
    X = sess.active_table().X
    totals = np.asarray(X.expm1().sum(axis=1)).ravel()[expressing]
    assert np.allclose(totals, totals[0], rtol=1e-3), \
        f"live X not normalized + log-transformed: per-cell totals {totals.min()}..{totals.max()}"
    gene = "Sox17"
    column = X[:, sess.active_table().var_names.get_loc(gene)].toarray().ravel()
    served = fetch_arrow(client, sid, f"X:{gene}").column("value").to_numpy()
    assert np.allclose(served, column, rtol=1e-5, atol=1e-6), \
        f"/data/X:{gene} does not serve the transformed matrix"
    print("[ok] normalize_total + log1p reached the live X and /data/X:<gene>")

    out = os.path.join(str(config.DATA_DIR), "x_writeback_session.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"
    rid = new_session(client, out)
    assert (MANAGER.get(rid).active_table().X != X).nnz == 0, \
        "the saved checkpoint did not keep the transformed X"
    for s in (rid, sid):
        assert client.delete(f"/api/sessions/{s}").status_code == 200
    print("[ok] the transformed X survived a save and reload")


REDO_STEPS = {"n": "sc.pp.normalize_total", "l": "sc.pp.log1p", "s": "sc.pp.scale", "h": "sc.pp.highly_variable_genes",
              "p": "sc.pp.pca", "k": "sc.pp.neighbors", "c": "custom.leiden", "m": "sc.tl.rank_genes_groups"}


def redo_history(text):
    """The records of the steps `text` names, as frontend/src/lib/savedResults.test.ts spells
    them: in small letters what an old release ran, whose n, l and s did nothing (with `?`
    before them, nothing says so), and in capitals what this one ran."""
    from app.sessions import appstate

    history = []
    for i, letter in enumerate(text.removeprefix("?")):
        key = REDO_STEPS[letter.lower()]
        namespace, _, name = key.rpartition(".")
        said = letter in "nlsNLS" and not (text.startswith("?") and letter.islower())
        history.append({
            "id": str(i), "namespace": namespace, "function": name, "params": {}, "status": "completed", "structural_diff": {},
            "finished_at": f"2026-12-30T10:0{i}:00+00:00",
            "library_versions": {key: appstate.MATRIX_UNCHANGED if letter.islower() else appstate.REWRITING_REVISION} if said else {}})
    return history


def run_redo_rules_check():
    """The assistant is told the same as a person, for every history of up to four steps and
    every order of steps that each run once: the digest is that of the frontend's rules, whose
    test has what they come to."""
    import hashlib
    import itertools
    from app.sessions import appstate, redo

    def histories(length, text="", new=False):
        if text:
            yield text
        for letter in REDO_STEPS if length else "":
            if letter not in "nls":
                yield from histories(length - 1, text + letter, new)
            else:
                if not new:
                    yield from histories(length - 1, text + letter)
                yield from histories(length - 1, text + letter.upper(), True)

    def orders(text=""):
        if len(text) > 4:
            yield text
        for letter in REDO_STEPS:
            if letter not in text:
                yield from orders(text + letter)

    with open(os.path.join(_REPO_ROOT, "frontend", "src", "lib", "savedResults.cases.json")) as f:
        cases = json.load(f)
    for case in cases["readers"]:
        reads = redo.READS.get(case["step"], lambda params: False)(case["params"])
        assert bool(reads) == case["reads"], case
    for case in cases["settings"]:
        usual = redo_history("nlhpkc")
        namespace, _, name = case["step"].rpartition(".")
        step = {**usual[-1], "id": "it", "namespace": namespace, "function": name, "params": case["params"],
                "library_versions": {case["step"]: appstate.MATRIX_UNCHANGED}}
        at = next((i for i, rec in enumerate(usual) if (rec["namespace"], rec["function"]) == (namespace, name)), len(usual))
        usual[at:at + 1] = [step]
        assert ("start a new analysis" not in redo.step_fault(usual[0], usual)) == case["plain"], case
    count, said = 0, hashlib.sha256()
    for text in itertools.chain(histories(4), (f"?{text}" for text in histories(4)), orders()):
        history = redo_history(text)
        faults = [redo.step_fault(rec, history) for rec in history]
        if len(history) < 4:
            faults += [redo.figure_fault({"namespace": namespace, "function": name, "params": {}, "status": "drawn", "references": refs,
                                          "started_at": f"2026-12-30T10:0{i}:30+00:00"}, history)
                       for namespace, name, refs in (("pl", "spatial_scatter", ["X:EPCAM"]), ("sc.pl", "rank_genes_groups_dotplot", []))
                       for i in range(len(history))]
        said.update(f"{text} {'|'.join(fault or '' for fault in faults)}\n".encode())
        count += 1
    found = {"count": count, "sha256": said.hexdigest()}
    assert found == cases["histories"], f"the app and the assistant say different things: {found}"
    print(f"[ok] the assistant says the same of a history as the app ({count} histories)")


def run_redo_results_check():
    """Repeating the steps it says to, over what the old ones left behind, gives every result
    that a fresh analysis does, clusters and maps too."""
    import anndata
    import numpy as np
    import pandas as pd
    import scanpy as sc
    from scipy import sparse
    from app.registry.custom._leiden import leiden_labels
    from app.sessions import redo

    rng = np.random.default_rng(0)
    kind = rng.integers(0, 3, 300)
    rates = rng.gamma(1.0, 1.0, 80) * np.where(np.arange(80) % 3 == kind[:, None], 3.0, 1.0)
    counts = sparse.csr_matrix(rng.poisson(rates * rng.uniform(0.5, 2.0, (300, 1))).astype("float32"))
    raw = anndata.AnnData(counts, obs=pd.DataFrame({"kind": pd.Categorical(kind.astype(str))}, index=[f"c{i}" for i in range(300)]),
                          var=pd.DataFrame(index=[f"g{i}" for i in range(80)]))
    params = {"h": {"n_top_genes": 30}, "p": {"n_comps": 10}, "k": {"n_neighbors": 10}, "m": {"groupby": "leiden"}}

    def run(adata, text):
        for letter in text:
            if letter == "c":
                adata.obs["leiden"] = leiden_labels(adata.obsp["connectivities"], resolution=1.0, random_state=0, n_iterations=2)
                continue
            X = adata.X.copy()
            _, namespace, name = REDO_STEPS[letter.lower()].split(".")
            getattr(getattr(sc, namespace), name)(adata, **params.get(letter, {}))
            if letter in "nls":  # as an old release did
                adata.X = X

    def same(a, b, where):
        if isinstance(a, dict):
            assert a.keys() == b.keys(), f"{where}: {a.keys()} != {b.keys()}"
            for k in a:
                same(a[k], b[k], f"{where}/{k}")
        elif isinstance(a, np.ndarray) and a.dtype.names:
            for k in a.dtype.names:
                same(a[k], b[k], f"{where}/{k}")
        elif sparse.issparse(a) or sparse.issparse(b):
            same(*(m.toarray() if sparse.issparse(m) else m for m in (a, b)), where)
        elif isinstance(a, np.ndarray) and a.dtype.kind == "f":
            assert np.allclose(a, b, rtol=1e-4, atol=1e-4, equal_nan=True), f"{where} differs"
        else:
            assert np.array_equal(a, b), f"{where}: {a} != {b}"

    def results(adata):
        return {"X": adata.X, **{facet: {k: np.asarray(getattr(adata, facet)[k]) for k in getattr(adata, facet)}
                                 for facet in ("obs", "var", "obsm", "varm")}, "obsp": dict(adata.obsp), "uns": dict(adata.uns)}

    for text in ("nlhpkcm", "nlpkcms", "nlhspkc"):
        redone = raw.copy()
        run(redone, text)
        steps = ", ".join(REDO_STEPS[letter] for letter in text)
        assert f"with nothing in between: {steps}." in redo.step_fault(redo_history(text)[0], redo_history(text)), text
        old = redone.obs["leiden"].copy()
        run(redone, "".join(letter.upper() if letter in "nls" else letter for letter in text))
        fresh = raw.copy()
        run(fresh, "".join(letter.upper() if letter in "nls" else letter for letter in text))
        same(results(redone), results(fresh), text)
        assert list(old) != list(redone.obs["leiden"]), "the raw values give the same clusters, which tells nothing"
    print("[ok] repeating the steps of a plain analysis gives a fresh one's results, clusters too")


def run_unchanged_matrix_flow(client):
    """A checkpoint from a release that recorded a normalization without doing it (1.9.0 and
    earlier for X, 1.23.0 and earlier for a layer) says which steps those are, to the assistant
    as to the app. Only the values can tell for X, so it has to be noted when the file is
    opened: after one step that changes X, or a save of that, they no longer can."""
    from app.deps import MANAGER

    def run(sid, fn, namespace="sc.pp", **params):
        job = client.post(f"/api/sessions/{sid}/jobs", json={
            "namespace": namespace, "function": fn, "params": params}).json()
        assert wait_job(client, sid, job["job_id"])["status"] == "completed", fn

    def saved(sid, name):
        path = os.path.join(str(config.DATA_DIR), f"{name}.zarr.zip")
        job = client.post(f"/api/sessions/{sid}/save", json={"path": path}).json()
        assert wait_job(client, sid, job["job_id"])["status"] == "completed"
        assert client.delete(f"/api/sessions/{sid}").status_code == 200
        return new_session(client, path)

    def warned(sid):
        history = mcp_call(client, "get_session", {"session_id": sid})[0]["compute_history"]
        return [(rec["function"], rec["params"].get("layer")) for rec in history
                if "such steps as completed without changing" in rec.get("warning", "")]

    def told(sid):
        """What the warnings of the steps on X say to do."""
        history = mcp_call(client, "get_session", {"session_id": sid})[0]["compute_history"]
        return {rec["warning"].split("without changing the data. ")[1].removesuffix(" If the raw values were put back on purpose, nothing is wrong.")
                for rec in history if rec.get("warning") and not rec["params"].get("layer")}

    anew = {"To be sure of a right result, start a new analysis from the original data (New session, in the menu)."}
    sid = new_session(client)
    sess = MANAGER.get(sid)
    adata = sess.active_table()
    adata.X = adata.X.ceil()  # the fixture's own values are normalized
    adata.layers["counts"] = counts = adata.X.copy()
    run(sid, "normalize_total")
    run(sid, "log1p")
    run(sid, "log1p", layer="counts")
    assert warned(sid) == [], warned(sid)

    # As such a release left it.
    adata = sess.active_table()
    adata.X, adata.layers["counts"] = counts.copy(), counts.copy()
    for rec in sess.app_state["compute_history"]:
        rec["library_versions"].pop(f"{rec['namespace']}.{rec['function']}", None)
        rec["structural_diff"].pop("layers", None)
    old = [("normalize_total", None), ("log1p", None), ("log1p", "counts")]
    sid = saved(sid, "unchanged_matrix")
    assert warned(sid) == old, warned(sid)
    run(sid, "scale")
    # Scaled without having been normalized, it is as wrong as they are.
    old.append(("scale", None))
    assert warned(sid) == old, warned(sid)
    assert told(sid) == anew, told(sid)
    sid = saved(sid, "unchanged_matrix_then_scaled")
    assert (MANAGER.get(sid).active_table().X.min() < 0) and warned(sid) == old, warned(sid)
    # Neither running them again now, nor the one on the layer, puts it right.
    run(sid, "log1p", layer="counts")
    run(sid, "normalize_total")
    assert warned(sid) == [*old, ("log1p", "counts"), ("normalize_total", None)], warned(sid)
    assert told(sid) == anew, told(sid)
    assert client.delete(f"/api/sessions/{sid}").status_code == 200

    # The steps of a plain analysis can be repeated: it says so until the last has run, though
    # neighbors and clusters have no warning of their own.
    def left(*steps):
        return {f"Run these again, with the same settings, in this order and with nothing in between: {', '.join(steps)}."}

    plain = os.path.join(str(config.DATA_DIR), "unchanged_matrix.zarr.zip")
    sid = new_session(client, plain)
    rest = [("sc.pp", "pca", {"n_comps": 5}), ("sc.pp", "neighbors", {}), ("custom", "leiden", {})]
    names = ["sc.pp.normalize_total", "sc.pp.log1p", *(f"{namespace}.{fn}" for namespace, fn, _ in rest)]
    # The one on the layer isn't part of a plain analysis.
    assert told(sid) == anew, told(sid)
    MANAGER.get(sid).app_state["compute_history"][:] = [
        rec for rec in MANAGER.get(sid).app_state["compute_history"] if not rec["params"].get("layer")]
    assert told(sid) == left(*names[:2]), told(sid)
    for namespace, fn, params in rest:
        run(sid, fn, namespace, **params)
    for i, (namespace, fn, params) in enumerate([("sc.pp", "normalize_total", {}), ("sc.pp", "log1p", {}), *rest[:2]]):
        assert told(sid) == left(*names[i:]), told(sid)
        run(sid, fn, namespace, **params)
    assert told(sid) == {"Run custom.leiden again, with the same settings and before anything else."}, told(sid)
    run(sid, "leiden", "custom")
    assert warned(sid) == [], warned(sid)
    assert client.delete(f"/api/sessions/{sid}").status_code == 200
    print("[ok] steps that left the matrix or a layer as it was, and results without them, are marked until their list has run again")


def run_figure_persistence(client, sid, plot_id):
    """A drawn plot's rendered figure travels in the checkpoint (DESIGN §13.2): the plot
    reloads `drawn` with its figure fetchable and byte-identical, a save that deselects
    it reloads the same plot as invalidated, and the browser-readable sidecar lists what
    is there. Called from `run_invalidation_flow` with a session holding one drawn plot."""
    import zipfile
    import zarr
    from app.persistence import store

    formats = ("svg", "pdf", "png")
    source = {}
    for fmt in formats:
        r = client.get(f"/api/sessions/{sid}/plots/{plot_id}/figure?fmt={fmt}")
        assert r.status_code == 200, f"{fmt}: {r.status_code}"
        source[fmt] = r.content
    index = client.get(f"/api/sessions/{sid}").json()["figures"]
    assert index[plot_id] == {f: len(source[f]) for f in formats}, index[plot_id]

    out = os.path.join(str(config.DATA_DIR), "figures_session.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"

    with zipfile.ZipFile(out) as z:
        names = z.namelist()
    assert any(n.startswith(f"viewer/figures/{plot_id}/svg/") for n in names), \
        [n for n in names if n.startswith("viewer/figures")][:5]

    reloaded = new_session(client, out)
    st = client.get(f"/api/sessions/{reloaded}").json()
    rec = next(p for p in st["app_state"]["plots"] if p["id"] == plot_id)
    assert rec["status"] == "drawn", f"a persisted figure must reload drawn, not {rec['status']}"
    assert st["figures"][plot_id] == index[plot_id], st["figures"]
    for fmt in formats:
        r = client.get(f"/api/sessions/{reloaded}/plots/{plot_id}/figure?fmt={fmt}")
        assert r.status_code == 200 and r.content == source[fmt], f"{fmt} figure changed across the save"
    print(f"[ok] drawn plot reloads drawn; {'/'.join(formats)} figures byte-identical "
          f"({sum(len(b) for b in source.values())/1e6:.1f} MB)")

    # ...and the same plot saved with its figure deselected reloads invalidated. Run that
    # save from the RELOADED session, whose only copy of the figure is the one in the
    # store its incremental save rewrites: dropping a figure from the file must not take
    # it away from the open session.
    bare = os.path.join(str(config.DATA_DIR), "figures_excluded.zarr.zip")
    sv = client.post(f"/api/sessions/{reloaded}/save", json={"path": bare, "figures": []}).json()
    assert wait_job(client, reloaded, sv["job_id"])["status"] == "completed"
    with zipfile.ZipFile(bare) as z:
        assert not [n for n in z.namelist() if n.startswith("viewer/figures/")], "figures not dropped"
    _, extract_dir, _ = store.read_spatialdata_archive(bare)
    assert dict(zarr.open_group(store._zarr_root(extract_dir), mode="r")["viewer"].attrs)["figures"] == {}, \
        "sidecar still lists figures the file doesn't carry"
    st = client.get(f"/api/sessions/{new_session(client, bare)}").json()
    rec = next(p for p in st["app_state"]["plots"] if p["id"] == plot_id)
    assert rec["status"] == "invalidated", rec["status"]
    assert st["figures"] == {}, st["figures"]
    assert client.get(f"/api/sessions/{reloaded}/plots/{plot_id}/figure").content == source["svg"], \
        "excluding a figure from the file took it away from the session that saved it"
    print("[ok] figures=[] writes no figures, reloads invalidated, saving session unaffected")

    bad = client.post(f"/api/sessions/{sid}/save", json={"figures": ["nope"]})
    assert bad.status_code == 400, f"unknown plot id accepted: {bad.status_code}"
    bad = client.post(f"/api/sessions/{sid}/save", json={"figures": "svg"})
    assert bad.status_code == 400, f"non-list figures accepted: {bad.status_code}"
    print("[ok] save rejects an unknown plot id and a non-list figure selection")


def run_encoding_persistence_flow(client):
    """Canvas encoding fields (layer toggles, isolated categories, camera) survive
    save + reload (recent 'Persist canvas layer toggles, camera, isolated category')."""
    sid = new_session(client)
    disp = next(d for d in client.get(f"/api/sessions/{sid}").json()["app_state"]["displays"]
                if d["type"] == "spatial_canvas")
    spec = dict(disp)
    spec["encoding"] = {**disp["encoding"], "show_image": False, "show_points": True,
                        "isolated_categories": ["5", "2"], "colormap": "magma"}
    spec["viewport"] = {"target": [100, 200], "zoom": 3}
    assert client.put(f"/api/sessions/{sid}/displays/{disp['id']}", json=spec).status_code == 200

    out = os.path.join(str(config.DATA_DIR), "encoding_session.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()
    assert wait_job(client, sid, sv["job_id"])["status"] == "completed"
    rl = next(d for d in client.get(f"/api/sessions/{new_session(client, out)}").json()["app_state"]["displays"]
              if d["id"] == disp["id"])
    assert rl["encoding"]["show_image"] is False and rl["encoding"]["isolated_categories"] == ["5", "2"]
    assert rl["encoding"]["colormap"] == "magma" and rl["viewport"]["zoom"] == 3, rl
    print("[ok] canvas encoding (toggles, isolated categories, camera) survives save + reload")


def run_encoding_defaults_parity():
    """The encoding fallbacks the figure renderer applies equal the ones the canvas
    applies. Three readers share this table — `appstate.POINT_ENCODING_DEFAULTS`,
    `manager.auto_displays`, and `POINT_DEFAULTS` in packages/viewer/src/defaults.ts —
    and they had drifted (the renderer used point_size 6 / opacity 1.0 against the
    canvas's 4 / 0.85), so an exported figure of a checkpoint predating those fields did
    not match the canvas. Parse the TS constant rather than restating it here: a fourth
    copy in the assertion would defeat the point."""
    from app.sessions.appstate import POINT_ENCODING_DEFAULTS

    ts_path = os.path.join(_REPO_ROOT, "packages", "viewer", "src", "defaults.ts")
    with open(ts_path) as fh:
        ts = fh.read()
    block = re.search(r"const POINT_DEFAULTS = \{(.*?)\}", ts, re.S)
    assert block, "POINT_DEFAULTS not found in packages/viewer/src/defaults.ts"
    in_ts = {}
    for key, raw in re.findall(r"(\w+):\s*'?([\w.]+)'?\s*,", block.group(1)):
        in_ts[key] = float(raw) if re.fullmatch(r"[\d.]+", raw) else raw
    expected = {k: (float(v) if isinstance(v, (int, float)) else v)
                for k, v in POINT_ENCODING_DEFAULTS.items()}
    assert in_ts == expected, f"canvas defaults {in_ts} != backend {expected}"
    print(f"[ok] encoding defaults agree across backend and canvas ({expected})")


def run_viridis_lut_parity():
    """The viridis table the canvas samples equals the one the figure renderer builds
    from matplotlib. The TS copy had silently drifted to 260 non-matplotlib entries, so
    a continuously colored export disagreed with the canvas it was exported from; the
    only thing asserting the parity was a comment in each file. Parse the TS constant
    rather than restating it, for the same reason run_encoding_defaults_parity does.

    The length is checked against the sampler's own clamp, not a hardcoded 256: the
    drift stayed invisible because `Math.min(255, ...)` makes a too-long table's tail
    unreachable to points while VIRIDIS_CSS_GRADIENT still spans all of it, so only the
    legend changed color. Deriving the bound from the source ties the two together."""
    from app.snapshots import _viridis_lut

    ts_path = os.path.join(_REPO_ROOT, "packages", "viewer", "src", "canvas", "colorUtils.ts")
    with open(ts_path) as fh:
        ts = fh.read()
    block = re.search(r"const VIRIDIS: \[number, number, number\]\[\] = \[(.*?)^\];", ts, re.S | re.M)
    assert block, "VIRIDIS not found in packages/viewer/src/canvas/colorUtils.ts"
    in_ts = [tuple(int(c) for c in entry)
             for entry in re.findall(r"\[(\d+),\s*(\d+),\s*(\d+)\]", block.group(1))]
    clamp = re.search(r"Math\.min\((\d+), Math\.floor\(t \* 255\)\)", ts)
    assert clamp, "buildNumericColormap's index clamp not found in colorUtils.ts"
    reachable = int(clamp.group(1)) + 1
    assert len(in_ts) == reachable, (
        f"VIRIDIS has {len(in_ts)} entries but buildNumericColormap can only reach "
        f"{reachable} of them (clamp Math.min({clamp.group(1)}, ...)); entries past the "
        f"clamp color the legend gradient and nothing else")

    expected = [tuple(int(c) for c in row) for row in _viridis_lut()]
    assert len(in_ts) == len(expected), (
        f"viridis length mismatch: canvas has {len(in_ts)} entries, "
        f"snapshots._viridis_lut has {len(expected)}")
    for i, (got, want) in enumerate(zip(in_ts, expected)):
        assert got == want, (
            f"viridis value mismatch at index {i}: canvas {got} != matplotlib {want} "
            f"(first of {sum(a != b for a, b in zip(in_ts, expected))} differing entries)")
    print(f"[ok] viridis LUT agrees across canvas and figure renderer ({len(expected)} entries)")


def run_color_limits_parity():
    """A numeric coloring spans the same range in an exported figure as on the canvas,
    by default and when the display sets one. The canvas's default range is the 1st to
    99th percentile of the non-zero values (min to max let a few very high cells darken
    every other one); the percentiles are parsed from colorUtils.ts, and the values and
    expected range are those of colorUtils.test.ts, which checks the canvas side."""
    import types
    import anndata as ad
    import numpy as np
    import pandas as pd
    from app import snapshots

    ts_path = os.path.join(_REPO_ROOT, "packages", "viewer", "src", "canvas", "colorUtils.ts")
    with open(ts_path) as fh:
        ts = fh.read()
    m = re.search(r"DEFAULT_COLOR_PERCENTILES: \[number, number\] = \[([\d.]+), ([\d.]+)\]", ts)
    assert m, "DEFAULT_COLOR_PERCENTILES not found in packages/viewer/src/canvas/colorUtils.ts"
    in_ts = (float(m.group(1)), float(m.group(2)))
    assert in_ts == snapshots.DEFAULT_COLOR_PERCENTILES, (
        f"canvas percentiles {in_ts} != figure renderer {snapshots.DEFAULT_COLOR_PERCENTILES}")

    counts = np.array([0] * 5 + list(range(1, 100)) + [1000], dtype=np.float64)
    low, high = snapshots.default_color_limits(counts)
    assert low == 0 and abs(high - 108.01) < 1e-6, (low, high)
    low, high = snapshots.default_color_limits(counts[counts != 0])
    assert abs(low - 1.99) < 1e-6 and abs(high - 108.01) < 1e-6, (low, high)
    assert snapshots.default_color_limits(np.array([0.0, 0.0])) == (0.0, 0.0)
    assert snapshots.default_color_limits(np.array([np.nan])) is None

    adata = ad.AnnData(obs=pd.DataFrame({"score": counts}, index=[str(i) for i in range(len(counts))]))
    session = types.SimpleNamespace(active_table=lambda: adata)
    lut = snapshots._viridis_lut() / 255.0
    at_99 = int(np.flatnonzero(counts == 99)[0])
    enc = {"color_by": "obs:score", "opacity": 1.0}
    rgba = snapshots._cell_rgba(session, enc, len(counts))
    assert np.allclose(rgba[at_99, :3], lut[int(np.floor(99 / high * 255))]), \
        "default range: the figure does not color like the canvas"
    assert np.allclose(rgba[-1, :3], lut[255]) and np.allclose(rgba[0, :3], lut[0])
    rgba = snapshots._cell_rgba(session, {**enc, "color_limits": {"obs:score": [0, 1000]}}, len(counts))
    assert np.allclose(rgba[at_99, :3], lut[int(np.floor(99 / 1000 * 255))]), \
        "the display's color_limits are not honored"
    print(f"[ok] numeric color range agrees across canvas and figure renderer ([0, {high:.2f}] by default)")


def run_isolated_categories_dimming():
    """An exported figure dims every group not isolated, as the canvas does
    (useSpotColors): several groups from `isolated_categories`, the single group a
    store saved before 1.14 carries in `isolated_category`, and none for an empty list.
    A cell with no group is never an isolated one."""
    import types
    import anndata as ad
    import numpy as np
    import pandas as pd
    from app import snapshots

    labels = pd.Categorical(["a", "b", "c", None, "a"], categories=["a", "b", "c"])
    adata = ad.AnnData(obs=pd.DataFrame({"cluster": labels}, index=[str(i) for i in range(5)]))
    session = types.SimpleNamespace(active_table=lambda: adata)
    enc = {"color_by": "obs:cluster", "opacity": 1.0}
    dim = snapshots.DIM_ALPHA / 255.0

    def alphas(extra):
        return list(snapshots._cell_rgba(session, {**enc, **extra}, 5)[:, 3])

    assert alphas({"isolated_categories": ["a", "c"]}) == [1.0, dim, 1.0, dim, 1.0]
    assert alphas({"isolated_category": "b"}) == [dim, 1.0, dim, dim, dim]
    assert alphas({"isolated_categories": []}) == [1.0] * 5
    assert alphas({}) == [1.0] * 5
    print("[ok] figure renderer dims every group but the isolated ones (list and pre-1.14 key)")


def run_log_id_containment_check():
    """A compute/plot record's id names its log file under the store's logs/, and a
    loaded checkpoint's app_state only promises that id is a string. An id that would
    land outside logs/ (relative escape or absolute path) must have its log left out
    instead of written there, and must read back as "no log" instead of opening that
    file: the MCP get_job tool hands its argument to read_log."""
    import gzip
    import uuid
    from app.persistence.store import _write_logs, read_log

    with tempfile.TemporaryDirectory() as tmp:
        store = os.path.join(tmp, "store.zarr")
        minted = str(uuid.uuid4())
        _write_logs(store, {minted: "minted id"})
        assert read_log(store, minted) == "minted id", "an app-minted uuid4 id must round-trip"

        planted = os.path.join(tmp, "planted.log.gz")
        with gzip.open(planted, "wt", encoding="utf-8") as f:
            f.write("outside the store")
        for escape in (os.path.join("..", "..", "planted"), os.path.join(tmp, "planted")):
            assert read_log(store, escape) is None, f"read_log followed {escape!r} out of logs/"

        for escape in (os.path.join("..", "..", "escaped"), os.path.join(tmp, "absolute"), "a/b"):
            _write_logs(store, {escape: "x"})
        written = {os.path.relpath(os.path.join(d, n), tmp) for d, _, names in os.walk(tmp) for n in names}
        assert written == {os.path.join("store.zarr", "logs", f"{minted}.log.gz"), "planted.log.gz"}, written
    print("[ok] log ids that leave logs/ are left out on write and read as no log")


def run_cn_tie_groups_check():
    """Cellular neighborhoods on a Visium-like grid are not split into tie groups. Grid
    spots in a uniform patch share an identical window composition, and a set of more
    than 15 identical vectors picks only each other in the 15-NN composition graph: a
    disconnected component Leiden cannot merge at any resolution. On five PDAC Visium
    samples that gave neighborhoods of exactly 16-17 spots and a count that stopped
    falling with resolution (22 at 0.001). The fixture is a hex grid of single-type
    domains with 5% of spots relabelled, which reproduces that graph."""
    import numpy as np
    from scipy.sparse.csgraph import connected_components
    from sklearn.neighbors import kneighbors_graph
    from app.registry.custom._vendor import cn_compute

    rng = np.random.default_rng(0)
    side, n_domains, n_types = 70, 12, 10
    row, col = np.meshgrid(np.arange(side), np.arange(side), indexing="ij")
    coords = np.column_stack([(col + 0.5 * (row % 2)).ravel(), (row * np.sqrt(3) / 2).ravel()])
    seeds = rng.uniform(0, side, size=(n_domains, 2))
    domain = np.argmin(((coords[:, None, :] - seeds[None]) ** 2).sum(-1), axis=1)
    types = rng.integers(0, n_types, n_domains)[domain]
    relabel = rng.random(types.size) < 0.05
    types[relabel] = rng.integers(0, n_types, relabel.sum())

    comp, _ = cn_compute.neighborhood_composition(
        cn_compute.build_spatial_neighbors(coords, n_neighs=20), types)
    _, tie_group = np.unique(comp, axis=0, return_inverse=True)
    cell_graph = kneighbors_graph(comp, n_neighbors=15, mode="connectivity", include_self=False)
    n_components, _ = connected_components(cell_graph, directed=False)
    assert n_components > 1, "fixture no longer has isolated tie groups to test against"

    n_cn = {}
    for resolution in (0.001, 0.1, 1.0):
        labels = cn_compute.cluster_neighborhoods(comp, resolution=resolution)
        n_cn[resolution] = int(labels.max()) + 1
        lone = [c for c in range(n_cn[resolution]) if np.unique(tie_group[labels == c]).size == 1]
        assert not lone, f"resolution {resolution}: CNs {lone} are each one tie group of identical spots"
    assert n_cn[0.001] < n_components, \
        f"{n_cn[0.001]} CNs at resolution 0.001: still floored by the {n_components} tie-group components"
    assert n_cn[0.001] < n_cn[0.1] < n_cn[1.0], f"CN count does not follow resolution: {n_cn}"
    print(f"[ok] CNs on a tied Visium-like grid follow resolution ({n_cn}) with no lone tie group "
          f"(cell-level 15-NN graph has {n_components} components)")


def run_cn_few_cell_types_check():
    """Two cell types have only `n_neighs` + 1 distinct window compositions (21 at the
    default 20), so 15 neighbors each links nearly all of them and Leiden finds one
    neighborhood even in tissue whose two halves are each of a single type."""
    import numpy as np
    from app.registry.custom._vendor import cn_compute

    rng = np.random.default_rng(0)
    coords = rng.uniform(0, 1000, size=(3000, 2))

    def neighborhoods(types):
        comp, _ = cn_compute.neighborhood_composition(
            cn_compute.build_spatial_neighbors(coords, n_neighs=20), types)
        return cn_compute.cluster_neighborhoods(comp)

    half = (coords[:, 0] > 500).astype(int)
    labels = neighborhoods(half)
    assert labels.max() == 1, f"two halves of one cell type each gave {labels.max() + 1} neighborhood(s)"
    agree = np.mean(labels == half)
    assert max(agree, 1 - agree) > 0.95, "the two neighborhoods are not the two halves"
    # A mixed band between them is a neighborhood of its own.
    share = np.select([coords[:, 0] < 333, coords[:, 0] < 666], [0.05, 0.5], 0.95)
    banded = neighborhoods((rng.random(3000) < share).astype(int))
    assert banded.max() == 2, f"two pure bands and a mixed one gave {banded.max() + 1} neighborhood(s)"
    assert neighborhoods(rng.integers(0, 2, 3000)).max() == 0, "well-mixed tissue was split"
    print("[ok] CNs of two cell types: two halves give 2, a mixed band between gives 3, mixed tissue 1")


def run_cirro_auth_flow(client):
    """Cirro's per-browser credential scoping and upload bundle (DESIGN §15), without
    talking to Cirro: the device-code flow itself needs a real domain and a human, so
    this covers everything around it — the auth state machine, the fact that every
    Cirro call is refused without a valid credential token, the path-traversal guard on
    the selected checkpoints, and the shape of the bundle that gets uploaded."""
    from app import cirro

    # ---- state machine. Unknown/absent token reads as disconnected, never as an error.
    auth = client.get("/api/cirro/auth").json()
    assert auth["state"] == "disconnected", auth
    assert auth["default_domain"], "connect dialog has nothing to prefill"
    assert client.get("/api/cirro/auth", headers={"X-SDS-Cirro-Token": "bogus"}).json()["state"] \
        == "disconnected"
    assert client.post("/api/cirro/auth", json={}).status_code == 400  # no domain

    # ---- every Cirro call needs a credential, and a credential is only ever named by
    # the minted secret — a presence client id must not stand in for one.
    for path in ("/api/cirro/projects", "/api/cirro/projects/p1/folders"):
        assert client.get(path).status_code == 401, path
        assert client.get(path, headers={"X-SDS-Client-Id": "viewer-a"}).status_code == 401, path
    assert client.post("/api/cirro/upload", json={
        "project_id": "p", "dataset_name": "d", "session_paths": ["x"]}).status_code == 401
    print("[ok] cirro: unauthenticated calls refused (401), client id is not a credential")

    # ---- store: mint, look up, expire, drop. Two tokens never collide.
    live_code = time.monotonic() + cirro.IDLE_EXPIRY_S
    cred = cirro.Credential(domain="example.cirro.bio", login_url="https://x/login", auth=None,
                            login_deadline=live_code)
    token = cirro.CREDENTIALS.put(cred)
    other = cirro.CREDENTIALS.put(cirro.Credential(domain="d2", login_url="u2", auth=None,
                                                   login_deadline=live_code))
    assert token != other and len(token) > 20, "credential token must be unguessable"
    assert cirro.CREDENTIALS.get(token) is cred
    assert client.get("/api/cirro/auth", headers={"X-SDS-Cirro-Token": token}).json() \
        == {**cred.public(), "default_domain": config.CIRRO_BASE_URL,
            "viewer_bundled": cirro.viewer_available()}
    # A pending credential is not yet usable for anything but reading its own state.
    assert cred.public()["state"] == "pending" and cred.public()["login_url"]
    assert client.get("/api/cirro/projects",
                      headers={"X-SDS-Cirro-Token": token}).status_code == 401

    # ---- a pending login past its device code's deadline reports itself expired and
    # stops handing out the dead login URL, without waiting for the SDK's poll thread
    # (which sleeps between checks) to reach the same conclusion.
    cred.login_deadline = time.monotonic() - 1
    assert cred.state == "pending", "expiry must be derived, not written over the state"
    expired = client.get("/api/cirro/auth", headers={"X-SDS-Cirro-Token": token}).json()
    assert expired["state"] == "expired", expired
    assert expired["login_url"] is None, "served a login URL Cirro no longer honors"
    assert expired["domain"] == "example.cirro.bio", "refresh needs the domain to reuse"
    assert client.get("/api/cirro/projects",
                      headers={"X-SDS-Cirro-Token": token}).status_code == 401
    cred.login_deadline = live_code

    cred.last_used -= cirro.IDLE_EXPIRY_S + 1
    assert cirro.CREDENTIALS.get(token) is None, "idle credential not expired"
    assert cirro.CREDENTIALS.get(other) is not None, "expiry dropped an active credential"
    cirro.CREDENTIALS.drop(other)
    assert cirro.CREDENTIALS.get(other) is None
    print("[ok] cirro: credential store mints, scopes, expires and drops")

    # ---- login URL is extracted from the SDK's human-readable auth message.
    assert cirro._login_url("To authenticate, visit https://x.cirro.bio/device and enter AB-CD.") \
        == "https://x.cirro.bio/device"

    # ---- the deadline comes off the SDK's flow response, which is the only place the
    # device code's lifetime is exposed. Both halves of that coupling are checked here,
    # since neither needs a real login: the SDK still declares the field, and a stub
    # flow converts to a monotonic instant (a past expiry clamps to now, never a
    # negative window that would read as "already expired by hours").
    from cirro.auth.oauth_models import DeviceTokenResponse
    assert "expiry" in DeviceTokenResponse.__annotations__, \
        "the Cirro SDK renamed the device-code expiry field"

    class _StubAuth:
        def __init__(self, offset_s):
            stamp = datetime.datetime.now().astimezone() + datetime.timedelta(seconds=offset_s)
            self._flow = {"expiry": stamp.isoformat()}

    assert 590 < cirro._login_deadline(_StubAuth(600)) - time.monotonic() <= 600
    assert cirro._login_deadline(_StubAuth(-60)) <= time.monotonic()
    print("[ok] cirro: device-code deadline read from the SDK flow, expiry state derived")

    # ---- a connected credential still can't reach outside DATA_DIR.
    live = cirro.Credential(domain="d", login_url="u", auth=None, login_deadline=live_code,
                            state="connected")
    live_token = cirro.CREDENTIALS.put(live)
    hdr = {"X-SDS-Cirro-Token": live_token}
    for bad in ("/etc/passwd", str(config.DATA_DIR / ".." / "escape.zarr.zip")):
        r = client.post("/api/cirro/upload", headers=hdr, json={
            "project_id": "p", "dataset_name": "d", "session_paths": [bad]})
        assert r.status_code == 400, (bad, r.status_code)
    # ...and the required fields are enforced before any work starts.
    assert client.post("/api/cirro/upload", headers=hdr, json={
        "project_id": "p", "dataset_name": "d", "session_paths": []}).status_code == 400
    assert client.post("/api/cirro/upload", headers=hdr, json={
        "project_id": "", "dataset_name": "", "session_paths": ["x"]}).status_code == 400
    print("[ok] cirro: upload rejects paths outside DATA_DIR and incomplete requests")

    # ---- upload rows are owned by the credential that started them. A row names a
    # Cirro project and dataset, so another browser must not see it. Driven through
    # the real endpoint; the upload itself fails in the background (this credential
    # has no live Cirro session), which is the failure path and settles the row.
    from app.cirro import UPLOADS
    decoy = os.path.join(str(config.DATA_DIR), "cirro_scope_probe.sdata.zarr.zip")
    with open(decoy, "wb") as fh:
        fh.write(b"not-a-real-zip")
    mine = None
    try:
        r = client.post("/api/cirro/upload", headers=hdr, json={
            "project_id": "p", "dataset_name": "My Dataset", "session_paths": [decoy]})
        assert r.status_code == 200, r.text
        mine = r.json()["id"]
        assert [u["dataset_name"] for u in
                client.get("/api/cirro/uploads", headers=hdr).json()["uploads"]] == ["My Dataset"]
        # Another browser's credential — and an anonymous caller — see nothing.
        assert client.get("/api/cirro/uploads").json()["uploads"] == []
        assert client.get("/api/cirro/uploads",
                          headers={"X-SDS-Cirro-Token": "other"}).json()["uploads"] == []
        assert all("token" not in u for u in
                   client.get("/api/cirro/uploads", headers=hdr).json()["uploads"]), \
            "credential token leaked into an upload row"

        # ...and only its owner can dismiss it, once settled.
        deadline = time.time() + 30
        while UPLOADS._uploads[mine]["state"] not in ("completed", "failed"):
            assert time.time() < deadline, "cirro upload row never settled"
            time.sleep(0.1)
        client.delete(f"/api/cirro/uploads/{mine}", headers={"X-SDS-Cirro-Token": "other"})
        assert len(client.get("/api/cirro/uploads", headers=hdr).json()["uploads"]) == 1, \
            "dismissed another user's upload"
        assert client.delete(f"/api/cirro/uploads/{mine}",
                             headers=hdr).json()["uploads"] == []
    finally:
        UPLOADS._uploads.pop(mine, None)
        os.remove(decoy)
    print("[ok] cirro: upload rows are scoped to their owner's credential")

    cirro.CREDENTIALS.drop(live_token)

    # ---- the bundle is a serverless deployment (DESIGN §14.3): checkpoints under
    # sessions/, an index.json naming them, and the built SPA as real dirs of symlinks.
    staging = tempfile.mkdtemp()
    ckpt = os.path.join(staging, "Demo Session-3fa21c9b8e4d.sdata.zarr.zip")
    with open(ckpt, "wb") as fh:
        fh.write(b"not-a-real-zip")
    static = os.path.join(staging, "spa")
    os.makedirs(os.path.join(static, "assets"))
    for rel in ("index.html", "assets/index-abc.js", "assets/index-abc.css"):
        with open(os.path.join(static, rel), "w") as fh:
            fh.write("x")

    saved_static = config.STATIC_DIR
    try:
        config.STATIC_DIR = pathlib.Path(static)
        assert cirro.viewer_available()
        bundle = cirro.build_upload_folder([ckpt])
        try:
            names = {os.path.relpath(os.path.join(dirpath, f), bundle)
                     for dirpath, _, files in os.walk(bundle) for f in files}
            assert names == {
                "index.json", "index.html",
                os.path.join("assets", "index-abc.js"), os.path.join("assets", "index-abc.css"),
                os.path.join("sessions", os.path.basename(ckpt)),
            }, names
            # Real directories of per-file symlinks — a symlinked *directory* would be
            # skipped wholesale by the SDK's upload walker.
            for d in ("sessions", "assets"):
                assert not os.path.islink(os.path.join(bundle, d)), d
            assert os.path.islink(os.path.join(bundle, "sessions", os.path.basename(ckpt)))
            with open(os.path.join(bundle, "index.json")) as fh:
                index = json.load(fh)
            assert index["checkpoints"] == [{
                "path": f"sessions/{os.path.basename(ckpt)}",
                "label": "Demo Session",  # storage hash + extension stripped
            }], index
        finally:
            shutil.rmtree(bundle, ignore_errors=True)

        # With no built SPA the upload still works, minus the viewer — the local-dev case.
        config.STATIC_DIR = None
        assert not cirro.viewer_available()
        bundle = cirro.build_upload_folder([ckpt])
        try:
            assert os.path.exists(os.path.join(bundle, "index.json"))
            assert not os.path.exists(os.path.join(bundle, "index.html"))
        finally:
            shutil.rmtree(bundle, ignore_errors=True)
    finally:
        config.STATIC_DIR = saved_static
        shutil.rmtree(staging, ignore_errors=True)
    print("[ok] cirro: upload bundle is a self-hosting serverless deployment")


def run_session_lock_flow(client):
    """Viewer presence + the per-session edit lock (sessions/presence.py): attaching
    takes an unlocked session's lock, a second viewer is refused every mutation but
    keeps every read, and release → take hands the lock over. The offline/CLI caller
    (no client id, as everywhere else in this file) writes freely while nobody holds
    the lock and is refused while someone does."""
    sid = new_session(client)
    a, b = {"X-SDS-Client-Id": "viewer-a"}, {"X-SDS-Client-Id": "viewer-b"}

    def beat(client_id, name, session_id=sid):
        return client.post("/api/presence", json={
            "client_id": client_id, "name": name, "session_id": session_id}).json()["sessions"]

    def display_put(headers):
        disp = next(d for d in client.get(f"/api/sessions/{sid}").json()["app_state"]["displays"]
                    if d["type"] == "spatial_canvas")
        return client.put(f"/api/sessions/{sid}/displays/{disp['id']}", json=disp, headers=headers)

    assert display_put({}).status_code == 200, "an unwatched session must stay writable"

    view = beat("viewer-a", "gloomy socrates")[sid]
    assert view["lock"] == {"client_id": "viewer-a", "name": "gloomy socrates"}, view
    view = beat("viewer-b", "brave curie")[sid]
    assert view["lock"]["client_id"] == "viewer-a", view
    assert view["viewers"] == ["brave curie", "gloomy socrates"], view

    assert display_put(a).status_code == 200, "the holder must be able to write"
    assert display_put(b).status_code == 423, "a non-holder's write must be refused"
    assert display_put({}).status_code == 423, "an unidentified write must be refused too"
    # Reads stay open to everyone — that is what makes view-only access work.
    assert client.get(f"/api/sessions/{sid}", headers=b).status_code == 200
    assert client.get(f"/api/sessions/{sid}/data/obsm:spatial", headers=b).status_code == 200

    assert client.post(f"/api/sessions/{sid}/lock", headers=b).status_code == 409
    assert client.delete(f"/api/sessions/{sid}/lock", headers=b).status_code == 403
    assert client.delete(f"/api/sessions/{sid}/lock", headers=a).status_code == 200
    assert beat("viewer-b", "brave curie")[sid]["lock"] is None
    assert client.post(f"/api/sessions/{sid}/lock", headers=b).status_code == 200
    assert display_put(b).status_code == 200 and display_put(a).status_code == 423

    # A viewer that stops heartbeating drops out and releases its lock, so a closed
    # tab never strands a session. Swept by the next heartbeat from anyone — here one
    # that is attached to no session, so it doesn't take the freed lock itself.
    timeout = config.PRESENCE_TIMEOUT_S
    config.PRESENCE_TIMEOUT_S = 0.05
    try:
        time.sleep(0.2)
        assert sid not in beat("viewer-a", "gloomy socrates", None), "silent viewers must be swept"
    finally:
        config.PRESENCE_TIMEOUT_S = timeout
    assert display_put({}).status_code == 200, "the lock must be free once its holder times out"

    # Closing a session takes it out of presence, and a client still showing it is
    # treated as attached to nothing rather than re-locking a session that is gone.
    assert beat("viewer-a", "gloomy socrates")[sid]["lock"]["client_id"] == "viewer-a"
    assert client.delete(f"/api/sessions/{sid}", headers=a).status_code == 200
    assert sid not in beat("viewer-a", "gloomy socrates"), "a closed session must leave presence"
    print("[ok] session lock: auto-lock on attach, 423 for others, release → take, timeout release")


def run_inspector_flow(client):
    """Data-inspector endpoints backing the UI pickers/tables (elements, table
    preview, var-names search, obs value counts)."""
    sid = new_session(client)
    inv = client.get(f"/api/sessions/{sid}/elements").json()
    assert inv["tables"] and inv["images"], inv
    # table preview reads obs/var/shapes/points frames; a bogus path 404s
    prev = client.get(f"/api/sessions/{sid}/table", params={"path": "obs", "limit": 5}).json()
    assert prev["rows"] and len(prev["rows"]) <= 5 and prev["columns"], prev
    assert client.get(f"/api/sessions/{sid}/table", params={"path": "no/such/path"}).status_code == 404

    names = client.get(f"/api/sessions/{sid}/var-names", params={"q": "Sox", "limit": 5}).json()["names"]
    assert names and all(n.lower().startswith("sox") for n in names[:1]), names

    vals = client.get(f"/api/sessions/{sid}/obs/leiden/values").json()["values"]
    assert sum(v["count"] for v in vals) == n_obs_of(client, sid), vals
    assert client.get(f"/api/sessions/{sid}/obs/not_a_col/values").status_code == 404
    print(f"[ok] inspector: elements, table preview, var-names ({names[:2]}), obs value counts")


def run_filter_reshape_flow(client):
    """An in-place compute that changes the table's row count (sc.pp.filter_cells)
    must adopt the whole filtered object, not facet-merge shortened columns back
    onto the still-full-length live table. The old merge index-aligned the shorter
    columns, silently NaN-filling the dropped rows and coercing the integer
    instance_key (visium: spot_id) to float -- which then failed sdata.write() with
    "table.obs[instance_key] must not contain null values". Guards that regression:
    the filter completes, obs shrinks, and a save round-trips."""
    import numpy as np
    from app.deps import MANAGER

    sid = new_session(client)  # visium_hne: int64 instance_key spot_id, clean
    before = n_obs_of(client, sid)
    # filter_cells thresholds on per-cell .X sums (not obs['total_counts']); pick a
    # threshold strictly inside that range so some (not all) spots are dropped.
    x = MANAGER.get(sid).active_table().X
    others = {**MANAGER.get(sid).sdata.images, **MANAGER.get(sid).sdata.shapes}
    per_cell = np.asarray(x.sum(axis=1)).ravel()
    min_counts = int(np.quantile(per_cell, 0.25)) + 1
    client.post(f"/api/sessions/{sid}/jobs", json={
        "namespace": "sc.pp", "function": "filter_cells", "params": {"min_counts": min_counts}})
    poll(client, sid, lambda s: hist_status(s, "filter_cells")[0] in ("completed", "failed"))
    st = client.get(f"/api/sessions/{sid}").json()
    assert hist_status(st, "filter_cells")[0] == "completed", "filter_cells did not complete"
    after = n_obs_of(client, sid)
    assert 0 < after < before, f"expected obs to shrink, got {before} -> {after}"

    ik = MANAGER.get(sid).active_table().obs["spot_id"]
    assert ik.isnull().sum() == 0 and ik.dtype.kind in "iu", \
        f"instance_key corrupted after filter: dtype={ik.dtype} nulls={int(ik.isnull().sum())}"
    print(f"[ok] filter_cells reshaped obs {before} -> {after} with instance_key intact")
    sdata = MANAGER.get(sid).sdata
    assert others and all(sdata[name] is element for name, element in others.items()), \
        "a function that takes only the table replaced the elements beside it"

    # a wholesale object swap has no facet diff to drive canvas refetch, so the
    # adopt path must bump the table's field versions explicitly (else the canvas
    # keeps stale, longer point arrays).
    dv = st["app_state"]["data_versions"]
    assert dv.get("obsm:spatial", 0) > 0, f"obsm:spatial version not bumped after adopt: {dv}"
    print(f"[ok] field versions bumped on adopt (obsm:spatial v{dv['obsm:spatial']})")

    out = os.path.join(str(config.DATA_DIR), "filter_reshape_session.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()
    js = wait_job(client, sid, sv["job_id"])
    assert js["status"] == "completed", f"save after filter failed: {job_log(client, sid, js['job_id'])}"
    print(f"[ok] saved filtered session (write validation passed)")
    assert client.delete(f"/api/sessions/{sid}").status_code == 200


def run_isolation_flow(client):
    """A job on one session must not touch another session's app_state (recent
    'Isolate viewers of different sessions'). Plus history-delete + cancel 409s."""
    a, b = new_session(client), new_session(client)
    client.post(f"/api/sessions/{a}/jobs", json={
        "namespace": "gr", "function": "spatial_neighbors",
        "params": {"coord_type": "generic", "n_neighs": 6}})
    poll(client, a, lambda s: hist_status(s, "spatial_neighbors")[0] == "completed")
    stb = client.get(f"/api/sessions/{b}").json()
    # B has only its own read_zarr bootstrap, never A's spatial_neighbors compute.
    assert [c["function"] for c in stb["app_state"]["compute_history"]] == ["read_zarr"], \
        "session B gained A's compute history"
    print("[ok] a compute on session A left session B's app_state untouched")

    # delete the completed compute entry on A; a bogus/again delete is a 409
    hist_a = client.get(f"/api/sessions/{a}").json()["app_state"]["compute_history"]
    entry = next(c["id"] for c in hist_a if c["function"] == "spatial_neighbors")
    assert client.delete(f"/api/sessions/{a}/history/{entry}").status_code == 200
    assert client.delete(f"/api/sessions/{a}/history/{entry}").status_code == 409
    assert client.delete(f"/api/sessions/{a}/jobs/{entry}").status_code == 409  # finished -> not cancellable
    # closing a session makes it 404
    assert client.delete(f"/api/sessions/{b}").status_code == 200
    assert client.get(f"/api/sessions/{b}").status_code == 404
    print("[ok] history delete + cancel/close negatives behave; closed session 404s")


def run_segmentation_flow(client):
    """Cell-boundary display endpoints on xenium.zarr (has shapes/cell_boundaries):
    the viewport-bbox GeoArrow polygons, the over-limit "zoom in" gate (too many
    cells in view -> empty, never a partial subset), and the centroid-alignment
    gate that a transformed polygon centroid matches its cell's transformed
    obsm:spatial. Confirms boundary polygons survive the reader + normalize_rasters
    + a checkpoint round-trip, and that a session with no polygons (visium_hne)
    serves no outlines."""
    import numpy as np
    import geoarrow.pyarrow as ga
    from scipy.spatial import cKDTree

    def poly_names(inv):
        return [s["name"] for s in inv["shapes"] if set(s["geometry"]) & {"Polygon", "MultiPolygon"}]

    sid = new_session(client, XENIUM)
    print(f"[ok] xenium segmentation session {sid[:8]}")

    # boundary shapes survived the reader + normalize_rasters (which touches only rasters)
    inv = client.get(f"/api/sessions/{sid}/elements").json()
    assert "cell_boundaries" in poly_names(inv), inv["shapes"]
    print(f"[ok] polygon shapes present after read + normalize_rasters: {poly_names(inv)}")

    # world coords the polygons must overlay (same space the coords endpoint serves),
    # and their bounds / nearest-neighbor spacing R (the alignment tolerance).
    spatial = fetch_arrow(client, sid, "obsm:spatial")
    wx, wy = np.asarray(spatial.column("d0")), np.asarray(spatial.column("d1"))
    minx, miny, maxx, maxy = float(wx.min()), float(wy.min()), float(wx.max()), float(wy.max())
    xy = np.column_stack([wx, wy])
    sample = xy if len(xy) <= 1000 else xy[np.random.default_rng(0).choice(len(xy), 1000, replace=False)]
    R = float(np.median(cKDTree(xy).query(sample, k=2)[0][:, 1]))
    assert R > 0 and minx < maxx and miny < maxy, (R, minx, maxx, miny, maxy)

    covering = f"{minx},{miny},{maxx},{maxy}"
    far = f"{maxx + 1e6},{maxy + 1e6},{maxx + 2e6},{maxy + 2e6}"
    rc = client.get(f"/api/sessions/{sid}/shapes/cell_boundaries/geoarrow", params={"bbox": covering})
    assert rc.status_code == 200, rc.text
    assert rc.headers["content-type"].startswith("application/vnd.apache.arrow.stream"), rc.headers
    tbl = ipc.open_stream(io.BytesIO(rc.content)).read_all()
    assert tbl.num_rows > 0, "covering bbox returned no polygons"
    rf = client.get(f"/api/sessions/{sid}/shapes/cell_boundaries/geoarrow", params={"bbox": far})
    assert ipc.open_stream(io.BytesIO(rf.content)).read_all().num_rows == 0, "far bbox not empty"
    print(f"[ok] geoarrow: covering bbox -> {tbl.num_rows} polygons, far bbox -> 0")

    # centroid-alignment gate: each transformed polygon centroid ~ its cell's
    # transformed obsm:spatial, gathered by cell_index (the correctness anchor).
    geoms = ga.to_geopandas(tbl.column("geometry"))
    cidx = np.asarray(tbl.column("cell_index"))
    ok = cidx >= 0
    cx, cy = np.asarray(geoms.centroid.x), np.asarray(geoms.centroid.y)
    d = np.hypot(cx[ok] - wx[cidx[ok]], cy[ok] - wy[cidx[ok]])
    assert ok.all() and np.median(d) < R, \
        f"misaligned: {ok.sum()}/{len(cidx)} mapped, median offset {np.median(d):.3f} vs R {R:.3f}"
    print(f"[ok] centroid-alignment: {ok.sum()}/{len(cidx)} mapped, median offset "
          f"{np.median(d):.3f} << R {R:.3f}")

    # over-limit gate: more cells in view than `limit` -> empty (never a partial
    # subset); at-or-under the limit -> the full set. A missing element 404s.
    n = tbl.num_rows
    over = client.get(f"/api/sessions/{sid}/shapes/cell_boundaries/geoarrow",
                      params={"bbox": covering, "limit": n - 1})
    assert ipc.open_stream(io.BytesIO(over.content)).read_all().num_rows == 0, \
        "over-limit bbox must return nothing, not a truncated subset"
    fit = client.get(f"/api/sessions/{sid}/shapes/cell_boundaries/geoarrow",
                     params={"bbox": covering, "limit": n})
    assert ipc.open_stream(io.BytesIO(fit.content)).read_all().num_rows == n
    assert client.get(f"/api/sessions/{sid}/shapes/nope/geoarrow",
                      params={"bbox": covering}).status_code == 404
    print(f"[ok] over-limit gate: limit {n - 1} -> 0, limit {n} -> {n}; missing element 404s")

    # snapshot fidelity: a display in render_mode 'points+shapes' must render the SAME
    # cell-boundary polygons the canvas overlays once zoomed in -- not fall back to the
    # circle markers. Configure a world-space display (no image) so the framing math is
    # directly computable, then snapshot zoomed in past the shapes gate (window sized
    # under POLYGON_LIMIT cells) and zoomed out (below the gate -> points).
    spatial_disp = next(d for d in client.get(f"/api/sessions/{sid}").json()["app_state"]["displays"]
                        if d["type"] == "spatial_canvas")
    enc = {**spatial_disp["encoding"], "render_mode": "points+shapes",
           "shapes_layer": "cell_boundaries", "image_layer": None,
           "show_image": False, "show_points": True}
    spatial_disp = {**spatial_disp, "encoding": enc}
    assert client.put(f"/api/sessions/{sid}/displays/{spatial_disp['id']}",
                      json=spatial_disp).status_code == 200
    spacing = float(np.sqrt(max((maxx - minx) * (maxy - miny), 1.0) / max(1, len(wx))))
    gate_zoom = np.log2(6.0 / spacing)  # snapshots.SHAPES_MIN_CELL_PX / spacing, world space
    center = [float(np.median(wx)), float(np.median(wy))]

    def snap_render(zoom):
        spec = {"label": "seg-shapes", "viewport": {"target": center, "zoom": float(zoom)},
                "width_px": 800, "height_px": 800, "dpi": 100, "formats": ["png"],
                "display_id": spatial_disp["id"]}
        nm = client.post(f"/api/sessions/{sid}/snapshot", json=spec).json()["name"]
        m = next(s for s in client.get("/api/snapshots").json()["snapshots"]
                 if s["name"] == nm)["metadata"]["render"]
        client.delete(f"/api/snapshots/{nm}")
        return m

    zoomed_in = snap_render(gate_zoom + 3.0)   # +3 keeps the window well under POLYGON_LIMIT
    assert zoomed_in["shapes_drawn"] > 0, f"points+shapes drew no polygons zoomed in: {zoomed_in}"
    zoomed_out = snap_render(gate_zoom - 3.0)
    assert zoomed_out["shapes_drawn"] == 0, f"below the gate must fall back to points: {zoomed_out}"
    print(f"[ok] snapshot points+shapes: {zoomed_in['shapes_drawn']} polygons zoomed in, "
          f"points ({zoomed_out['cells_in_view']} cells) zoomed out")

    # checkpoint round-trip: cell_boundaries survives save + reload and still serves
    out = os.path.join(str(config.DATA_DIR), "xenium_segmentation.zarr.zip")
    sv = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()
    assert wait_job(client, sid, sv["job_id"], timeout=300)["status"] == "completed"
    sid2 = new_session(client, out)
    assert "cell_boundaries" in poly_names(client.get(f"/api/sessions/{sid2}/elements").json())
    r2 = client.get(f"/api/sessions/{sid2}/shapes/cell_boundaries/geoarrow", params={"bbox": covering})
    assert ipc.open_stream(io.BytesIO(r2.content)).read_all().num_rows > 0
    print("[ok] cell_boundaries survived save + reload; geoarrow still serves it")

    # The same checkpoint, checked as the serverless viewer reads it: is the boundary
    # parquet spatially queryable over HTTP Range?
    run_shape_index_check(client, sid, out)

    # a session with no polygons (visium_hne): no polygon element; geoarrow 404s
    sid_v = new_session(client)
    assert not poly_names(client.get(f"/api/sessions/{sid_v}/elements").json())
    assert client.get(f"/api/sessions/{sid_v}/shapes/cell_boundaries/geoarrow",
                      params={"bbox": "0,0,1,1"}).status_code == 404
    print("[ok] visium_hne: no polygon shapes; geoarrow 404s")

    print("\nSEGMENTATION E2E CHECKS PASSED")


def run_sharded_raster_range_flow(client, checkpoint_path):
    """A saved checkpoint's image chunks sit many to a file, and the browser asks for each
    by byte range: the route returns those bytes without reading the file into its cache."""
    from app import imaging
    from app.deps import MANAGER

    sid = new_session(client, checkpoint_path)
    name, store_dir = next(iter(MANAGER.get(sid).raster_stores.items()))
    shard = max((p for p in pathlib.Path(store_dir, "images", name).rglob("c/**/*") if p.is_file()),
                key=lambda p: p.stat().st_size)
    data = shard.read_bytes()
    url = f"/api/sessions/{sid}/raster/{name}/{shard.relative_to(store_dir).as_posix()}"
    size = len(data)
    cached = imaging._raster_chunk_bytes
    middle = size // 2
    for spec, start, end in ((f"{middle}-{middle + 999}", middle, middle + 999),
                             ("-100", size - 100, size - 1),
                             (f"{size - 10}-", size - 10, size - 1),
                             (f"{size - 10}-{size + 10}", size - 10, size - 1)):
        r = client.get(url, headers={"Range": f"bytes={spec}"})
        assert r.status_code == 206 and r.content == data[start:end + 1], (spec, r.status_code)
        assert r.headers["content-range"] == f"bytes {start}-{end}/{size}", r.headers
        head = client.head(url, headers={"Range": f"bytes={spec}"})
        assert head.status_code == 206 and not head.content, (spec, head.status_code)
        assert head.headers["content-length"] == str(end - start + 1), head.headers
    for spec in (f"{size}-", "9-3"):
        r = client.get(url, headers={"Range": f"bytes={spec}"})
        assert r.status_code == 416 and r.headers["content-range"] == f"bytes */{size}", spec
    unchanged = client.get(url, headers={"Range": "bytes=0-9", "If-None-Match": r.headers["etag"]})
    assert unchanged.status_code == 304 and not unchanged.content, unchanged.status_code
    assert imaging._raster_chunk_bytes == cached, "a range read pulled the shard into the cache"

    for ignored in ("bytes=abc-", "bytes=-", "lines=1-2"):
        whole = client.get(url, headers={"Range": ignored})
        assert whole.status_code == 200 and whole.content == data, (ignored, whole.status_code)
    assert client.delete(f"/api/sessions/{sid}").status_code == 200
    print(f"[ok] raster route read ranges out of a {size / 1e6:.1f} MB shard without loading it")


def run_save_reuses_rasters_flow(client):
    """A freshly tiled image is stored as a checkpoint stores it, and a save puts those
    files in the new store instead of encoding the pixels again. What it writes here is byte
    for byte what the full write gives, including a transform moved since the import. A
    raster that is not wholly on disk that way (cropped, changed, trimmed, another layout,
    Zarr v2) is still encoded, a read-only source doesn't make a read-only copy, and a
    session closed during a save doesn't take the files with it."""
    import zipfile
    from unittest import mock

    import numpy as np
    import spatialdata as sd
    import zarr
    from spatialdata._io.format import SpatialDataContainerFormatV01
    from spatialdata.transformations import Scale, set_transformation
    from app import imaging
    from app.deps import MANAGER
    from app.persistence import store
    from app.sessions import appstate

    def files(root):
        return {str(p.relative_to(root)): p.read_bytes()
                for p in pathlib.Path(root).rglob("*") if p.is_file()}

    def pixels(el):
        levels = len(imaging.scale_names(el)) if imaging.is_multiscale(el) else 1
        return [imaging.level_array(el, i).data.compute() for i in range(levels)]

    def assert_same_pixels(el, saved):
        want, got = pixels(el), pixels(saved)
        assert len(want) == len(got) and all(map(np.array_equal, want, got))

    sid = new_session(client, XENIUM)
    sess = MANAGER.get(sid)
    sdata = sess.sdata
    image, label = next(iter(sdata.images)), next(iter(sdata.labels))
    cache = pathlib.Path(sess.raster_stores[image], "images", image)
    codecs = json.loads((cache / "s0" / "zarr.json").read_text())["codecs"]
    assert [c["name"] for c in codecs] == ["sharding_indexed"], codecs
    set_transformation(sdata.images[image], Scale([2.0, 3.0], axes=("x", "y")), "moved")
    app_state = appstate.fresh()

    with tempfile.TemporaryDirectory(dir=str(config.DATA_DIR)) as d:
        linked, encoded = os.path.join(d, "linked.zarr"), os.path.join(d, "encoded.zarr")
        with mock.patch.object(store, "_zstd_level", side_effect=AssertionError("re-encoded")):
            archive = store.save_spatialdata(sdata, os.path.join(d, "a.zarr.zip"), app_state)
            store.save_spatialdata(sdata, linked, app_state)
        with mock.patch.object(store, "_checkpoint_levels", return_value=None):
            store.save_spatialdata(sdata, encoded, app_state)
        want = files(encoded)
        assert files(linked) == want
        with zipfile.ZipFile(archive) as zf:
            assert {n: zf.read(n) for n in zf.namelist()} == want
        assert not any(p.is_symlink() for p in pathlib.Path(linked).rglob("*"))
        saved = sd.read_zarr(linked)
        assert "moved" in sd.transformations.get_transformation(saved.images[image], get_all=True)

        # A store opened by a relative path, as the CLI may.
        relative = store.save_spatialdata(sd.read_zarr(os.path.relpath(linked)),
                                          os.path.join(d, "relative.zarr.zip"), app_state)
        with zipfile.ZipFile(relative) as zf:
            assert zf.read(f"images/{image}/s0/zarr.json") == want[f"images/{image}/s0/zarr.json"]

        # Rewriting a chunk of the saved store must not reach the session's own file.
        shard = next(p for p in (cache / "s0" / "c").rglob("*") if p.is_file())
        before = shard.read_bytes()
        zarr.open_array(os.path.join(linked, "images", image, "s0"), mode="r+")[..., :512, :512] = 7
        assert shard.read_bytes() == before, "a saved store shares writes with the session's cache"

        # Folders copied read-only from their source would stop the second and third saves.
        level_dirs = [p for p in cache.rglob("*") if p.is_dir()]
        for p in level_dirs:
            p.chmod(0o555)
        try:
            for _ in range(3):
                store.save_spatialdata(sdata, os.path.join(d, "again.zarr"), app_state)
        finally:
            for p in level_dirs:
                p.chmod(0o755)
        assert not [p.name for p in pathlib.Path(d).iterdir() if p.name.startswith("again.zarr.")]

        level0 = imaging.level_array(sdata.images[image], 0)
        label0 = imaging.level_array(sdata.labels[label], 0)
        v2 = os.path.join(d, "v2.zarr")
        sd.SpatialData(images={image: sdata.images[image]}, labels={label: sdata.labels[label]}).write(
            v2, sdata_formats=[SpatialDataContainerFormatV01()])
        others = {
            "cropped": sd.SpatialData(images={image: level0.isel(y=slice(100, 1500), x=slice(0, 900))}),
            "cropped label": sd.SpatialData(labels={label: label0.isel(y=slice(100, 1500), x=slice(0, 900))}),
            "changed label": sd.SpatialData(labels={label: label0.copy(data=label0.data + 1)}),
            "trimmed": sd.SpatialData(images={image: store.trim_pyramid(sdata.images[image], 1)}),
            "another layout": sd.read_zarr(XENIUM),
            "zarr v2": sd.read_zarr(v2),
        }
        for case, other in others.items():
            path = os.path.join(d, f"{case}.zarr.zip")
            store.save_spatialdata(other, path, app_state)
            back, _, _, extracted, _ = store.load_spatialdata(path)
            for kind in ("images", "labels"):
                for name, el in getattr(other, kind).items():
                    assert_same_pixels(el, getattr(back, kind)[name])
            shutil.rmtree(extracted)

        want = pixels(sdata.images[image])
        path = os.path.join(d, "closed.zarr.zip")
        zipping, real_zip_dir = threading.Event(), store._zip_dir

        def slow_zip_dir(*args):
            zipping.set()
            time.sleep(1)
            return real_zip_dir(*args)

        with mock.patch.object(store, "_zip_dir", slow_zip_dir):
            assert client.post(f"/api/sessions/{sid}/save", json={"path": path}).status_code == 200
            assert zipping.wait(60), "the save never reached the archive"
            assert client.delete(f"/api/sessions/{sid}").status_code == 200
        assert not cache.exists(), "closing the session left its raster cache behind"
        back, _, _, extracted, _ = store.load_spatialdata(path)
        assert all(map(np.array_equal, want, pixels(back.images[image])))
        shutil.rmtree(extracted)
    print(f"[ok] a save reused the {len(want)} levels of a freshly tiled image, byte for byte")


def run_reshard_check():
    """`_reshard_array` leaves the files zarr's own sharding writer would, whether it moves
    encoded chunks into the shards (chunks already the size of the inner ones) or encodes
    them again: with partial edge chunks, chunks and a whole shard that hold only the fill
    value (which are not stored), and a label's two axes as well as an image's three."""
    from unittest import mock

    import numpy as np
    import zarr
    from app.persistence import store

    def files(root):
        return {str(p.relative_to(root)): p.read_bytes()
                for p in pathlib.Path(root).rglob("*") if p.is_file()}

    image = np.random.default_rng(0).integers(0, 50, (2, 4700, 5000), dtype="uint16")
    image[:, 4096:, 4096:] = 0
    image[1, :600, :1100] = 0
    for pixels, dims in ((image, ("c", "y", "x")), (image[0].astype("uint32"), ("y", "x"))):
        inner, shard = store._shard_layout(pixels.shape)
        with tempfile.TemporaryDirectory(dir=str(config.WORK_DIR)) as d:
            codec = zarr.codecs.ZstdCodec(level=0)
            expected = zarr.create_array(os.path.join(d, "expected"), shape=pixels.shape, chunks=inner,
                                         shards=shard, dtype=pixels.dtype, dimension_names=dims,
                                         compressors=codec)
            expected[...] = pixels
            for name, chunks, moved in (("same", inner, True), ("other", (*inner[:-1], 300), False)):
                path = os.path.join(d, name)
                zarr.create_array(path, shape=pixels.shape, chunks=chunks, dtype=pixels.dtype,
                                  dimension_names=dims, compressors=codec)[...] = pixels
                with mock.patch.object(store, "_join_chunks", wraps=store._join_chunks) as join:
                    store._reshard_array(path)
                assert join.called == moved, (name, dims)
                assert files(path) == files(os.path.join(d, "expected")), (name, dims)
                assert np.array_equal(zarr.open_array(path, mode="r")[...], pixels), (name, dims)
    print("[ok] resharding leaves the files zarr's sharding writer would")


def run_reshard_disk_full_check():
    """A chunk that a filling disk takes only part of fails the reshard, and is not deleted;
    the moves still running then finish on the shard, not on whatever file opens next."""
    from unittest import mock

    import numpy as np
    import zarr
    from app.persistence import store

    real_pwrite = os.pwrite
    written_to = []
    all_running = threading.Barrier(4)  # a move that hasn't started is cancelled instead

    def filling_disk(fd, encoded, offset):
        all_running.wait(30)
        if offset == 0:
            return real_pwrite(fd, encoded[:-1], offset)
        time.sleep(0.2)
        written_to.append(os.fstat(fd).st_ino)
        return real_pwrite(fd, encoded, offset)

    with tempfile.TemporaryDirectory(dir=str(config.WORK_DIR)) as d:
        path = os.path.join(d, "s0")
        pixels = np.random.default_rng(0).integers(0, 50, (1024, 1024), dtype="uint16")
        zarr.create_array(path, shape=pixels.shape, chunks=(512, 512), dtype=pixels.dtype,
                          compressors=zarr.codecs.ZstdCodec(level=0))[...] = pixels
        with mock.patch.object(os, "pwrite", filling_disk):
            try:
                store._reshard_array(path)
            except OSError as e:
                assert e.errno == errno.ENOSPC, e
            else:
                raise AssertionError("a partly written chunk passed for a whole one")
        assert os.path.exists(os.path.join(path, "c", "0", "0")), "the chunk was deleted"
        shard = os.stat(os.path.join(path + ".resharded", "c", "0", "0")).st_ino
        assert written_to == [shard] * 3, (written_to, shard)
    print("[ok] a chunk only partly written fails the reshard")


def run_unusable_work_dir_flow(client):
    """A dataset that can't be opened because the server's working folder is full or can't
    be written to says so, and what to do, however it is opened."""
    import errno
    import zipfile
    from unittest import mock
    from app import rasters

    def refusal(path):
        kinds = ({"kind": "load", "path": path},
                 {"kind": "read", "namespace": "io", "function": "read_zarr", "params": {"store": path}})
        said = []
        for source in kinds[not path.endswith(".zip"):]:
            r = client.post("/api/sessions", json={"source": source})
            assert r.status_code == 200, r.text
            sid = r.json()["id"]
            st = poll(client, sid, lambda s: s["summary"]["status"] in ("ready", "errored"))
            client.delete(f"/api/sessions/{sid}")
            assert st["summary"]["status"] == "errored", st["summary"]
            said.append(st["summary"]["error"])
        return said

    full = OSError(errno.ENOSPC, "No space left on device")
    with tempfile.TemporaryDirectory(dir=str(config.DATA_DIR)) as d, tempfile.TemporaryDirectory() as unwritable:
        archive = os.path.join(d, "small.zarr.zip")
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr("small.zarr/zarr.json", "{}")
        with mock.patch.object(zipfile.ZipFile, "extractall", side_effect=full):
            said = refusal(archive)
        with mock.patch.object(rasters.compute_pool, "run", side_effect=full):
            said += refusal(DATA)
        assert all("working folder" in s and "is full. Close sessions" in s for s in said), said
        os.chmod(unwritable, 0o500)
        with mock.patch.object(config, "WORK_DIR", pathlib.Path(unwritable)):
            said = refusal(archive)
        with mock.patch.object(tempfile, "mkdtemp", side_effect=OSError(errno.EROFS, "Read-only file system")):
            said += refusal(archive)
        assert all("can't write to its working folder" in s for s in said), said
        # The dataset's own files are another matter.
        with mock.patch.object(zipfile.ZipFile, "extractall",
                               side_effect=PermissionError(errno.EACCES, "Permission denied", archive)):
            said = refusal(archive)
        assert all("Permission denied" in s for s in said), said
    print("[ok] a full or read-only working folder says what to do")


def run_unsafe_archive_entry_check():
    """A hash-named archive's entries land inside the extraction directory or not at all,
    whatever their names: `../`, absolute, a sibling that shares the directory's prefix,
    or a path through an entry stored as a symlink."""
    import stat
    import zipfile
    from app.persistence import store

    with tempfile.TemporaryDirectory(dir=str(config.WORK_DIR)) as d:
        outside = pathlib.Path(d, "outside")
        outside.mkdir()
        extract_dir = pathlib.Path(d, "x")

        def extract(*entries):
            shutil.rmtree(extract_dir, ignore_errors=True)
            extract_dir.mkdir()
            path = os.path.join(d, "a.zarr.zip")
            with zipfile.ZipFile(path, "w") as zf:
                for entry, body in entries:
                    zf.writestr(entry, body)
            return store._extract_zip_verifying(path, str(extract_dir), "0" * store.HASH_LEN)

        for name in ("../outside/evil", "a/../../outside/evil", f"{outside}/evil", "../x-evil/f",
                     "..", "../outside/"):
            try:
                extract((name, b"evil"))
            except ValueError as e:
                assert "escapes extract dir" in str(e), e
            else:
                raise AssertionError(f"extracted an archive entry named {name!r}")
        link = zipfile.ZipInfo("link")
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        extract((link, str(outside)))
        assert (extract_dir / "link").is_file() and not (extract_dir / "link").is_symlink()
        try:
            extract((link, str(outside)), ("link/evil", b"evil"))
        except OSError:
            pass
        else:
            raise AssertionError("wrote an entry through a symlink entry")
        assert not list(outside.iterdir()) and not pathlib.Path(d, "x-evil").exists()

        extract(("a/b/../c", b"kept"), ("..a/d..", b"kept"))
        assert (extract_dir / "a" / "c").read_bytes() == b"kept"
        assert (extract_dir / "..a" / "d..").read_bytes() == b"kept"
    print("[ok] archive entries that would leave the extraction directory are refused")


def run_cell_index_rule_check():
    """`geometry.cell_index` against its rule written out as dict lookups (which
    `plainSpatialData.ts:cellIndexOf` also follows), on the label types and repeats a
    vectorized lookup is most likely to get wrong."""
    import types
    import numpy as np
    import pandas as pd
    from app.transport import geometry

    def by_lookup(obs, instance_key, labels):
        names = {label: i for i, label in enumerate(obs.index)}
        instances = {}
        if instance_key in obs.columns:
            for i, v in enumerate(obs[instance_key].to_numpy()):
                instances.setdefault(v, i)
        return [names.get(label, instances.get(label, -1)) for label in labels]

    big = 2**53
    cases = {
        "names": (["a", "b", "c"], [7, 8, 9], ["c", "a", "zz"]),
        "instance ids": (["a", "b", "c"], [7, 8, 9], [9, 7, 1]),
        "repeated names": (["a", "b", "a"], [7, 8, 9], ["a", "b", "a"]),
        "repeated instance ids": (["a", "b", "c"], [7, 7, 9], [7, 9, 7]),
        "name before instance id": (["x", "y"], ["y", "x"], ["x", "y"]),
        "integer names": ([3, 1, 2], [1, 2, 3], [1, 2, 3, 4]),
        "digits are not integers": (["1", "2"], [2, 1], [1, "1", 2, "2"]),
        "string instance ids": (["1", "2"], ["u", "v"], ["v", "1", "u"]),
        "float labels": (["a", "b"], [1, 2], [2.0, 1.5, 1.0]),
        "float instance ids with a gap": (["a", "b", "c"], [1.0, np.nan, 3.0], [3, 1, 2]),
        "ids past float precision": (["a", "b"], np.array([big, big + 1], "uint64"),
                                     np.array([big + 1, big, big + 2], "int64")),
        "narrow integer ids": (["a", "b"], np.array([5, 6], "uint32"), [6, 5]),
        "booleans": (["a", "b"], [0, 1], [True, False]),
        "categorical instance ids": (["a", "b"], pd.Categorical(["u", "v"]), ["v", "u"]),
        "no labels": (["a"], [1], []),
        "no cells": ([], [], ["a", 1]),
    }
    for case, (names, instances, labels) in cases.items():
        obs = pd.DataFrame({"instance": instances}, index=pd.Index(names))
        for key in ("instance", "absent", None):
            table = types.SimpleNamespace(
                obs=obs, uns={"spatialdata_attrs": {"instance_key": key}})
            got = geometry.cell_index(table, labels)
            assert got.dtype == "int32" and got.tolist() == by_lookup(obs, key, labels), \
                (case, key, got.tolist(), by_lookup(obs, key, labels))
    table = types.SimpleNamespace(
        obs=pd.DataFrame({"instance": [1.0, np.nan]}, index=["a", "b"]),
        uns={"spatialdata_attrs": {"instance_key": "instance"}})
    assert geometry.cell_index(table, [np.nan, 1.0]).tolist() == [-1, 0], \
        "a shape with no label was given a cell with no instance id"
    print(f"[ok] cell_index follows the lookup rule on {len(cases)} kinds of label")


def run_raster_flow(client):
    """Client-side (Viv) compositing path: the image /info manifest advertises the
    raw-raster route and the browser reads the session's on-disk normalized zarr
    directly. Verifies the new /info fields, that the raster route serves a group
    zarr.json and a real chunk file (200 + Range 206), and that key traversal /
    missing keys 404. Uses xenium.zarr, whose rasters normalize_rasters rebuilds
    into a served store (visium checkpoints can be canonical and serve no store)."""
    import os as _os
    from app.deps import MANAGER

    # This flow validates the client-compositing serving path, so enable it explicitly
    # rather than depend on the default (which ships off; see config.CLIENT_IMAGE_COMPOSITING).
    _prev_flag = config.CLIENT_IMAGE_COMPOSITING
    config.CLIENT_IMAGE_COMPOSITING = True

    sid = new_session(client, XENIUM)
    inv = client.get(f"/api/sessions/{sid}/elements").json()
    image_names = [im["name"] for im in inv["images"]]
    assert image_names, inv

    # every image /info carries the client-compositing manifest fields, well-typed
    compositable = None
    for name in image_names:
        info = client.get(f"/api/sessions/{sid}/image/{name}/info").json()
        assert info["raster_base_url"] == f"/api/sessions/{sid}/raster/{name}", info
        assert info["zarr_group_path"] == f"images/{name}", info
        assert isinstance(info["client_compositing"], bool) and isinstance(info["is_rgb"], bool), info
        assert len(info["contrast_limits"]) == info["channels"], info
        assert all(lo == 0.0 and hi > 0 for lo, hi in info["contrast_limits"]), info["contrast_limits"]
        if info["client_compositing"]:
            compositable = (name, info)
    assert compositable, f"no xenium image advertised client compositing: {image_names}"
    name, info = compositable
    base = info["raster_base_url"]
    print(f"[ok] /info client-compositing manifest for {len(image_names)} image(s); "
          f"{name} compositable (channels={info['channels']}, rgb={info['is_rgb']})")

    # the group zarr.json is served (zarrita opens the multiscale group here)
    grp = client.get(f"{base}/{info['zarr_group_path']}/zarr.json")
    assert grp.status_code == 200 and grp.json()["node_type"] == "group", grp.status_code
    rng = client.get(f"{base}/{info['zarr_group_path']}/zarr.json", headers={"Range": "bytes=0-9"})
    assert rng.status_code == 206 and len(rng.content) == 10 and \
        "content-range" in {k.lower() for k in rng.headers}, (rng.status_code, len(rng.content))
    assert client.head(f"{base}/zarr.json").status_code == 200

    # a real chunk file off disk (dataset-agnostic: found by walking the served store),
    # range-read the way zarrita fetches a chunk
    store_dir = MANAGER.get(sid).raster_stores[name]
    chunk_rel = next((_os.path.relpath(_os.path.join(r, f), store_dir)
                      for r, _, fs in _os.walk(store_dir) for f in fs if not f.endswith(".json")), None)
    assert chunk_rel, f"no chunk file under {store_dir}"
    ck = client.get(f"{base}/{chunk_rel}")
    assert ck.status_code == 200 and ck.content, (chunk_rel, ck.status_code)
    ckr = client.get(f"{base}/{chunk_rel}", headers={"Range": "bytes=0-99"})
    assert ckr.status_code == 206 and len(ckr.content) == 100, (ckr.status_code, len(ckr.content))
    print(f"[ok] raster route served group zarr.json + chunk {chunk_rel} (200 + Range 206)")

    # missing chunk (zarr fill), unknown element, and `..` traversal all 404
    assert client.get(f"{base}/{info['zarr_group_path']}/scale0/image/c/9/9/9").status_code == 404
    assert client.get(f"/api/sessions/{sid}/raster/not_an_element/zarr.json").status_code == 404
    # %2e%2e reaches the handler as `..` (httpx would otherwise collapse literal dots
    # client-side), exercising the server-side traversal guard in _raster_file.
    assert client.get(f"{base}/%2e%2e/%2e%2e/zarr.json").status_code == 404, "path traversal not rejected"
    print("[ok] raster route 404s missing chunk + unknown element; rejects traversal")

    config.CLIENT_IMAGE_COMPOSITING = _prev_flag

    assert client.delete(f"/api/sessions/{sid}").status_code == 200
    print("\nRASTER (client-compositing) E2E CHECKS PASSED")


def run_raster_survives_reshape_flow(client):
    """A reshaping compute (filter_cells) adopts a new object that carries the already
    tile-normalized image refs forward, so normalize_rasters finds them canonical and
    rebuilds nothing. The per-session raster store built at load must then be KEPT: the
    old code rmtree'd it whenever the re-normalize returned no new store, leaving every
    image a dangling zarr ref that reads back all-zero -- a black canvas, with contrast
    collapsing to [0,1] and no error raised. Guards that the image carries real signal
    both BEFORE AND after the filter (via the server thumbnail, which composites the
    same store the canvas reads), and the store stays mapped."""
    import numpy as np
    from PIL import Image
    from app.deps import MANAGER

    sid = new_session(client, XENIUM)
    sess = MANAGER.get(sid)
    assert sess.raster_stores, "xenium load rebuilt no raster store; flow needs a rebuilt image"
    name = next(iter(sess.raster_stores))

    def image_max():
        r = client.get(f"/api/sessions/{sid}/image/{name}/thumbnail?max_px=512")
        assert r.status_code == 200 and r.content, (r.status_code, len(r.content))
        return int(np.asarray(Image.open(io.BytesIO(r.content))).max())

    before = image_max()
    assert before > 0, f"image is black before any reshape (max={before}); fixture issue"

    per_cell = np.asarray(sess.active_table().X.sum(axis=1)).ravel()
    min_counts = int(np.quantile(per_cell, 0.25)) + 1
    client.post(f"/api/sessions/{sid}/jobs", json={
        "namespace": "sc.pp", "function": "filter_cells", "params": {"min_counts": min_counts}})
    poll(client, sid, lambda s: hist_status(s, "filter_cells")[0] in ("completed", "failed"))
    assert hist_status(client.get(f"/api/sessions/{sid}").json(), "filter_cells")[0] == "completed", \
        "filter_cells did not complete"

    after = image_max()
    assert after > 0, (f"image went black after filter_cells (max={after}): the "
                       "per-session raster store was deleted while still referenced")
    assert name in MANAGER.get(sid).raster_stores, "raster store dropped from map after reshape"
    print(f"[ok] image survived reshape (max {before} -> {after}); raster store kept")
    assert client.delete(f"/api/sessions/{sid}").status_code == 200


def run_raster_locality_flow(client):
    """A canonical (already tile-chunked) image whose backing store is a bare `.zarr`
    directory read straight from DATA_DIR -- not one of our own WORK_DIR-extracted
    checkpoints -- must still be copied into WORK_DIR at load rather than served
    straight from that original path: on a slow/object-store-backed mount, serving it
    live would mean every tile request reads from that mount for the life of the
    session (see rasters.py::normalize_rasters's locality gate). visium_hne.zarr is
    exactly this case (small already-pyramided chunks, loaded as a bare directory
    under DATA_DIR). Guards that (1) the served store resolves under WORK_DIR after
    load, and (2) a reshaping compute afterward doesn't re-copy it -- the known_stores
    gate must recognize the element as already local from the first call, not re-run
    the locality check and rebuild it again every time."""
    import numpy as np
    from pathlib import Path
    from app.deps import MANAGER

    sid = new_session(client, DATA)  # visium_hne: bare .zarr dir directly under DATA_DIR
    sess = MANAGER.get(sid)
    assert sess.raster_stores, "visium_hne load produced no raster store"
    name, store = next(iter(sess.raster_stores.items()))
    assert Path(store).resolve().is_relative_to(config.WORK_DIR.resolve()), (
        f"canonical image {name!r} served from outside WORK_DIR: {store} "
        "(locality gate did not rebuild a canonical-but-remote raster)")
    print(f"[ok] canonical image {name!r} loaded from DATA_DIR still served from WORK_DIR: {store}")

    per_cell = np.asarray(sess.active_table().X.sum(axis=1)).ravel()
    min_counts = int(np.quantile(per_cell, 0.25)) + 1
    client.post(f"/api/sessions/{sid}/jobs", json={
        "namespace": "sc.pp", "function": "filter_cells", "params": {"min_counts": min_counts}})
    poll(client, sid, lambda s: hist_status(s, "filter_cells")[0] in ("completed", "failed"))
    assert hist_status(client.get(f"/api/sessions/{sid}").json(), "filter_cells")[0] == "completed", \
        "filter_cells did not complete"
    assert MANAGER.get(sid).raster_stores.get(name) == store, (
        "raster store path changed after reshape -- element was needlessly re-copied")
    print("[ok] raster store path unchanged after reshape (no needless re-copy)")
    assert client.delete(f"/api/sessions/{sid}").status_code == 200


def run_filter_rank_genes_save_flow(client):
    """sc.tl.filter_rank_genes_groups marks dropped genes with np.nan (a float) in the
    object `names` record array of uns['rank_genes_groups_filtered']. anndata's zarr
    writer calls .encode() on that float (and hits a zero-length string dtype when a
    whole group is filtered), so no such session could be saved. Both writers —
    save_spatialdata and the incremental update_checkpoint — coerce those fields to
    fixed-length unicode for the write only. Guards that a rank-and-filter session saves
    on each route, and that the live object keeps its NaNs afterward."""
    from app.deps import MANAGER
    from app.persistence import store

    def nan_count(client, sid):
        names = MANAGER.get(sid).active_table().uns["rank_genes_groups_filtered"]["names"]
        return sum(1 for row in names for x in tuple(row) if not isinstance(x, str))

    def rank_and_filter(sid):
        # By job id: a session reloaded from this flow's own file already holds
        # completed records of both functions.
        for fn, params in (("rank_genes_groups", {"groupby": "leiden"}),
                           ("filter_rank_genes_groups", {})):
            job = client.post(f"/api/sessions/{sid}/jobs",
                              json={"namespace": "sc.tl", "function": fn, "params": params}).json()
            assert wait_job(client, sid, job["job_id"])["status"] == "completed", \
                f"{fn} did not complete"

    def save(sid, path):
        sv = client.post(f"/api/sessions/{sid}/save", json={"path": path}).json()
        js = wait_job(client, sid, sv["job_id"])
        assert js["status"] == "completed", \
            f"save after filter_rank_genes_groups failed: {job_log(client, sid, js['job_id'])}"

    sid = new_session(client, DATA)  # visium_hne carries obs['leiden']
    rank_and_filter(sid)
    before = nan_count(client, sid)
    out = os.path.join(str(config.DATA_DIR), "rank_filter_session.zarr.zip")
    save(sid, out)
    assert nan_count(client, sid) == before, "save mutated the live uns names array"
    print(f"[ok] rank+filter session saved; live uns NaN markers preserved ({before})")
    assert client.delete(f"/api/sessions/{sid}").status_code == 200

    # The reloaded file holds '' where the NaNs were, so filter again on it: the save
    # below then rewrites the table in place with NaNs in uns.
    sid = new_session(client, out)
    sess = MANAGER.get(sid)
    rank_and_filter(sid)
    before = nan_count(client, sid)
    assert before, "filter_rank_genes_groups marked no genes on the reloaded session"
    assert store.can_update_incrementally(sess.sdata, sess.extract_dir) and not sess.force_full, \
        "the reloaded rank+filter session should save incrementally"
    out = os.path.join(str(config.DATA_DIR), "rank_filter_incremental.zarr.zip")
    save(sid, out)
    assert not sess.force_full, "the save took the full route, not the incremental one"
    assert nan_count(client, sid) == before, "the incremental save mutated the live uns names array"
    reloaded = new_session(client, out)
    assert "rank_genes_groups_filtered" in MANAGER.get(reloaded).active_table().uns
    print(f"[ok] rank+filter session saved incrementally; live uns NaN markers preserved ({before})")
    for s in (sid, reloaded):
        assert client.delete(f"/api/sessions/{s}").status_code == 200


# ---- MCP assistant surface (app/mcp/) ---------------------------------------
_MCP_HEADERS = {"Accept": "application/json, text/event-stream"}
_mcp_rpc_id = 0


def mcp_call(client, name, arguments=None):
    """One tools/call over the real stateless-JSON transport (POST /api/mcp).
    Returns (structured, content): the tool's structured dict (parsed from the text
    block when the SDK didn't attach structuredContent) and the raw content list.
    A tool error raises RuntimeError with the error text."""
    global _mcp_rpc_id
    _mcp_rpc_id += 1
    r = client.post("/api/mcp", headers=_MCP_HEADERS, json={
        "jsonrpc": "2.0", "id": _mcp_rpc_id, "method": "tools/call",
        "params": {"name": name, "arguments": arguments or {}}})
    assert r.status_code == 200, f"{name}: {r.status_code} {r.text[:300]}"
    result = r.json()["result"]
    content = result.get("content", [])
    if result.get("isError"):
        raise RuntimeError(content[0]["text"] if content else "tool error")
    structured = result.get("structuredContent")
    if structured is None:
        texts = [c["text"] for c in content if c.get("type") == "text"]
        if texts:
            try:
                structured = json.loads(texts[-1])
            except ValueError:
                structured = None
    return structured, content


def mcp_png(content):
    """Decode the image block of a view_display/view_plot response with PIL."""
    import base64
    from PIL import Image as PILImage
    img_block = next(c for c in content if c.get("type") == "image")
    assert img_block["mimeType"] == "image/png"
    return PILImage.open(io.BytesIO(base64.b64decode(img_block["data"])))


def _strict_inside(xy, x0, x1, y0, y1):
    return int(((xy[:, 0] > x0) & (xy[:, 0] < x1) & (xy[:, 1] > y0) & (xy[:, 1] < y1)).sum())


def _untied_bounds(vals, lo_q, hi_q):
    """A (lo, hi) pair at ~the given percentiles that cannot coincide with any data
    value: midpoints between adjacent unique values. Visium spots sit on a grid, so a
    raw percentile CAN land exactly on a coordinate and make point-in-polygon edge
    behavior ambiguous."""
    import numpy as np
    uniq = np.unique(vals)
    lo_i = max(1, int(len(uniq) * lo_q))
    hi_i = min(len(uniq) - 1, int(len(uniq) * hi_q))
    return (float((uniq[lo_i - 1] + uniq[lo_i]) / 2), float((uniq[hi_i - 1] + uniq[hi_i]) / 2))


# Xenium cell radius (microns): how far a cell's segmentation footprint can reach past
# its centroid, and so how much wider than the drawn ring a polygon_query crop may run.
CELL_RADIUS_UM = 10.0


def _subset_child(client, sid, payload, timeout=180):
    """POST a lasso subset and return the child Session once it lands. A completed subset
    closes the parent, taking `/jobs/{job_id}` with it, so the child (published as
    `session.created`) is the completion signal rather than the job status."""
    from app.deps import MANAGER
    r = client.post(f"/api/sessions/{sid}/subset", json=payload)
    assert r.status_code == 200, r.text
    job_id = r.json()["job_id"]
    t0 = time.time()
    while time.time() - t0 < timeout:
        for sess in list(MANAGER.sessions.values()):
            if sess.parent_id == sid:
                return sess
        parent = MANAGER.get(sid)
        if parent is None:
            raise RuntimeError("subset closed the parent without producing a child")
        js = client.get(f"/api/sessions/{sid}/jobs/{job_id}").json()
        if js.get("status") in ("failed", "cancelled"):
            raise RuntimeError(f"subset {js['status']}: {parent.get_log(job_id)[0]}")
        time.sleep(0.5)
    raise TimeoutError("subset produced no child session")


def _write_visium_outs(path, dataset_id, origin, spacing, grid, fullres):
    """A minimal Space Ranger `outs` tree: a spot grid at `origin + k*spacing`
    full-resolution pixels, a counts .h5, and hires/lowres tissue images. Read back with
    the real `spatialdata_io.visium` reader it yields the multi-coordinate-system store
    every Visium dataset has — `<dataset_id>` plus `<dataset_id>_downscaled_hires` /
    `_downscaled_lowres`, and no 'global' — which none of the test-data stores carry."""
    import h5py
    import numpy as np
    from PIL import Image
    from scipy.sparse import csc_matrix

    hires_scalef, lowres_scalef = 0.2, 0.05
    os.makedirs(os.path.join(path, "spatial"), exist_ok=True)
    rows, cols = np.meshgrid(np.arange(grid), np.arange(grid), indexing="ij")
    rows, cols = rows.ravel(), cols.ravel()
    py, px = origin + rows * spacing, origin + cols * spacing
    barcodes = [f"BC{i:05d}-1" for i in range(px.size)]
    genes = [f"GENE{i:03d}" for i in range(24)]

    counts = csc_matrix(np.random.default_rng(0).poisson(2.0, (px.size, len(genes))).T.astype(np.int32))
    with h5py.File(os.path.join(path, f"{dataset_id}_filtered_feature_bc_matrix.h5"), "w") as f:
        f.attrs["library_ids"] = np.array([dataset_id.encode()])
        g = f.create_group("matrix")
        g.create_dataset("data", data=counts.data)
        g.create_dataset("indices", data=counts.indices.astype(np.int64))
        g.create_dataset("indptr", data=counts.indptr.astype(np.int64))
        g.create_dataset("shape", data=np.array(counts.shape, dtype=np.int32))
        g.create_dataset("barcodes", data=np.array([b.encode() for b in barcodes]))
        fg = g.create_group("features")
        for key, vals in (("id", genes), ("name", genes),
                          ("feature_type", ["Gene Expression"] * len(genes)),
                          ("genome", ["test"] * len(genes))):
            fg.create_dataset(key, data=np.array([v.encode() for v in vals]))

    with open(os.path.join(path, "spatial", "tissue_positions.csv"), "w") as f:
        f.write("barcode,in_tissue,array_row,array_col,pxl_row_in_fullres,pxl_col_in_fullres\n")
        for i, b in enumerate(barcodes):
            f.write(f"{b},1,{rows[i]},{cols[i]},{py[i]},{px[i]}\n")

    with open(os.path.join(path, "spatial", "scalefactors_json.json"), "w") as f:
        json.dump({"spot_diameter_fullres": float(spacing) / 2, "fiducial_diameter_fullres": 90.0,
                   "tissue_hires_scalef": hires_scalef, "tissue_lowres_scalef": lowres_scalef}, f)

    for name, scalef in (("tissue_hires_image.png", hires_scalef), ("tissue_lowres_image.png", lowres_scalef)):
        side = int(fullres * scalef)
        pixels = np.random.default_rng(1).integers(0, 255, (side, side, 3), dtype=np.uint8)
        Image.fromarray(pixels).save(os.path.join(path, "spatial", name))


def _write_cosmx_outs(path, dataset_id, fov_origins, fov_px, per_fov, empty_fovs=()):
    """A minimal CosMx export: one composite image + one label image per FOV, and a
    metadata file carrying each cell twice — `CenterX/Y_local_px` inside its own FOV and
    `CenterX/Y_global_px` on the stitched slide. Read back with the real
    `spatialdata_io.cosmx` reader it yields the multi-*region* store no test-data fixture
    has: one labels element per FOV, each with its own transform, and a table whose
    `obsm['spatial']` is FOV-local. Every cell of an FOV in `empty_fovs` has zero
    counts, like a failed FOV in a real export.

    Each label image holds a 12 px square per cell, stored upside down: the reader flips
    every CellLabels image vertically (`da.flip(axis=0)`) so that its rows run the way
    the local pixel coordinates do, and only a mask stored the other way round lands on
    its cell. Each also holds one mask, value `per_fov + 1`, with no row in the
    metadata or counts, like a segmented object the export did not keep as a cell."""
    import numpy as np
    import pandas as pd
    from PIL import Image

    os.makedirs(os.path.join(path, "CellComposite"), exist_ok=True)
    os.makedirs(os.path.join(path, "CellLabels"), exist_ok=True)
    genes = [f"GENE{i}" for i in range(6)]
    side = int(per_fov ** 0.5)
    step = np.linspace(0.15 * fov_px, 0.85 * fov_px, side)
    lx, ly = (a.ravel() for a in np.meshgrid(step, step))

    meta, counts = [], []
    for fov, (ox, oy) in fov_origins.items():
        for i in range(per_fov):
            meta.append({"fov": fov, "cell_ID": i + 1,
                         "CenterX_local_px": float(lx[i]), "CenterY_local_px": float(ly[i]),
                         "CenterX_global_px": float(lx[i] + ox),
                         "CenterY_global_px": float(ly[i] + oy)})
            counts.append({"fov": fov, "cell_ID": i + 1,
                           **{g: 0 if fov in empty_fovs else (i + fov + j) % 7
                              for j, g in enumerate(genes)}})
    pd.DataFrame(meta).to_csv(os.path.join(path, f"{dataset_id}_metadata_file.csv"), index=False)
    pd.DataFrame(counts).to_csv(os.path.join(path, f"{dataset_id}_exprMat_file.csv"), index=False)
    pd.DataFrame([{"fov": f, "x_global_px": ox, "y_global_px": oy}
                  for f, (ox, oy) in fov_origins.items()]).to_csv(
        os.path.join(path, f"{dataset_id}_fov_positions_file.csv"), index=False)

    for fov in fov_origins:
        Image.fromarray(np.full((fov_px, fov_px, 3), 40 * fov, np.uint8)).save(
            os.path.join(path, "CellComposite", f"{dataset_id}_F{fov:03d}.png"))
        lab = np.zeros((fov_px, fov_px), np.uint16)
        for i in range(per_fov):
            x, y = int(lx[i]), int(ly[i])
            lab[max(0, y - 6):y + 6, max(0, x - 6):x + 6] = i + 1
        lab[2:8, 2:8] = per_fov + 1
        Image.fromarray(np.flipud(lab)).save(
            os.path.join(path, "CellLabels", f"{dataset_id}_F{fov:03d}.tif"))


# How much larger the stitched slide is than the space the synthetic CosMx boundaries
# are stored in. Any value but 1 works; it just has to make an element placed by its own
# transform land somewhere an element placed by the table's (identity) region affine does
# not.
_COSMX_BOUNDARY_SCALE = 2.0


def _add_cosmx_boundaries(sdata):
    """Give the synthetic CosMx store a `cell_boundaries` element: one square per cell,
    stored at 1/`_COSMX_BOUNDARY_SCALE` of the stitched coordinates and carrying the
    matching scale transform onto the slide.

    No fixture under test-data/ pairs boundary polygons with a multi-region table, and
    that is the one shape of store where the two placement rules visibly disagree. Such a
    table has no region affine at all (`transform.get_affine6` is identity), so a reader
    that places boundaries with it leaves them at half their true coordinates, piled onto
    the first FOV; only the element's own transform puts them on their cells."""
    import geopandas as gpd
    import numpy as np
    import shapely
    from spatialdata.models import ShapesModel
    from spatialdata.transformations import Scale

    table = next(iter(sdata.tables.values()))
    xy = np.asarray(table.obsm["global"])[:, :2] / _COSMX_BOUNDARY_SCALE
    sdata.shapes["cell_boundaries"] = ShapesModel.parse(
        gpd.GeoDataFrame(geometry=[shapely.box(x - 4, y - 4, x + 4, y + 4) for x, y in xy],
                         index=list(table.obs.index)),
        transformations={"global": Scale([_COSMX_BOUNDARY_SCALE] * 2, axes=("x", "y"))})


def run_multiregion_spatial_compute(client, sid, fov_origins):
    """Spatial computations on a multi-region table see the cells where the canvas draws
    them, not stacked on one origin.

    The fixture's FOVs share one local layout, so in `obsm['spatial']` every position
    holds one cell from each FOV. Half the FOVs are one cell type and half another: built
    over the region-local key, every neighborhood window is a 50/50 mix (a real CosMx
    section's ~30 FOVs collapsed into one or two neighborhoods this way), while over the
    stitched key each FOV's windows hold only its own type. squidpy's spatial graph,
    whose `spatial_key` defaults to 'spatial', must likewise keep each FOV's cells apart."""
    import numpy as np
    import pandas as pd

    from app.deps import MANAGER
    from app.registry.custom._vendor.cn_compute import cellular_neighborhoods_adata

    table = MANAGER.get(sid).active_table()
    rows = np.asarray(table.obs["fov_labels"].astype(str))
    type_a = {f"{fov}_labels" for fov in list(fov_origins)[::3]}
    table.obs["cell_type"] = pd.Categorical(np.where(np.isin(rows, list(type_a)), "A", "B"))

    local = table.copy()
    cellular_neighborhoods_adata(local, "cell_type", spatial_key="spatial", key_added="cn")
    assert (local.obsm["cn_composition"].max(axis=1) < 1).all(), \
        "fixture no longer stacks FOVs in obsm['spatial']; the check below proves nothing"

    def run_job(namespace, function, params):
        client.post(f"/api/sessions/{sid}/jobs",
                    json={"namespace": namespace, "function": function, "params": params})
        st = poll(client, sid, lambda s: hist_status(s, function)[0] in ("completed", "failed"))
        assert hist_status(st, function)[0] == "completed", f"{namespace}.{function} failed"

    run_job("custom", "cellular_neighborhoods", {"cell_type_key": "cell_type"})
    table = MANAGER.get(sid).active_table()
    composition = np.asarray(table.obsm["cellular_neighborhood_composition"])
    assert (composition.max(axis=1) == 1).all(), \
        "neighborhood windows mix cell types from different FOVs — built on region-local coordinates"
    labels = table.obs["cellular_neighborhood"].astype(str)
    assert (labels.groupby(rows).nunique() == 1).all(), "an FOV of one cell type split across neighborhoods"
    print(f"[ok] cellular neighborhoods on a {len(fov_origins)}-FOV table use the stitched "
          f"coordinates (every window stays within its own FOV)")

    run_job("gr", "spatial_neighbors", {})
    graph = table.obsp["spatial_connectivities"].tocoo()
    crossing = int((rows[graph.row] != rows[graph.col]).sum())
    assert graph.nnz and crossing == 0, f"{crossing} spatial-graph edges join cells of different FOVs"
    print(f"[ok] squidpy spatial graph built on the stitched coordinates ({graph.nnz} edges, none across FOVs)")


def run_cosmx_multiregion_flow(client):
    """A table whose rows span several region elements plots, places and selects right.

    Every other store annotates ONE region element, whose transform is the whole
    points->world story (`transform.get_affine6`). CosMx annotates one labels element per
    FOV: `obsm['spatial']` holds FOV-*local* pixels, and each FOV's element carries its own
    transform onto the stitched slide. Plotting that key stacked all 4 FOVs on one origin,
    and `region[0]`'s affine was then applied to every cell, shoving the whole section into
    one FOV's corner. `transform.world_space` resolves the key that is in the shared system
    (CosMx keeps the stitched coordinates in `obsm['global']`) and pins the world system, so
    each FOV image lands where it belongs instead of being placed by an overlay score that
    is noise at 1/N of the section."""
    import numpy as np
    import spatialdata_io

    from app.deps import MANAGER
    from app.sessions import transform

    dataset_id, fov_px, per_fov = "sdscosmx", 512, 25
    fov_origins = {1: (0, 0), 2: (4000, 0), 3: (0, 3000), 4: (4000, 3000)}
    staging = tempfile.mkdtemp(dir=str(config.DATA_DIR))  # sessions only read under DATA_DIR
    try:
        outs = os.path.join(staging, "outs")
        _write_cosmx_outs(outs, dataset_id, fov_origins, fov_px, per_fov)
        store = os.path.join(staging, f"{dataset_id}.zarr")
        sdata = spatialdata_io.cosmx(outs, dataset_id=dataset_id, transcripts=False)
        _add_cosmx_boundaries(sdata)
        sdata.write(store)

        sid = new_session(client, store)
        sess = MANAGER.get(sid)
        table = sess.active_table()
        assert len(transform.region_names(table)) == len(fov_origins), \
            "fixture no longer exercises the multi-region case"
        assert transform.region_name(table) is None, "several regions must not collapse to one"
        assert transform.is_identity(transform.get_affine6(sess.sdata, table)), \
            "a multi-region table has no single points->world affine"

        st = client.get(f"/api/sessions/{sid}").json()
        enc = next(d for d in st["app_state"]["displays"] if d["type"] == "spatial_canvas")["encoding"]
        assert enc["coords"] == "obsm:global", f"canvas must plot the stitched key, got {enc['coords']}"

        batch = fetch_arrow(client, sid, enc["coords"])
        xy = np.column_stack([np.asarray(batch.column("d0")), np.asarray(batch.column("d1"))])
        stitched = np.asarray(table.obsm["global"])[:, :2]
        assert np.allclose(xy, stitched), "served coordinates are not the stitched ones"
        # The give-away for the old behavior: every FOV piled into one FOV's footprint.
        span_x, span_y = float(np.ptp(xy[:, 0])), float(np.ptp(xy[:, 1]))
        assert span_x > fov_px and span_y > fov_px, \
            f"cells span only {span_x:.0f}x{span_y:.0f} px — the FOVs are stacked"

        rows = np.asarray(table.obs["fov_labels"].astype(str))
        for fov in fov_origins:
            info = client.get(f"/api/sessions/{sid}/image/{fov}_image/info").json()
            x0, y0, x1, y1 = info["bounds"]
            in_box = ((xy[:, 0] >= x0) & (xy[:, 0] <= x1) & (xy[:, 1] >= y0) & (xy[:, 1] <= y1))
            assert (in_box & (rows == f"{fov}_labels")).sum() == per_fov, \
                f"FOV {fov}'s cells do not fall on its own image {info['bounds']}"
            assert (in_box & (rows != f"{fov}_labels")).sum() == 0, \
                f"another FOV's cells land on FOV {fov}'s image {info['bounds']}"
        print(f"[ok] {len(fov_origins)} CosMx FOV images each carry exactly their own "
              f"{per_fov} cells (world span {span_x:.0f}x{span_y:.0f} px)")

        # A lasso over one FOV must select that FOV alone — with the FOVs stacked it
        # would have taken every cell in the section.
        info = client.get(f"/api/sessions/{sid}/image/2_image/info").json()
        x0, y0, x1, y1 = info["bounds"]
        ring = [[x0 - 5, y0 - 5], [x1 + 5, y0 - 5], [x1 + 5, y1 + 5], [x0 - 5, y1 + 5]]
        job = client.post(f"/api/sessions/{sid}/annotate", json={
            "polygons": [ring], "region_set": "fovs", "category": "fov2",
            "color": "#ff00ff"}).json()
        assert wait_job(client, sid, job["job_id"])["status"] == "completed"
        regions = client.get(f"/api/sessions/{sid}").json()["app_state"]["regions"]
        picked = next(r for r in regions if r["obs_column"] == "fovs")
        n = next(c for c in picked["categories"] if c["label"] == "fov2")["n_cells"]
        assert n == per_fov, f"lasso over one FOV selected {n} cells, expected {per_fov}"
        print(f"[ok] lasso over one FOV selected its {n} cells, not the whole section")

        run_multiregion_spatial_compute(client, sid, fov_origins)
        run_multiregion_boundary_placement(client, sid, staging)

        assert client.delete(f"/api/sessions/{sid}").status_code == 200
    finally:
        shutil.rmtree(staging, ignore_errors=True)



def run_cosmx_empty_fov_save_flow(client):
    """A cell filter that empties one region still leaves a session that saves.

    CosMx annotates one labels element per FOV, and an FOV whose cells all have zero
    counts (a failed FOV in the export) loses every row to `sc.pp.filter_cells`. The
    table then still declared that FOV's region while no row named it, and spatialdata's
    TableModel validation refused the write ("Regions in the AnnData object and
    `fov_labels` do not match"), so the run lost every result. Adopting the filtered
    object must drop the emptied region from the table's annotation (and its unused
    category) while keeping the FOV's labels element, and the save must reopen."""
    import spatialdata_io

    from app.deps import MANAGER
    from app.sessions import transform

    dataset_id, fov_px, per_fov, empty = "sdscosmxempty", 256, 9, 3
    fov_origins = {1: (0, 0), 2: (2000, 0), 3: (0, 2000), 4: (2000, 2000)}
    staging = tempfile.mkdtemp(dir=str(config.DATA_DIR))  # sessions only read under DATA_DIR
    try:
        outs = os.path.join(staging, "outs")
        _write_cosmx_outs(outs, dataset_id, fov_origins, fov_px, per_fov, empty_fovs=(empty,))
        store = os.path.join(staging, f"{dataset_id}.zarr")
        spatialdata_io.cosmx(outs, dataset_id=dataset_id, transcripts=False).write(store)

        sid = new_session(client, store)
        job = client.post(f"/api/sessions/{sid}/jobs", json={
            "namespace": "sc.pp", "function": "filter_cells", "params": {"min_counts": 1}}).json()
        assert wait_job(client, sid, job["job_id"])["status"] == "completed", \
            "filter_cells did not complete"
        sess = MANAGER.get(sid)
        table = sess.active_table()
        gone = f"{empty}_labels"
        kept = {f"{f}_labels" for f in fov_origins if f != empty}
        assert table.n_obs == per_fov * len(kept), f"expected only FOV {empty} dropped, got {table.n_obs} rows"
        assert set(transform.region_names(table)) == kept, \
            f"emptied region still annotated: {transform.region_names(table)}"
        assert gone not in table.obs["fov_labels"].cat.categories, "unused region category kept"
        assert gone in sess.sdata.labels, "the emptied FOV's labels element was dropped"

        out = os.path.join(staging, "empty_fov.zarr.zip")
        sv = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()
        js = wait_job(client, sid, sv["job_id"])
        assert js["status"] == "completed", f"save with an emptied FOV failed: {job_log(client, sid, js['job_id'])}"
        reopened = new_session(client, out)
        back = MANAGER.get(reopened)
        assert set(transform.region_names(back.active_table())) == kept
        assert back.active_table().n_obs == table.n_obs and gone in back.sdata.labels
        print(f"[ok] filter_cells emptied CosMx FOV {empty}; the table stopped annotating it, "
              f"its labels stayed, and the checkpoint saved and reopened")
        for s in (sid, reopened):
            assert client.delete(f"/api/sessions/{s}").status_code == 200
    finally:
        shutil.rmtree(staging, ignore_errors=True)

def run_cosmx_cell_outlines_flow(client):
    """A CosMx read traces each cell's mask into a polygon that sits on its own cell.

    spatialdata-io's cosmx reader loads segmentation only as one labels raster per FOV,
    and the outline layer draws polygons, so a CosMx section stayed dots at every zoom.
    The read now traces the masks into one `cell_boundaries` element over the whole
    section (registry/reader_fixes.py). Every FOV numbers its cells from 1, so a polygon
    keyed by its mask value would match the first FOV's cell of that number; this checks
    each one lands on, and maps to, the cell of its own FOV. FOV 3's cells all have zero
    counts, so after the cell filter its outlines must map to no row rather than to
    another FOV's cell with the same number."""
    import numpy as np
    import shapely

    from app.deps import MANAGER
    from app.registry.reader_fixes import CELL_OUTLINES
    from app.sessions import transform
    from app.transport import geometry

    dataset_id, fov_px, per_fov, empty = "sdscosmxoutlines", 256, 9, 3
    fov_origins = {1: (0, 0), 2: (2000, 0), 3: (0, 2000), 4: (2000, 2000)}
    staging = tempfile.mkdtemp(dir=str(config.DATA_DIR))  # sessions only read under DATA_DIR
    try:
        outs = os.path.join(staging, "outs")
        _write_cosmx_outs(outs, dataset_id, fov_origins, fov_px, per_fov, empty_fovs=(empty,))
        r = client.post("/api/sessions", json={"source": {
            "kind": "read", "namespace": "io", "function": "cosmx",
            "params": {"path": outs, "transcripts": False}}})
        assert r.status_code == 200, r.text
        sid = r.json()["id"]
        st = poll(client, sid, lambda s: s["summary"]["status"] in ("ready", "errored"))
        assert st["summary"]["status"] == "ready", f"cosmx read errored: {st['summary']}"

        sess = MANAGER.get(sid)
        table = sess.active_table()
        gdf = sess.sdata.shapes[CELL_OUTLINES]
        assert geometry.is_polygonal(gdf), f"'{CELL_OUTLINES}' is not polygonal"
        assert sorted(gdf.index) == sorted(table.obs_names), \
            "outlines are not one per table row (a stray mask or a missing cell)"

        cells = geometry.cell_index(table, list(gdf.index))
        assert (cells >= 0).all(), "an outline maps to no row"
        assert list(table.obs_names[cells]) == list(gdf.index), \
            "an outline maps to another cell's row (keyed by the per-FOV cell_ID?)"

        m = geometry.element_to_world(sess.sdata, table, CELL_OUTLINES, gdf)
        centroids = shapely.get_coordinates(shapely.centroid(gdf.geometry.to_numpy()))
        placed = transform.apply_affine6_xy(transform.affine6(m), centroids)
        offset = np.hypot(*(placed - transform.world_xy(sess.sdata, table)[cells]).T)
        rows = table.obs["fov_labels"].astype(str).to_numpy()[cells]
        assert len(set(rows)) == len(fov_origins), "outlines do not cover every FOV"
        # The fixture's squares are drawn at whole pixels around a fractional centre.
        assert offset.max() < 1.0, \
            f"outline centroids sit up to {offset.max():.2f} px from their cells"
        print(f"[ok] {len(gdf)} CosMx outlines over {len(fov_origins)} FOVs each map to "
              f"their own cell and sit within {offset.max():.2f} px of it")

        job = client.post(f"/api/sessions/{sid}/jobs", json={
            "namespace": "sc.pp", "function": "filter_cells", "params": {"min_counts": 1}}).json()
        assert wait_job(client, sid, job["job_id"])["status"] == "completed", \
            "filter_cells did not complete"
        sess = MANAGER.get(sid)
        table = sess.active_table()
        gdf = sess.sdata.shapes[CELL_OUTLINES]
        cells = geometry.cell_index(table, list(gdf.index))
        dropped = gdf.index.str.endswith(f"_{empty}")
        assert (cells[dropped] == -1).all(), "a filtered-out cell's outline maps to a row"
        assert (cells[~dropped] >= 0).all() and \
            list(table.obs_names[cells[~dropped]]) == list(gdf.index[~dropped]), \
            "a kept cell's outline lost or changed its row after the filter"
        print(f"[ok] after the cell filter, FOV {empty}'s {int(dropped.sum())} outlines map "
              f"to no row and the other {int((~dropped).sum())} keep their cells")

        sidecar, saved = _save_boundaries(client, sid, os.path.join(staging, "cosmx_outlines.zarr.zip"))
        run_shape_placement_check(client, sid, sidecar, saved)

        assert client.delete(f"/api/sessions/{sid}").status_code == 200
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def _write_steinbock_outs(path, samples, markers, side, cells_per_side):
    """A minimal steinbock output folder: `cells.h5ad`, one OME-TIFF per sample under
    `ome/` with a channel per marker, and its DeepCell mask under `masks_deepcell/`, named
    and laid out as spatialdata-io's steinbock reader expects."""
    import anndata
    import numpy as np
    import pandas as pd
    import tifffile

    os.makedirs(os.path.join(path, "ome"))
    os.makedirs(os.path.join(path, "masks_deepcell"))
    centres = np.linspace(0.2 * side, 0.8 * side, cells_per_side).astype(int)
    obs = []
    for sample in samples:
        pixels = np.stack([np.full((side, side), c + 1, np.float32) for c in range(len(markers))])
        tifffile.imwrite(os.path.join(path, "ome", f"{sample}.ome.tiff"), pixels,
                         ome=True, metadata={"axes": "CYX", "Channel": {"Name": markers}})
        mask = np.zeros((side, side), np.uint16)
        for i, (y, x) in enumerate((y, x) for y in centres for x in centres):
            mask[y - 2:y + 2, x - 2:x + 2] = i + 1
            obs.append({"name": f"Object {i + 1} in {sample}.tiff", "Image": f"{sample}.tiff",
                        "image": f"{sample}.tiff", "centroid-0": float(y), "centroid-1": float(x)})
        tifffile.imwrite(os.path.join(path, "masks_deepcell", f"{sample}.tiff"), mask)
    obs = pd.DataFrame(obs).set_index("name")
    anndata.AnnData(np.ones((len(obs), len(markers)), np.float32), obs=obs,
                    var=pd.DataFrame(index=markers)).write_h5ad(os.path.join(path, "cells.h5ad"))


def run_separate_regions_spatial_compute(client, sid):
    """Spatial computations on a table of separately acquired samples stay within each
    sample.

    steinbock's samples each sit in their own coordinate system with nothing relating
    one to another, so there are no stitched coordinates to move to and
    `obsm['spatial']` puts every sample on the same origin: the fixture's samples share
    one layout, so each position holds one cell from every sample. The first sample is
    all type A, the second all type B, the third alternates. Over the stacked
    coordinates every first-sample window takes in second-sample B cells, and every A
    cell has a B cell at distance zero; kept within each sample, the first two
    samples' windows are pure and the only A->B distances are the third sample's."""
    import numpy as np
    import pandas as pd

    from app.deps import MANAGER
    from app.registry.custom._vendor.cn_compute import cellular_neighborhoods_adata
    from app.registry.custom._vendor.proximity_compute import proximity_adata
    from app.sessions import transform

    sess = MANAGER.get(sid)
    table = sess.active_table()
    region_key = table.uns["spatialdata_attrs"]["region_key"]
    regions = transform.region_names(table)
    assert len(regions) == 3 and transform.coordinates_key(sess.sdata, table) == "spatial", \
        "fixture no longer exercises samples with no shared coordinate system"
    rows = np.asarray(table.obs[region_key].astype(str))
    within = np.zeros(len(rows), dtype=int)
    for r in regions:
        within[rows == r] = np.arange((rows == r).sum())
    types = np.where(rows == regions[0], "A",
                     np.where(rows == regions[1], "B", np.where(within % 2 == 0, "A", "B")))
    table.obs["cell_type"] = pd.Categorical(types)

    stacked = table.copy()
    cellular_neighborhoods_adata(stacked, "cell_type", spatial_key="spatial", key_added="cn")
    proximity_adata(stacked, "cell_type", spatial_key="spatial", n_perm=5, key_added="prox")
    assert (stacked.obsm["cn_composition"][rows == regions[0]].max(axis=1) < 1).all() \
        and stacked.uns["prox"]["observed"].loc["A", "B"] == 0, \
        "fixture no longer stacks samples in obsm['spatial']; the checks below prove nothing"

    def run_job(function, params):
        client.post(f"/api/sessions/{sid}/jobs",
                    json={"namespace": "custom", "function": function, "params": params})
        st = poll(client, sid, lambda s: hist_status(s, function)[0] in ("completed", "failed"))
        assert hist_status(st, function)[0] == "completed", f"custom.{function} failed"

    run_job("cellular_neighborhoods", {"cell_type_key": "cell_type"})
    table = MANAGER.get(sid).active_table()
    composition = np.asarray(table.obsm["cellular_neighborhood_composition"])
    pure = np.isin(rows, regions[:2])
    assert (composition[pure].max(axis=1) == 1).all(), \
        "neighborhood windows mix cells from different samples"
    print(f"[ok] cellular neighborhoods on {len(regions)} steinbock samples with no shared "
          f"coordinates build every window within its own sample")

    run_job("proximity_test", {"cell_type_key": "cell_type", "n_perm": 20})
    stored = MANAGER.get(sid).active_table().uns["proximity"]
    observed = pd.DataFrame(stored["observed"], index=stored["categories"], columns=stored["categories"])
    assert observed.loc["A", "B"] > 0, \
        "A->B nearest-neighbor distances reach into other samples (distance 0 on the shared origin)"
    print(f"[ok] proximity test seeks nearest neighbors within each sample "
          f"(median A->B {observed.loc['A', 'B']:.0f} px, not 0)")


def run_steinbock_channel_names_flow(client):
    """A steinbock image's channels carry its markers' names, and spatial computations
    keep its samples apart (`run_separate_regions_spatial_compute`).

    spatialdata-io's steinbock reader drops the OME channel names, so every image
    arrived with channels 0..n-1 and the channel picker showed numbers instead of
    markers. The read now names them from `cells.h5ad`'s var, which steinbock writes in
    the images' channel order (registry/reader_fixes.py). Three markers is the case
    spatialdata reads as RGB, naming the channels r, g, b, so the fixture uses three."""
    from spatialdata.models import get_channel_names

    from app.deps import MANAGER

    samples = ["Patient1_001", "Patient1_002", "Patient1_003"]
    markers = ["CD3", "LAG3 / LAG33", "DNA1"]
    staging = tempfile.mkdtemp(dir=str(config.DATA_DIR))  # sessions only read under DATA_DIR
    try:
        outs = os.path.join(staging, "steinbock")
        _write_steinbock_outs(outs, samples, markers, side=40, cells_per_side=3)
        r = client.post("/api/sessions", json={"source": {
            "kind": "read", "namespace": "io", "function": "steinbock", "params": {"path": outs}}})
        assert r.status_code == 200, r.text
        sid = r.json()["id"]
        st = poll(client, sid, lambda s: s["summary"]["status"] in ("ready", "errored"))
        assert st["summary"]["status"] == "ready", f"steinbock read errored: {st['summary']}"

        sdata = MANAGER.get(sid).sdata
        assert sorted(sdata.images) == [f"{s}_image" for s in samples]
        for name, image in sdata.images.items():
            assert list(get_channel_names(image)) == markers, \
                f"{name}'s channels are {list(get_channel_names(image))}, expected {markers}"
        print(f"[ok] {len(samples)} steinbock images carry their {len(markers)} markers' names")

        run_separate_regions_spatial_compute(client, sid)

        assert client.delete(f"/api/sessions/{sid}").status_code == 200
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def run_subset_coordinate_space_flow(client):
    """Both halves of the coordinate reconciliation on a multi-coordinate-system store:
    where the image lands, and where a lasso crops.

    A Visium store has three coordinate systems and no 'global', which nothing under
    test-data/ carries. Asking for `global` by name left `pixel_to_world` at identity, so
    the H&E drew at `tissue_hires_scalef` of its size in the corner of the spot cloud. For
    the subset, the rings arrive in world space (`obsm['spatial']`, what the canvas plots)
    while `polygon_query` resolves them against a coordinate system;
    `SpatialData.coordinate_systems` comes off a `set`, so indexing it picks a hash-random
    one, and a `_downscaled_*` pick resolves a full-resolution ring in a 5x/20x-downscaled
    space — keeping the wrong spots, or none. See `run_xenium_subset_space_flow` for the
    case where the two spaces differ in scale."""
    import numpy as np
    import spatialdata_io

    from app.deps import MANAGER
    from app import imaging

    dataset_id, origin, spacing, grid, fullres = "sdstest", 200, 130, 12, 2000
    staging = tempfile.mkdtemp(dir=str(config.DATA_DIR))  # sessions only read under DATA_DIR
    try:
        outs = os.path.join(staging, "outs")
        _write_visium_outs(outs, dataset_id, origin, spacing, grid, fullres)
        store = os.path.join(staging, f"{dataset_id}.zarr")
        spatialdata_io.visium(outs).write(store)

        sid = new_session(client, store)
        sess = MANAGER.get(sid)
        systems = sess.sdata.coordinate_systems
        assert dataset_id in systems and any(s.endswith("_downscaled_hires") for s in systems), systems

        cs, m = imaging.world_to_system(sess.sdata, sess.active_table())
        assert cs == dataset_id, f"query system {cs!r} is not the full-resolution one ({systems})"
        assert np.allclose(m, np.eye(3)), m

        # Each image is placed by the inverse of its own scalefactor, so both cover the
        # full-resolution frame the spots are in. _write_visium_outs writes square images.
        spots = np.asarray(sess.active_table().obsm["spatial"])[:, :2].astype(float)
        for element in sess.sdata.images:
            info = imaging.image_info(sess.sdata, element, sess.active_table())
            scale = fullres / info["width"]
            assert np.allclose(info["pixel_to_world"], [scale, 0, 0, 0, scale, 0]), \
                f"{element}: pixel_to_world {info['pixel_to_world']} != {scale}x scale"
            x0, y0, x1, y1 = info["bounds"]
            assert x0 <= spots[:, 0].min() and x1 >= spots[:, 0].max(), (element, info["bounds"])
            assert y0 <= spots[:, 1].min() and y1 >= spots[:, 1].max(), (element, info["bounds"])
        print(f"[ok] both Visium images placed over the spots from their scalefactors "
              f"({', '.join(sess.sdata.images)})")

        # A ring on the spot grid, edges halfway between rows/columns so no spot sits on
        # the boundary: the interior 5x5 spots, and nothing else. Read in the hires system
        # instead it would cover full-resolution 1325.. and keep 9 spots from the far corner.
        lo, hi = origin + spacing // 2, origin + 5 * spacing + spacing // 2
        ring = [[lo, lo], [hi, lo], [hi, hi], [lo, hi]]
        xy = np.asarray(sess.active_table().obsm["spatial"])[:, :2]
        expected = _strict_inside(xy, lo, hi, lo, hi)
        assert expected == 25, expected

        child = _subset_child(client, sid, {"polygons": [ring]})
        child_n = child.active_table().n_obs
        assert child_n == expected, f"kept {child_n} spots, drew {expected}"
        cxy = np.asarray(child.active_table().obsm["spatial"])[:, :2]
        assert cxy.min() >= lo and cxy.max() <= hi, (cxy.min(0), cxy.max(0))
        assert client.delete(f"/api/sessions/{child.id}").status_code == 200
        print(f"[ok] multi-system Visium ({len(systems)} systems, no 'global'): "
              f"subset resolved in {cs!r} kept the {child_n} drawn spots")
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def run_xenium_subset_space_flow(client):
    """The other half of the subset coordinate space (see `run_subset_coordinate_space_flow`):
    one system, but not the space the rings are in. Xenium spots are microns while 'global'
    is image pixels, so the ring has to be scaled by the store's own micron->pixel transform
    before `polygon_query` sees it — untransformed it crops a patch 4.7x too small in the
    wrong corner, which on this fixture holds no cells at all and fails the job outright."""
    import numpy as np

    from app.deps import MANAGER
    from app import imaging

    sid = new_session(client, XENIUM)
    sess = MANAGER.get(sid)
    cs, m = imaging.world_to_system(sess.sdata, sess.active_table())
    assert not np.allclose(m, np.eye(3)), f"xenium world space should not be {cs!r} as-is"

    xy = np.asarray(sess.active_table().obsm["spatial"])[:, :2]
    (x0, x1), (y0, y1) = (np.quantile(xy[:, i], [0.25, 0.75]) for i in (0, 1))
    ring = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
    expected = _strict_inside(xy, x0, x1, y0, y1)
    # polygon_query keeps a cell whose *segmentation footprint* meets the ring, not just
    # its centroid, so the child runs a cell-radius wider than the centroid count.
    upper = _strict_inside(xy, x0 - CELL_RADIUS_UM, x1 + CELL_RADIUS_UM,
                           y0 - CELL_RADIUS_UM, y1 + CELL_RADIUS_UM)

    child = _subset_child(client, sid, {"polygons": [ring]})
    child_n = child.active_table().n_obs
    assert expected <= child_n <= upper, (expected, child_n, upper)
    cxy = np.asarray(child.active_table().obsm["spatial"])[:, :2]
    assert (cxy.min(0) >= [x0 - CELL_RADIUS_UM, y0 - CELL_RADIUS_UM]).all() and \
           (cxy.max(0) <= [x1 + CELL_RADIUS_UM, y1 + CELL_RADIUS_UM]).all(), (cxy.min(0), cxy.max(0))
    assert client.delete(f"/api/sessions/{child.id}").status_code == 200
    print(f"[ok] xenium (micron spots, pixel 'global'): subset kept {child_n} cells "
          f"of the {expected} drawn (footprint halo <= {upper})")


def run_mcp_flow(client):
    """The MCP assistant surface end to end over the real transport: initialize +
    tools/list, session creation via a reader, lock etiquette (take_control steals a
    viewer's lock), compute + plot + view_plot PNG, view_display's pixel<->world
    coordinate contract proven against annotate_region/inspect_region membership,
    display updates, data access, shape annotations, checkpoint save, figure export,
    and a subset that replaces the session."""
    import numpy as np
    from app.deps import MANAGER
    from app.mcp import agent as mcp_agent

    # transport smoke: initialize + tools/list on the mounted stateless endpoint
    r = client.post("/api/mcp", headers=_MCP_HEADERS, json={
        "jsonrpc": "2.0", "id": 9000, "method": "initialize",
        "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                   "clientInfo": {"name": "e2e", "version": "0"}}})
    assert r.status_code == 200, r.text
    init = r.json()["result"]
    assert init["serverInfo"]["name"] == "spatial-data-studio"
    assert "view_display" in init.get("instructions", "")
    r = client.post("/api/mcp", headers=_MCP_HEADERS, json={
        "jsonrpc": "2.0", "id": 9001, "method": "tools/list", "params": {}})
    tool_names = {t["name"] for t in r.json()["result"]["tools"]}
    for expected in ("read_guide", "create_session", "run_function", "view_display",
                     "annotate_region", "inspect_region", "subset_to_region", "view_plot"):
        assert expected in tool_names, f"missing tool {expected}"
    print(f"[ok] mcp transport: initialize + tools/list ({len(tool_names)} tools)")

    for topic in ("studio", "spatial-biology", "analysis-playbooks", "vision-and-selection"):
        _, content = mcp_call(client, "read_guide", {"topic": topic})
        assert content and len(content[0]["text"]) > 500, f"guide {topic} too thin"
    print("[ok] mcp guides readable")

    # discovery tools
    listing, _ = mcp_call(client, "search_functions", {"query": "spatial_neighbors"})
    assert any(f["key"] == "gr.spatial_neighbors" for f in listing["functions"])
    desc, _ = mcp_call(client, "describe_function", {"key": "gr.spatial_neighbors"})
    assert desc["json_schema"]["properties"] and desc["citation"] and desc["documentation"]
    readers, _ = mcp_call(client, "list_readers")
    assert any(e["key"] == "io.read_zarr" for e in readers["readers"])
    recs, _ = mcp_call(client, "list_recipes")
    assert recs["recipes"], "no recipes listed"
    print("[ok] mcp discovery: search_functions/describe_function/list_readers/list_recipes")

    # create a session through the reader path; it becomes the assistant's active session
    created, _ = mcp_call(client, "create_session", {
        "reader": {"namespace": "io", "function": "read_zarr", "params": {"store": DATA}},
        "name": "mcp-e2e"})
    assert created["status"] == "ready", created
    sid = created["id"]
    listing, _ = mcp_call(client, "list_sessions")
    assert listing["active_session_id"] == sid
    row = next(s for s in listing["sessions"] if s["id"] == sid)
    assert mcp_agent.AGENT_NAME in row["viewers"] and row["locked_by"] == mcp_agent.AGENT_NAME
    print(f"[ok] mcp create_session -> ready, active, lock held by {row['locked_by']}")

    st, _ = mcp_call(client, "get_session")
    assert any(f["name"] == "leiden" for f in st["fields"]["obs"])
    spatial_display = next(d for d in st["displays"] if d["type"] == "spatial_canvas")
    emb_display = next(d for d in st["displays"] if d["type"] == "embedding_canvas")

    # lock etiquette: hand the lock to a "browser viewer", watch a mutation refuse,
    # then take control back explicitly.
    mcp_call(client, "release_control")
    client.post("/api/presence", json={"client_id": "e2e-browser", "name": "test viewer",
                                       "session_id": sid})
    try:
        mcp_call(client, "run_function", {"namespace": "gr", "function": "spatial_neighbors",
                                          "params": {}, "session_id": sid})
        raise AssertionError("mutation succeeded while a viewer held the lock")
    except RuntimeError as e:
        assert "locked by test viewer" in str(e), str(e)
    taken, _ = mcp_call(client, "set_active_session", {"session_id": sid, "take_control": True})
    assert taken["ok"] and taken["locked_by"] == mcp_agent.AGENT_NAME
    print("[ok] mcp lock etiquette: 423 surfaced with hint, takeover works")

    # compute + plot through the assistant, then look at the plot
    done, _ = mcp_call(client, "run_function", {
        "namespace": "gr", "function": "spatial_neighbors",
        "params": {"coord_type": "generic", "n_neighs": 6}})
    assert done["status"] == "completed" and "obsp" in done["entry"]["structural_diff"]
    done, _ = mcp_call(client, "run_function", {
        "namespace": "gr", "function": "nhood_enrichment",
        "params": {"cluster_key": "leiden", "seed": 0, "show_progress_bar": False}})
    assert done["status"] == "completed"
    plotted, _ = mcp_call(client, "run_function", {
        "namespace": "pl", "function": "nhood_enrichment", "params": {"cluster_key": "leiden"}})
    assert plotted["status"] == "drawn", plotted
    plot_id = plotted["job_id"]
    plots, _ = mcp_call(client, "list_plots")
    row = next(p for p in plots["plots"] if p["id"] == plot_id)
    assert row["status"] == "drawn" and row["figure_available"], row
    _, content = mcp_call(client, "view_plot", {"plot_id": plot_id})
    img = mcp_png(content)
    assert img.size[0] > 100 and img.size[1] > 100
    print(f"[ok] mcp compute+plot: nhood_enrichment drawn, view_plot PNG {img.size}")

    jobs, _ = mcp_call(client, "list_jobs")
    assert any(h["function"] == "spatial_neighbors" for h in jobs["compute_history"])
    job, _ = mcp_call(client, "get_job", {"job_id": plot_id})
    assert job["entry"]["function"] == "nhood_enrichment" and isinstance(job["log"], str)
    print("[ok] mcp list_jobs/get_job (params + log)")

    # ---- the coordinate contract: pixels <-> world <-> membership ----------------
    _, content = mcp_call(client, "view_display", {"viewport": "fit"})
    img = mcp_png(content)
    meta = json.loads(next(c["text"] for c in content if c.get("type") == "text"))
    W, H = meta["image_px"]
    assert img.size == (W, H) == (1024, 768)
    assert meta["space"].startswith("world"), meta["space"]
    A, B, C, D, E, F = meta["pixel_to_world"]

    # world coords of the cells, exactly as the app defines them (spatial + affine)
    from app.sessions import transform as sd_transform
    sess_obj = MANAGER.get(sid)
    adata = sess_obj.active_table()
    xy = np.asarray(adata.obsm["spatial"])[:, :2].astype(float)
    xy = sd_transform.apply_affine6_xy(sd_transform.get_affine6(sess_obj.sdata, adata), xy)

    # every cell must fall inside the fit window
    ww = meta["world_window"]
    assert (xy[:, 0] > ww["x"][0]).all() and (xy[:, 0] < ww["x"][1]).all()
    assert (xy[:, 1] > ww["y"][0]).all() and (xy[:, 1] < ww["y"][1]).all()

    # a world rectangle whose bounds cannot tie with any data value
    x0, x1 = _untied_bounds(xy[:, 0], 0.35, 0.6)
    y0, y1 = _untied_bounds(xy[:, 1], 0.35, 0.6)
    ring = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
    expected = _strict_inside(xy, x0, x1, y0, y1)
    assert expected > 50, f"degenerate test rectangle ({expected} cells)"

    stats, _ = mcp_call(client, "inspect_region", {"polygons": [ring]})
    assert stats["n_selected"] == expected, (stats["n_selected"], expected)
    assert stats["n_total"] == adata.n_obs

    # marked render round-trips the same world coordinates (exercises overlays)
    _, content = mcp_call(client, "view_display", {
        "viewport": "fit", "mark_polygons": [{"points": ring, "label": "sel"}],
        "mark_points": [{"x": (x0 + x1) / 2, "y": (y0 + y1) / 2, "label": "c"}]})
    mcp_png(content)

    annotated, _ = mcp_call(client, "annotate_region", {
        "region_set": "mcp_region", "category": "picked",
        "polygons": [ring], "color": "#ff00ff"})
    assert annotated["status"] == "completed"
    assert annotated["region_set_counts"]["picked"] == expected, annotated
    st, _ = mcp_call(client, "get_session")
    assert all(d["encoding"]["color_by"] == "obs:mcp_region" for d in st["displays"])
    print(f"[ok] mcp world-space selection: inspect == annotate == numpy ({expected} cells)")

    # pixel-space loop: pick a PIXEL rectangle, map through the returned affine,
    # and prove membership matches an independent count in world space.
    px0, px1, py0, py1 = 300, 640, 180, 520
    corners = np.array([[A * px + B * py + C, D * px + E * py + F]
                        for px, py in ((px0, py0), (px1, py0), (px1, py1), (px0, py1))])
    wx0, wx1 = corners[:, 0].min(), corners[:, 0].max()
    wy0, wy1 = corners[:, 1].min(), corners[:, 1].max()
    expected_px = _strict_inside(xy, wx0, wx1, wy0, wy1)
    stats, _ = mcp_call(client, "inspect_region", {"polygons": [corners.tolist()]})
    assert stats["n_selected"] == expected_px, (stats["n_selected"], expected_px)
    assert expected_px > 20, "pixel-rect landed off the tissue; check the affine"
    print(f"[ok] mcp pixel->world affine verified by membership ({expected_px} cells)")

    # embedding-space selection resolves against the display's obsm components
    emb_key = emb_display["encoding"]["obsm_key"]
    exi, eyi = emb_display["encoding"].get("x_component", 0), emb_display["encoding"].get("y_component", 1)
    emb = np.asarray(adata.obsm[emb_key])
    ex0, ex1 = _untied_bounds(emb[:, exi], 0.3, 0.7)
    ey0, ey1 = _untied_bounds(emb[:, eyi], 0.3, 0.7)
    e_ring = [[ex0, ey0], [ex1, ey0], [ex1, ey1], [ex0, ey1]]
    e_expected = _strict_inside(np.column_stack([emb[:, exi], emb[:, eyi]]), ex0, ex1, ey0, ey1)
    stats, _ = mcp_call(client, "inspect_region", {
        "polygons": [e_ring], "space": "embedding", "display_id": emb_display["id"]})
    assert stats["n_selected"] == e_expected, (stats["n_selected"], e_expected)
    _, content = mcp_call(client, "view_display", {"display_id": emb_display["id"],
                                                   "viewport": "fit"})
    e_meta = json.loads(next(c["text"] for c in content if c.get("type") == "text"))
    assert e_meta["space"].startswith(f"embedding obsm:{emb_key}")
    print(f"[ok] mcp embedding-space selection ({e_expected} cells in {emb_key})")

    # display updates + data access
    upd, _ = mcp_call(client, "update_display", {"encoding": {"color_by": "X:Sox17",
                                                              "point_size": 6}})
    assert upd["display"]["encoding"]["color_by"] == "X:Sox17"
    genes, _ = mcp_call(client, "search_genes", {"query": "Sox1"})
    assert any(n == "Sox17" for n in genes["names"])
    summary, _ = mcp_call(client, "get_obs_summary", {"column": "leiden"})
    assert summary["kind"] == "categorical" and \
        sum(v["count"] for v in summary["values"]) == adata.n_obs
    page, _ = mcp_call(client, "get_table", {"path": "obs", "limit": 5})
    assert page["rows"] and any(c["name"] == "mcp_region" for c in page["columns"])
    ds, _ = mcp_call(client, "list_datasets")
    assert isinstance(ds["datasets"], list)
    tree, _ = mcp_call(client, "browse_data_dir")
    assert tree["entries"], tree
    print("[ok] mcp display update + data access tools")

    # shape annotations round trip (missing stroke fields filled by the tool)
    added, _ = mcp_call(client, "add_shape_annotation", {"shape": {
        "label": "look here",
        "geometry": {"kind": "line", "vertices": [[x0, y0], [x1, y1]]},
        "stroke": {"color": "#ffcc00", "width": 2, "arrowEnd": True}}})
    assert added["status"] == "completed", added
    shapes, _ = mcp_call(client, "list_shape_annotations")
    assert len(shapes["shapes"]) == 1
    deleted, _ = mcp_call(client, "delete_shape_annotation",
                          {"shape_id": shapes["shapes"][0]["id"]})
    assert deleted["status"] == "completed"
    print("[ok] mcp shape annotations add/list/delete")

    # persistence: checkpoint + gallery figure
    saved, _ = mcp_call(client, "save_checkpoint")
    assert saved["status"] == "completed" and os.path.exists(saved["path"]), saved
    fig, _ = mcp_call(client, "export_figure", {"formats": ["png"], "label": "mcp-e2e"})
    assert fig["status"] == "completed" and fig["name"].endswith(".figure.json")
    print(f"[ok] mcp save_checkpoint ({os.path.basename(saved['path'])}) + export_figure")

    # subset replaces the session with a child holding the selection. Unlike the
    # centroid-based annotate/inspect membership, subset goes through
    # sd.polygon_query, which keeps a cell whose *geometry* (e.g. the Visium spot
    # circle) intersects the polygon — so the child may hold slightly more cells
    # than the centroid count, bounded by centroids within a spot-diameter pad.
    pad = 0.0
    for gdf in getattr(sess_obj.sdata, "shapes", {}).values():
        if "radius" in gdf.columns:
            pad = max(pad, 2.0 * float(gdf["radius"].max()))
    upper = _strict_inside(xy, x0 - pad, x1 + pad, y0 - pad, y1 + pad)
    sub, _ = mcp_call(client, "subset_to_region", {"polygons": [ring]})
    assert sub["status"] == "completed" and sub["child_session"], sub
    child_id = sub["child_session"]["id"]
    assert sub["child_session"]["parent_id"] == sid
    assert MANAGER.get(sid) is None, "subset should close the parent"
    child_n = MANAGER.get(child_id).active_table().n_obs
    assert expected <= child_n <= upper, (expected, child_n, upper)
    listing, _ = mcp_call(client, "list_sessions")
    assert listing["active_session_id"] == child_id
    closed, _ = mcp_call(client, "close_session", {"session_id": child_id})
    assert closed["ok"] and MANAGER.get(child_id) is None
    mcp_call(client, "release_control")
    print(f"[ok] mcp subset -> child with {child_n} cells, parent evicted, child closed")


def main():
    run_work_dir_flow()
    with TestClient(app) as client:
        assert client.get("/api/readyz").json()["functions"] > 0
        assert config.WORK_DIR.name.startswith("sds-server-"), config.WORK_DIR
        nf = client.get("/api/functions").json()
        versions = ", ".join(f"{lib} {ver}" for lib, ver in nf['library_versions'].items())
        print(f"[ok] registry: {len(nf['functions'])} functions ({versions})")
        # Every function must carry provenance (CLAUDE.md rule): a citation and a
        # documentation URL — library functions inherit both from library_meta.yaml,
        # custom functions declare them explicitly.
        no_prov = [f["key"] for f in nf["functions"] if not f.get("citation") or not f.get("documentation")]
        assert not no_prov, f"functions missing citation/documentation: {no_prov}"
        print(f"[ok] all {len(nf['functions'])} functions carry citation + documentation")

        sid = new_session(client, DATA)
        print(f"[ok] session created {sid[:8]}")

        st = client.get(f"/api/sessions/{sid}").json()
        print(f"[ok] fields: obs={len(st['fields']['obs'])} cols, obsm={st['fields']['obsm']}, "
              f"images={st['fields']['images']}, var_count={st['fields']['var_names_count']}")
        displays = st["app_state"]["displays"]
        assert displays, "auto-display not generated"
        print(f"[ok] auto-display encoding: {displays[0]['encoding']}")

        # embedding_canvas auto-display: visium_hne has X_pca (50 comps) and X_umap (2 comps)
        # in obsm alongside spatial, so auto_displays should pick one as the default embedding.
        emb_displays = [d for d in displays if d["type"] == "embedding_canvas"]
        assert emb_displays, "embedding_canvas auto-display not generated"
        emb = emb_displays[0]
        assert emb["encoding"]["obsm_key"] in ("X_pca", "X_umap")
        print(f"[ok] embedding_canvas auto-display encoding: {emb['encoding']}")

        pca_field = next(f for f in st["fields"]["obsm"] if f["name"] == "X_pca")
        assert pca_field["n_components"] == 50, pca_field
        umap_field = next(f for f in st["fields"]["obsm"] if f["name"] == "X_umap")
        assert umap_field["n_components"] == 2, umap_field
        print(f"[ok] obsm shapes: X_pca={pca_field['n_components']} X_umap={umap_field['n_components']}")

        # obsm fetch now serves every component, not just the first 3 (resolve_field cap removed)
        resp = client.get(f"/api/sessions/{sid}/data/obsm:X_pca")
        assert resp.status_code == 200, resp.text
        reader = ipc.open_stream(io.BytesIO(resp.content))
        pca_batch = reader.read_all()
        assert pca_batch.column_names == [f"d{i}" for i in range(50)], pca_batch.column_names
        print(f"[ok] arrow obsm:X_pca: rows={pca_batch.num_rows} cols={len(pca_batch.column_names)}")

        # POST /displays: lazily add a second embedding_canvas display pointed at X_umap
        new_display = client.post(f"/api/sessions/{sid}/displays", json={
            "type": "embedding_canvas",
            "encoding": {"obsm_key": "X_umap", "x_component": 0, "y_component": 1,
                         "z_component": 1, "is_3d": False, "color_by": "obs:leiden",
                         "point_size": 4, "opacity": 0.85, "colormap": "viridis",
                         "legend_visible": True, "legend_title": ""},
            "viewport": None,
        }).json()
        assert new_display["id"]
        st = client.get(f"/api/sessions/{sid}").json()
        assert any(d["id"] == new_display["id"] for d in st["app_state"]["displays"]), \
            "POST /displays result not reflected in a subsequent GET"
        print(f"[ok] POST /displays created {new_display['id'][:8]} and it round-tripped via GET")

        # compute 1: spatial_neighbors
        client.post(f"/api/sessions/{sid}/jobs", json={
            "namespace": "gr", "function": "spatial_neighbors",
            "params": {"coord_type": "generic", "n_neighs": 6}})
        st = poll(client, sid, lambda s: hist_status(s, "spatial_neighbors")[0] in ("completed", None) and
                  hist_status(s, "spatial_neighbors")[0] == "completed")
        _, diff = hist_status(st, "spatial_neighbors")
        print(f"[ok] spatial_neighbors completed; structural_diff={diff}")
        assert "obsp" in diff and "spatial_distances" in diff["obsp"]

        # compute 2: nhood_enrichment
        client.post(f"/api/sessions/{sid}/jobs", json={
            "namespace": "gr", "function": "nhood_enrichment",
            "params": {"cluster_key": "leiden", "seed": 0, "show_progress_bar": False}})
        st = poll(client, sid, lambda s: hist_status(s, "nhood_enrichment")[0] == "completed")
        print("[ok] nhood_enrichment completed")

        # Arrow fetches
        for fp, cols in [("obs:leiden", "code"), ("obsm:spatial", "d0"), ("X:Sox17", "value"),
                         ("obsp:spatial_distances", "row")]:
            resp = client.get(f"/api/sessions/{sid}/data/{fp}")
            assert resp.status_code == 200, f"{fp}: {resp.text}"
            reader = ipc.open_stream(io.BytesIO(resp.content))
            batch = reader.read_all()
            meta = batch.schema.metadata or {}
            print(f"[ok] arrow {fp}: rows={batch.num_rows} cols={batch.column_names} "
                  f"meta={ {k.decode(): v.decode()[:40] for k,v in meta.items()} }")
            assert cols in batch.column_names

        # image
        info = client.get(f"/api/sessions/{sid}/image/hne/info")
        meta = info.json()
        assert meta["levels"] and "pixel_to_world" in meta, "image_info missing pyramid metadata"
        print(f"[ok] image info: {meta}")
        thumb = client.get(f"/api/sessions/{sid}/image/hne/thumbnail?max_px=512")
        assert thumb.status_code == 200 and thumb.content, f"thumbnail fetch failed: {thumb.status_code}"
        print(f"[ok] image thumbnail: status={thumb.status_code} bytes={len(thumb.content)}")

        # plot
        client.post(f"/api/sessions/{sid}/jobs", json={
            "namespace": "pl", "function": "nhood_enrichment", "params": {"cluster_key": "leiden"}})
        st = poll(client, sid, lambda s: any(p["function"] == "nhood_enrichment" and
                  p["status"] in ("drawn", "failed") for p in s["app_state"]["plots"]))
        plot = next(p for p in st["app_state"]["plots"] if p["function"] == "nhood_enrichment")
        print(f"[ok] plot status={plot['status']} references={plot['references']}")
        assert plot["status"] == "drawn", "plot failed"
        fig = client.get(f"/api/sessions/{sid}/plots/{plot['id']}/figure?fmt=svg")
        assert fig.status_code == 200 and fig.content[:5] in (b"<?xml", b"<svg "), fig.content[:50]
        print(f"[ok] figure svg bytes={len(fig.content)}")

        # the polled session-state response must NOT inline job logs — a verbose compute
        # leaves tens of MB of log per record and this endpoint is refetched constantly.
        # The log stays reachable via the per-job endpoint (get_log reads it from app_state).
        assert all("_log" not in r for r in
                   st["app_state"]["compute_history"] + st["app_state"]["plots"]), \
            "session-state response inlined _log"
        nb = next(r for r in st["app_state"]["compute_history"] if r["function"] == "spatial_neighbors")
        lg_live = client.get(f"/api/sessions/{sid}/jobs/{nb['id']}/log")
        assert lg_live.status_code == 200 and isinstance(lg_live.json().get("log"), str), lg_live.text
        print("[ok] live session-state omits inline _log; per-job log endpoint still serves it")

        # save (must land under DATA_DIR — the save endpoint validates the target path)
        out = os.path.join(str(config.DATA_DIR), "session.zarr.zip")
        sv = client.post(f"/api/sessions/{sid}/save", json={"path": out}).json()
        t0 = time.time()
        while time.time() - t0 < 180:
            js = client.get(f"/api/sessions/{sid}/jobs/{sv['job_id']}").json()
            if js["status"] in ("completed", "failed"):
                break
            time.sleep(0.5)
        assert js["status"] == "completed", f"save status {js['status']}"
        assert os.path.exists(out) and os.path.getsize(out) > 10_000, \
            f"save produced {os.path.getsize(out) if os.path.exists(out) else 0} bytes"
        print(f"[ok] saved {out} ({os.path.getsize(out)/1e6:.1f} MB)")

        # reload into a NEW session, verify app_state preserved. The load runs on the
        # worker, so wait for the session to become ready before reading app_state.
        r2 = client.post("/api/sessions", json={"source": {"kind": "load", "path": out}})
        assert r2.status_code == 200, r2.text
        sid2 = r2.json()["id"]
        st2 = poll(client, sid2, lambda s: s["summary"]["status"] in ("ready", "errored"))
        assert st2["summary"]["status"] == "ready", "reloaded session errored"
        ch = st2["app_state"]["compute_history"]
        pl = st2["app_state"]["plots"]
        disp = st2["app_state"]["displays"]
        print(f"[ok] reloaded: compute_history={[c['function'] for c in ch]} "
              f"plots={[(p['function'],p['status']) for p in pl]} displays={len(disp)}")
        # read_zarr is the bootstrap reader that opened the raw dataset, recorded as
        # the first compute-history step (imports appear in history like any reader).
        assert [c["function"] for c in ch] == ["read_zarr", "spatial_neighbors", "nhood_enrichment"]
        assert any(p["function"] == "nhood_enrichment" for p in pl)
        assert disp, "displays not preserved"
        # verify computed field survived the round trip
        resp = client.get(f"/api/sessions/{sid2}/data/obsp:spatial_distances")
        assert resp.status_code == 200
        print("[ok] computed obsp survived reload")

        # --- checkpoint format: sharded rasters with per-channel inner chunks,
        # consolidated metadata, the `viewer/` sidecar, logs relocated. All of this
        # exists so the serverless viewer can read the checkpoint over HTTP Range
        # without this backend (DESIGN §14). ---
        import json as _json
        import zipfile as _zip
        name = os.path.basename(out)
        with _zip.ZipFile(out) as zf:
            root = _json.loads(zf.read("zarr.json"))
            consolidated = root.get("consolidated_metadata", {}).get("metadata", {})
            assert consolidated, "checkpoint root has no consolidated metadata"

            raster_entry = next(n for n in sorted(zf.namelist())
                                if n.startswith("images/") and n.endswith("zarr.json")
                                and _json.loads(zf.read(n)).get("node_type") == "array")
            raster_meta = _json.loads(zf.read(raster_entry))
            codecs = [c.get("name") for c in raster_meta.get("codecs", [])]
            assert "sharding_indexed" in codecs, f"{raster_entry} not sharded: {codecs}"
            # The sharding codec's own chunk_shape is the inner chunk; the array's
            # chunk_grid reports the shard. Viv fetches one channel at a time, so the
            # inner chunk must stay a single-channel tile.
            inner = next(c for c in raster_meta["codecs"]
                         if c["name"] == "sharding_indexed")["configuration"]["chunk_shape"]
            assert inner[-1] <= 512 and inner[-2] <= 512, \
                f"{raster_entry} inner chunk not tile-sized: {inner}"
            assert len(inner) < 3 or inner[0] == 1, \
                f"{raster_entry} inner chunk spans channels: {inner}"
            # The consolidated tree must report the sharded layout, or a browser
            # reading it would decode the pre-shard byte layout.
            assert "sharding_indexed" in [
                c.get("name") for c in
                consolidated[raster_entry[: -len("/zarr.json")]]["codecs"]
            ], "consolidated metadata does not report sharding"

            sidecar = consolidated["viewer"]["attributes"]
            assert sidecar["sidecar_version"] >= 1, sidecar
            hne = sidecar["images"]["hne"]
            assert set(hne) == {""} | set(sidecar["table_keys"]), \
                f"image manifest not baked per table: {list(hne)}"
            baked = hne[sidecar["table_keys"][0]]
            for field in ("pixel_to_world", "levels", "contrast_limits", "contrast_range",
                          "is_rgb", "channel_names"):
                assert field in baked, f"sidecar image manifest missing {field}"

            live_affine = client.get(f"/api/sessions/{sid}/points-transform").json()["affine"]
            assert sidecar["coords_transform"]["adata"] == live_affine, \
                f"sidecar coords_transform != live points-transform: {sidecar['coords_transform']}"

            csc = "viewer/tables/adata/X_csc"
            assert f"{csc}/data" in consolidated and f"{csc}/indices" in consolidated \
                and f"{csc}/indptr" in consolidated, "CSC mirror missing from sidecar"

            # app_state present but with no inline worker logs (relocated to logs/)
            saved_state = root["attributes"]["app_state"]
            assert all("_log" not in r for r in
                       saved_state["compute_history"] + saved_state["plots"]), "logs not relocated"
            logfiles = [n for n in zf.namelist() if n.startswith("logs/")]
        print(f"[ok] browser-readable checkpoint: {raster_entry} sharded inner={inner}; "
              f"{len(consolidated)} consolidated nodes; sidecar v{sidecar['sidecar_version']}; "
              f"logs relocated={len(logfiles)}")

        # The sidecar's baked manifest must agree with what the live route computes —
        # it is the same imaging.image_info call, and the viewer relies on that.
        live_info = client.get(f"/api/sessions/{sid}/image/hne/info").json()
        for field in ("pixel_to_world", "bounds", "is_rgb", "contrast_limits",
                      "contrast_range", "channel_names", "width", "height"):
            assert baked[field] == live_info[field], \
                f"sidecar {field} disagrees with live image_info: {baked[field]} != {live_info[field]}"
        print("[ok] sidecar image manifest matches live image_info")

        # The CSC mirror must densify to exactly what /data/X:<gene> serves from CSR.
        run_csc_mirror_check(client, sid, out)

        # Regression check: reopening a saved checkpoint must still advertise the
        # intended GPU-compositing path, not silently fall back to server-composited
        # tiles (rasters._is_canonical used to detect this reload as "already
        # tile-chunked, nothing to rebuild" and leave it with no raster_stores entry
        # at all, so client_compositing stayed permanently false for every reopened
        # session — see rasters.py).
        info2 = client.get(f"/api/sessions/{sid2}/image/hne/info").json()
        assert info2["client_compositing"] is True, \
            f"reopened checkpoint lost client_compositing: {info2}"
        print("[ok] reopened checkpoint still advertises client_compositing")

        # /api/checkpoints serves it with HTTP Range (206) (the checkpoint picker and
        # any other range-based consumer, e.g. resuming a large download)
        rng = client.get(f"/api/checkpoints/{name}", headers={"Range": "bytes=0-99"})
        assert rng.status_code == 206 and len(rng.content) == 100 and "content-range" in \
            {k.lower() for k in rng.headers}, f"range not honored: {rng.status_code} {len(rng.content)}"
        assert client.get("/api/checkpoints/not-a-checkpoint.txt").status_code == 404
        print(f"[ok] /api/checkpoints range 206 Content-Range={rng.headers.get('content-range')}")

        # a relocated log is still fetchable after reload via the existing /log endpoint
        plot_id = next(p["id"] for p in pl if p["function"] == "nhood_enrichment")
        lg = client.get(f"/api/sessions/{sid2}/jobs/{plot_id}/log")
        assert lg.status_code == 200 and isinstance(lg.json().get("log"), str), lg.text
        print(f"[ok] relocated plot log fetched after reload ({len(lg.json()['log'])} chars)")

        run_snapshot_flow(client, sid)

        print("\n--- feature flows ---")
        run_staging_flow(client)
        run_recipe_params_flow(client)
        run_regions_flow(client)
        run_shape_annotations_flow(client)
        run_transform_flow(client)
        run_incremental_save_flow(client, out)
        run_display_edit_during_save_flow(client, out)
        run_sharded_raster_range_flow(client, out)
        run_reshard_check()
        run_reshard_disk_full_check()
        run_unsafe_archive_entry_check()
        run_unusable_work_dir_flow(client)
        run_killed_worker_flow(client)
        run_stop_waits_for_save_flow(client)
        run_worker_killed_sending_check()
        run_compute_worker_reuse_check()
        run_idle_workers_released_flow(client, out)
        run_cell_index_rule_check()
        run_full_save_stays_full_flow(client, out)
        run_selective_save_flow(client, out)
        run_content_hash_flow(client)
        run_save_destination_flow(client)
        run_close_save_failure_flow(client)
        run_lost_working_files_flow(client, out)
        run_save_read_back_flow(client, out)
        run_damaged_store_flow(client)
        run_archive_save_back_flow(client, out)
        run_loading_lifecycle_flow(client, out)
        run_invalidation_flow(client)
        run_gene_plot_invalidation_flow(client)
        run_x_writeback_flow(client)
        run_redo_rules_check()
        run_redo_results_check()
        run_unchanged_matrix_flow(client)
        run_layer_writeback_check()
        run_encoding_persistence_flow(client)
        run_encoding_defaults_parity()
        run_viridis_lut_parity()
        run_color_limits_parity()
        run_isolated_categories_dimming()
        run_log_id_containment_check()
        run_cn_tie_groups_check()
        run_cn_few_cell_types_check()
        run_inspector_flow(client)
        run_session_lock_flow(client)
        run_cirro_auth_flow(client)
        run_isolation_flow(client)
        run_filter_reshape_flow(client)
        run_filter_rank_genes_save_flow(client)
        run_raster_locality_flow(client)
        run_mcp_flow(client)
        if have_modules(("pydeseq2", "sklearn"), "pseudobulk acceptance flow",
                        "install them to score custom.pseudobulk_deseq2 against planted DE"):
            run_pseudobulk_acceptance_flow(client)
            run_condition_comparison_checks()
        if have_fixture(XENIUM_TMA, "zarr-import flow"):
            run_zarr_import_flow(client)
        run_version_flow(client)
        run_subset_coordinate_space_flow(client)
        run_cosmx_multiregion_flow(client)
        run_cosmx_empty_fov_save_flow(client)
        run_cosmx_cell_outlines_flow(client)
        run_steinbock_channel_names_flow(client)
        if have_fixture(XENIUM, "subset coordinate-space flow"):
            run_xenium_subset_space_flow(client)
        if have_fixture(XENIUM, "raster-reuse save flow"):
            run_save_reuses_rasters_flow(client)
        if have_fixture(XENIUM, "segmentation flow"):
            run_segmentation_flow(client)
        if have_fixture(XENIUM, "raster flow"):
            run_raster_flow(client)
        if have_fixture(XENIUM, "raster-survives-reshape flow"):
            run_raster_survives_reshape_flow(client)

        if have_fixture(XENIUM_TMA, "custom-methods flow"):
            run_custom_methods_flow(client)

        print("\nALL BACKEND E2E CHECKS PASSED")


def _run_with_cleanup():
    """Run main(), then remove whatever the run wrote into the shared DATA_DIR
    (checkpoints, snapshots, leftover `.rasters`/`.save-` caches) so the input
    datasets stay pristine and a re-run starts clean."""
    data_dir = str(config.DATA_DIR)
    pre = set(os.listdir(data_dir)) if os.path.isdir(data_dir) else set()
    try:
        return main()
    finally:
        for entry in set(os.listdir(data_dir)) - pre:
            p = os.path.join(data_dir, entry)
            if os.path.isdir(p) and not os.path.islink(p):
                shutil.rmtree(p, ignore_errors=True)
            else:
                try:
                    os.remove(p)
                except OSError:
                    pass


if __name__ == "__main__":
    sys.exit(_run_with_cleanup())
