// The analyses the worker runs, by name. Expression ops log-normalize first when the
// stored values look like raw counts; spatial ops build the kNN graph from positions.
import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { acrossDistances } from './across';
import { DISTANCE_MIN_CELLS, MORAN_MIN_CELLS, NICHE_COUNT, NICHE_NEIGHBOURS, PREFERENCE_SHUFFLES, QUALITY_NEIGHBOURS, SPATIAL_NEIGHBOURS } from './defaults';
import { distanceToNearest, distanceTrends } from './distance';
import { highlyVariableGenes, pca } from './embedding';
import { labelCount, relabelBySize } from './labels';
import { leiden, type WeightedGraph } from './leiden';
import { logNormalize, looksLikeCounts } from './matrix';
import { knnGraph, umapConnectivities } from './neighbors';
import { stage, type Progress } from './progress';
import { cellQuality } from './quality';
import { compareGroups, markersForAll } from './rankGenes';
import { scoreGenes } from './score';
import { kmeans, moransI, neighborhoodEnrichment, neighborPreference, nicheComposition, sampleKnn, spatialGraph, spatialKnn } from './spatial';
import { transferables } from './transfer';
import { umapLayout } from './umap';

export interface ExpressionEmbedding {
  // Row-major nCells × nComps, as obsm['X_pca'].
  pca: Float32Array;
  nComps: number;
  varianceRatio: Float64Array;
  // The genes the PCA used: the highly variable ones, or every gene of a small panel.
  genes: Int32Array;
  // True when the stored values were taken as counts and log-normalized first.
  normalized: boolean;
}

export interface ClusterResult extends ExpressionEmbedding {
  labels: Int32Array;
  nClusters: number;
  // The UMAP laid out from the same graph, row-major nCells × 2, when asked for.
  umap: Float32Array | null;
}

export interface NicheResult {
  // Niche of each cell; -1 where no labelled cell is within its neighbourhood.
  labels: Int32Array;
  nNiches: number;
  // Row-major nNiches × nCategories: each niche's mean neighbourhood composition.
  profiles: Float32Array;
}

/** What a test of each gene on its own takes. `cellTotals` comes with a matrix that holds
 * only some of the genes (blocks.ts), which can't say how to normalize them: the cells'
 * totals over every gene, or null when the stored values are not counts. */
interface GeneTestArgs {
  matrix: ExpressionMatrix;
  cellTotals?: Float64Array | null;
}

/** Where the cells are, for an analysis of each cell's nearest neighbours. */
interface NeighborArgs {
  xy: Float32Array;
  k?: number;
  // Each cell's sample, when there are several: neighbours are found within it (sampleKnn).
  samples?: Int32Array;
}

/** The values an expression analysis runs on: log-normalized when they look like counts.
 * The worker owns the matrix it was sent (client.ts), so it is normalized in place. */
function analysisMatrix(m: ExpressionMatrix, cellTotals?: Float64Array | null): ExpressionMatrix {
  if (cellTotals) return logNormalize(m, undefined, true, cellTotals);
  return cellTotals === undefined && looksLikeCounts(m) ? logNormalize(m, undefined, true) : m;
}

interface ExpressionGraphArgs {
  matrix: ExpressionMatrix;
  nTopGenes?: number;
  nComps?: number;
  k?: number;
  seed?: number;
}

/** The cells joined to those most like them in expression, as scanpy's defaults do it. */
function expressionGraph(args: ExpressionGraphArgs, progress: Progress): { graph: WeightedGraph; embedding: ExpressionEmbedding } {
  // k excludes the cell itself, so the default 14 is scanpy's n_neighbors=15.
  const { matrix, nTopGenes = 2000, nComps = 50, seed = 0 } = args;
  const k = Math.min(args.k ?? 14, matrix.nCells - 1);
  const normalized = looksLikeCounts(matrix);
  const m = normalized ? logNormalize(matrix, undefined, true) : matrix;
  progress(0.02, 'Selecting variable genes');
  const genes = highlyVariableGenes(m, nTopGenes);
  const comps = Math.min(nComps, genes.length - 1, m.nCells - 1);
  const { scores, varianceRatio } = pca(m, genes, comps, seed, stage(progress, 0.05, 0.2));
  const knn = knnGraph(scores, m.nCells, comps, k, seed, stage(progress, 0.2, 1));
  return {
    graph: umapConnectivities(knn, m.nCells, k),
    embedding: { pca: scores, nComps: comps, varianceRatio, genes: Int32Array.from(genes), normalized },
  };
}

export const ops = {
  compareGroups: (args: GeneTestArgs & { membership: Uint8Array }, progress: Progress) =>
    compareGroups(analysisMatrix(args.matrix, args.cellTotals), args.membership, progress),

  markersForAll: (args: GeneTestArgs & { codes: Int32Array; nGroups: number }, progress: Progress) =>
    markersForAll(analysisMatrix(args.matrix, args.cellTotals), args.codes, args.nGroups, progress),

  spatialKnn: (args: { xy: Float32Array; k: number }, progress: Progress) => spatialKnn(args.xy, args.xy.length / 2, args.k, progress),

  moransI: (args: GeneTestArgs & NeighborArgs & { minCells?: number }, progress: Progress) => {
    const { matrix, xy, samples, k = SPATIAL_NEIGHBOURS, minCells = MORAN_MIN_CELLS } = args;
    const neighbors = sampleKnn(xy, matrix.nCells, k, samples, stage(progress, 0, 0.1));
    return moransI(analysisMatrix(matrix, args.cellTotals), neighbors, k, { minCells, samples }, stage(progress, 0.1, 1));
  },

  neighborhoodEnrichment: (args: NeighborArgs & { codes: Int32Array; nCategories: number }, progress: Progress) => {
    const { codes, nCategories, xy, samples, k = SPATIAL_NEIGHBOURS } = args;
    return neighborhoodEnrichment(codes, nCategories, sampleKnn(xy, codes.length, k, samples, progress), k, samples);
  },

  neighborPreference: (args: NeighborArgs & { codes: Int32Array; nCategories: number; nShuffles?: number }, progress: Progress) => {
    const { codes, nCategories, xy, samples, k = SPATIAL_NEIGHBOURS, nShuffles = PREFERENCE_SHUFFLES } = args;
    const neighbors = sampleKnn(xy, codes.length, k, samples, stage(progress, 0, 0.1));
    return neighborPreference(codes, nCategories, neighbors, k, samples, { nShuffles }, stage(progress, 0.1, 1));
  },

  acrossDistances: (args: { codes: Int32Array; nCategories: number; xy: Float32Array; samples?: Int32Array; reach: number; rings: number }, progress: Progress) =>
    acrossDistances(args.codes, args.nCategories, args.xy, args.samples, { reach: args.reach, rings: args.rings }, progress),

  cellQuality: (args: NeighborArgs & { matrix: ExpressionMatrix }, progress: Progress) => {
    const { matrix, xy, samples, k = QUALITY_NEIGHBOURS } = args;
    return cellQuality(matrix, sampleKnn(xy, matrix.nCells, k, samples, stage(progress, 0, 0.3)), k, stage(progress, 0.3, 1));
  },

  distanceToNearest: (args: { xy: Float32Array; target: Uint8Array; samples?: Int32Array }, progress: Progress) =>
    distanceToNearest(args.xy, args.target, args.samples, progress),

  distanceTrends: (
    args: GeneTestArgs & { distance: Float32Array; band: Int32Array; sizes: Float64Array; minCells?: number }, progress: Progress,
  ) => distanceTrends(
    analysisMatrix(args.matrix, args.cellTotals), args.distance, args.band, args.sizes, args.minCells ?? DISTANCE_MIN_CELLS, progress,
  ),

  niches: (
    args: NeighborArgs & { codes: Int32Array; nCategories: number; nNiches?: number; seed?: number },
    progress: Progress,
  ): NicheResult => {
    const { codes, nCategories, xy, samples, k = NICHE_NEIGHBOURS, nNiches = NICHE_COUNT, seed = 0 } = args;
    const n = codes.length;
    const neighbors = sampleKnn(xy, n, k, samples, stage(progress, 0, 0.2));
    const composition = nicheComposition(codes, nCategories, neighbors, k);
    const kept: number[] = [];
    for (let i = 0; i < n; i++) if (composition.subarray(i * nCategories, (i + 1) * nCategories).some((f) => f > 0)) kept.push(i);
    const rows = new Float32Array(kept.length * nCategories);
    if (kept.length === 0) throw new Error('No cell has a labeled cell in its neighborhood.');
    kept.forEach((cell, r) => rows.set(composition.subarray(cell * nCategories, (cell + 1) * nCategories), r * nCategories));
    const keptLabels = kmeans(rows, kept.length, nCategories, Math.min(nNiches, kept.length), seed, 300, stage(progress, 0.2, 1));
    const found = labelCount(keptLabels);
    const labels = new Int32Array(n).fill(-1);
    const profiles = new Float32Array(found * nCategories);
    const sizes = new Float64Array(found);
    kept.forEach((cell, r) => {
      const niche = keptLabels[r];
      labels[cell] = niche;
      sizes[niche]++;
      for (let c = 0; c < nCategories; c++) profiles[niche * nCategories + c] += rows[r * nCategories + c];
    });
    for (let i = 0; i < profiles.length; i++) profiles[i] /= sizes[Math.floor(i / nCategories)];
    return { labels, nNiches: found, profiles };
  },

  cluster: (args: ExpressionGraphArgs & { resolution?: number; umap?: boolean }, progress: Progress): ClusterResult => {
    const { resolution = 1, umap = false, seed = 0 } = args;
    const graphDone = umap ? 0.6 : 0.9;
    const { graph, embedding } = expressionGraph(args, stage(progress, 0, graphDone));
    const labels = leiden(graph, { resolution, seed }, stage(progress, graphDone, graphDone + 0.1));
    return {
      ...embedding, labels, nClusters: labelCount(labels),
      umap: umap ? umapLayout(graph, embedding.pca, embedding.nComps, seed, stage(progress, graphDone + 0.1, 1)) : null,
    };
  },

  domains: (args: ExpressionGraphArgs & NeighborArgs & { resolution?: number; spatialWeight?: number }, progress: Progress): ClusterResult => {
    const { matrix, xy, samples, k = SPATIAL_NEIGHBOURS, resolution = 1, spatialWeight = 1, seed = 0 } = args;
    const neighbors = sampleKnn(xy, matrix.nCells, k, samples, stage(progress, 0, 0.05));
    // `k` is the neighbours on the tissue; those in expression keep their own number.
    const { graph, embedding } = expressionGraph({ ...args, k: undefined }, stage(progress, 0.05, 0.9));
    const labels = leiden(graph, { resolution, seed, layer: { graph: spatialGraph(neighbors, k), weight: spatialWeight } }, stage(progress, 0.9, 1));
    if (samples) for (let i = 0; i < labels.length; i++) if (neighbors[i * k] < 0) labels[i] = -1;
    // Leaving cells out can empty a domain, or change which is largest.
    const kept = samples ? relabelBySize(labels) : labels;
    return { ...embedding, labels: kept, nClusters: labelCount(kept), umap: null };
  },

  scoreGenes: (args: { matrix: ExpressionMatrix; genes: number[]; seed?: number; ctrlSize?: number; nBins?: number }) =>
    scoreGenes(analysisMatrix(args.matrix), args.genes, args.seed ?? 0, { ctrlSize: args.ctrlSize, nBins: args.nBins }),
};

export type Ops = typeof ops;
export type OpName = keyof Ops;
export type OpArgs<O extends OpName> = Parameters<Ops[O]>[0];
export type OpResult<O extends OpName> = ReturnType<Ops[O]>;

export interface AnalysisRequest<O extends OpName = OpName> {
  op: O;
  args: OpArgs<O>;
}

export type AnalysisMessage = { progress: number; message: string } | { result: unknown } | { error: string };

const PROGRESS_INTERVAL_MS = 200;
const PROGRESS_STEP = 0.05;

/** Runs one request, posting throttled progress and then the result (its typed-array
 * buffers listed for transfer) or the error message. */
export function handleRequest(request: AnalysisRequest, post: (message: AnalysisMessage, transfer: Transferable[]) => void): void {
  let lastTime = -Infinity;
  let lastFraction = -1;
  let lastMessage = '';
  const progress: Progress = (fraction, message) => {
    const now = performance.now();
    const moved = fraction > lastFraction;
    if (message !== lastMessage || fraction - lastFraction >= PROGRESS_STEP || (moved && now - lastTime >= PROGRESS_INTERVAL_MS)) {
      lastTime = now;
      lastFraction = fraction;
      lastMessage = message;
      post({ progress: fraction, message }, []);
    }
  };
  try {
    const run = ops[request.op] as (args: OpArgs<OpName>, progress: Progress) => unknown;
    const result = run(request.args, progress);
    post({ result }, transferables(result));
  } catch (error) {
    post({ error: error instanceof Error ? error.message : String(error) }, []);
  }
}
