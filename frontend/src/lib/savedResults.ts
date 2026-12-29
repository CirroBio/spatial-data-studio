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

// The steps that do nothing but rewrite the matrix. Up to v1.9.0 all of them were recorded
// as completed while the matrix stayed as it was.
const SCALE = 'sc.pp.scale';
const REGRESS_OUT = 'sc.pp.regress_out';
const REWRITE_MATRIX = new Set(['sc.pp.normalize_total', 'sc.pp.log1p', SCALE, REGRESS_OUT]);
// The steps that expect normalized values there. Not those that take counts, or that
// normalize a copy of their own.
const READ_MATRIX = new Set([
  'sc.pp.highly_variable_genes', 'sc.pp.pca', 'sc.tl.rank_genes_groups', 'sc.tl.filter_rank_genes_groups',
  'sc.tl.score_genes', 'sc.tl.score_genes_cell_cycle', 'gr.spatial_autocorr', 'gr.sepal', 'gr.ligrec',
  'custom.region_feature_kruskal',
]);

const onMatrix = ({ params }: HistEntry | PlotEntry) => !params.layer && !params.obsm;
const rewrites = (h: HistEntry) => h.status === 'completed' && onMatrix(h) && REWRITE_MATRIX.has(keyOf(h));
const reads = (h: HistEntry) => h.status === 'completed' && onMatrix(h) && (
  keyOf(h) === 'custom.celltypist_annotate' ? h.params.normalize === false
    : READ_MATRIX.has(keyOf(h)) && !String(h.params.flavor).startsWith('seurat_v3'));

/** The steps that should have changed the matrix there is now. A later import brings its
 * own, except that of a store this app saved, whose steps are listed before it. */
export function matrixSteps({ compute_history }: AppState): HistEntry[] {
  const imports = compute_history.map((h) => h.status === 'completed'
    && ['io', 'read'].includes(h.namespace) && keyOf(h) !== 'io.read_zarr');
  return compute_history.slice(imports.lastIndexOf(true) + 1).filter(rewrites);
}

// Centers every gene on zero, which leaves some of its values below it.
const centers = (h: HistEntry) => keyOf(h) === REGRESS_OUT || (keyOf(h) === SCALE && h.params.zero_center !== false);

/** Those of them that the matrix shows no sign of. */
const withoutEffect = (state: AppState, { whole, lowest }: MatrixValues): HistEntry[] => (
  matrixSteps(state).filter((h) => whole || (lowest >= 0 && centers(h))));

const named = (steps: HistEntry[]) => [...new Set(steps.map(keyOf))].join(', ').replace(/, ([^,]*)$/, ' and $1');
const sign = ({ whole }: MatrixValues) => (whole ? 'the expression values are whole numbers, as raw counts are' : 'none of the expression values is below zero');
const EARLIER = 'Versions 1.9.0 and earlier recorded such steps as completed without changing the data.';
const runAgain = (steps: HistEntry[]) => `Run ${named(steps)} again${steps.length > 1 ? ', in that order' : ''}, then every step after.`;
const ON_PURPOSE = 'If the raw values were put back on purpose, nothing is wrong.';

/** What to know about a step that may have left the matrix as it was, or that may have read
 * it so; null when nothing. */
export function matrixFault(h: HistEntry, state: AppState, values: MatrixValues | null): string | null {
  if (!values || !(rewrites(h) || reads(h))) return null;
  const idle = withoutEffect(state, values);
  if (idle.includes(h)) return `This may have done nothing: ${sign(values)}. ${EARLIER} ${runAgain(idle)} ${ON_PURPOSE}`;

  const { compute_history } = state;
  const at = compute_history.indexOf(h);
  const isBefore = (step: HistEntry) => compute_history.indexOf(step) < at;
  const before = idle.filter(isBefore);
  if (before.length) return `This may have read raw values: ${named(before)} ran before it, but ${sign(values)}. ${EARLIER} ${runAgain(idle)} ${ON_PURPOSE}`;

  // Once they have been run again the matrix is right, but this result is still of the old one.
  const steps = matrixSteps(state);
  if (rewrites(h) && steps.some((step) => isBefore(step) && keyOf(step) === keyOf(h))) return null;
  const again = steps.filter((step) => !isBefore(step) && steps.some((first) => isBefore(first) && keyOf(first) === keyOf(step)));
  if (!again.length) return null;
  const since = compute_history.slice(compute_history.indexOf(again[again.length - 1]));
  return since.some((later) => later.status === 'completed' && keyOf(later) === keyOf(h)) ? null
    : `${named(again)} ran again after this, so this is of the values from before. Run it again, then every step after it.`;
}

/** The same for a figure that shows the matrix. */
export function matrixPlotFault(plot: PlotEntry, state: AppState, values: MatrixValues | null): string | null {
  const shows = plot.references.some((ref) => ref.startsWith('X:')) || keyOf(plot).startsWith('sc.pl.rank_genes_groups_');
  const idle = values && shows && onMatrix(plot) && plot.status === 'drawn' ? withoutEffect(state, values) : [];
  return idle.length
    ? `This may show raw values: ${named(idle)} ran, but ${sign(values!)}. ${EARLIER} ${runAgain(idle)} Then draw this again. ${ON_PURPOSE}` : null;
}
