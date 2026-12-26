// What a result computed before a fix to its function gets wrong, for where the result is
// shown. A step run since carries its function's `revision` (backend/app/registry/base.py)
// in `library_versions`; one without it was run by v1.21.0 or earlier.
import type { AppState, HistEntry, PlotEntry } from '../types';

const RUN_AGAIN = 'Run it again, and replace any table or figure made from it.';

/** What is wrong with an earlier version's completed run of `h`, null when nothing is. */
type Fault = (h: HistEntry) => string | null;

const pseudobulk: Fault = ({ params }) => {
  if (params.shrink === false) return null;
  const tested = String(params.tested_level ?? '').trim();
  const ref = String(params.ref_level ?? '').trim();
  // The reference it used was the condition's first level, which is the first by name
  // unless the column has an order of its own.
  return tested && tested < ref
    ? `An earlier version ran this and gave its fold changes against the wrong condition. With two conditions their sign is reversed: a gene shown higher in “${tested}” is higher in “${ref}”. With more, they can be against another condition. The p-values are right. ${RUN_AGAIN}`
    : `An earlier version ran this. Its fold changes are against the first level of “${params.condition_key}”, so they are wrong if that isn't the reference level. The p-values are right. ${RUN_AGAIN}`;
};

const FAULTS: Record<string, Fault> = {
  'custom.pseudobulk_deseq2': pseudobulk,
  'custom.milo_differential_abundance': () => `An earlier version ran this. Its fold changes can be off where samples have different numbers of cells. ${RUN_AGAIN}`,
  'custom.region_feature_kruskal': ({ params }) => `An earlier version ran this and counted cells with no value in “${params.region_key}” as a region of their own. If there are any, its p-values are wrong. ${RUN_AGAIN}`,
};

const keyOf = (entry: HistEntry | PlotEntry) => `${entry.namespace}.${entry.function}`;
const isEarlier = (entry: HistEntry | PlotEntry) => !entry.library_versions[keyOf(entry)];

/** What to know about a completed step an earlier version ran, null when nothing. */
export function computeFault(h: HistEntry): string | null {
  return h.status === 'completed' && isEarlier(h) ? FAULTS[keyOf(h)]?.(h) ?? null : null;
}

/** The same for a figure drawn from such a step's result, which it names by `key_added`. */
export function plotFault(plot: PlotEntry, { compute_history }: AppState): string | null {
  if (plot.status !== 'drawn' || !keyOf(plot).endsWith('_plot')) return null;
  const computeKey = keyOf(plot).slice(0, -'_plot'.length);
  const isDrawn = (key: unknown) => key == null || plot.params.key_added == null || key === plot.params.key_added;
  const runs = compute_history.filter((h) => keyOf(h) === computeKey && isDrawn(h.params.key_added) && h.status === 'completed');
  if (isEarlier(plot)) return runs.map(computeFault).find((fault) => fault !== null) ?? null;
  // The pseudobulk plot step doesn't draw a result whose fold changes are wrong.
  return computeKey === 'custom.pseudobulk_deseq2' || !runs.length ? null : computeFault(runs[runs.length - 1]);
}
