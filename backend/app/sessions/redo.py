"""What to repeat after steps that were recorded as completed but left the values as they were.

`review` in frontend/src/lib/savedResults.ts has the same rules, for the notices a person sees
(also in the viewer, which has no backend); frontend/src/lib/savedResults.cases.json holds the
two to each other."""
import datetime
import math
from typing import NamedTuple

from . import appstate
from .appstate import CENTERING_STEPS, REWRITING_STEPS, rewritten, step_key

MARKERS, PCA, VARIABLE_GENES = "sc.tl.rank_genes_groups", "sc.pp.pca", "sc.pp.highly_variable_genes"
MATRIX = ("X", None)


def _not_raw(params: dict) -> bool:
    return params.get("use_raw") is not True


def _on_rep(params: dict) -> bool:
    return params.get("use_rep") == "X"


# The steps that expect normalized values in what they read, and when they read it. Not those
# that take counts, or that normalize a copy of their own.
READS = {
    VARIABLE_GENES: lambda p: not str(p.get("flavor")).startswith("seurat_v3"),
    PCA: lambda p: True,
    "sc.pp.neighbors": _on_rep,
    "sc.tl.tsne": _on_rep,
    MARKERS: _not_raw,
    "sc.tl.filter_rank_genes_groups": _not_raw,
    "sc.tl.score_genes": _not_raw,
    "sc.tl.score_genes_cell_cycle": _not_raw,
    "gr.spatial_autocorr": lambda p: _not_raw(p) and (p.get("attr") or "X") == "X",
    "gr.sepal": _not_raw,
    "gr.ligrec": lambda p: p.get("use_raw") is False,
    "gr.calculate_niche": lambda p: p.get("flavor") == "utag" or (p.get("flavor") == "cellcharter" and not p.get("use_rep")),
    "custom.region_feature_kruskal": lambda p: True,
    "custom.celltypist_annotate": lambda p: p.get("normalize") is False,
}


class Review(NamedTuple):
    """`marked`: the ids of the entries that are wrong, each with the steps it ran without.
    `plan`: what to repeat, in order; None when repeating steps can't put it right. `gone`: the
    ids of the figures whose values a later step has changed since."""
    marked: dict
    plan: list | None
    gone: set


def _is_step(rec: dict) -> bool:
    return rec["status"] == "completed"


def _draws_markers(rec: dict) -> bool:
    return step_key(rec).startswith("sc.pl.rank_genes_groups_")


def _shows_values(plot: dict) -> bool:
    return plot["status"] in ("drawn", "invalidated") and (
        _draws_markers(plot) or any(ref.startswith("X:") for ref in plot.get("references", [])))


def _replaces(later: dict, rec: dict) -> bool:
    """Whether `later` wrote everything `rec` did, so nothing of `rec` is left."""
    if not (_is_step(later) and _is_step(rec) and step_key(later) == step_key(rec) and rewritten(later) == rewritten(rec)):
        return False
    wrote = later.get("structural_diff") or {}
    return later["params"] == rec["params"] or all(
        name in wrote.get(facet, []) for facet, names in (rec.get("structural_diff") or {}).items() for name in names)


def _with_figures(history: list, plots: list) -> list:
    """The steps, and among them the figures by when they were drawn."""
    entries = list(history)
    for plot in plots:
        at = len(entries)
        if plot.get("started_at"):
            drawn = datetime.datetime.fromisoformat(plot["started_at"])
            at = next((i for i, rec in enumerate(entries) if _is_step(rec) and rec.get("finished_at")
                       and datetime.datetime.fromisoformat(rec["finished_at"]) > drawn), at)
        entries.insert(at, plot)
    return entries


def _idle(rewriting: list, target: tuple) -> set:
    """The ids of the steps that did nothing, of those that rewrite `target`."""
    idle = {rec["id"] for rec in rewriting if appstate.left_unchanged(rec)}
    # A version from 1.10.0 on may have run them again, with nothing to say of the first runs.
    keys = [step_key(rec) for rec in rewriting]
    again = next((i for i, rec in enumerate(rewriting) if rec["id"] not in idle and keys[i] in keys[:i]), 0)
    if target == MATRIX and all(rec["id"] in idle or (keys[i] not in rec["library_versions"] and keys[i] in keys[again:])
                                for i, rec in enumerate(rewriting[:again])):
        idle |= {rec["id"] for rec in rewriting[:again]}
    return idle


def review(app_state: dict, target: tuple) -> Review:
    """Follow the history to what is left to repeat: each step that changes `target` where it
    first ran, and each result where it last ran."""
    history = [rec for rec in app_state.get("compute_history", []) if rec["status"] == "completed"]
    imports = [i for i, rec in enumerate(history) if appstate.brings_matrix(rec)]
    history = [rec for rec in history[imports[-1] + 1 if imports else 0:] if rec["namespace"] not in ("io", "read")]

    def changes(rec):
        return _is_step(rec) and step_key(rec) in REWRITING_STEPS and rewritten(rec) == target

    def reads(rec):
        return rewritten(rec) == target and (
            not _is_step(rec) or (step_key(rec) in READS and READS[step_key(rec)](rec["params"])))

    idle = _idle([rec for rec in history if changes(rec)], target)
    if not idle:
        return Review({}, [], set())
    history = _with_figures(history, [p for p in app_state.get("plots", []) if rewritten(p) == target and _shows_values(p)])
    by_id = {rec["id"]: rec for rec in history}

    # The steps that did nothing, by name, and the entries made without them: each with its place.
    waiting, wrong, marked = {}, {}, {}
    gone, effective = set(), []
    spoiled = begun = False

    def follows(rec):
        """PCA takes the genes last chosen, and a figure of markers those last found, so
        neither is right before those are."""
        needed = VARIABLE_GENES if step_key(rec) == PCA else MARKERS if _draws_markers(rec) else None
        return next((w for w in reversed(wrong) if step_key(by_id[w]) == needed and reads(by_id[w])), None)

    def place_of(rec_id):
        other = follows(by_id[rec_id])
        return wrong[other] + 0.5 if other and wrong[other] > wrong[rec_id] else wrong[rec_id]

    def waiting_before(place):
        return [key for key, at in waiting.items() if at < place]

    def replaced(rec_id):
        ids = list(wrong)
        return any(_replaces(by_id[later], by_id[rec_id]) for later in ids[ids.index(rec_id) + 1:])

    for at, rec in enumerate(history):
        key, rec_id = step_key(rec), rec["id"]
        if changes(rec):
            if rec_id in idle:
                if key not in effective:
                    waiting.setdefault(key, at)
                continue
            place = waiting.get(key, math.inf)
            if key == "sc.pp.normalize_total" and effective[-1:] == [key]:
                continue
            # Normalizing starts over from the raw values, so an earlier centering is moot.
            if key not in CENTERING_STEPS and key not in effective:
                for step in CENTERING_STEPS.intersection(waiting_before(place)):
                    del waiting[step]
            spoiled = spoiled or bool(waiting_before(place))
            if spoiled:
                wrong[rec_id], marked[rec_id] = at, list(waiting)
                continue
            begun = begun or key in waiting
            waiting.pop(key, None)
            gone |= {w for w in wrong if reads(by_id[w]) and place_of(w) < place}
            effective.append(key)
            continue

        is_read = reads(rec)
        # What is made from other results is repeated with them, though nothing tells that it's wrong.
        if not is_read and (target != MATRIX or rewritten(rec) != MATRIX or not (waiting or wrong)):
            continue
        earlier = [w for w in wrong if _replaces(rec, by_id[w])]
        place = wrong[earlier[-1]] if earlier and earlier[-1] not in gone else math.inf
        missing = waiting_before(place)
        if not spoiled and not missing and not follows(rec) and (
                is_read or all(w in earlier or place_of(w) > place for w in wrong)):
            for w in earlier:
                del wrong[w]
                marked.pop(w, None)
                gone.discard(w)
            continue
        # Once some have been repeated, one that ran too early keeps its place.
        wrong[rec_id] = place if begun and place < math.inf else at
        if is_read:
            marked[rec_id] = list(waiting) if spoiled else missing

    marked |= {rec_id: [] for rec_id in idle if step_key(by_id[rec_id]) in waiting}
    left = [w for w in wrong if w not in gone and not replaced(w)]
    stuck = (spoiled or any(_is_step(by_id[w]) and not replaced(w) for w in gone)
             or any(len(waiting_before(place_of(w))) > len(waiting_before(wrong[w])) for w in left if step_key(by_id[w]) == PCA))
    places = [(at, history[at]) for at in waiting.values()] + [(place_of(w), by_id[w]) for w in left]
    return Review(marked, None if stuck else [rec for _, rec in sorted(places, key=lambda each: each[0])], gone)
