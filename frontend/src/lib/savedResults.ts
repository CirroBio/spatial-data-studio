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
const isStep = (e: Entry): e is HistEntry => e.status === 'completed';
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

const sameParams = (a: Entry, b: Entry) => JSON.stringify(a.params) === JSON.stringify(b.params);
// Whether `later` wrote everything `h` did, so nothing of `h` is left.
const replaces = (later: Entry, h: Entry) => isStep(later) && isStep(h) && keyOf(later) === keyOf(h) && targetOf(later) === targetOf(h) && (
  sameParams(later, h) || Object.entries(h.structural_diff ?? {}).every(([facet, names]) => names.every((name) => later.structural_diff?.[facet]?.includes(name))));

/** What is wrong around the steps that left `target` as it was. */
interface Review {
  /** Each entry to mark, with the steps it ran without. */
  marked: Map<Entry, string[]>;
  /** What to repeat, in order; null when repeating steps can't put it right. */
  plan: Entry[] | null;
  /** The figures whose values a later step has changed since. */
  gone: Set<Entry>;
  /** Whether the plan has a PCA after the variable genes that first ran before them. */
  moved: boolean;
}

/** Follows the history to what is left to repeat: each step that changes the values where it
 * first ran, and each result where it last ran. The backend has the same rules
 * (backend/app/sessions/redo.py), and savedResults.cases.json holds the two to each other. */
function review({ compute_history, plots }: AppState, values: MatrixValues | null, target: string): Review {
  const ran = compute_history.filter(completed);
  const history: Entry[] = ran.slice(ran.map(imports).lastIndexOf(true) + 1).filter((h) => !['io', 'read'].includes(h.namespace));
  const changes = (e: Entry): e is HistEntry => isStep(e) && rewrites(e) && targetOf(e) === target;
  const idle = new Set(history.filter((e) => changes(e) && didNothing(e, values)));
  // A version from 1.10.0 on may have run them again, with nothing to say of the first runs.
  const unsaid = history.filter((e) => target === MATRIX && changes(e) && (isEarlier(e) || idle.has(e)));
  const rewriting = history.filter(changes);
  const again = rewriting.findIndex((e, i) => !idle.has(e) && rewriting.slice(0, i).some((first) => keyOf(first) === keyOf(e)));
  const first = rewriting.slice(0, Math.max(again, 0));
  if (first.every((e) => unsaid.includes(e) && (idle.has(e) || rewriting.slice(again).some((later) => keyOf(later) === keyOf(e))))) for (const e of first) idle.add(e);
  const marked = new Map<Entry, string[]>();
  const gone = new Set<Entry>();
  if (!idle.size) return { marked, plan: [], gone, moved: false };

  // The figures, among the steps by when they were drawn.
  for (const plot of plots) {
    if (!['drawn', 'invalidated'].includes(plot.status) || targetOf(plot) !== target || !(drawsMarkers(plot) || plot.references.some((ref) => ref.startsWith('X:')))) continue;
    const drawnAt = plot.started_at ? Date.parse(plot.started_at) : Infinity;
    const next = history.findIndex((e) => isStep(e) && !!e.finished_at && Date.parse(e.finished_at) > drawnAt);
    history.splice(next < 0 ? history.length : next, 0, plot);
  }

  const readsIt = (e: Entry) => targetOf(e) === target && (!isStep(e) || reads(e));
  // The steps that did nothing, by name, and the entries made without them: each with its place.
  const waiting = new Map<string, number>();
  const wrong = new Map<Entry, number>();
  const effective: string[] = [];
  let spoiled = false;
  let begun = false;
  // PCA takes the genes last chosen, and a figure of markers those last found, so neither is
  // right before those are.
  const follows = (e: Entry) => {
    const needed = keyOf(e) === PCA ? VARIABLE_GENES : drawsMarkers(e) ? MARKERS : null;
    return [...wrong.keys()].filter((w) => keyOf(w) === needed && readsIt(w)).pop();
  };
  const placeOf = (e: Entry) => {
    const other = follows(e);
    return other && wrong.get(other)! > wrong.get(e)! ? wrong.get(other)! + 0.5 : wrong.get(e)!;
  };
  const waitingBefore = (place: number) => [...waiting].filter(([, at]) => at < place).map(([key]) => key);

  history.forEach((e, at) => {
    const key = keyOf(e);
    if (changes(e)) {
      if (idle.has(e)) {
        if (!effective.includes(key) && !waiting.has(key)) waiting.set(key, at);
        return;
      }
      const place = waiting.get(key) ?? Infinity;
      if (key === NORMALIZE_TOTAL && effective[effective.length - 1] === key) return;
      // Normalizing starts over from the raw values, so an earlier centering is moot.
      if (NORMALIZE.has(key) && !effective.includes(key)) for (const step of waitingBefore(place)) if (!NORMALIZE.has(step)) waiting.delete(step);
      const missing = waitingBefore(place);
      if (missing.length) spoiled = true;
      if (spoiled) {
        wrong.set(e, at);
        marked.set(e, [...waiting.keys()]);
        return;
      }
      if (waiting.delete(key)) begun = true;
      for (const w of wrong.keys()) if (readsIt(w) && placeOf(w) < place) gone.add(w);
      effective.push(key);
      return;
    }
    const isRead = readsIt(e);
    // What is made from other results is repeated with them, though nothing tells that it's wrong.
    if (!isRead && (target !== MATRIX || targetOf(e) !== MATRIX || !(waiting.size || wrong.size))) return;
    const earlier = [...wrong.keys()].filter((w) => replaces(e, w));
    const last = earlier[earlier.length - 1];
    const place = last && !gone.has(last) ? wrong.get(last)! : Infinity;
    const missing = waitingBefore(place);
    const ready = !spoiled && !missing.length && !follows(e) && (isRead || [...wrong.keys()].every((w) => earlier.includes(w) || placeOf(w) > place));
    if (ready) {
      for (const w of earlier) {
        wrong.delete(w);
        marked.delete(w);
        gone.delete(w);
      }
      return;
    }
    // Once some have been repeated, one that ran too early keeps its place.
    wrong.set(e, begun && place < Infinity ? place : at);
    if (isRead) marked.set(e, spoiled ? [...waiting.keys()] : missing);
  });

  const firstRuns = new Map([...waiting].map(([, at]) => [history[at], at]));
  for (const e of idle) if (waiting.has(keyOf(e))) marked.set(e, []);
  const runs = [...wrong.keys()];
  const left = runs.filter((w, i) => !gone.has(w) && !runs.slice(i + 1).some((later) => replaces(later, w)));
  const moved = left.filter((w) => keyOf(w) === PCA && placeOf(w) !== wrong.get(w));
  const stuck = spoiled || runs.some((w, i) => isStep(w) && gone.has(w) && !runs.slice(i + 1).some((later) => replaces(later, w)))
    || moved.some((w) => waitingBefore(placeOf(w)).length > waitingBefore(wrong.get(w)!).length);
  const places = new Map([...firstRuns, ...left.map((w): [Entry, number] => [w, placeOf(w)])]);
  return { marked, gone, moved: moved.length > 0, plan: stuck ? null : [...places.keys()].sort((a, b) => places.get(a)! - places.get(b)!) };
}

const listed = (names: string[]) => [...new Set(names)].join(', ').replace(/, ([^,]*)$/, ' and $1');
const inQuotes = (target: string) => `“${target.slice(target.indexOf(':') + 1)}”`;

function advice({ plan, moved }: Review, target: string): string {
  if (!plan) return 'Running steps again here can\'t put this right: start a new analysis from the original data.';
  const names: { key: string; times: number }[] = [];
  for (const key of plan.map(keyOf)) {
    if (names[names.length - 1]?.key === key) names[names.length - 1].times++;
    else names.push({ key, times: 1 });
  }
  const steps = names.map(({ key, times }) => (times > 1 ? `${key} (${times} times)` : key));
  const run = steps.length === 1 ? `Run ${steps[0]} again.` : `Run these again, in this order: ${steps.join(', ')}.`;
  return `${run}${moved ? ' PCA uses the most recently chosen variable genes, so it comes after them.' : ''}${
    target === MATRIX ? '' : ' Then repeat the steps that used their results.'}`;
}

const recordedBy = (target: string) => (target === MATRIX
  ? 'Versions 1.9.0 and earlier recorded such steps as completed without changing the data.'
  : 'Versions 1.23.0 and earlier could record such steps as completed without changing the layer or embedding.');
// The record of a layer's or an embedding's step says for certain that it did nothing.
const onPurpose = (target: string) => (target === MATRIX ? ' If the raw values were put back on purpose, nothing is wrong.' : '');

function faultOf(e: Entry, state: AppState, values: MatrixValues | null): string | null {
  const target = targetOf(e);
  const found = review(state, values, target);
  const without = found.marked.get(e);
  if (!without) return null;
  const drawn = !isStep(e);
  const after = found.gone.has(e) && drawn ? 'A later step has changed the values since, so drawing this again shows the values as they are now.' : advice(found, target);
  if (!drawn && REWRITE.has(keyOf(e)) && !without.length) {
    return `This ${target === MATRIX ? 'may have done nothing' : `did nothing to ${inQuotes(target)}`}. ${recordedBy(target)} ${after}${onPurpose(target)}`;
  }
  const what = !without.length
    ? `This ${drawn ? 'shows marker genes that may have been found' : 'used variable genes that may have been chosen'} from raw values.`
    : target === MATRIX
      ? `This may ${drawn ? 'show' : 'have read'} raw values: ${listed(without)} ran before it, but may have done nothing.`
      : `This ${drawn ? 'shows' : 'read'} ${inQuotes(target)} without ${listed(without)}, which ran before it but did nothing.`;
  return `${what} ${recordedBy(target)} ${after}${onPurpose(target)}`;
}

/** What to know about a step that may have left what it rewrites as it was, or that may have
 * read it so; null when nothing. */
export function matrixFault(h: HistEntry, state: AppState, values: MatrixValues | null): string | null {
  return faultOf(h, state, values);
}

/** The same for a figure that shows those values. */
export function matrixPlotFault(plot: PlotEntry, state: AppState, values: MatrixValues | null): string | null {
  return faultOf(plot, state, values);
}
