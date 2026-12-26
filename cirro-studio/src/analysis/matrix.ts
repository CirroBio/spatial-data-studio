// Helpers over the viewer's gene-major (CSC) expression matrix.
import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';

const COUNT_SAMPLE_SIZE = 10_000;

/** The largest of a spread sample of the nonzeros, or null when any of them is not a
 * non-negative integer. */
export function largestCount(m: Pick<ExpressionMatrix, 'data'>): number | null {
  const { data } = m;
  const step = Math.max(1, Math.floor(data.length / COUNT_SAMPLE_SIZE));
  let max = 0;
  for (let i = 0; i < data.length; i += step) {
    const v = data[i];
    if (v < 0 || !Number.isInteger(v)) return null;
    if (v > max) max = v;
  }
  return max;
}

/** True when the stored values look like raw counts: whole numbers that reach above 1 (so
 * 0/1 indicator data does not count). */
export function looksLikeCounts(m: ExpressionMatrix): boolean {
  return (largestCount(m) ?? 0) > 1;
}

/** Each cell's sum over the genes of `m`, added to `totals`. */
export function addCellTotals(m: ExpressionMatrix, totals: Float64Array): Float64Array {
  const { indices, data } = m;
  for (let p = 0; p < data.length; p++) totals[indices[p]] += data[p];
  return totals;
}

/** Fails, naming a gene concerned, when a stored value is missing or infinite:
 * ranks, means and distances over such values are meaningless. */
export function requireFinite({ genes, indptr, data }: ExpressionMatrix): void {
  let bad = 0;
  while (bad < data.length && Number.isFinite(data[bad])) bad++;
  if (bad === data.length) return;
  const gene = genes[indptr.findIndex((start) => start > bad) - 1];
  throw new Error(`The expression matrix has values that are missing or infinite, such as ${data[bad]} in gene ${gene}. Replace such values, or leave the genes that have them out, and open the dataset again.`);
}

/** scanpy `normalize_total(target_sum=target)` followed by `log1p`. The sparsity pattern
 * is unchanged, so the result shares `indptr` and `indices` with the input; `inPlace`
 * writes over its values too, for a caller that owns them and has no other use for them.
 * `totals` are the cells' sums over every gene, for an `m` that holds only some of them.
 * A cell whose every stored value is 0 stays at 0. */
export function logNormalize(
  m: ExpressionMatrix, target = 1e4, inPlace = false, totals = addCellTotals(m, new Float64Array(m.nCells)),
): ExpressionMatrix {
  const { indices, data } = m;
  const out = inPlace ? data : new Float32Array(data.length);
  for (let p = 0; p < data.length; p++) out[p] = Math.log1p((data[p] * target) / (totals[indices[p]] || 1));
  return { nCells: m.nCells, genes: m.genes, indptr: m.indptr, indices: m.indices, data: out };
}

/** A gene's value in every cell as a map of it shows them: log1p of what is stored or, for
 * a gene with values below zero (scaled data), how far each is above its lowest. */
export function mapValues(m: ExpressionMatrix, gene: number): { values: Float32Array; logged: boolean } {
  const values = new Float32Array(m.nCells);
  let lowest = 0;
  for (let p = m.indptr[gene]; p < m.indptr[gene + 1]; p++) {
    values[m.indices[p]] = m.data[p];
    if (m.data[p] < lowest) lowest = m.data[p];
  }
  return { values: values.map(lowest < 0 ? (v) => v - lowest : Math.log1p), logged: lowest === 0 };
}

/** Index of each name in `m.genes`, matched exactly and then case-insensitively (so a
 * human-style symbol finds its mouse-style gene); -1 where neither matches. */
export function geneIndex(m: Pick<ExpressionMatrix, 'genes'>, names: string[]): number[] {
  const exact = new Map<string, number>();
  const folded = new Map<string, number>();
  m.genes.forEach((gene, i) => {
    if (!exact.has(gene)) exact.set(gene, i);
    const key = gene.toLowerCase();
    if (!folded.has(key)) folded.set(key, i);
  });
  return names.map((name) => exact.get(name) ?? folded.get(name.toLowerCase()) ?? -1);
}

export interface GeneMoments {
  mean: Float64Array;
  // Sample variance (ddof = 1), as scanpy's `_get_mean_var`.
  variance: Float64Array;
}

/** Mean and variance of every gene over all cells, zeros included. `transform` is applied
 * to the stored values first and must map 0 to 0 (e.g. `Math.expm1`). */
export function geneMoments(m: ExpressionMatrix, transform?: (v: number) => number): GeneMoments {
  const nGenes = m.genes.length;
  const n = m.nCells;
  const mean = new Float64Array(nGenes);
  const variance = new Float64Array(nGenes);
  const { indptr, data } = m;
  for (let g = 0; g < nGenes; g++) {
    const start = indptr[g];
    const end = indptr[g + 1];
    let sum = 0;
    for (let p = start; p < end; p++) sum += transform ? transform(data[p]) : data[p];
    const mu = sum / n;
    // Two passes, with the implicit zeros added as one term, to avoid cancellation.
    let squares = (n - (end - start)) * mu * mu;
    for (let p = start; p < end; p++) {
      const d = (transform ? transform(data[p]) : data[p]) - mu;
      squares += d * d;
    }
    mean[g] = mu;
    variance[g] = n > 1 ? squares / (n - 1) : 0;
  }
  return { mean, variance };
}
