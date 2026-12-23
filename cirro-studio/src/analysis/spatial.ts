// Spatial statistics over a k-nearest-neighbour graph of cell positions, following
// squidpy's `gr.spatial_neighbors(n_neighs=k)` (generic coordinates: directed kNN,
// self excluded), `gr.spatial_autocorr(mode='moran')` and `gr.nhood_enrichment`. Each can
// run over several samples: the graph then joins no two of them (`sampleKnn`), and the
// statistics compare each cell with its own sample.
import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { relabelBySize } from './labels';
import type { WeightedGraph } from './leiden';
import { silent, stage, type Progress } from './progress';
import { mulberry32, randomInt } from './random';
import { benjaminiHochberg, normalSf } from './stats';

/** Exact k nearest neighbours of each point in 2-D (self excluded), nearest first.
 * `xy` is interleaved [x0, y0, x1, y1, ...]; the result is row-major n × k. */
export function spatialKnn(xy: Float32Array, n: number, k: number, progress: Progress = silent): Int32Array {
  if (!Number.isInteger(n) || xy.length !== 2 * n) throw new RangeError(`expected ${n} interleaved x, y pairs, got ${xy.length} values`);
  if (!(k >= 1 && k < n)) throw new RangeError(`k must be between 1 and ${n - 1}, got ${k}`);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = xy[2 * i];
    const y = xy[2 * i + 1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new RangeError(`cell ${i} has no finite position`);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  // About two points per grid cell; the second term keeps a near-degenerate (line-like)
  // layout from producing a grid with far more cells than points.
  let size = Math.max(Math.sqrt((2 * (maxX - minX) * (maxY - minY)) / n), Math.max(maxX - minX, maxY - minY) / n);
  if (!(size > 0)) size = 1;
  const nx = Math.floor((maxX - minX) / size) + 1;
  const ny = Math.floor((maxY - minY) / size) + 1;
  const column = (x: number) => Math.min(nx - 1, Math.floor((x - minX) / size));
  const row = (y: number) => Math.min(ny - 1, Math.floor((y - minY) / size));

  const start = new Int32Array(nx * ny + 1);
  const home = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    home[i] = row(xy[2 * i + 1]) * nx + column(xy[2 * i]);
    start[home[i] + 1]++;
  }
  for (let c = 0; c < nx * ny; c++) start[c + 1] += start[c];
  const members = new Int32Array(n);
  const fill = start.slice(0, nx * ny);
  for (let i = 0; i < n; i++) members[fill[home[i]]++] = i;

  const heap = new KnnHeap(k);
  const out = new Int32Array(n * k);
  for (let i = 0; i < n; i++) {
    const px = xy[2 * i];
    const py = xy[2 * i + 1];
    const cx = column(px);
    const cy = row(py);
    heap.clear();
    const visit = (gx: number, gy: number) => {
      const c = gy * nx + gx;
      for (let m = start[c]; m < start[c + 1]; m++) {
        const j = members[m];
        if (j === i) continue;
        const dx = xy[2 * j] - px;
        const dy = xy[2 * j + 1] - py;
        heap.offer(dx * dx + dy * dy, j);
      }
    };
    for (let r = 0; ; r++) {
      const x0 = cx - r;
      const x1 = cx + r;
      const y0 = cy - r;
      const y1 = cy + r;
      for (let gy = Math.max(y0, 0); gy <= Math.min(y1, ny - 1); gy++) {
        if (gy === y0 || gy === y1) {
          for (let gx = Math.max(x0, 0); gx <= Math.min(x1, nx - 1); gx++) visit(gx, gy);
        } else {
          if (x0 >= 0) visit(x0, gy);
          if (x1 < nx) visit(x1, gy);
        }
      }
      if (x0 <= 0 && y0 <= 0 && x1 >= nx - 1 && y1 >= ny - 1) break;
      if (heap.full()) {
        // Anything not yet visited lies outside the searched block of cells.
        let gap = Infinity;
        if (x0 > 0) gap = Math.min(gap, px - (minX + x0 * size));
        if (x1 < nx - 1) gap = Math.min(gap, minX + (x1 + 1) * size - px);
        if (y0 > 0) gap = Math.min(gap, py - (minY + y0 * size));
        if (y1 < ny - 1) gap = Math.min(gap, minY + (y1 + 1) * size - py);
        if (gap * gap >= heap.worst()) break;
      }
    }
    heap.drainInto(out, i * k);
    if ((i & 4095) === 0) progress(i / n, 'Finding spatial neighbors');
  }
  progress(1, 'Finding spatial neighbors');
  return out;
}

/** `spatialKnn` within each sample: `samples` holds each cell's sample code, negative for
 * a cell in none. A cell in no sample, or in one of k cells or fewer, has no neighbours:
 * its k entries are -1, and it is no other cell's neighbour. Without `samples` the cells
 * are one sample. */
export function sampleKnn(xy: Float32Array, n: number, k: number, samples: Int32Array | undefined, progress: Progress = silent): Int32Array {
  if (!samples) return spatialKnn(xy, n, k, progress);
  if (samples.length !== n) throw new RangeError(`expected ${n} sample codes, got ${samples.length}`);
  const members = new Map<number, number[]>();
  samples.forEach((sample, cell) => {
    if (sample < 0) return;
    const cells = members.get(sample);
    if (cells) cells.push(cell);
    else members.set(sample, [cell]);
  });
  const out = new Int32Array(n * k).fill(-1);
  let searched = 0;
  for (const cells of members.values()) {
    if (cells.length <= k) continue;
    const own = new Float32Array(2 * cells.length);
    cells.forEach((cell, c) => {
      own[2 * c] = xy[2 * cell];
      own[2 * c + 1] = xy[2 * cell + 1];
    });
    const neighbors = spatialKnn(own, cells.length, k, stage(progress, searched / n, (searched + cells.length) / n));
    cells.forEach((cell, c) => {
      for (let a = 0; a < k; a++) out[cell * k + a] = cells[neighbors[c * k + a]];
    });
    searched += cells.length;
  }
  if (searched === 0) throw new Error(`No sample has more than ${k} cells, so none has ${k} neighbors for each.`);
  return out;
}

/** The cells joined to their neighbours, both ways: an edge weighs 1 for each of its two
 * cells that has the other among its nearest. `neighbors` as sampleKnn finds them. */
export function spatialGraph(neighbors: Int32Array, k: number): WeightedGraph {
  const n = neighbors.length / k;
  const indptr = new Int32Array(n + 1);
  neighbors.forEach((j, s) => {
    if (j < 0) return;
    indptr[Math.floor(s / k) + 1]++;
    indptr[j + 1]++;
  });
  for (let i = 0; i < n; i++) indptr[i + 1] += indptr[i];
  const fill = indptr.slice(0, n);
  const indices = new Int32Array(indptr[n]);
  neighbors.forEach((j, s) => {
    if (j < 0) return;
    const i = Math.floor(s / k);
    indices[fill[i]++] = j;
    indices[fill[j]++] = i;
  });
  // A pair that are each other's neighbours is listed twice, which weighs 2.
  return { indptr, indices, weights: new Float64Array(indices.length).fill(1) };
}

/** A bounded max-heap of (distance, index): keeps the k smallest distances offered. */
class KnnHeap {
  private readonly dist: Float64Array;
  private readonly index: Int32Array;
  private size = 0;

  constructor(private readonly k: number) {
    this.dist = new Float64Array(k);
    this.index = new Int32Array(k);
  }

  clear() {
    this.size = 0;
  }

  full() {
    return this.size === this.k;
  }

  worst() {
    return this.dist[0];
  }

  offer(d: number, j: number) {
    const { dist, index } = this;
    if (this.size < this.k) {
      let c = this.size++;
      while (c > 0) {
        const parent = (c - 1) >> 1;
        if (dist[parent] >= d) break;
        dist[c] = dist[parent];
        index[c] = index[parent];
        c = parent;
      }
      dist[c] = d;
      index[c] = j;
    } else if (d < dist[0]) {
      this.siftDown(d, j, this.k);
    }
  }

  /** Writes the kept indices to `out[at..at+k)`, nearest first, emptying the heap. */
  drainInto(out: Int32Array, at: number) {
    for (let last = this.size - 1; last >= 0; last--) {
      out[at + last] = this.index[0];
      this.siftDown(this.dist[last], this.index[last], last);
    }
    this.size = 0;
  }

  private siftDown(d: number, j: number, size: number) {
    const { dist, index } = this;
    let c = 0;
    for (;;) {
      let child = 2 * c + 1;
      if (child >= size) break;
      if (child + 1 < size && dist[child + 1] > dist[child]) child++;
      if (dist[child] <= d) break;
      dist[c] = dist[child];
      index[c] = index[child];
      c = child;
    }
    dist[c] = d;
    index[c] = j;
  }
}

export interface MoranResult {
  gene: string;
  I: number;
  z: number;
  // One-sided, in the direction of z, as squidpy's default `pval_norm` (two_tailed=False).
  pval: number;
  padj: number;
}

// Deviations this small beside a gene's squared values are the rounding of its mean.
const CONSTANT_ROUNDING = 1e-14;

/** Moran's I per gene with row-standardised kNN weights and the analytical variance under
 * normality (Cliff & Ord; squidpy/PySAL `pval_norm`), sorted by I, highest first. Genes
 * detected (nonzero) in fewer than `minCells` of the cells with neighbours, or constant
 * (within each sample), are not tested.
 *
 * With `samples` (the codes the neighbours were found with) each cell is compared with its
 * own sample's mean, so a gene that is merely higher in one sample has no pattern, and
 * the moments allow for the G means: with M centring each sample, E[I] = tr(MW) / (n − G)
 * and E[I²] = (tr(MW)² + tr(MWMW) + tr(MWMWᵀ)) / ((n − G)(n − G + 2)), which for one sample
 * are the usual ones. Cells without neighbours are left out. */
export function moransI(
  m: ExpressionMatrix, neighbors: Int32Array, k: number, opts: { minCells: number; samples?: Int32Array }, progress: Progress = silent,
): MoranResult[] {
  const { minCells, samples } = opts;
  if (neighbors.length !== m.nCells * k) throw new RangeError(`expected ${m.nCells * k} neighbour indices, got ${neighbors.length}`);
  const { sampleOf, sizes } = samplesOf(neighbors, k, samples);
  const nSamples = sizes.length;
  const inDegree = new Float64Array(m.nCells);
  for (const j of neighbors) if (j >= 0) inDegree[j]++;

  // Per sample, for w_ij = 1/k: s1 sums (w_ij + w_ji)^2 over pairs, which is 2/k^2 per edge
  // whose reverse also exists and 1/k^2 per one-way edge; s2 sums (row + column weight)^2.
  const s1 = new Float64Array(nSamples);
  const s2 = new Float64Array(nSamples);
  for (let i = 0; i < m.nCells; i++) {
    const s = sampleOf[i];
    if (s < 0) continue;
    for (let e = i * k; e < i * k + k; e++) s1[s] += (isMutual(neighbors, k, i, neighbors[e]) ? 2 : 1) / (k * k);
    s2[s] += (1 + inDegree[i] / k) ** 2;
  }
  let n = 0;
  let traces = nSamples * nSamples;
  for (let s = 0; s < nSamples; s++) {
    n += sizes[s];
    traces += s1[s] - s2[s] / sizes[s] + 2;
  }
  if (sizes.every((size) => size === k + 1)) {
    throw new Error(`No sample has more than ${k + 1} cells, so all of its cells are neighbors and no gene can have a pattern.`);
  }
  const free = n - nSamples;
  const expected = -nSamples / free;
  const se = Math.sqrt(traces / (free * (free + 2)) - expected * expected);

  const { genes, indptr, indices, data } = m;
  const dense = new Float64Array(m.nCells);
  const sum = new Float64Array(nSamples);
  const colWeighted = new Float64Array(nSamples);
  const stored = new Float64Array(nSamples);
  const tested: { gene: string; I: number; z: number; pval: number }[] = [];
  for (let g = 0; g < genes.length; g++) {
    progress(g / genes.length, "Computing Moran's I");
    const begin = indptr[g];
    const end = indptr[g + 1];
    sum.fill(0);
    colWeighted.fill(0);
    stored.fill(0);
    let detected = 0;
    let magnitude = 0;
    for (let p = begin; p < end; p++) {
      const i = indices[p];
      const s = sampleOf[i];
      if (s < 0) continue;
      const v = data[p];
      dense[i] = v;
      sum[s] += v;
      colWeighted[s] += v * inDegree[i];
      stored[s]++;
      magnitude += v * v;
      if (v !== 0) detected++;
    }
    if (detected < minCells) {
      for (let p = begin; p < end; p++) dense[indices[p]] = 0;
      continue;
    }
    // Sum over i of x_i times the sum of x over i's neighbours: only nonzero x_i contribute.
    let lagged = 0;
    let squares = 0;
    for (let p = begin; p < end; p++) {
      const i = indices[p];
      const s = sampleOf[i];
      if (s < 0) continue;
      let neighbourSum = 0;
      for (let a = 0; a < k; a++) neighbourSum += dense[neighbors[i * k + a]];
      lagged += data[p] * neighbourSum;
      squares += (data[p] - sum[s] / sizes[s]) ** 2;
    }
    for (let p = begin; p < end; p++) dense[indices[p]] = 0;
    // sum_ij w_ij (x_i - mean)(x_j - mean), expanded so only the sparse terms are summed.
    let cross = lagged / k;
    for (let s = 0; s < nSamples; s++) {
      const mean = sum[s] / sizes[s];
      cross += mean * mean * sizes[s] - mean * (colWeighted[s] / k) - mean * sum[s];
      squares += (sizes[s] - stored[s]) * mean * mean;
    }
    if (!(squares > CONSTANT_ROUNDING * magnitude)) continue;
    const I = cross / squares;
    const z = (I - expected) / se;
    tested.push({ gene: genes[g], I, z, pval: z > 0 ? normalSf(z) : normalSf(-z) });
  }
  progress(1, "Computing Moran's I");
  const padj = benjaminiHochberg(tested.map((t) => t.pval));
  return tested.map((t, i) => ({ ...t, padj: padj[i] })).sort((a, b) => b.I - a.I);
}

/** Each cell's sample, numbered from 0 over the samples whose cells have neighbours (-1 for
 * a cell without), and how many cells each holds. */
function samplesOf(neighbors: Int32Array, k: number, samples: Int32Array | undefined): { sampleOf: Int32Array; sizes: number[] } {
  const numbered = new Map<number, number>();
  const sizes: number[] = [];
  const sampleOf = new Int32Array(neighbors.length / k).fill(-1);
  for (let i = 0; i < sampleOf.length; i++) {
    if (neighbors[i * k] < 0) continue;
    const code = samples ? samples[i] : 0;
    let s = numbered.get(code);
    if (s === undefined) {
      s = sizes.length;
      numbered.set(code, s);
      sizes.push(0);
    }
    sampleOf[i] = s;
    sizes[s]++;
  }
  return { sampleOf, sizes };
}

/** Whether `i`, which has `j` as a neighbour, is one of j's too. */
function isMutual(neighbors: Int32Array, k: number, i: number, j: number): boolean {
  for (let e = j * k; e < j * k + k; e++) if (neighbors[e] === i) return true;
  return false;
}

export interface NeighborhoodEnrichment {
  // nCategories × nCategories, row-major: edges from a cell of the row category to a
  // neighbour of the column category.
  counts: Float64Array;
  // (count − mean) / standard deviation over every shuffle of the labels; NaN where all
  // of them give the same count.
  z: Float64Array;
}

// A variance this small beside the squared count is rounding: every shuffle gives the same.
const VARIANCE_ROUNDING = 1e-14;

/** The edges of a directed graph among labelled cells, and the ordered pairs of distinct
 * edges by the cells the two share: each other's reverse, one source, one target, or the
 * one's target the other's source (counted both ways round, reverses aside). */
export interface EdgePairs {
  edges: number;
  reversed: number;
  sameSource: number;
  sameTarget: number;
  endToEnd: number;
}

/** The mean and variance, over every shuffle of the cells' labels, of the number of edges
 * from each category to each other one. Samples, whose labels are shuffled apart, are
 * added one at a time. */
export class ChanceCounts {
  readonly mean: Float64Array;
  private readonly variance: Float64Array;
  private readonly scale: Float64Array;

  constructor(private readonly nCategories: number) {
    this.mean = new Float64Array(nCategories * nCategories);
    this.variance = new Float64Array(this.mean.length);
    this.scale = new Float64Array(this.mean.length);
  }

  /** `sizes` holds the sample's cells in each category. */
  add(sizes: Float64Array, { edges, reversed, sameSource, sameTarget, endToEnd }: EdgePairs) {
    const total = sizes.reduce((sum, v) => sum + v, 0);
    const disjoint = edges ** 2 - edges - reversed - sameSource - sameTarget - endToEnd;
    // The chance that the given numbers of distinct cells get labels a and b.
    const chance = (ofA: number, a: number, ofB = 0, b = 0) => {
      const possible = falling(total, ofA + ofB);
      return possible > 0 ? (falling(sizes[a], ofA) * falling(sizes[b], ofB)) / possible : 0;
    };
    for (let a = 0; a < this.nCategories; a++) {
      for (let b = 0; b < this.nCategories; b++) {
        let first: number;
        let second: number;
        if (a === b) {
          first = edges * chance(2, a);
          second = first + reversed * chance(2, a) + (sameSource + sameTarget + endToEnd) * chance(3, a) + disjoint * chance(4, a);
        } else {
          first = edges * chance(1, a, 1, b);
          second = first + sameSource * chance(1, a, 2, b) + sameTarget * chance(2, a, 1, b) + disjoint * chance(2, a, 2, b);
        }
        const c = a * this.nCategories + b;
        this.mean[c] += first;
        this.variance[c] += second - first * first;
        this.scale[c] += second;
      }
    }
  }

  /** How many standard deviations each count is from its mean; NaN where every shuffle
   * gives the same count. */
  z(counts: Float64Array): Float64Array {
    return counts.map((count, c) => (
      this.variance[c] > VARIANCE_ROUNDING * this.scale[c] ? (count - this.mean[c]) / Math.sqrt(this.variance[c]) : NaN));
  }
}

/** squidpy `nhood_enrichment`: neighbour-pair counts by category against shuffled labels,
 * with the mean and variance over all possible shuffles rather than a sample of them.
 * Cells with a negative code are never counted, and labels are shuffled among the
 * labelled cells only; with `samples` (the codes the neighbours were found with), among
 * those of each sample, whose means and variances then add up.
 *
 * The moments are those of join counts (Cliff & Ord 1981). The squared count of a → b
 * pairs sums, over every two edges, the chance that both join a to b, which depends only
 * on how the two share cells: the same edge, an edge and its reverse, a shared source, a
 * shared target, end to end, or no cell in common. */
export function neighborhoodEnrichment(
  codes: Int32Array, nCategories: number, neighbors: Int32Array, k: number, samples?: Int32Array,
): NeighborhoodEnrichment {
  const n = codes.length;
  if (neighbors.length !== n * k) throw new RangeError(`expected ${n * k} neighbour indices, got ${neighbors.length}`);
  for (const code of codes) if (code >= nCategories) throw new RangeError(`category code ${code} is outside 0..${nCategories - 1}`);
  const { sampleOf, sizes } = samplesOf(neighbors, k, samples);
  const nSamples = sizes.length;
  const counts = new Float64Array(nCategories * nCategories);
  const labelled = new Float64Array(nSamples * nCategories);
  const edges = new Float64Array(nSamples);
  const reversed = new Float64Array(nSamples);
  const outDegree = new Int32Array(n);
  const inDegree = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const a = codes[i];
    const s = sampleOf[i];
    if (a < 0 || s < 0) continue;
    labelled[s * nCategories + a]++;
    for (let e = i * k; e < i * k + k; e++) {
      const j = neighbors[e];
      const b = codes[j];
      if (b < 0) continue;
      counts[a * nCategories + b]++;
      edges[s]++;
      outDegree[i]++;
      inDegree[j]++;
      if (isMutual(neighbors, k, i, j)) reversed[s]++;
    }
  }
  // Ordered pairs of edges by the cells they share.
  const sameSource = new Float64Array(nSamples);
  const sameTarget = new Float64Array(nSamples);
  const endToEnd = reversed.map((r) => -2 * r);
  for (let i = 0; i < n; i++) {
    const s = sampleOf[i];
    if (s < 0) continue;
    sameSource[s] += outDegree[i] * (outDegree[i] - 1);
    sameTarget[s] += inDegree[i] * (inDegree[i] - 1);
    endToEnd[s] += 2 * inDegree[i] * outDegree[i];
  }

  const chance = new ChanceCounts(nCategories);
  for (let l = 0; l < nSamples; l++) {
    chance.add(labelled.subarray(l * nCategories, (l + 1) * nCategories), {
      edges: edges[l], reversed: reversed[l], sameSource: sameSource[l], sameTarget: sameTarget[l], endToEnd: endToEnd[l],
    });
  }
  return { counts, z: chance.z(counts) };
}

export interface NeighborPreference {
  // nCategories × nCategories, row-major. The share of the row category's cells that have a
  // neighbour of the column category; NaN for a category with no cells.
  touching: Float64Array;
  // How many such neighbours each of those cells has, on average; 0 where there are none.
  each: Float64Array;
  // How far that is from chance, in standard deviations; NaN where every shuffle drawn gave the same.
  z: Float64Array;
}

/** Which way a preference between two categories goes: COZI (Schiller et al. 2026), as
 * squidpy's `nhood_enrichment(normalization='conditional')`. The pairs from a to b are
 * divided by the cells of a that have any b beside them, so that a few cells of a
 * surrounded by b and many cells of a without it aren't averaged into indifference. The
 * mean and spread are over `nShuffles` shuffles of the labels, within each sample. */
export function neighborPreference(
  codes: Int32Array, nCategories: number, neighbors: Int32Array, k: number, samples: Int32Array | undefined,
  { nShuffles = 1000, seed = 0 }: { nShuffles?: number; seed?: number } = {}, progress: Progress = silent,
): NeighborPreference {
  const { sampleOf, sizes } = samplesOf(neighbors, k, samples);
  const cells = sizes.map((): number[] => []);
  codes.forEach((code, i) => { if (code >= 0 && sampleOf[i] >= 0) cells[sampleOf[i]].push(i); });
  const pairs = nCategories * nCategories;
  const counts = new Float64Array(pairs);
  const holding = new Float64Array(pairs);
  const lastSeen = new Int32Array(nCategories);
  // The pairs from a to b for each cell of a with a neighbour in b, left in `out`.
  const measure = (labels: Int32Array, out: Float64Array) => {
    counts.fill(0);
    holding.fill(0);
    lastSeen.fill(-1);
    for (const own of cells) {
      for (const i of own) {
        const row = labels[i] * nCategories;
        for (let e = i * k; e < i * k + k; e++) {
          const b = labels[neighbors[e]];
          if (b < 0) continue;
          counts[row + b]++;
          if (lastSeen[b] === i) continue;
          lastSeen[b] = i;
          holding[row + b]++;
        }
      }
    }
    for (let c = 0; c < pairs; c++) out[c] = holding[c] ? counts[c] / holding[c] : 0;
  };
  const observed = new Float64Array(pairs);
  measure(codes, observed);
  const ofEach = new Float64Array(nCategories);
  for (const own of cells) for (const i of own) ofEach[codes[i]]++;
  const touching = holding.map((v, c) => v / ofEach[Math.floor(c / nCategories)]);

  const random = mulberry32(seed);
  const labels = codes.slice();
  const drawn = new Float64Array(pairs);
  const sum = new Float64Array(pairs);
  const squares = new Float64Array(pairs);
  for (let s = 0; s < nShuffles; s++) {
    for (const own of cells) {
      for (let i = own.length - 1; i > 0; i--) {
        const j = randomInt(random, i + 1);
        const t = labels[own[i]];
        labels[own[i]] = labels[own[j]];
        labels[own[j]] = t;
      }
    }
    measure(labels, drawn);
    // Deviations from what was observed, whose squares lose less to rounding.
    for (let c = 0; c < pairs; c++) {
      const d = drawn[c] - observed[c];
      sum[c] += d;
      squares[c] += d * d;
    }
    progress((s + 1) / nShuffles, 'Shuffling the labels');
  }
  const z = sum.map((d, c) => {
    const mean = d / nShuffles;
    const variance = squares[c] / nShuffles - mean * mean;
    return variance > VARIANCE_ROUNDING * Math.max(1, squares[c] / nShuffles) ? -mean / Math.sqrt(variance) : NaN;
  });
  return { touching, each: observed, z };
}

/** x (x − 1) … over `terms` terms: the ways to pick that many of x cells in order. */
function falling(x: number, terms: number): number {
  let product = 1;
  for (let t = 0; t < terms; t++) product *= x - t;
  return product;
}

/** Each cell's neighbourhood make-up: the fraction of each category among the labelled
 * cells in {the cell itself and its k neighbours}, row-major n × nCategories. A cell with
 * no labelled cell in its neighbourhood, or without neighbours, gets an all-zero row. */
export function nicheComposition(codes: Int32Array, nCategories: number, neighbors: Int32Array, k: number): Float32Array {
  const n = codes.length;
  if (neighbors.length !== n * k) throw new RangeError(`expected ${n * k} neighbour indices, got ${neighbors.length}`);
  const out = new Float32Array(n * nCategories);
  for (let i = 0; i < n; i++) {
    if (neighbors[i * k] < 0) continue;
    let labelled = 0;
    const add = (code: number) => {
      if (code < 0) return;
      out[i * nCategories + code]++;
      labelled++;
    };
    add(codes[i]);
    for (let e = i * k; e < i * k + k; e++) add(codes[neighbors[e]]);
    if (labelled > 0) for (let c = 0; c < nCategories; c++) out[i * nCategories + c] /= labelled;
  }
  return out;
}

/** Lloyd's k-means with k-means++ seeding on row-major n × dim data; labels are
 * renumbered so cluster 0 is the largest. Stops when no point changes cluster. Bounds on
 * each point's distances (Hamerly 2010) spare measuring the points that can't change
 * cluster, which leaves the labels as they would be without them. */
export function kmeans(
  data: Float32Array, n: number, dim: number, nClusters: number, seed: number, maxIter = 300, progress: Progress = silent,
): Int32Array {
  if (data.length !== n * dim) throw new RangeError(`expected ${n * dim} values, got ${data.length}`);
  if (!(nClusters >= 1 && nClusters <= n)) throw new RangeError(`nClusters must be between 1 and ${n}, got ${nClusters}`);
  const random = mulberry32(seed);
  const centres = new Float64Array(nClusters * dim);
  const distanceTo = (i: number, c: number) => {
    let d = 0;
    for (let t = 0; t < dim; t++) {
      const diff = data[i * dim + t] - centres[c * dim + t];
      d += diff * diff;
    }
    return d;
  };
  const setCentre = (c: number, i: number) => {
    for (let t = 0; t < dim; t++) centres[c * dim + t] = data[i * dim + t];
  };

  // k-means++: each further centre is drawn with probability proportional to the squared
  // distance from the nearest centre chosen so far.
  const nearest = new Float64Array(n);
  setCentre(0, randomInt(random, n));
  for (let i = 0; i < n; i++) nearest[i] = distanceTo(i, 0);
  for (let c = 1; c < nClusters; c++) {
    let total = 0;
    for (let i = 0; i < n; i++) total += nearest[i];
    let pick = randomInt(random, n);
    if (total > 0) {
      let target = random() * total;
      for (let i = 0; i < n; i++) {
        target -= nearest[i];
        if (target <= 0 && nearest[i] > 0) {
          pick = i;
          break;
        }
      }
    }
    setCentre(c, pick);
    for (let i = 0; i < n; i++) nearest[i] = Math.min(nearest[i], distanceTo(i, c));
  }

  const labels = new Int32Array(n).fill(-1);
  const sums = new Float64Array(nClusters * dim);
  const sizes = new Float64Array(nClusters);
  // At most how far each point is from its own centre, and at least how far from any other.
  const upper = new Float64Array(n);
  const lower = new Float64Array(n);
  // Far more than the bounds' rounding errors add up to.
  const slack = 1e-9 * data.reduce((largest, v) => Math.max(largest, Math.abs(v)), 0);
  const previous = new Float64Array(nClusters * dim);
  const moved = new Float64Array(nClusters);
  for (let iter = 0; iter < maxIter; iter++) {
    let changed = 0;
    for (let i = 0; i < n; i++) {
      if (iter > 0) {
        if (upper[i] + slack < lower[i]) continue;
        upper[i] = Math.sqrt(distanceTo(i, labels[i]));
        if (upper[i] + slack < lower[i]) continue;
      }
      let best = 0;
      let bestDistance = Infinity;
      let secondDistance = Infinity;
      for (let c = 0; c < nClusters; c++) {
        const d = distanceTo(i, c);
        if (d < bestDistance) {
          secondDistance = bestDistance;
          bestDistance = d;
          best = c;
        } else if (d < secondDistance) {
          secondDistance = d;
        }
      }
      upper[i] = Math.sqrt(bestDistance);
      lower[i] = Math.sqrt(secondDistance);
      if (labels[i] !== best) {
        labels[i] = best;
        changed++;
      }
    }
    progress(iter / maxIter, `k-means iteration ${iter + 1}`);
    if (changed === 0) break;
    sums.fill(0);
    sizes.fill(0);
    for (let i = 0; i < n; i++) {
      const c = labels[i];
      sizes[c]++;
      for (let t = 0; t < dim; t++) sums[c * dim + t] += data[i * dim + t];
    }
    if (sizes.includes(0)) for (let i = 0; i < n; i++) nearest[i] = distanceTo(i, labels[i]);
    previous.set(centres);
    for (let c = 0; c < nClusters; c++) {
      if (sizes[c] > 0) {
        for (let t = 0; t < dim; t++) centres[c * dim + t] = sums[c * dim + t] / sizes[c];
        continue;
      }
      // An emptied cluster restarts at the point worst served by its current centre.
      let far = 0;
      for (let i = 1; i < n; i++) if (nearest[i] > nearest[far]) far = i;
      setCentre(c, far);
      nearest[far] = 0;
    }
    let furthest = 0;
    for (let c = 0; c < nClusters; c++) {
      let d = 0;
      for (let t = c * dim; t < (c + 1) * dim; t++) d += (centres[t] - previous[t]) ** 2;
      moved[c] = Math.sqrt(d);
      if (moved[c] > moved[furthest]) furthest = c;
    }
    const nextFurthest = moved.reduce((most, d, c) => (c === furthest ? most : Math.max(most, d)), 0);
    for (let i = 0; i < n; i++) {
      upper[i] += moved[labels[i]];
      lower[i] -= labels[i] === furthest ? nextFurthest : moved[furthest];
    }
  }
  progress(1, 'k-means');
  return relabelBySize(labels);
}
