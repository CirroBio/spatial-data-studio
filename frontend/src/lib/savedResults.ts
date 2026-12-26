// What a result computed before a fix to its function gets wrong, for where the result is
// shown. A step run since carries its function's `revision` (backend/app/registry/base.py)
// in `library_versions`; one without it was run by v1.21.0 or earlier.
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
  [PSEUDOBULK]: 'pseudobulk_de', 'custom.milo_differential_abundance': 'milo', 'custom.region_feature_kruskal': 'region_kruskal',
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
