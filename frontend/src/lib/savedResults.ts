// What a result computed before a fix to its function gets wrong, for where the result is
// shown. A step run since carries its function's `revision` (backend/app/registry/base.py)
// in `library_versions`; one without it was run by an earlier version.
import type { AppState, HistEntry, PlotEntry } from '../types';

const PSEUDOBULK = 'custom.pseudobulk_deseq2';
const RUN_AGAIN = 'Run it again, and replace any table or figure made from it.';

/** Each condition column's groups in the column's own order: null for a column that has
 * none now, and no entry for one still being read. */
export type ConditionLevels = ReadonlyMap<string, readonly string[] | null>;

/** What is wrong with an earlier version's completed run of `h`, null when nothing is. */
type Fault = (h: HistEntry, levels: ConditionLevels) => string | null;

// It compared with the condition's first level, whichever reference was chosen.
const pseudobulk: Fault = ({ params }, levels) => {
  const column = String(params.condition_key);
  const order = levels.get(column);
  if (params.shrink === false || order === undefined) return null;
  let tested = String(params.tested_level ?? '').trim();
  let ref = String(params.ref_level ?? '').trim();
  // Left blank, the first by name of two was the reference.
  if (!tested && !ref && order?.length === 2) [ref, tested] = [...order].sort((a, b) => (a < b ? -1 : 1));
  if (!order || !order.includes(tested) || !order.includes(ref)) {
    return `An earlier version ran this. Its fold changes may be reversed, or be against another condition, and “${column}” doesn't say which. If log2FoldChange and stat have opposite signs, they are reversed. The p-values are right. Run it again to be sure.`;
  }
  if (order[0] === ref) return null;
  return order[0] === tested
    ? `An earlier version ran this, and its fold changes are reversed: a gene shown higher in “${tested}” is higher in “${ref}”. The p-values are right. Run it again. In a table exported from it, log2FoldChange has the opposite sign to stat: change it to the same.`
    : `An earlier version ran this and gave its fold changes against “${order[0]}” instead of “${ref}”, so their direction or size is wrong. The p-values are right. ${RUN_AGAIN}`;
};

const FAULTS: Record<string, Fault> = {
  [PSEUDOBULK]: pseudobulk,
  'custom.milo_differential_abundance': () => `An earlier version ran this. Its fold changes can be off where samples have different numbers of cells. ${RUN_AGAIN}`,
  'custom.cellular_neighborhoods': () => `An earlier version ran this. Where the cells have few different mixes of types around them, as with two to four cell types, it could put parts of the tissue that differ in one neighborhood, or split off tiny ones. ${RUN_AGAIN}`,
  'custom.region_feature_kruskal': ({ params }) => `An earlier version ran this and counted cells with no value in “${params.region_key}” as a region of their own. If there are any, its p-values are wrong. ${RUN_AGAIN}`,
};

const keyOf = (entry: HistEntry | PlotEntry) => `${entry.namespace}.${entry.function}`;
const isEarlier = (entry: HistEntry | PlotEntry) => !entry.library_versions[keyOf(entry)];

/** What to know about a completed step an earlier version ran, null when nothing. */
export function computeFault(h: HistEntry, levels: ConditionLevels): string | null {
  return h.status === 'completed' && isEarlier(h) ? FAULTS[keyOf(h)]?.(h, levels) ?? null : null;
}

// Where each step keeps its result when `key_added` is left blank.
const DEFAULT_KEY: Record<string, string> = {
  [PSEUDOBULK]: 'pseudobulk_de', 'custom.milo_differential_abundance': 'milo', 'custom.cellular_neighborhoods': 'cellular_neighborhood', 'custom.region_feature_kruskal': 'region_kruskal',
};

/** The same for a figure drawn from such a step's result, which it names by `key_added`. */
export function plotFault(plot: PlotEntry, { compute_history }: AppState, levels: ConditionLevels): string | null {
  if (plot.status !== 'drawn' || !keyOf(plot).endsWith('_plot')) return null;
  const computeKey = keyOf(plot).slice(0, -'_plot'.length);
  const resultKey = ({ params }: HistEntry | PlotEntry) => params.key_added || DEFAULT_KEY[computeKey];
  const runs = compute_history.filter((h) => keyOf(h) === computeKey && resultKey(h) === resultKey(plot) && h.status === 'completed');
  if (isEarlier(plot)) return runs.map((h) => computeFault(h, levels)).find((fault) => fault !== null) ?? null;
  // The pseudobulk plot step doesn't draw a result whose fold changes are wrong.
  return computeKey === PSEUDOBULK || !runs.length ? null : computeFault(runs[runs.length - 1], levels);
}

/** The condition columns whose order says what is wrong with an earlier pseudobulk run. */
export const conditionColumns = ({ compute_history }: AppState): string[] => [...new Set(
  compute_history.filter((h) => keyOf(h) === PSEUDOBULK && isEarlier(h)).map((h) => String(h.params.condition_key)),
)];

/** What a few genes say of the expression matrix: whether every value is a whole number, as
 * counts are, and the lowest value. */
export interface MatrixValues { whole: boolean; lowest: number }

// The steps that do nothing but rewrite the matrix, a layer or an embedding. Up to v1.9.0 all
// of them were recorded as completed while the matrix stayed as it was, and up to v1.23.0
// while a layer or an embedding did.
const NORMALIZE_TOTAL = 'sc.pp.normalize_total';
const NORMALIZE = new Set([NORMALIZE_TOTAL, 'sc.pp.log1p']);
const SCALE = 'sc.pp.scale';
const REGRESS_OUT = 'sc.pp.regress_out';
const REWRITE = new Set([...NORMALIZE, SCALE, REGRESS_OUT]);
// Marked by the backend when it opened the file (backend/app/sessions/appstate.py), before a
// new step could change what tells.
const MATRIX_UNCHANGED = '0';

type Entry = HistEntry | PlotEntry;
const always = () => true;
const notRaw = ({ params }: Entry) => params.use_raw !== true;
const onRep = ({ params }: Entry) => params.use_rep === 'X';
// The steps that expect normalized values in what they read, and when they read it. Not those
// that take counts, or that normalize a copy of their own.
const READ: Record<string, (h: Entry) => boolean> = {
  'sc.pp.highly_variable_genes': ({ params }) => !String(params.flavor).startsWith('seurat_v3'),
  'sc.pp.pca': always,
  'sc.pp.neighbors': onRep,
  'sc.tl.tsne': onRep,
  'sc.tl.rank_genes_groups': notRaw,
  'sc.tl.filter_rank_genes_groups': notRaw,
  'sc.tl.score_genes': notRaw,
  'sc.tl.score_genes_cell_cycle': notRaw,
  'gr.spatial_autocorr': (h) => notRaw(h) && (h.params.attr ?? 'X') === 'X',
  'gr.sepal': notRaw,
  'gr.ligrec': ({ params }) => params.use_raw === false,
  'gr.calculate_niche': ({ params }) => params.flavor === 'utag' || (params.flavor === 'cellcharter' && !params.use_rep),
  'custom.region_feature_kruskal': always,
  'custom.celltypist_annotate': ({ params }) => params.normalize === false,
};
const MARKERS = 'sc.tl.rank_genes_groups';
const PCA = 'sc.pp.pca';
const VARIABLE_GENES = 'sc.pp.highly_variable_genes';

const MATRIX = 'X';
// What an entry reads or rewrites: the matrix, or the `<facet>:<name>` of a layer or an embedding.
const targetOf = ({ params }: Entry) => (params.layer ? `layers:${params.layer}` : params.obsm ? `obsm:${params.obsm}` : MATRIX);
const completed = (h: HistEntry) => h.status === 'completed';
const rewrites = (h: HistEntry) => completed(h) && REWRITE.has(keyOf(h));
const reads = (h: HistEntry) => completed(h) && !!READ[keyOf(h)]?.(h);
// Its own matrix comes with an import, except with that of a store this app saved, whose
// steps are listed before it.
const imports = (h: HistEntry) => completed(h) && ['io', 'read'].includes(h.namespace) && keyOf(h) !== 'io.read_zarr';
// Centers every gene on zero, which leaves some of its values below it.
const centers = (h: HistEntry) => keyOf(h) === REGRESS_OUT || (keyOf(h) === SCALE && h.params.zero_center !== false);

/** Whether only the values can tell if one of these steps did anything: no backend has said. */
export const asksMatrix = ({ compute_history }: AppState) => compute_history.some((h) => rewrites(h) && targetOf(h) === MATRIX && isEarlier(h));

function didNothing(h: HistEntry, values: MatrixValues | null): boolean {
  const target = targetOf(h);
  if (target !== MATRIX) {
    const [, facet, name] = /^(\w+):(.*)$/s.exec(target)!;
    return isEarlier(h) && !h.structural_diff?.[facet]?.includes(name);
  }
  return h.library_versions[keyOf(h)] === MATRIX_UNCHANGED
    || (isEarlier(h) && !!values && (values.whole || (values.lowest >= 0 && centers(h))));
}

const sameParams = (a: HistEntry, b: HistEntry) => JSON.stringify(a.params) === JSON.stringify(b.params);
// Whether `later` wrote everything `h` did, so nothing of `h` is left.
const replaces = (later: HistEntry, h: HistEntry) => keyOf(later) === keyOf(h) && targetOf(later) === targetOf(h) && (
  sameParams(later, h) || Object.entries(h.structural_diff ?? {}).every(([facet, names]) => names.every((name) => later.structural_diff?.[facet]?.includes(name))));

const lastIndex = <T>(list: T[], test: (item: T, index: number) => boolean) => list.reduce((last, item, i) => (test(item, i) ? i : last), -1);

/** What the history says of the steps that did nothing to what they rewrite. */
function review({ compute_history }: AppState, values: MatrixValues | null) {
  const history = compute_history.filter(completed);
  // By target: the steps that did nothing and have not run again, the first that ran since, and
  // the first that ran without one it needed, after which running that one again no longer helps.
  const open = new Map<string, HistEntry[]>();
  const redone = new Map<string, number>();
  const spoiled = new Map<string, HistEntry>();
  // The steps that did nothing which each step needed first.
  const missing = new Map<HistEntry, HistEntry[]>();
  history.forEach((h, at) => {
    if (imports(h)) for (const each of [open, redone, spoiled]) each.clear();
    const target = targetOf(h);
    const steps = open.get(target) ?? [];
    const before = (index: number) => (index < 0 ? steps : steps.filter((step) => history.indexOf(step) < index));
    const lacks = () => {
      if (spoiled.has(target)) return steps;
      // One that runs again has the place of its earlier run.
      if (!rewrites(h)) return before(lastIndex(history.slice(0, redone.get(target) ?? 0), (first) => replaces(h, first)));
      if (keyOf(h) === NORMALIZE_TOTAL) return [];
      const needed = before(history.findIndex((step) => steps.includes(step) && keyOf(step) === keyOf(h)));
      return needed.filter((step) => !NORMALIZE.has(keyOf(h)) || NORMALIZE.has(keyOf(step)));
    };
    missing.set(h, lacks());
    if (!rewrites(h)) return;
    if (didNothing(h, values)) {
      open.set(target, [...steps, h]);
      return;
    }
    if (steps.length && !redone.has(target)) redone.set(target, at);
    if (missing.get(h)!.length) {
      if (!spoiled.has(target)) spoiled.set(target, h);
      return;
    }
    const left = steps.filter((step) => keyOf(step) !== keyOf(h));
    // Normalizing again starts over from the raw values, so an earlier centering is moot.
    open.set(target, NORMALIZE.has(keyOf(h)) && !left.some((step) => NORMALIZE.has(keyOf(step))) ? [] : left);
  });

  const rewritesOf = (target: string) => history.filter((h) => rewrites(h) && targetOf(h) === target);
  const tookEffect = (target: string) => rewritesOf(target).filter((h) => !didNothing(h, values));
  const isAfter = (h: HistEntry, other: HistEntry) => history.indexOf(h) > history.indexOf(other);
  const replacedAfter = (h: HistEntry, from: HistEntry) => history.some((later) => isAfter(later, from) && !missing.get(later)!.length && replaces(later, h));

  // A version from 1.10.0 on may have put the matrix right, which leaves its steps listed twice
  // with nothing to say of the first, and the results between them of the old values.
  const ranAgainAfter = (h: HistEntry): HistEntry[] => {
    const earlier = rewritesOf(targetOf(h)).filter((step) => isAfter(h, step));
    if (rewrites(h) && earlier.some((step) => keyOf(step) === keyOf(h))) return [];
    const restart = lastIndex(earlier, (step, i) => NORMALIZE.has(keyOf(step)) && earlier.slice(0, i).some((first) => keyOf(first) === keyOf(step)));
    const first = earlier.slice(restart + 1).filter((step) => isEarlier(step) && !didNothing(step, values)).map(keyOf);
    return tookEffect(targetOf(h)).filter((step) => isAfter(step, h) && first.includes(keyOf(step)));
  };
  const isStale = (h: HistEntry) => {
    if (!(rewrites(h) || reads(h)) || (rewrites(h) && didNothing(h, values))) return false;
    if (missing.get(h)!.length) return !replacedAfter(h, h);
    const again = ranAgainAfter(h);
    return again.length > 0 && !replacedAfter(h, again[again.length - 1]);
  };

  // Of the steps that have since changed what is at `target`, the first with no place before
  // `at` in the history: what a step there read is no longer to be had.
  const changedSince = (target: string, at: number): HistEntry | undefined => {
    const before = new Set(rewritesOf(target).filter((step) => history.indexOf(step) < at).map(keyOf));
    const since = tookEffect(target).filter((step) => history.indexOf(step) >= at);
    const restart = lastIndex(since, (step) => NORMALIZE.has(keyOf(step)) && before.has(keyOf(step)));
    return since.slice(restart + 1).find((step) => !before.has(keyOf(step)));
  };

  // PCA takes the genes last chosen, so one from before they were first chosen, from the wrong
  // values, is to run again after that choice: the step it is to follow.
  const followed = (h: HistEntry): HistEntry | undefined => {
    if (keyOf(h) !== PCA) return undefined;
    const genes = history.find((step) => keyOf(step) === VARIABLE_GENES && targetOf(step) === targetOf(h));
    return genes && isAfter(genes, h) && reads(genes) && missing.get(genes)!.length ? genes : undefined;
  };
  const placeOf = (h: HistEntry) => history.indexOf(followed(h) ?? h) + (followed(h) ? 0.5 : 0);

  /** The step to run again first, and the one whose change has to be undone for that. */
  const redo = (target: string): { first: HistEntry; undo: HistEntry | undefined } | null => {
    const stale = history.filter((h) => targetOf(h) === target && isStale(h));
    const lacked = stale.flatMap((h) => missing.get(h)!).filter((step) => !tookEffect(target).some((later) => isAfter(later, step) && keyOf(later) === keyOf(step)));
    const steps = new Set([...open.get(target) ?? [], ...stale, ...lacked]);
    const [first] = [...steps].sort((a, b) => placeOf(a) - placeOf(b));
    return first ? { first, undo: spoiled.get(target) ?? changedSince(target, placeOf(first) + 1) } : null;
  };

  const openAt = (target: string) => open.get(target) ?? [];
  return {
    history, missing, isStale, ranAgainAfter, changedSince, followed, redo, rewritesOf, tookEffect, openAt,
    isOpen: (h: HistEntry) => openAt(targetOf(h)).includes(h),
  };
}
type Review = ReturnType<typeof review>;

const listed = (names: string[]) => [...new Set(names)].join(', ').replace(/, ([^,]*)$/, ' and $1');
const named = (steps: HistEntry[]) => listed(steps.map(keyOf));
const inQuotes = (target: string) => `“${target.slice(target.indexOf(':') + 1)}”`;
const withTarget = (h: HistEntry) => keyOf(h) + (targetOf(h) === MATRIX ? '' : ` on ${inQuotes(targetOf(h))}`);
const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth'];
/** The step, and which run of it when the history lists several. */
const runOf = (h: HistEntry, { history }: Review) => {
  const runs = history.filter((each) => keyOf(each) === keyOf(h) && targetOf(each) === targetOf(h));
  return runs.length > 1 ? `the ${ORDINALS[runs.indexOf(h)] ?? `${runs.indexOf(h) + 1}th`} run of ${withTarget(h)}` : withTarget(h);
};

/** What to run again to put `target` right, on the page of `h`; null when nothing is left to. */
function advice(target: string, of: Review, h?: HistEntry): string | null {
  const plan = of.redo(target);
  if (!plan) return null;
  const { first, undo } = plan;
  const now = undo ? of.history.slice(0, of.history.indexOf(undo)) : of.history;
  // What a normalization of something else did is not to be done twice.
  const done = now.filter((step) => NORMALIZE.has(keyOf(step)) && targetOf(step) !== target && of.history.indexOf(step) > of.history.indexOf(first)
    && of.tookEffect(targetOf(step)).includes(step));
  const pcaFirst = now.some((step) => {
    const genes = targetOf(step) === target && of.followed(step);
    return genes && now.includes(genes) && (undo || of.isStale(genes));
  });
  const run = `${first === h ? 'this' : withTarget(first)} again`;
  const start = undo ? `${undo === h ? 'This' : withTarget(undo)} has changed the values since, so open the data from before ${runOf(undo, of)}. There, run ${run}` : `Run ${run}`;
  return `${start}, then every step that first ran after ${of.followed(first) ? VARIABLE_GENES : 'it'}${target === MATRIX ? '' : ` and used ${inQuotes(target)} or a result made from it`}, once each and in the order they first ran.${
    target === MATRIX && done.length ? ` Leave out ${listed(done.map(withTarget))}, which has already been done.` : ''}${
    pcaFirst ? ` But run ${PCA} after ${VARIABLE_GENES}, since it uses the genes that last chose.` : ''}`;
}

const recordedBy = (target: string) => (target === MATRIX
  ? 'Versions 1.9.0 and earlier recorded such steps as completed without changing the data.'
  : 'Versions 1.23.0 and earlier could record such steps as completed without changing the layer or embedding.');
// The record of a layer's or an embedding's step says for certain that it did nothing.
const onPurpose = (target: string) => (target === MATRIX ? ' If the raw values were put back on purpose, nothing is wrong.' : '');
const lacking = (target: string, steps: HistEntry[], verb: 'read' | 'show') => `${target === MATRIX
  ? `This may ${verb === 'read' ? 'have read' : 'show'} raw values: ${named(steps)} ran before it, but may have done nothing.`
  : `This ${verb === 'read' ? 'read' : 'shows'} ${inQuotes(target)} without ${named(steps)}, which ran before it but did nothing.`} ${recordedBy(target)}`;

/** What to know about a step that may have left what it rewrites as it was, or that may have
 * read it so; null when nothing. */
export function matrixFault(h: HistEntry, state: AppState, values: MatrixValues | null): string | null {
  if (!(rewrites(h) || reads(h))) return null;
  const target = targetOf(h);
  const of = review(state, values);
  if (of.isOpen(h)) return `This ${target === MATRIX ? 'may have done nothing' : `did nothing to ${inQuotes(target)}`}. ${recordedBy(target)} ${advice(target, of, h)}${onPurpose(target)}`;
  if (!of.isStale(h)) return null;
  const missing = of.missing.get(h)!;
  return missing.length
    ? `${lacking(target, missing, 'read')} ${advice(target, of, h)}${onPurpose(target)}`
    : `${named(of.ranAgainAfter(h))} ran again after this, so this may be of the values from before. ${advice(target, of, h)}`;
}

/** The same for a figure that shows those values. */
export function matrixPlotFault(plot: PlotEntry, state: AppState, values: MatrixValues | null): string | null {
  const ofMarkers = keyOf(plot).startsWith('sc.pl.rank_genes_groups_');
  if (!['drawn', 'invalidated'].includes(plot.status) || !(ofMarkers || plot.references.some((ref) => ref.startsWith('X:')))) return null;
  const target = targetOf(plot);
  // As they stood when it was drawn.
  const drawnAt = plot.started_at ? Date.parse(plot.started_at) : Infinity;
  const then = review({ ...state, compute_history: state.compute_history.filter((h) => !h.finished_at || Date.parse(h.finished_at) <= drawnAt) }, values);
  const markers = ofMarkers ? then.history.filter((h) => keyOf(h) === MARKERS).pop() : undefined;
  const missing = then.openAt(target).length || !markers ? then.openAt(target) : then.missing.get(markers)!;
  if (!missing.length) return null;
  const of = review(state, values);
  const redrawn = () => {
    const undo = of.changedSince(target, then.history.length);
    if (undo && !of.redo(target)?.undo) return `${withTarget(undo)} has changed the values since, so open the data from before ${runOf(undo, of)}, and draw this again there.`;
    const steps = advice(target, of);
    // Where it was drawn, a later step had not yet changed the values.
    const next = of.rewritesOf(target).find((step) => of.history.indexOf(step) >= then.history.length && !then.rewritesOf(target).some((first) => keyOf(first) === keyOf(step)));
    const draw = `draw this again${next ? `, before ${withTarget(next)}` : ''}.`;
    return steps ? `${steps} Then ${draw}` : `D${draw.slice(1)}`;
  };
  return `${lacking(target, missing, 'show')} ${redrawn()}${onPurpose(target)}`;
}
