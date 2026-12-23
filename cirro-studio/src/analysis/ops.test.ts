import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { describe, expect, it } from 'vitest';
import { handleRequest, ops, type AnalysisMessage, type AnalysisRequest } from './ops';
import { silent } from './progress';
import { mulberry32 } from './random';
import { spatialKnn } from './spatial';
import { adjustedRandIndex, simulatedTypes } from './testData';

function collect(request: AnalysisRequest) {
  const messages: { message: AnalysisMessage; transfer: Transferable[] }[] = [];
  handleRequest(request, (message, transfer) => messages.push({ message, transfer }));
  return messages;
}

/** The mean share of each point's `k` nearest that carry its own label. */
function neighborsAlike(xy: Float32Array, labels: ArrayLike<number>, k: number): number {
  const neighbors = spatialKnn(xy, labels.length, k);
  return neighbors.reduce((sum, j, s) => sum + Number(labels[j] === labels[Math.floor(s / k)]), 0) / neighbors.length;
}

// The ops own the matrix they are given, and write over it.
const copy = (m: ExpressionMatrix) => ({ ...m, indices: m.indices.slice(), data: m.data.slice() });

describe('analysis ops', () => {
  it('clusters simulated cell types end to end, log-normalizing counts first', () => {
    const { matrix, types } = simulatedTypes(5, 1500, 150, 10, 1);
    const result = ops.cluster({ matrix, nComps: 20 }, silent);
    expect(result.normalized).toBe(true);
    expect(result.nComps).toBe(20);
    expect(result.pca).toHaveLength(1500 * 20);
    expect(result.genes).toHaveLength(150);
    expect(adjustedRandIndex(result.labels, types)).toBeGreaterThan(0.9);
    expect(result.nClusters).toBe(new Set(result.labels).size);
  });

  it('clusters again at another resolution from the graph it made', () => {
    const { matrix } = simulatedTypes(5, 1500, 150, 10, 1);
    const run = (resolution: number) => ops.cluster({ matrix: copy(matrix), nComps: 20, resolution }, silent);
    const made = run(1);
    const finer = run(4);
    expect(finer.nClusters).toBeGreaterThan(made.nClusters);
    expect(ops.cluster({ made, resolution: 4 }, silent)).toEqual(finer);
    expect(ops.cluster({ made, resolution: 1 }, silent)).toEqual(made);
  });

  it('frees the matrix it owns once clustering has no more use for it', () => {
    const { matrix } = simulatedTypes(3, 300, 60, 10, 2);
    // Node 20 has no `transfer`, as an older browser doesn't.
    const missing = !('transfer' in ArrayBuffer.prototype);
    if (missing) {
      Object.defineProperty(ArrayBuffer.prototype, 'transfer', {
        configurable: true,
        value(this: ArrayBuffer) { return structuredClone(this, { transfer: [this] }); },
      });
    }
    try {
      ops.cluster({ matrix, nComps: 10 }, silent);
    } finally {
      if (missing) Reflect.deleteProperty(ArrayBuffer.prototype, 'transfer');
    }
    expect(matrix.data).toHaveLength(0);
    expect(matrix.indices).toHaveLength(0);
  });

  it.each([['counts', 1], ['log-normalized values', 0.5]])('refuses a missing value among %s, naming its gene', (_, scale) => {
    const args = () => {
      const { matrix, types } = simulatedTypes(3, 300, 60, 10, 2);
      const data = matrix.data.map((v) => v * scale);
      data[matrix.indptr[17] + 1] = NaN;
      return { matrix: { ...matrix, data }, types };
    };
    const xy = Float32Array.from({ length: 600 }, (_, i) => (i % 2 ? Math.floor(i / 40) : (i >> 1) % 20));
    const missing = 'missing or infinite, such as NaN in gene gene17';
    expect(() => ops.cluster({ matrix: args().matrix, nComps: 10 }, silent)).toThrow(missing);
    expect(() => ops.markersForAll({ matrix: args().matrix, codes: args().types, nGroups: 3 }, silent)).toThrow(missing);
    expect(() => ops.compareGroups({ matrix: args().matrix, membership: Uint8Array.from(args().types, (t) => t) }, silent)).toThrow(missing);
    expect(() => ops.moransI({ matrix: args().matrix, xy }, silent)).toThrow(missing);
  });

  it('lays out a cell map from the clusters\' graph when asked', () => {
    const { matrix, types } = simulatedTypes(4, 400, 60, 8, 3);
    const plain = ops.cluster({ matrix: copy(matrix) }, silent);
    const { umap, labels } = ops.cluster({ matrix: copy(matrix), umap: true }, silent);
    expect(plain.umap).toBeNull();
    expect(labels).toEqual(plain.labels);
    expect(neighborsAlike(umap!, types, 10)).toBeGreaterThan(0.95);
  });

  it('clusters a store of fewer cells than a neighborhood holds', () => {
    const { matrix } = simulatedTypes(2, 8, 12, 3, 1);
    const { labels, umap } = ops.cluster({ matrix, umap: true }, silent);
    expect(labels.length).toBe(8);
    expect(umap!.every(Number.isFinite)).toBe(true);
  });

  it('finds domains that hold together on the tissue where clusters of expression do not', () => {
    // Two halves of a tissue, each a different mix of the same three cell types.
    const n = 1200;
    const { matrix, types } = simulatedTypes(3, n, 60, 8, 5);
    const xy = new Float32Array(2 * n);
    const half = new Int32Array(n);
    const random = mulberry32(2);
    for (let i = 0; i < n; i++) {
      half[i] = Number(random() < [0.95, 0.5, 0.05][types[i]]);
      xy[2 * i] = 100 * (half[i] + random());
      xy[2 * i + 1] = 100 * random();
    }
    const apart = ops.domains({ matrix: copy(matrix), xy, spatialWeight: 0, resolution: 0.5 }, silent);
    const together = ops.domains({ matrix: copy(matrix), xy, spatialWeight: 3, resolution: 0.5 }, silent);
    expect(ops.domains({ made: ops.cluster({ matrix: copy(matrix) }, silent), xy, spatialWeight: 3, resolution: 0.5 }, silent)).toEqual(together);
    expect(adjustedRandIndex(apart.labels, types)).toBeGreaterThan(0.95);
    expect(neighborsAlike(xy, together.labels, 6)).toBeGreaterThan(neighborsAlike(xy, apart.labels, 6) + 0.2);
    // A cell in no sample is in no domain, and the rest are still numbered from the largest.
    const samples = half.map((h, i) => (i < 5 ? -1 : h));
    const within = ops.domains({ matrix: copy(matrix), xy, samples, spatialWeight: 1 }, silent);
    expect(Array.from(within.labels.slice(0, 5))).toEqual([-1, -1, -1, -1, -1]);
    expect(within.nClusters).toBe(Math.max(...within.labels) + 1);
  });

  it('finds niches from neighbourhood make-up and leaves cells with no labelled neighbours out', () => {
    // Left half: types 0 and 1 interleaved; right half: type 2 only; one far, unlabelled cell.
    const side = 30;
    const n = side * side + 1;
    const xy = new Float32Array(2 * n);
    const codes = new Int32Array(n);
    for (let i = 0; i < side * side; i++) {
      const x = i % side;
      xy[2 * i] = x;
      xy[2 * i + 1] = Math.floor(i / side);
      codes[i] = x < side / 2 ? i % 2 : 2;
    }
    xy[2 * (n - 1)] = 1e4;
    xy[2 * (n - 1) + 1] = 1e4;
    codes[n - 1] = -1;
    const { labels, nNiches, profiles } = ops.niches({ codes, nCategories: 3, xy, k: 10, nNiches: 2, seed: 0 }, silent);
    expect(nNiches).toBe(2);
    // The far cell's neighbours are labelled, so it still gets a niche.
    expect(labels[n - 1]).toBeGreaterThanOrEqual(0);
    const leftNiche = labels[side * 5 + 2];
    const rightNiche = labels[side * 5 + side - 3];
    expect(leftNiche).not.toBe(rightNiche);
    expect(profiles[rightNiche * 3 + 2]).toBeGreaterThan(0.9);
    expect(profiles[leftNiche * 3 + 0] + profiles[leftNiche * 3 + 1]).toBeGreaterThan(0.9);
  });

  it('marks a cell whose whole neighbourhood is unlabelled with niche -1', () => {
    const xy = Float32Array.from([0, 0, 1, 0, 2, 0, 100, 0, 101, 0]);
    const codes = Int32Array.from([0, 1, 0, -1, -1]);
    const { labels } = ops.niches({ codes, nCategories: 2, xy, k: 1, nNiches: 1 }, silent);
    expect(Array.from(labels)).toEqual([0, 0, 0, -1, -1]);
  });

  it('finds niches within each sample and leaves out one too small', () => {
    // Two samples on one origin, each of one type, and a third of a single cell.
    const xy = Float32Array.from({ length: 82 }, (_, v) => (v % 2 ? 0 : (v >> 2) * 1));
    const samples = Int32Array.from({ length: 41 }, (_, i) => (i === 40 ? 2 : i % 2));
    const { labels, profiles } = ops.niches({ codes: samples.map((s) => s % 2), nCategories: 2, xy, samples, k: 3, nNiches: 2, seed: 0 }, silent);
    expect(Array.from(labels.subarray(0, 40), (l) => l === labels[0])).toEqual(Array.from(samples.subarray(0, 40), (s) => s === 0));
    expect(Array.from(profiles).sort()).toEqual([0, 0, 1, 1]);
    expect(labels[40]).toBe(-1);
  });

  it('posts throttled progress, then the result with its buffers listed for transfer', () => {
    const { matrix } = simulatedTypes(3, 300, 60, 10, 2);
    const messages = collect({ op: 'markersForAll', args: { matrix, codes: Int32Array.from({ length: 300 }, (_, c) => c % 3), nGroups: 3 } });
    const progress = messages.filter((m) => 'progress' in m.message);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.length).toBeLessThan(30);
    const last = messages.at(-1)!;
    expect('result' in last.message).toBe(true);
    expect(last.transfer).toEqual([]);

    const knn = collect({ op: 'spatialKnn', args: { xy: Float32Array.from([0, 0, 1, 0, 0, 2]), k: 1 } }).at(-1)!;
    expect(knn.message).toEqual({ result: Int32Array.from([1, 0, 0]) });
    expect(knn.transfer).toHaveLength(1);
  });

  it('reports a failure as an error message', () => {
    const { matrix } = simulatedTypes(2, 20, 10, 5, 3);
    const [message] = collect({ op: 'markersForAll', args: { matrix, codes: new Int32Array(5), nGroups: 2 } }).map((m) => m.message);
    expect(message).toEqual({ error: 'expected 20 group codes, got 5' });
  });
});
