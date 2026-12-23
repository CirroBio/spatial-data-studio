// UMAP's layout step (McInnes, Healy & Melville 2018), as umap-learn's
// `optimize_layout_euclidean`: each cell pulled toward its neighbors in the graph and
// pushed from cells drawn at random, starting from the first two principal components
// (umap-learn's `init="pca"`; scanpy starts from the graph's eigenvectors).
import type { WeightedGraph } from './leiden';
import { silent, type Progress } from './progress';
import { gaussian, mulberry32, randomInt } from './random';

export const UMAP_DIMS = 2;
// The curve 1 / (1 + a d^2b) that umap-learn fits to scanpy's min_dist 0.5 and spread 1.
const A = 0.583;
const B = 1.334;
const NEGATIVE_SAMPLES = 5;
const MAX_STEP = 4;
// umap-learn's run lengths, by the number of cells.
const SMALL = 10_000;
const EPOCHS_SMALL = 500;
const EPOCHS_LARGE = 200;
// The start's largest coordinate, and the jitter that parts cells with the same expression.
const START_SPAN = 10;
const START_JITTER = 1e-4;

// d^2b by squared distance, read off a table: working out the power itself takes most of
// the run's time.
const CURVE_STEPS = 32;
const CURVE_END = 2048;
const CURVE = Float64Array.from({ length: CURVE_STEPS * CURVE_END + 1 }, (_, i) => (i / CURVE_STEPS) ** B);
function powB(d2: number): number {
  if (!(d2 < CURVE_END)) return d2 ** B;
  const at = d2 * CURVE_STEPS;
  const i = at | 0;
  return CURVE[i] + (at - i) * (CURVE[i + 1] - CURVE[i]);
}

const clipped = (step: number) => Math.max(-MAX_STEP, Math.min(MAX_STEP, step));

/** A two-dimensional layout, row-major, of the cells of a symmetric `graph` (UMAP's
 * connectivities). `scores` are their principal components, `nComps` a cell. */
export function umapLayout(graph: WeightedGraph, scores: Float32Array, nComps: number, seed = 0, progress: Progress = silent): Float32Array {
  const n = graph.indptr.length - 1;
  const random = mulberry32(seed);
  const xy = new Float32Array(n * UMAP_DIMS);
  let span = 0;
  for (let i = 0; i < n; i++) for (let d = 0; d < Math.min(UMAP_DIMS, nComps); d++) span = Math.max(span, Math.abs(scores[i * nComps + d]));
  for (let i = 0; i < n; i++) {
    for (let d = 0; d < UMAP_DIMS; d++) {
      xy[i * UMAP_DIMS + d] = (d < nComps && span > 0 ? (START_SPAN * scores[i * nComps + d]) / span : 0) + START_JITTER * gaussian(random);
    }
  }

  const epochs = n <= SMALL ? EPOCHS_SMALL : EPOCHS_LARGE;
  const strongest = graph.weights.reduce((max, w) => Math.max(max, w), 0);
  // How many epochs pass between an edge's turns: the strongest has one in each.
  const every = Float32Array.from(graph.weights, (w) => strongest / w);
  const next = every.slice();
  for (let epoch = 0; epoch < epochs; epoch++) {
    const alpha = 1 - epoch / epochs;
    for (let i = 0; i < n; i++) {
      const at = i * UMAP_DIMS;
      for (let e = graph.indptr[i]; e < graph.indptr[i + 1]; e++) {
        if (next[e] > epoch || every[e] > epochs) continue;
        next[e] += every[e];
        const to = graph.indices[e] * UMAP_DIMS;
        let dx = xy[at] - xy[to];
        let dy = xy[at + 1] - xy[to + 1];
        let d2 = dx * dx + dy * dy;
        if (d2 > 0) {
          const power = powB(d2);
          const pull = (-2 * A * B * power) / (d2 * (1 + A * power));
          const sx = alpha * clipped(pull * dx);
          const sy = alpha * clipped(pull * dy);
          xy[at] += sx;
          xy[at + 1] += sy;
          xy[to] -= sx;
          xy[to + 1] -= sy;
        }
        for (let s = 0; s < NEGATIVE_SAMPLES; s++) {
          const other = randomInt(random, n);
          if (other === i) continue;
          dx = xy[at] - xy[other * UMAP_DIMS];
          dy = xy[at + 1] - xy[other * UMAP_DIMS + 1];
          d2 = dx * dx + dy * dy;
          const push = (2 * B) / ((0.001 + d2) * (1 + A * powB(d2)));
          xy[at] += alpha * clipped(push * dx);
          xy[at + 1] += alpha * clipped(push * dy);
        }
      }
    }
    progress((epoch + 1) / epochs, 'Laying out the cell map');
  }
  return xy;
}
