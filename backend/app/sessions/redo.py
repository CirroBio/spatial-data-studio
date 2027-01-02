"""What to say of steps that were recorded as completed but left the values as they were, and of
what was made after them.

frontend/src/lib/savedResults.ts has the same rule and words, for the notices a person sees (also
in the viewer, which has no backend); frontend/src/lib/savedResults.cases.json holds the two to
each other."""
import datetime
from typing import NamedTuple

from . import appstate
from .appstate import REWRITING_STEPS, rewritten, step_key

NORMALIZE, LOG, SCALE, REGRESS_OUT = "sc.pp.normalize_total", "sc.pp.log1p", "sc.pp.scale", "sc.pp.regress_out"
VARIABLE_GENES, PCA, NEIGHBORS = "sc.pp.highly_variable_genes", "sc.pp.pca", "sc.pp.neighbors"
CLUSTERS, MARKERS = "custom.leiden", "sc.tl.rank_genes_groups"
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
    NEIGHBORS: _on_rep,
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

# The steps of a plain analysis: those that can't come later than each, and the one whose result
# it takes, without which it would take an older one or make its own.
PLAIN = {
    NORMALIZE: ([], None),
    LOG: ([NORMALIZE], None),
    SCALE: ([NORMALIZE, LOG], None),
    REGRESS_OUT: ([NORMALIZE, LOG], None),
    VARIABLE_GENES: ([NORMALIZE, LOG], None),
    PCA: ([NORMALIZE, LOG, VARIABLE_GENES], None),
    NEIGHBORS: ([NORMALIZE, LOG, VARIABLE_GENES], PCA),
    CLUSTERS: ([NORMALIZE, LOG, VARIABLE_GENES, PCA], NEIGHBORS),
    "sc.tl.umap": ([NORMALIZE, LOG, VARIABLE_GENES, PCA], NEIGHBORS),
    "sc.tl.tsne": ([NORMALIZE, LOG, VARIABLE_GENES], PCA),
    MARKERS: ([NORMALIZE, LOG, VARIABLE_GENES, CLUSTERS], None),
}
# What a setting that points a step at other values, or its result elsewhere, may be in one.
PLAIN_SETTINGS = {"use_rep": ["X_pca"], "neighbors_key": ["neighbors"], "init_pos": ["spectral", "random"],
                  "subset": [False], "inplace": [True], "mask_var": ["highly_variable"]}


def _reads(rec: dict) -> bool:
    return step_key(rec) in READS and bool(READS[step_key(rec)](rec["params"]))


def _is_plain(history: list, first: int) -> bool:
    """Whether the steps from `first` on give what a fresh analysis does when they run again as
    they did: each is one of a plain analysis, and ran once and after what it needs."""
    keys = [step_key(rec) for rec in history]
    for i, (rec, key) in enumerate(zip(history, keys)):
        if key not in PLAIN:
            if i < first:
                continue
            return False
        params = rec["params"]
        not_later, needs = PLAIN[key]
        if key == VARIABLE_GENES and not _reads(rec):  # of the counts
            if i >= first:
                return False
            not_later = []
        settings = [each for value in params.values() for each in (value if isinstance(value, list) else [value])]
        if (rewritten(rec) != MATRIX or keys.count(key) > 1
                or any(params.get(name) not in (None, "", *usual) for name, usual in PLAIN_SETTINGS.items())
                or (key in (PCA, NEIGHBORS) and params.get("key_added"))
                or (needs and needs not in keys[:i])
                or any(later in not_later for later in keys[i:])
                or any(column in settings for later in history[i + 1:] for column in later["structural_diff"].get("obs", []))):
            return False
    return True


class Review(NamedTuple):
    history: list
    idle: set       # the ids of the steps that did nothing
    first: int      # the place of the first of them
    start: int      # where the steps that have changed the values since begin,
    end: int        # and where those of them that repeat the ones of the list end
    done: bool
    left: list | None  # the steps still to repeat; None to start anew
    guessed: bool   # whether nothing says so of the first runs, only that they ran again

    def replaced(self, key: str, until: int | None = None) -> bool:
        """Whether a step has run again by `until`, in a file that was put right in another way
        than by repeating the list, with no word of what its first runs did."""
        return self.guessed and self.left is None and any(step_key(rec) == key for rec in self.history[self.start:until])


def review(compute_history: list, target: tuple) -> Review | None:
    """What came of the steps that left `target` as it was; None when none did."""
    ran = [rec for rec in compute_history if rec["status"] == "completed"]
    imports = [i for i, rec in enumerate(ran) if appstate.brings_matrix(rec)]
    history = [rec for rec in ran[imports[-1] + 1 if imports else 0:] if rec["namespace"] not in ("io", "read")]
    rewriting = [rec for rec in history if step_key(rec) in REWRITING_STEPS and rewritten(rec) == target]
    idle = {rec["id"] for rec in rewriting if appstate.left_unchanged(rec)}
    # A version from 1.10.0 on may have run them again, with nothing to say of the first runs.
    keys = [step_key(rec) for rec in rewriting]
    again = next((i for i, rec in enumerate(rewriting) if rec["id"] not in idle and keys[i] in keys[:i]), 0)
    guessed = target == MATRIX and any(rec["id"] not in idle for rec in rewriting[:again]) and all(
        rec["id"] in idle or (keys[i] not in rec["library_versions"] and keys[i] in keys[again:])
        for i, rec in enumerate(rewriting[:again]))
    if guessed:
        idle |= {rec["id"] for rec in rewriting[:again]}
    if not idle:
        return None

    # Up to the first that has changed the values since, what is to be repeated; from there on,
    # the repeating of it.
    changed = {rec["id"] for rec in rewriting} - idle
    first = next(i for i, rec in enumerate(history) if rec["id"] in idle)
    start = next((i for i, rec in enumerate(history) if i > first and rec["id"] in changed), len(history))
    since = history[start:]
    steps = history[first:start] if target == MATRIX and _is_plain(history[:start], first) else None
    repeated = 0
    for step, rec in zip(steps or [], since):
        if rec["id"] in idle or step_key(rec) != step_key(step) or rec["params"] != step["params"]:
            break
        repeated += 1
    done = steps is not None and repeated == len(steps)
    left = steps[repeated:] if steps is not None and (done or repeated == len(since)) else None
    return Review(history, idle, first, start, start + repeated, done, left, guessed)


def _listed(steps: list) -> str:
    *names, last = dict.fromkeys(step_key(rec) for rec in steps)
    return f"{', '.join(names)} and {last}" if names else last


def _advice(left: list | None) -> str:
    if not left:
        return "To be sure of a right result, start a new analysis from the original data (New session, in the menu)."
    steps = ", ".join(step_key(rec) for rec in left)
    if len(left) == 1:
        return f"Run {steps} again, with the same settings and before anything else."
    return f"Run these again, with the same settings, in this order and with nothing in between: {steps}."


def _text(target: tuple, what: str, advice: str) -> str:
    if target != MATRIX:
        return (f"{what} Versions 1.23.0 and earlier could record such steps as completed without changing the layer "
                f"or embedding. {advice}")
    return (f"{what} Versions 1.9.0 and earlier recorded such steps as completed without changing the data. {advice} "
            "If the raw values were put back on purpose, nothing is wrong.")


def _without(target: tuple, steps: list, verb: str) -> str:
    if target != MATRIX:
        return f"This may {verb} “{target[1]}” without {_listed(steps)}, which ran before it but did nothing."
    return f"This may {verb} raw values: {_listed(steps)} ran before it, but may have done nothing."


def step_fault(rec: dict, compute_history: list) -> str | None:
    """What to know about a step that may have left what it rewrites as it was, or that may have
    read it so; None when nothing."""
    target = rewritten(rec)
    found = review(compute_history, target) if step_key(rec) in REWRITING_STEPS or _reads(rec) else None
    at = next((i for i, step in enumerate(found.history) if step["id"] == rec["id"]), -1) if found else -1
    if at < 0 or found.done or at < found.first or found.start <= at < found.end or found.replaced(step_key(rec)):
        return None
    if rec["id"] in found.idle:
        what = "This may have done nothing." if target == MATRIX else f"This did nothing to “{target[1]}”."
    else:
        what = _without(target, [step for step in found.history[:at] if step["id"] in found.idle], "have read")
    return _text(target, what, _advice(found.left))


def figure_fault(plot: dict, compute_history: list) -> str | None:
    """The same for a figure that shows those values."""
    draws_markers = step_key(plot).startswith("sc.pl.rank_genes_groups_")
    if plot["status"] not in ("drawn", "invalidated") or not (
            draws_markers or any(ref.startswith("X:") for ref in plot.get("references", []))):
        return None
    target = rewritten(plot)
    found = review(compute_history, target)
    if found is None:
        return None
    # As the steps stood when it was drawn.
    at = len(found.history)
    if plot.get("started_at"):
        drawn = datetime.datetime.fromisoformat(plot["started_at"])
        at = next((i for i, rec in enumerate(found.history) if rec.get("finished_at")
                   and datetime.datetime.fromisoformat(rec["finished_at"]) > drawn), at)
    if at <= found.first or (found.done and at >= found.end) or all(
            found.replaced(step_key(rec), at) for rec in found.history if rec["id"] in found.idle):
        return None
    # Drawn again, it would show what a later step has made of the values.
    changed = any(step_key(rec) in REWRITING_STEPS and rewritten(rec) == target
                  for i, rec in enumerate(found.history) if i >= at and not found.start <= i < found.end)
    if changed or (not found.done and not found.left):
        advice = _advice(None)
    else:
        # The first drawing left the tree it orders the groups by, which fits those of then.
        tree = draws_markers and plot["params"].get("dendrogram") is not False
        draw = f"{'run sc.tl.dendrogram for the same groups and ' if tree else ''}draw this again."
        advice = f"{draw[0].upper()}{draw[1:]}" if found.done else f"{_advice(found.left)} Then {draw}"
    return _text(target, _without(target, [rec for rec in found.history[:at] if rec["id"] in found.idle], "show"), advice)
