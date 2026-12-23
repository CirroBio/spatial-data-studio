// How the tissue changes away from a region or a cell type: each cell's distance to the
// nearest of a set of cells, and how each gene follows it. The question is SpNeigh's
// (expression along the distance to a boundary); the answer here is a rank correlation and
// the means over bands of distance.
import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { silent, type Progress } from './progress';
import { averageRanks, type RankScratch } from './rankGenes';

/** Points in a k-d tree, for the nearest one to any position. */
class PointTree {
  constructor(private readonly x: Float64Array, private readonly y: Float64Array) {
    this.build(0, x.length - 1, true);
  }

  /** Puts the median of [lo, hi] on this axis in the middle, smaller ones before it. */
  private build(lo: number, hi: number, byX: boolean) {
    if (lo >= hi) return;
    const mid = (lo + hi) >> 1;
    const axis = byX ? this.x : this.y;
    let left = lo;
    let right = hi;
    while (left < right) {
      const pivot = axis[(left + right) >> 1];
      let i = left;
      let j = right;
      while (i <= j) {
        while (axis[i] < pivot) i++;
        while (axis[j] > pivot) j--;
        if (i <= j) this.swap(i++, j--);
      }
      if (mid <= j) right = j;
      else if (mid >= i) left = i;
      else break;
    }
    this.build(lo, mid - 1, !byX);
    this.build(mid + 1, hi, !byX);
  }

  private swap(i: number, j: number) {
    const { x, y } = this;
    const tx = x[i];
    const ty = y[i];
    x[i] = x[j];
    y[i] = y[j];
    x[j] = tx;
    y[j] = ty;
  }

  /** The squared distance from (px, py) to the nearest point. */
  nearest(px: number, py: number, lo = 0, hi = this.x.length - 1, byX = true, best = Infinity): number {
    if (lo > hi) return best;
    const mid = (lo + hi) >> 1;
    const dx = px - this.x[mid];
    const dy = py - this.y[mid];
    let found = Math.min(best, dx * dx + dy * dy);
    const past = byX ? dx : dy;
    const [nearLo, nearHi, farLo, farHi] = past < 0 ? [lo, mid - 1, mid + 1, hi] : [mid + 1, hi, lo, mid - 1];
    found = this.nearest(px, py, nearLo, nearHi, !byX, found);
    return past * past < found ? this.nearest(px, py, farLo, farHi, !byX, found) : found;
  }
}

/** Each cell's distance to the nearest cell marked in `target`, 0 for those themselves.
 * With `samples` (each cell's sample, negative for none) only to one of its own sample:
 * NaN for a cell whose sample holds none, or in no sample. */
export function distanceToNearest(xy: Float32Array, target: Uint8Array, samples: Int32Array | undefined, progress: Progress = silent): Float32Array {
  const n = target.length;
  if (xy.length !== 2 * n) throw new RangeError(`expected ${n} interleaved x, y pairs, got ${xy.length} values`);
  const targets = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const sample = samples ? samples[i] : 0;
    if (sample < 0) continue;
    if (!Number.isFinite(xy[2 * i]) || !Number.isFinite(xy[2 * i + 1])) throw new RangeError(`cell ${i} has no finite position`);
    if (!target[i]) continue;
    const own = targets.get(sample);
    if (own) own.push(i);
    else targets.set(sample, [i]);
  }
  const trees = new Map([...targets].map(([sample, cells]) => [
    sample, new PointTree(Float64Array.from(cells, (c) => xy[2 * c]), Float64Array.from(cells, (c) => xy[2 * c + 1])),
  ]));
  const out = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    const tree = trees.get(samples ? samples[i] : 0);
    if (tree) out[i] = target[i] ? 0 : Math.sqrt(tree.nearest(xy[2 * i], xy[2 * i + 1]));
    if ((i & 4095) === 0) progress(i / n, 'Measuring distances');
  }
  progress(1, 'Measuring distances');
  return out;
}

export interface GeneTrend {
  gene: string;
  // Spearman's correlation of expression with distance over the followed cells: positive
  // for a gene that rises going away.
  rho: number;
  // The followed cells that express it, as a share.
  fraction: number;
  // Its mean in each band.
  means: Float32Array;
}

/** Bands of distance holding about the same number of the cells followed: the upper end of
 * each, and every cell's band (-1 for one not followed). */
export function distanceBands(distance: Float32Array, follow: Uint8Array, nBands: number): { edges: Float32Array; band: Int32Array; sizes: Float64Array } {
  const followed = distance.filter((d, i) => follow[i] && !Number.isNaN(d)).sort();
  if (!followed.length) throw new Error('None of the cells to follow has a distance.');
  // Cells at one distance share a band, so there can be fewer bands than asked for.
  const edges = Float32Array.from(new Set(Array.from({ length: nBands }, (_, b) => followed[Math.ceil(((b + 1) * followed.length) / nBands) - 1])));
  const sizes = new Float64Array(edges.length);
  const band = Int32Array.from(distance, (d, i) => {
    if (!follow[i] || Number.isNaN(d)) return -1;
    let b = 0;
    while (d > edges[b]) b++;
    sizes[b]++;
    return b;
  });
  return { edges, band, sizes };
}

/** How each gene follows distance over the cells with a band, strongest rise first. Genes
 * seen in fewer than `minCells` of them, or as constant as the distance, are left out. */
export function distanceTrends(
  m: ExpressionMatrix, distance: Float32Array, band: Int32Array, sizes: Float64Array, minCells: number, progress: Progress = silent,
): GeneTrend[] {
  const cells = Int32Array.from(band.keys()).filter((i) => band[i] >= 0);
  const n = cells.length;
  const scratch: RankScratch = { sorted: new Float32Array(n), rank: new Float64Array(n) };
  // The cells' distance ranks, centred.
  const byDistance = averageRanks(Float32Array.from(cells, (c) => distance[c]), n, scratch);
  const distanceRank = new Float64Array(band.length);
  for (const c of cells) distanceRank[c] = byDistance.rankOf(distance[c]) - (n + 1) / 2;
  const spread = (ties: number) => (n * n * n - n - ties) / 12;

  const { genes, indptr, indices, data } = m;
  const values = new Float32Array(n);
  const stored = new Int32Array(n);
  const trends: GeneTrend[] = [];
  for (let g = 0; g < genes.length; g++) {
    progress(g / genes.length, 'Following every gene');
    let count = 0;
    let detected = 0;
    const means = new Float32Array(sizes.length);
    for (let p = indptr[g]; p < indptr[g + 1]; p++) {
      const c = indices[p];
      if (band[c] < 0) continue;
      values[count] = data[p];
      stored[count++] = c;
      means[band[c]] += data[p];
      if (data[p] !== 0) detected++;
    }
    if (detected < minCells) continue;
    const { zeroRank, tieSum, rankOf } = averageRanks(values.subarray(0, count), n, scratch);
    // Cells at zero all hold one rank, and centred distance ranks sum to 0, so only the
    // stored values' ranks beyond it count.
    let cross = 0;
    for (let s = 0; s < count; s++) cross += (rankOf(values[s]) - zeroRank) * distanceRank[stored[s]];
    const rho = cross / Math.sqrt(spread(tieSum) * spread(byDistance.tieSum));
    if (!Number.isFinite(rho)) continue;
    trends.push({ gene: genes[g], rho, fraction: detected / n, means: means.map((sum, b) => sum / sizes[b]) });
  }
  progress(1, 'Following every gene');
  return trends.sort((a, b) => b.rho - a.rho);
}
