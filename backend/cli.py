"""Offline analysis runner — the headless, batch equivalent of the interactive app.

Reuses the exact engine the FastAPI server drives: the introspected function
`REGISTRY`, a `SessionManager` + `Session` worker, recipe step descriptors, and
`persistence.store.save_spatialdata`. A recipe run here therefore produces the
same SpatialData object and the same plots as running those steps in the UI —
reading, compute, plot capture, and saving are not reimplemented anywhere below.

Run from the `backend/` directory (like `test_e2e.py`):

    python cli.py --parser io.xenium --input /path/to/xenium_bundle \\
        --recipe app/recipes/12_preprocess_cluster_raw_counts.json --output out/

    python cli.py --parser zarr --input ../test-data/visium_hne.zarr \\
        --recipe app/recipes/07_neighborhood_enrichment.json --output out/

`--parser` selects a spatialdata-io / squidpy reader by its registry key
(`io.xenium`) or bare function name (`xenium`), or the sentinel `zarr`/
`spatialdata` to load an existing SpatialData `.zarr`/`.zarr.zip` (the app's
New Session "load" path). `--recipe` may be repeated to run several recipes back
to back in the same session, so a longer analysis composes the bundled recipes
instead of restating their steps. The output folder receives
`<name>-<content hash>.sdata.zarr.zip` (the full object + app_state) and, per plot
step, `plots/<NN>_<namespace>.<function>/figure.{svg,pdf}`; the hash is the one the
app embeds in its own saves, so a load reports whether the bytes still match the
name. `--lowres-max-image-mb` adds a second checkpoint, named `<name>.lowres` unless
`--lowres-name` says otherwise: the same session with enough of each image's finest
pyramid levels dropped to fit that budget, so it holds the whole analysis in a much
smaller file. `--session-name` is what the checkpoint records as its own name, which
is what reopening it shows however the file is named; without it a loaded store keeps
the name it came with and a fresh read records none. `--display-color-by` and
`--display-render-mode` set how the saved checkpoint opens in the viewer, which
otherwise shows the display built from the raw object before any recipe ran.

A step that cannot complete does not stop the run: it is marked `failed`, its log is
printed and saved with the checkpoint, and the next step is run — the same
keep-in-history model the live app uses for a queued function that fails. Only a
failure to read/load the input is fatal (there is no object to analyse). The exit
status is therefore 0 for a run whose input loaded, however many steps failed; the
failure count is reported on the last lines of stdout, and every failure is in the
saved history. The exception is a read or step whose compute worker the OS killed —
almost always for running out of memory: that is the machine failing, not the data,
so the run stops there with exit status 137 instead of saving a partial result.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

ZARR_PARSERS = ("zarr", "spatialdata")
# What a SIGKILLed process reports, and what Nextflow sees when the OOM killer takes the
# whole task, so a workflow retries both with more memory (nextflow/nextflow.config).
WORKER_KILLED_EXIT = 137


def _parse_args(argv):
    p = argparse.ArgumentParser(
        prog="cli.py", description="Run a recipe over an input dataset, headless.")
    p.add_argument("--parser", required=True,
                   help="reader registry key (io.xenium), bare reader name (xenium), "
                        "or 'zarr'/'spatialdata' to load an existing SpatialData store")
    p.add_argument("--input", required=True,
                   help="path to the raw data folder (reader mode) or the .zarr/.zarr.zip (zarr mode)")
    p.add_argument("--recipe", action="append", metavar="RECIPE",
                   help="path to a recipe JSON file, or the name of a bundled recipe; "
                        "repeat to run several recipes back to back in one session. "
                        "Omit to just read the input and save it unanalysed")
    p.add_argument("--recipe-params", default=None,
                   help="JSON object of recipe-level parameter overrides (see the recipe's "
                        "`params`); values fill the recipe's $param references, defaults apply otherwise")
    p.add_argument("--output", required=True, help="output directory (created if absent)")
    p.add_argument("--reader-params", default=None,
                   help="JSON object of extra kwargs merged into the reader call (reader mode only)")
    p.add_argument("--name", default=None,
                   help="base name for the output checkpoint, written as "
                        "<name>-<content hash>.sdata.zarr.zip (default: derived from --input)")
    p.add_argument("--session-name", default=None, metavar="NAME",
                   help="the name the checkpoint records as its own, which is what reopening "
                        "it shows however the file is named (default: --name)")
    p.add_argument("--display-color-by", default=None, metavar="FIELD",
                   help="color every saved display by this field path (obs:cellular_neighborhood, "
                        "X:GENE, ...) once the recipes have run, in place of the categorical "
                        "column picked when the object was first read")
    p.add_argument("--display-render-mode", default=None,
                   choices=("points", "points+shapes"),
                   help="how the saved spatial canvas draws cells: markers only, or "
                        "cell-boundary polygons over them once zoomed in")
    p.add_argument("--lowres-max-image-mb", type=float, default=None, metavar="MB",
                   help="also write a second checkpoint with as many of each image's finest "
                        "pyramid levels dropped as it takes to bring the images under this "
                        "many MB — a much smaller file that still carries the full analysis, "
                        "minus the deepest zoom")
    p.add_argument("--lowres-name", default=None, metavar="NAME",
                   help="base name for that copy (default: <name>.lowres)")
    p.add_argument("--list-parsers", action="store_true",
                   help="print the available parser names and exit")
    return p.parse_args(argv)


def _read_entries(registry):
    """Registry keys of every read-effect function (spatialdata-io + squidpy readers)."""
    return sorted(e.key for e in registry.entries.values() if e.effect_class == "read")


def _resolve_reader(registry, parser):
    """Map --parser to a (namespace, function, primary path param) reader, or raise
    SystemExit listing the valid choices. Sentinels are handled by the caller before
    this is reached. The path param is the reader's own name for its input — `path`
    for the reflected readers, `store` for the SpatialData-zarr importer."""
    from app.registry.reader_paths import primary_path_param

    readers = _read_entries(registry)
    if "." in parser:
        matches = [k for k in readers if k == parser]
    else:
        matches = [k for k in readers if k.split(".", 1)[1] == parser]
    if len(matches) == 1:
        fn = registry.get(matches[0])
        return fn.namespace, fn.function, primary_path_param(p.name for p in fn.params) or "path"
    choices = ", ".join(readers + list(ZARR_PARSERS))
    raise SystemExit(f"unknown or ambiguous --parser {parser!r}; choose one of: {choices}")


def _wait(sess, job_id, timeout=7200, interval=0.2):
    """Block (in this thread, not the worker) until a Session job reaches a terminal
    status, returning it. Mirrors the server's job polling; no cap is meaningful for
    an offline single run, so the timeout is generous."""
    from app.sessions.session import TERMINAL_JOB_STATUSES
    t0 = time.time()
    while time.time() - t0 < timeout:
        st = sess.job_status(job_id)
        if st in TERMINAL_JOB_STATUSES:
            return st
        time.sleep(interval)
    raise TimeoutError(f"job {job_id} did not finish within {timeout}s")


def _exit_if_worker_killed(sess, job_id, label):
    if sess.worker_killed(job_id):
        log, _ = sess.get_log(job_id)
        print(f"{label}: the compute worker was killed, most likely for running out of "
              f"memory:\n{log}", file=sys.stderr)
        raise SystemExit(WORKER_KILLED_EXIT)


def _output_name(args) -> str:
    if args.name:
        return args.name
    stem = Path(args.input.rstrip("/")).name
    for suffix in (".zarr.zip", ".zarr"):
        if stem.endswith(suffix):
            stem = stem[: -len(suffix)]
    return stem or "session"


def _load_recipe_steps(recipe_args: list[str], param_values: dict | None) -> list:
    """Resolved steps of every recipe named, concatenated in the order given — each a
    file path or (fallback) a bundled recipe name. `param_values` fills each recipe's
    $param references (declared defaults apply where a value is absent); a name a
    recipe does not declare is ignored by that recipe, so one mapping can drive a
    chain of them."""
    from app import recipes
    steps = []
    for recipe_arg in recipe_args or []:
        path = Path(recipe_arg)
        if path.is_file():
            recipe = json.loads(path.read_text())
        else:
            recipe = next((r for r in recipes.catalog() if r["name"] == recipe_arg), None)
            if recipe is None:
                names = ", ".join(r["name"] for r in recipes.catalog())
                raise SystemExit(f"recipe {recipe_arg!r} is neither an existing file nor a bundled "
                                 f"recipe. Bundled: {names}")
        steps.extend(recipes.resolve_steps(recipe, param_values))
    return steps


def _open_session(manager, args, reader):
    """Bootstrap a session from a reader (running the read job) or a saved store."""
    resolved_input = str(Path(args.input).resolve())
    if reader is None:  # zarr / spatialdata sentinel: load an existing store
        sess = manager.create_from_load(resolved_input)
        # Like the read bootstrap below, the load runs async on the worker
        # (Session._run_load); wait for it before returning, or the first recipe
        # step gets queued against the placeholder app_state and is silently
        # dropped when the load's app_state replaces it.
        load_id = next(j["job_id"] for j in sess.queue_view() if j["kind"] == "load")
        if _wait(sess, load_id) != "completed":
            log, _ = sess.get_log(load_id)
            raise SystemExit(f"load of {resolved_input} failed:\n{log}")
        return sess
    namespace, function, path_param = reader
    params = {path_param: resolved_input}
    if args.reader_params:
        params.update(json.loads(args.reader_params))
    sess = manager.create_from_read({"namespace": namespace, "function": function, "params": params})
    # The read bootstrap is the session's first (and, here, only) queued job.
    read_id = sess.app_state["compute_history"][-1]["id"]
    if _wait(sess, read_id) != "completed":
        _exit_if_worker_killed(sess, read_id, f"reader {namespace}.{function}")
        log, _ = sess.get_log(read_id)
        raise SystemExit(f"reader {namespace}.{function} failed:\n{log}")
    return sess


def _write_plot(out_dir: Path, index: int, step: dict, figures: dict):
    folder = out_dir / "plots" / f"{index:02d}_{step['namespace']}.{step['function']}"
    folder.mkdir(parents=True, exist_ok=True)
    for fmt, data in (("svg", figures.get("svg")), ("pdf", figures.get("pdf"))):
        if data:
            (folder / f"figure.{fmt}").write_bytes(data)
    return folder


def _apply_display_settings(sess, color_by: str | None, render_mode: str | None) -> None:
    """Point the session's displays at what the analysis produced. `auto_displays`
    builds them when the object is first read, so their `color_by` is whichever
    categorical column the raw data shipped with — a recipe's cluster or neighborhood
    column does not exist yet at that point. Render mode applies to the spatial canvas
    only; an embedding has no cell boundaries to draw."""
    if color_by is None and render_mode is None:
        return
    if color_by is not None:
        from app.transport.arrow import resolve_field
        with sess.lock.reading():
            ad = sess.active_table()
            try:
                resolve_field(ad, color_by)
            except (KeyError, ValueError) as exc:
                raise SystemExit(f"--display-color-by {color_by!r} does not name a field of "
                                 f"the analysed data ({exc}); obs holds: "
                                 f"{', '.join(ad.obs.columns)}")
    for display in list(sess.app_state["displays"]):
        encoding = dict(display["encoding"])
        if color_by is not None:
            encoding["color_by"] = color_by
        if render_mode is not None and display["type"] == "spatial_canvas":
            encoding["render_mode"] = render_mode
        sess.update_display(display["id"], {**display, "encoding": encoding})


def _run_steps(sess, steps: list, out_dir: Path) -> tuple[int, list[str]]:
    """Run every step in order, whatever happens to any one of them, returning
    (plots written, labels of the steps that failed).

    A step that fails is left in the session's history as `failed` with its captured
    log — the interactive app's keep-in-history model (DESIGN §6.1) — and the next step
    runs. That is safe because a failed call commits nothing: it ran on a pickled copy
    in the compute subprocess (registry/kernel.py) and `_run_call` returns before the
    write lock, so the remaining steps see exactly the object the last successful step
    left behind. The log travels into the output checkpoint (`logs/<job_id>.log.gz`, via
    `save_spatialdata`), so reopening it in the app shows the failure and its log the
    same way the live session did. A step whose compute worker was killed ends the run
    instead (exit WORKER_KILLED_EXIT): with more memory it would have succeeded."""
    plots_written = 0
    failed = []
    for i, step in enumerate(steps, start=1):
        label = f"{step['namespace']}.{step['function']}"
        try:
            job_id = sess.enqueue_descriptor(step)
        except RuntimeError as e:
            # The session refused the descriptor outright (a read step whose path lies
            # outside the data root). It never became a job, so there is no history
            # record to mark failed — this failure is reported here only.
            failed.append(f"{i:02d} {label}")
            print(f"[{i:02d}] {label} rejected: {e}")
            continue
        status = _wait(sess, job_id)
        if status in ("failed", "cancelled"):
            _exit_if_worker_killed(sess, job_id, f"[{i:02d}] {label}")
            log, _ = sess.get_log(job_id)
            failed.append(f"{i:02d} {label}")
            print(f"[{i:02d}] {label} {status}; kept in history, running the next step. Log:")
            print(log or f"(no log captured for {label})")
            continue
        if status == "drawn" and job_id in sess.plot_figures:
            folder = _write_plot(out_dir, i, step, sess.plot_figures[job_id])
            plots_written += 1
            print(f"[{i:02d}] {label} drawn -> {folder}")
        else:
            print(f"[{i:02d}] {label} {status}")
    return plots_written, failed


def main(argv=None) -> int:
    args = _parse_args(sys.argv[1:] if argv is None else argv)

    # Env must be set BEFORE importing app.config (Config reads it at import time).
    # SDS_DATA_DIR makes the input readable past the server's data-root allowlist and
    # is where ingest raster tiling caches; the output checkpoint is saved directly to
    # --output (staged next to it). Offline runs are single-shot and single-tenant, so
    # lift the memory/session admission limits unless the caller pinned them.
    out_dir = Path(args.output).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    os.environ["SDS_DATA_DIR"] = str(Path(args.input).resolve().parent)
    os.environ.setdefault("SDS_CONTAINER_MEM_MB", "65536")
    os.environ.setdefault("SDS_MAX_SESSIONS", "64")
    # Steps run one at a time, so a second compute worker would only import and compile
    # the libraries again.
    os.environ.setdefault("SDS_COMPUTE_POOL_WORKERS", "1")

    from app.registry.introspect import REGISTRY
    from app.sessions.manager import SessionManager
    from app.persistence.store import save_spatialdata

    REGISTRY.build()

    if args.list_parsers:
        for name in _read_entries(REGISTRY) + list(ZARR_PARSERS):
            print(name)
        return 0

    reader = None if args.parser in ZARR_PARSERS else _resolve_reader(REGISTRY, args.parser)
    param_values = json.loads(args.recipe_params) if args.recipe_params else None
    steps = _load_recipe_steps(args.recipe, param_values)

    manager = SessionManager(REGISTRY)
    sess = _open_session(manager, args, reader)
    print(f"[ok] loaded via {args.parser}: {args.input}")
    name = _output_name(args)
    # Recorded inside the object, so a checkpoint named for its place in an output tree
    # still reopens as the dataset it holds (Session._run_load adopts it back). Left alone
    # when unset, so loading a store and re-saving it keeps the name it came with.
    if args.session_name:
        sess.rename(args.session_name)
    try:
        plots_written, failed_steps = _run_steps(sess, steps, out_dir)
        # The embedding a recipe computes does not exist when the read bootstrap builds
        # the session's displays, so the checkpoint would carry no embedding canvas —
        # and nobody can add one in the serverless viewer, which is read-only. Fill in
        # whatever is still missing now that the analysis has run.
        with sess.lock.writing():
            manager.auto_displays(sess)
        _apply_display_settings(sess, args.display_color_by, args.display_render_mode)
        # Save directly rather than through the queued save job, whose write-path guard
        # (within_data_dir) is a multi-tenant server concern; offline output goes
        # wherever the caller asked.
        with sess.lock.reading():
            figures, warning = sess.figures_to_persist()
            if warning:
                print(f"[warn] {warning}", file=sys.stderr)
            # The records a loaded store came with carry no inline log; each save copies
            # theirs over from that store, as Session._write_checkpoint does.
            log_store = sess.extract_dir or sess.store_path
            # hash_name: these are auto-named checkpoints, so each carries a hash of its
            # own contents the way the app's saves do — a load then verifies the file was
            # not altered or truncated in transit. The written path comes back from the
            # save, since the hash is only known once the bytes are.
            written = [save_spatialdata(sess.sdata, str(out_dir / f"{name}.zarr.zip"),
                                        sess.app_state, hash_name=True, figures=figures,
                                        log_store=log_store, source_files=sess.source_files)]
            if args.lowres_max_image_mb is not None:
                lowres_name = args.lowres_name or f"{name}.lowres"
                written.append(save_spatialdata(
                    sess.sdata, str(out_dir / f"{lowres_name}.zarr.zip"), sess.app_state,
                    hash_name=True, max_image_mb=args.lowres_max_image_mb, figures=figures,
                    log_store=log_store, source_files=sess.source_files))
    finally:
        sess.shutdown()

    print(f"\n[ok] ran {len(steps)} step(s), wrote {plots_written} plot(s)")
    if failed_steps:
        print(f"[warn] {len(failed_steps)} of {len(steps)} step(s) failed; each is saved as a "
              f"`failed` history entry with its log, inspectable in the app:")
        for label in failed_steps:
            print(f"[warn]   {label}")
    for saved in written:
        print(f"[ok] saved {saved} ({os.path.getsize(saved) / 1e6:.1f} MB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
