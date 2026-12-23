// How groups of cells keep company at each distance: the pairs of cells a given distance
// apart, counted by their groups and compared with what shuffled labels would give. The
// question is CRAWDAD's (dos Santos Peixoto et al. 2025), which shuffles labels within
// tiles of growing size; here the distance itself grows, over the whole sample, as in a
// cross-type pair correlation function, and chance is worked out in closed form.
import { silent, stage, type Progress } from './progress';
import { mulberry32 } from './random';
import { ChanceCounts, sampleKnn } from './spatial';

export interface AcrossDistances {
  // The upper end of each ring of distance, nearest first.
  edges: Float64Array;
  // nCategories² × rings, the pair varying slower: log2 of the pairs of cells observed over
  // those expected, and how many standard deviations that is from chance over every shuffle.
  ratio: Float64Array;
  z: Float64Array;
  // The typical distance between a cell and its nearest neighbour.
  spacing: number;
  // The cells compared (with a group, and in a sample when there are any), and how many of
  // them the distances were measured from: a random share where there are more pairs than
  // can be counted.
  compared: number;
  measured: number;
}

export interface AcrossOptions {
  // How far to look, in typical spacings.
  reach: number;
  rings: number;
  seed?: number;
  maxPairs?: number;
}

// The first ring ends here, in typical spacings: about a cell's immediate neighbours. On
// the lattices spots sit on, it falls between two distances rather than on one, where
// rounding would decide which spots it holds.
export const FIRST_RING = 2.2;
const MAX_PAIRS = 2e8;
// The cells whose surroundings are counted to estimate the number of pairs.
const PILOT = 400;
// Grid cells across the reach, and steps of squared distance across it for finding a ring.
const GRID_DIVISIONS = 4;
const RING_STEPS = 4096;

/** The cells of one sample on a grid, for visiting those within reach of a position. */
class Grid {
  private readonly start: Int32Array;
  private readonly cells: Int32Array;
  private readonly nx: number;
  private readonly ny: number;
  private readonly x0: number;
  private readonly y0: number;

  constructor(private readonly xy: Float32Array, members: number[], private readonly size: number) {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const c of members) {
      x0 = Math.min(x0, xy[2 * c]);
      x1 = Math.max(x1, xy[2 * c]);
      y0 = Math.min(y0, xy[2 * c + 1]);
      y1 = Math.max(y1, xy[2 * c + 1]);
    }
    this.x0 = x0;
    this.y0 = y0;
    this.nx = Math.floor((x1 - x0) / size) + 1;
    this.ny = Math.floor((y1 - y0) / size) + 1;
    this.start = new Int32Array(this.nx * this.ny + 1);
    for (const c of members) this.start[this.at(c) + 1]++;
    for (let g = 0; g + 1 < this.start.length; g++) this.start[g + 1] += this.start[g];
    const fill = this.start.slice();
    this.cells = new Int32Array(members.length);
    for (const c of members) this.cells[fill[this.at(c)]++] = c;
  }

  private at(c: number): number {
    return Math.floor((this.xy[2 * c + 1] - this.y0) / this.size) * this.nx + Math.floor((this.xy[2 * c] - this.x0) / this.size);
  }

  /** Calls `visit` with each cell but `i` within `reach` of it, and its squared distance. */
  around(i: number, reach: number, visit: (j: number, d2: number) => void) {
    const { xy, size, start, cells, nx, ny } = this;
    const x = xy[2 * i];
    const y = xy[2 * i + 1];
    const limit = reach * reach;
    const toX = Math.min(nx - 1, Math.floor((x + reach - this.x0) / size));
    const toY = Math.min(ny - 1, Math.floor((y + reach - this.y0) / size));
    for (let gy = Math.max(0, Math.floor((y - reach - this.y0) / size)); gy <= toY; gy++) {
      const row = gy * nx;
      const end = start[row + toX + 1];
      for (let p = start[row + Math.max(0, Math.floor((x - reach - this.x0) / size))]; p < end; p++) {
        const j = cells[p];
        const dx = xy[2 * j] - x;
        const dy = xy[2 * j + 1] - y;
        const d2 = dx * dx + dy * dy;
        if (d2 <= limit && j !== i) visit(j, d2);
      }
    }
  }
}

/** Pairs of cells by group and by the ring of distance between them. Cells with no group
 * (a negative code) are left out, as are those in no sample; with `samples`, pairs are
 * within one sample and labels are shuffled within it. */
export function acrossDistances(
  codes: Int32Array, nCategories: number, xy: Float32Array, samples: Int32Array | undefined,
  { reach, rings, seed = 0, maxPairs = MAX_PAIRS }: AcrossOptions, progress: Progress = silent,
): AcrossDistances {
  const n = codes.length;
  const nearest = sampleKnn(xy, n, 1, samples, stage(progress, 0, 0.05));
  const gaps = Float64Array.from(nearest, (j, i) => (j < 0 ? 0 : Math.hypot(xy[2 * i] - xy[2 * j], xy[2 * i + 1] - xy[2 * j + 1]))).filter((d) => d > 0).sort();
  if (!gaps.length) throw new Error('No two cells are at different positions.');
  const spacing = gaps[gaps.length >> 1];
  const far = reach * spacing;
  const edges = Float64Array.from({ length: rings }, (_, r) => far * (FIRST_RING / reach) ** (1 - r / Math.max(rings - 1, 1)));
  edges[rings - 1] = far;
  // The ring a squared distance may start in, by steps; it is at most a few rings on.
  const ringFrom = Uint8Array.from({ length: RING_STEPS + 1 }, (_, s) => edges.findIndex((e) => e * e >= (s * far * far) / RING_STEPS * (1 - 1e-12)));
  const squares = edges.map((e) => e * e);

  const members = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const sample = samples ? samples[i] : 0;
    if (codes[i] < 0 || sample < 0) continue;
    const own = members.get(sample);
    if (own) own.push(i);
    else members.set(sample, [i]);
  }
  const grids = new Map([...members].map(([sample, cells]) => [sample, new Grid(xy, cells, far / GRID_DIVISIONS)]));
  const labelled = [...members.values()].reduce((sum, cells) => sum + cells.length, 0);

  const random = mulberry32(seed);
  let seen = 0;
  let tried = 0;
  for (const [sample, cells] of members) {
    const here = Math.ceil((PILOT * cells.length) / labelled);
    for (let t = 0; t < here; t++) grids.get(sample)!.around(cells[Math.floor(random() * cells.length)], far, () => { seen++; });
    tried += here;
  }
  const share = Math.min(1, maxPairs / Math.max(1, (seen / Math.max(tried, 1)) * labelled));
  const isSource = Uint8Array.from(codes, () => Number(share === 1 || random() < share));

  const pairs = nCategories * nCategories;
  const byRing = Array.from({ length: rings }, () => ({ counts: new Float64Array(pairs), chance: new ChanceCounts(nCategories) }));
  const outDegree = new Int32Array(n * rings);
  const inDegree = new Int32Array(n * rings);
  let measured = 0;
  let done = 0;
  for (const [sample, cells] of members) {
    const grid = grids.get(sample)!;
    const reversed = new Float64Array(rings);
    const sizes = new Float64Array(nCategories);
    for (const i of cells) {
      sizes[codes[i]]++;
      if ((done++ & 1023) === 0) progress(0.05 + (0.95 * done) / labelled, 'Counting pairs at each distance');
      if (!isSource[i]) continue;
      measured++;
      const row = codes[i] * nCategories;
      grid.around(i, far, (j, d2) => {
        let r = ringFrom[Math.floor((d2 / (far * far)) * RING_STEPS)];
        while (r + 1 < rings && d2 > squares[r]) r++;
        byRing[r].counts[row + codes[j]]++;
        outDegree[i * rings + r]++;
        inDegree[j * rings + r]++;
        reversed[r] += isSource[j];
      });
    }
    byRing.forEach(({ chance }, r) => {
      const stats = { edges: 0, reversed: reversed[r], sameSource: 0, sameTarget: 0, endToEnd: -2 * reversed[r] };
      for (const i of cells) {
        const out = outDegree[i * rings + r];
        const into = inDegree[i * rings + r];
        stats.edges += out;
        stats.sameSource += out * (out - 1);
        stats.sameTarget += into * (into - 1);
        stats.endToEnd += 2 * out * into;
      }
      chance.add(sizes, stats);
    });
  }

  const ratio = new Float64Array(pairs * rings);
  const z = new Float64Array(pairs * rings);
  byRing.forEach(({ counts, chance }, r) => {
    const zs = chance.z(counts);
    counts.forEach((count, c) => {
      ratio[c * rings + r] = chance.mean[c] > 0 ? Math.log2(count / chance.mean[c]) : NaN;
      z[c * rings + r] = zs[c];
    });
  });
  progress(1, 'Counting pairs at each distance');
  return { edges, ratio, z, spacing, compared: labelled, measured };
}
