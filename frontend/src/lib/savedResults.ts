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
const NORMALIZE = 'sc.pp.normalize_total';
const LOG = 'sc.pp.log1p';
const SCALE = 'sc.pp.scale';
const REGRESS_OUT = 'sc.pp.regress_out';
const REWRITE = new Set([NORMALIZE, LOG, SCALE, REGRESS_OUT]);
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
const VARIABLE_GENES = 'sc.pp.highly_variable_genes';
const PCA = 'sc.pp.pca';
const NEIGHBORS = 'sc.pp.neighbors';
const CLUSTERS = 'custom.leiden';
// The steps of a plain analysis: `after`, those that can't come later than it, and `needs`, the
// one whose result it takes, without which it would take an older one or make its own.
const PLAIN: Record<string, { after: string[]; needs?: string }> = {
  [NORMALIZE]: { after: [] },
  [LOG]: { after: [NORMALIZE] },
  [SCALE]: { after: [NORMALIZE, LOG] },
  [REGRESS_OUT]: { after: [NORMALIZE, LOG] },
  [VARIABLE_GENES]: { after: [NORMALIZE, LOG] },
  [PCA]: { after: [NORMALIZE, LOG, VARIABLE_GENES] },
  [NEIGHBORS]: { after: [NORMALIZE, LOG, VARIABLE_GENES], needs: PCA },
  [CLUSTERS]: { after: [NORMALIZE, LOG, VARIABLE_GENES, PCA], needs: NEIGHBORS },
  'sc.tl.umap': { after: [NORMALIZE, LOG, VARIABLE_GENES, PCA], needs: NEIGHBORS },
  'sc.tl.tsne': { after: [NORMALIZE, LOG, VARIABLE_GENES], needs: PCA },
  'sc.tl.rank_genes_groups': { after: [NORMALIZE, LOG, VARIABLE_GENES, CLUSTERS] },
};
// What a setting that points a step at other values, or its result elsewhere, may be in one.
const PLAIN_SETTINGS: Record<string, unknown[]> = {
  use_rep: ['X_pca'], neighbors_key: ['neighbors'], init_pos: ['spectral', 'random'], subset: [false], inplace: [true], mask_var: ['highly_variable'],
};

const drawsMarkers = (e: Entry) => keyOf(e).startsWith('sc.pl.rank_genes_groups_');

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

const settingsOf = ({ params }: Entry) => JSON.stringify(Object.entries(params).sort(([a], [b]) => (a < b ? -1 : 1)));
const isUnset = (value: unknown) => value === undefined || value === null || value === '';

/** Whether the steps of `history` from `from` on give what a fresh analysis does when they run
 * again as they did: each is one of a plain analysis, and ran once and after what it needs. */
function isPlain(history: HistEntry[], from: number): boolean {
  const keys = history.map(keyOf);
  return history.every((h, i) => {
    const step = PLAIN[keys[i]];
    if (!step) return i < from;
    const ofCounts = keys[i] === VARIABLE_GENES && !reads(h);
    const settings = Object.values(h.params).flat();
    return targetOf(h) === MATRIX && keys.indexOf(keys[i]) === keys.lastIndexOf(keys[i])
      && Object.entries(PLAIN_SETTINGS).every(([name, usual]) => isUnset(h.params[name]) || usual.includes(h.params[name]))
      && (![PCA, NEIGHBORS].includes(keys[i]) || isUnset(h.params.key_added))
      && (!step.needs || keys.slice(0, i).includes(step.needs))
      && (ofCounts ? i < from : !keys.slice(i).some((later) => step.after.includes(later)))
      && !history.slice(i + 1).some((later) => later.structural_diff?.obs?.some((column) => settings.includes(column)));
  });
}

/** What came of the steps that left `target` as it was; null when none did. The backend has the
 * same rule and words (backend/app/sessions/redo.py), and savedResults.cases.json holds the two
 * to each other. */
function review({ compute_history }: AppState, values: MatrixValues | null, target: string) {
  const ran = compute_history.filter(completed);
  const history = ran.slice(ran.map(imports).lastIndexOf(true) + 1).filter((h) => !['io', 'read'].includes(h.namespace));
  const rewriting = history.filter((h) => rewrites(h) && targetOf(h) === target);
  const idle = new Set(rewriting.filter((h) => didNothing(h, values)));
  // A version from 1.10.0 on may have run them again, with nothing to say of the first runs.
  const again = rewriting.findIndex((h, i) => !idle.has(h) && rewriting.slice(0, i).some((first) => keyOf(first) === keyOf(h)));
  const first = rewriting.slice(0, Math.max(again, 0));
  const guessed = target === MATRIX && first.some((h) => !idle.has(h))
    && first.every((h) => idle.has(h) || (isEarlier(h) && rewriting.slice(again).some((later) => keyOf(later) === keyOf(h))));
  if (guessed) for (const h of first) idle.add(h);
  if (!idle.size) return null;

  // Up to the first that has changed the values since, what is to be repeated; from there on,
  // the repeating of it.
  const from = history.findIndex((h) => idle.has(h));
  const start = history.findIndex((h, i) => i > from && rewriting.includes(h) && !idle.has(h));
  const old = history.slice(0, start < 0 ? undefined : start);
  const since = history.slice(old.length);
  const list = target === MATRIX && isPlain(old, from) ? old.slice(from) : null;
  const differs = since.findIndex((h, i) => !list?.[i] || idle.has(h) || keyOf(h) !== keyOf(list[i]) || settingsOf(h) !== settingsOf(list[i]));
  const repeated = differs < 0 ? since.length : differs;
  const left = list && (differs < 0 || repeated === list.length) ? list.slice(repeated) : null;
  return {
    history, idle, from,
    /** Where the steps that repeat those of the list end. */
    end: old.length + repeated,
    done: !!list && repeated === list.length,
    /** The steps still to repeat; null to start anew. */
    left,
    start: old.length,
    /** Whether a step has run again by `until`, in a file that was put right in another way than
     * by repeating the list, with no word of what its first runs did. */
    replaced: (h: HistEntry, until?: number) => guessed && !left && since.slice(0, until && Math.max(until - old.length, 0)).some((later) => keyOf(later) === keyOf(h)),
  };
}

const listed = (names: string[]) => [...new Set(names)].join(', ').replace(/, ([^,]*)$/, ' and $1');
const inQuotes = (target: string) => `“${target.slice(target.indexOf(':') + 1)}”`;

function advice(left: HistEntry[] | null): string {
  if (!left) return 'To be sure of a right result, start a new analysis from the original data (New session, in the menu).';
  const steps = left.map(keyOf).join(', ');
  return left.length === 1 ? `Run ${steps} again, with the same settings and before anything else.`
    : `Run these again, with the same settings, in this order and with nothing in between: ${steps}.`;
}

const recordedBy = (target: string) => (target === MATRIX
  ? 'Versions 1.9.0 and earlier recorded such steps as completed without changing the data.'
  : 'Versions 1.23.0 and earlier could record such steps as completed without changing the layer or embedding.');
// The record of a layer's or an embedding's step says for certain that it did nothing.
const onPurpose = (target: string) => (target === MATRIX ? ' If the raw values were put back on purpose, nothing is wrong.' : '');

const without = (target: string, steps: HistEntry[], verb: 'have read' | 'show') => (target === MATRIX
  ? `This may ${verb} raw values: ${listed(steps.map(keyOf))} ran before it, but may have done nothing.`
  : `This may ${verb} ${inQuotes(target)} without ${listed(steps.map(keyOf))}, which ran before it but did nothing.`);

/** What to know about a step that may have left what it rewrites as it was, or that may have
 * read it so; null when nothing. */
export function matrixFault(h: HistEntry, state: AppState, values: MatrixValues | null): string | null {
  const target = targetOf(h);
  const found = rewrites(h) || reads(h) ? review(state, values, target) : null;
  if (!found || found.done) return null;
  const at = found.history.indexOf(h);
  if (at < found.from || (at >= found.start && at < found.end) || found.replaced(h)) return null;
  const what = found.idle.has(h)
    ? `This ${target === MATRIX ? 'may have done nothing' : `did nothing to ${inQuotes(target)}`}.`
    : without(target, found.history.slice(0, at).filter((step) => found.idle.has(step)), 'have read');
  return `${what} ${recordedBy(target)} ${advice(found.left)}${onPurpose(target)}`;
}

/** The same for a figure that shows those values. */
export function matrixPlotFault(plot: PlotEntry, state: AppState, values: MatrixValues | null): string | null {
  if (!['drawn', 'invalidated'].includes(plot.status) || !(drawsMarkers(plot) || plot.references.some((ref) => ref.startsWith('X:')))) return null;
  const target = targetOf(plot);
  const found = review(state, values, target);
  if (!found) return null;
  // As the steps stood when it was drawn.
  const { history, idle, start, end } = found;
  const drawnAt = plot.started_at ? Date.parse(plot.started_at) : Infinity;
  const next = history.findIndex((h) => !!h.finished_at && Date.parse(h.finished_at) > drawnAt);
  const at = next < 0 ? history.length : next;
  if (at <= found.from || (found.done && at >= end) || [...idle].every((h) => found.replaced(h, at))) return null;
  // Drawn again, it would show what a later step has made of the values.
  const changed = history.some((h, i) => i >= at && (i < start || i >= end) && rewrites(h) && targetOf(h) === target);
  // The first drawing left the tree it orders the groups by, which fits those of then.
  const draw = drawsMarkers(plot) && plot.params.dendrogram !== false ? 'run sc.tl.dendrogram for the same groups and draw this again.' : 'draw this again.';
  const redraw = found.done ? draw[0].toUpperCase() + draw.slice(1) : `${advice(found.left)} Then ${draw}`;
  return `${without(target, history.slice(0, at).filter((step) => idle.has(step)), 'show')} ${recordedBy(target)} ${changed || !found.left ? advice(null) : redraw}${onPurpose(target)}`;
}
