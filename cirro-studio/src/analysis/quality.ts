// A quality check of each cell against the cells around it, following SpotSweeper's local
// outliers (Totty et al. 2025, Nat Methods): one cutoff for a whole section also takes out
// tissue that is naturally low in counts, where a cell unlike its own neighbors is more
// likely a bad measurement.
import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { addCellTotals, looksLikeCounts } from './matrix';
import { silent, type Progress } from './progress';

/** What each cell is judged by. `counts` and `mito` need raw counts. */
export type QualityMetric = 'counts' | 'genes' | 'mito';

export interface QualityMetricResult {
  metric: QualityMetric;
  // The measure itself: total counts, genes detected, or the mitochondrial share of counts.
  values: Float32Array;
  // Its robust z-score among the neighbours; NaN for a cell without neighbours.
  local: Float32Array;
  // And among every cell with neighbours, as a cutoff for the whole section judges it.
  overall: Float32Array;
}

// The standard normal's upper quartile, which makes a median absolute deviation a
// standard deviation when the values are normal.
const NORMAL_QUARTILE = 0.6744897501960817;

/** The median of the first `n` of `sorted`, which are in order. */
function middle(sorted: Float64Array, n: number): number {
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

/** The median and median absolute deviation of `values`, which it reorders. */
function medianAndDeviation(values: Float64Array): { center: number; deviation: number } {
  values.sort();
  const center = middle(values, values.length);
  for (let i = 0; i < values.length; i++) values[i] = Math.abs(values[i] - center);
  values.sort();
  return { center, deviation: middle(values, values.length) };
}

/** 0 where the others don't vary, as SpotSweeper scores it. */
const robustZ = (value: number, center: number, deviation: number) => (deviation > 0 ? (NORMAL_QUARTILE * (value - center)) / deviation : 0);

/** Each value's robust z-score against its neighbours' (the cell itself left out), NaN for
 * a cell without neighbours. */
export function localZ(values: ArrayLike<number>, neighbors: Int32Array, k: number): Float32Array {
  const n = values.length;
  if (neighbors.length !== n * k) throw new RangeError(`expected ${n * k} neighbour indices, got ${neighbors.length}`);
  const out = new Float32Array(n).fill(NaN);
  const around = new Float64Array(k);
  for (let i = 0; i < n; i++) {
    if (neighbors[i * k] < 0) continue;
    for (let a = 0; a < k; a++) around[a] = values[neighbors[i * k + a]];
    const { center, deviation } = medianAndDeviation(around);
    out[i] = robustZ(values[i], center, deviation);
  }
  return out;
}

/** Each value's robust z-score against all of them; NaN where `judged` is false. */
export function overallZ(values: ArrayLike<number>, judged: (i: number) => boolean): Float32Array {
  const kept: number[] = [];
  for (let i = 0; i < values.length; i++) if (judged(i)) kept.push(values[i]);
  const { center, deviation } = medianAndDeviation(Float64Array.from(kept));
  return Float32Array.from(values, (v, i) => (judged(i) ? robustZ(v, center, deviation) : NaN));
}

export const isMitochondrial = (gene: string) => /^mt-/i.test(gene);

/** Every measure the matrix supports, scored. Counts and genes are scored on a log scale,
 * the mitochondrial share as it is. */
export function cellQuality(m: ExpressionMatrix, neighbors: Int32Array, k: number, progress: Progress = silent): QualityMetricResult[] {
  const measures: { metric: QualityMetric; values: Float32Array; log: boolean }[] = [];
  const genes = new Float32Array(m.nCells);
  for (let p = 0; p < m.data.length; p++) if (m.data[p] !== 0) genes[m.indices[p]]++;
  if (looksLikeCounts(m)) {
    const totals = addCellTotals(m, new Float64Array(m.nCells));
    measures.push({ metric: 'counts', values: Float32Array.from(totals), log: true });
    if (m.genes.some(isMitochondrial)) {
      const mito = new Float64Array(m.nCells);
      m.genes.forEach((gene, g) => {
        if (!isMitochondrial(gene)) return;
        for (let p = m.indptr[g]; p < m.indptr[g + 1]; p++) mito[m.indices[p]] += m.data[p];
      });
      measures.push({ metric: 'mito', values: Float32Array.from(mito, (v, i) => (totals[i] > 0 ? v / totals[i] : 0)), log: false });
    }
  }
  measures.splice(1, 0, { metric: 'genes', values: genes, log: true });
  const judged = (i: number) => neighbors[i * k] >= 0;
  return measures.map(({ metric, values, log }, i) => {
    progress(i / measures.length, 'Comparing each cell with its neighbors');
    const scored = log ? Float64Array.from(values, Math.log1p) : values;
    return { metric, values, local: localZ(scored, neighbors, k), overall: overallZ(scored, judged) };
  });
}
