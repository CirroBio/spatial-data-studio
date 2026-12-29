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
const NORMALIZE = new Set(['sc.pp.normalize_total', 'sc.pp.log1p']);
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

// Of the steps that did nothing, `steps`, those that a run of `h` needs first: running them
// again in order, from the raw values on, is what puts them right.
function neededFirst(h: HistEntry, steps: HistEntry[]): HistEntry[] {
  if (!rewrites(h)) return steps;
  const own = steps.findIndex((step) => keyOf(step) === keyOf(h));
  return steps.slice(0, own < 0 ? undefined : own).filter((step) => !NORMALIZE.has(keyOf(h)) || NORMALIZE.has(keyOf(step)));
}

/** The steps that did nothing and have not been put right: those that each step needed first,
 * those left after the last, and the step that ran without them and so changed what they have to
 * start from, after which running them again no longer helps. */
function undone(state: AppState, values: MatrixValues | null) {
  const open = new Map<string, HistEntry[]>();
  const spoiled = new Map<string, HistEntry>();
  const before = new Map<HistEntry, HistEntry[]>();
  for (const h of state.compute_history.filter(completed)) {
    if (imports(h)) {
      open.clear();
      spoiled.clear();
    }
    const target = targetOf(h);
    const steps = open.get(target) ?? [];
    const missing = spoiled.has(target) ? steps : neededFirst(h, steps);
    before.set(h, missing);
    if (!rewrites(h)) continue;
    if (didNothing(h, values)) {
      open.set(target, [...steps, h]);
    } else if (missing.length) {
      if (!spoiled.has(target)) spoiled.set(target, h);
    } else {
      const left = steps.filter((step) => keyOf(step) !== keyOf(h));
      // Normalizing again starts over from the raw values, so an earlier centering is moot.
      open.set(target, NORMALIZE.has(keyOf(h)) && !left.some((step) => NORMALIZE.has(keyOf(step))) ? [] : left);
    }
  }
  return { before, now: (target: string) => open.get(target) ?? [], spoiledBy: (target: string) => spoiled.get(target) };
}

const named = (steps: HistEntry[]) => [...new Set(steps.map(keyOf))].join(', ').replace(/, ([^,]*)$/, ' and $1');
const runAgain = (steps: HistEntry[], spoiledBy: HistEntry | undefined) => {
  const inOrder = new Set(steps.map(keyOf)).size > 1 ? ', in that order' : '';
  return spoiledBy
    ? `${keyOf(spoiledBy)} has changed the values since, so running ${named(steps)} again here won't put them right. Open the data from before ${keyOf(spoiledBy)}, and run ${named(steps)} there${inOrder}, then every step after.`
    : `Run ${named(steps)} again${inOrder}, then every step after.`;
};
const inQuotes = (target: string) => `“${target.slice(target.indexOf(':') + 1)}”`;
const recordedBy = (target: string) => (target === MATRIX
  ? 'Versions 1.9.0 and earlier recorded such steps as completed without changing the data.'
  : 'Versions 1.23.0 and earlier could record such steps as completed without changing the layer or embedding.');
// The record of a layer's or an embedding's step says for certain that it did nothing.
const onPurpose = (target: string) => (target === MATRIX ? ' If the raw values were put back on purpose, nothing is wrong.' : '');
const lacking = (target: string, steps: HistEntry[], verb: 'read' | 'show') => `${target === MATRIX
  ? `This may ${verb === 'read' ? 'have read' : 'show'} raw values: ${named(steps)} ran before it, but may have done nothing.`
  : `This ${verb === 'read' ? 'read' : 'shows'} ${inQuotes(target)} without ${named(steps)}, which ran before it but did nothing.`} ${recordedBy(target)}`;

const sameParams = (a: HistEntry, b: HistEntry) => JSON.stringify(a.params) === JSON.stringify(b.params);
// Whether `later` wrote everything `h` did, so nothing of `h` is left.
const replaces = (later: HistEntry, h: HistEntry) => keyOf(later) === keyOf(h) && targetOf(later) === targetOf(h) && (
  sameParams(later, h) || Object.entries(h.structural_diff ?? {}).every(([facet, names]) => names.every((name) => later.structural_diff?.[facet]?.includes(name))));

/** What to know about a step that may have left what it rewrites as it was, or that may have
 * read it so; null when nothing. */
export function matrixFault(h: HistEntry, state: AppState, values: MatrixValues | null): string | null {
  if (!(rewrites(h) || reads(h))) return null;
  const target = targetOf(h);
  const { before, now, spoiledBy } = undone(state, values);
  const open = now(target);
  if (rewrites(h) && didNothing(h, values)) {
    return !open.includes(h) ? null
      : `This ${target === MATRIX ? 'may have done nothing' : `did nothing to ${inQuotes(target)}`}. ${recordedBy(target)} ${runAgain(open, spoiledBy(target))}${onPurpose(target)}`;
  }

  const { compute_history } = state;
  const at = compute_history.indexOf(h);
  const replacedAfter = (index: number) => compute_history.slice(index + 1).some((later) => completed(later) && !before.get(later)!.length && replaces(later, h));
  const missing = before.get(h)!;
  if (missing.length) {
    return replacedAfter(at) ? null
      : `${lacking(target, missing, 'read')} ${open.length ? runAgain(open, spoiledBy(target)) : 'They have run again since. Run this again too, then every step after it.'}${onPurpose(target)}`;
  }

  // A version from 1.10.0 on may have put the matrix right, which leaves its steps listed
  // twice with nothing to say of the first, and this result of the old values.
  const steps = compute_history.filter((step) => rewrites(step) && targetOf(step) === target);
  const isBefore = (step: HistEntry) => compute_history.indexOf(step) < at;
  if (rewrites(h) && steps.some((step) => isBefore(step) && keyOf(step) === keyOf(h))) return null;
  const again = steps.filter((step) => !isBefore(step) && steps.some((first) => isBefore(first) && keyOf(first) === keyOf(step)));
  return !again.length || replacedAfter(compute_history.indexOf(again[again.length - 1])) ? null
    : `${named(again)} ran again after this, so this is of the values from before. Run it again, then every step after it.`;
}

/** The same for a figure that shows those values. */
export function matrixPlotFault(plot: PlotEntry, state: AppState, values: MatrixValues | null): string | null {
  const ofMarkers = keyOf(plot).startsWith('sc.pl.rank_genes_groups_');
  if (!['drawn', 'invalidated'].includes(plot.status) || !(ofMarkers || plot.references.some((ref) => ref.startsWith('X:')))) return null;
  const target = targetOf(plot);
  // As they stood when it was drawn.
  const drawnAt = plot.started_at ? Date.parse(plot.started_at) : Infinity;
  const compute_history = state.compute_history.filter((h) => !h.finished_at || Date.parse(h.finished_at) <= drawnAt);
  const { before, now } = undone({ ...state, compute_history }, values);
  const markers = ofMarkers ? compute_history.filter((h) => completed(h) && keyOf(h) === MARKERS).pop() : undefined;
  const missing = now(target).length || !markers ? now(target) : before.get(markers)!;
  if (!missing.length) return null;
  const today = undone(state, values);
  const open = today.now(target);
  return `${lacking(target, missing, 'show')} ${open.length ? runAgain(open, today.spoiledBy(target)) : 'They have run again since.'} Then draw this again.${onPurpose(target)}`;
}
