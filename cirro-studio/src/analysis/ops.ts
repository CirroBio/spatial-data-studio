// The analyses the worker runs, by name. Expression ops log-normalize first when the
// stored values look like raw counts; spatial ops build the kNN graph from positions.
import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { ENRICHMENT_PERMUTATIONS, MORAN_MIN_CELLS, NICHE_COUNT, NICHE_NEIGHBOURS, SPATIAL_NEIGHBOURS } from './defaults';
import { highlyVariableGenes, pca } from './embedding';
import { labelCount } from './labels';
import { leiden, type WeightedGraph } from './leiden';
import { addCellTotals, logNormalize, looksLikeCounts, requireFinite } from './matrix';
import { knnGraph, umapConnectivities } from './neighbors';
import { stage, type Progress } from './progress';
import { compareGroups, markersForAll } from './rankGenes';
import { scoreGenes } from './score';
import { kmeans, moransI, neighborhoodEnrichment, nicheComposition, spatialKnn } from './spatial';
import { transferables } from './transfer';

export interface LeidenResult {
  labels: Int32Array;
  nClusters: number;
}

/** What clustering makes before Leiden, none of which depends on the resolution: kept, it
 * lets the `leiden` op cluster again at another one. */
export interface CellGraph {
  // Row-major nCells × nComps, as obsm['X_pca'].
  pca: Float32Array;
  nComps: number;
  varianceRatio: Float64Array;
  // The genes the PCA used: the highly variable ones, or every gene of a small panel.
  genes: Int32Array;
  // True when the stored values were taken as counts and log-normalized first.
  normalized: boolean;
  // UMAP connectivities of each cell's nearest neighbours in the PCA.
  graph: WeightedGraph;
}

export type ClusterResult = LeidenResult & CellGraph;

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

/** The values an expression analysis runs on: log-normalized when they look like counts.
 * The worker owns the matrix it was sent (client.ts), so it is normalized in place. */
function analysisMatrix(m: ExpressionMatrix, cellTotals?: Float64Array | null): ExpressionMatrix {
  requireFinite(m);
  if (cellTotals) return logNormalize(m, undefined, true, cellTotals);
  return cellTotals === undefined && looksLikeCounts(m) ? logNormalize(m, undefined, true) : m;
}

/** Gives a buffer's memory back now rather than whenever it is next collected, in a
 * browser that can. */
function release({ buffer }: Int32Array | Float32Array): void {
  (buffer as ArrayBuffer & { transfer?: (length: number) => ArrayBuffer }).transfer?.(0);
}

function communities(graph: WeightedGraph, resolution: number, seed: number, progress: Progress): LeidenResult {
  const labels = leiden(graph, { resolution, seed }, progress);
  return { labels, nClusters: labelCount(labels) };
}

export const ops = {
  /** Each cell's sum over the genes of the matrix. */
  cellTotals: ({ matrix }: { matrix: ExpressionMatrix }) => addCellTotals(matrix, new Float64Array(matrix.nCells)),

  compareGroups: (args: GeneTestArgs & { membership: Uint8Array }, progress: Progress) =>
    compareGroups(analysisMatrix(args.matrix, args.cellTotals), args.membership, progress),

  markersForAll: (args: GeneTestArgs & { codes: Int32Array; nGroups: number }, progress: Progress) =>
    markersForAll(analysisMatrix(args.matrix, args.cellTotals), args.codes, args.nGroups, progress),

  spatialKnn: (args: { xy: Float32Array; k: number }, progress: Progress) => spatialKnn(args.xy, args.xy.length / 2, args.k, progress),

  moransI: (args: GeneTestArgs & { xy: Float32Array; k?: number; minCells?: number }, progress: Progress) => {
    const { matrix, xy, k = SPATIAL_NEIGHBOURS, minCells = MORAN_MIN_CELLS } = args;
    const neighbors = spatialKnn(xy, matrix.nCells, k, stage(progress, 0, 0.1));
    return moransI(analysisMatrix(matrix, args.cellTotals), neighbors, k, { minCells }, stage(progress, 0.1, 1));
  },

  neighborhoodEnrichment: (
    args: { codes: Int32Array; nCategories: number; xy: Float32Array; k?: number; permutations?: number; seed?: number },
    progress: Progress,
  ) => {
    const { codes, nCategories, xy, k = SPATIAL_NEIGHBOURS, permutations = ENRICHMENT_PERMUTATIONS, seed = 0 } = args;
    const neighbors = spatialKnn(xy, codes.length, k, stage(progress, 0, 0.1));
    return neighborhoodEnrichment(codes, nCategories, neighbors, k, permutations, seed, stage(progress, 0.1, 1));
  },

  niches: (
    args: { codes: Int32Array; nCategories: number; xy: Float32Array; k?: number; nNiches?: number; seed?: number },
    progress: Progress,
  ): NicheResult => {
    const { codes, nCategories, xy, k = NICHE_NEIGHBOURS, nNiches = NICHE_COUNT, seed = 0 } = args;
    const n = codes.length;
    const neighbors = spatialKnn(xy, n, k, stage(progress, 0, 0.2));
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

  /** The whole of clustering. The worker owns the matrix, and frees it once the PCA is made. */
  cluster: (
    args: { matrix: ExpressionMatrix; resolution?: number; nTopGenes?: number; nComps?: number; k?: number; seed?: number },
    progress: Progress,
  ): ClusterResult => {
    // k excludes the cell itself, so the default 14 is scanpy's n_neighbors=15.
    const { matrix, resolution = 1, nTopGenes = 2000, nComps = 50, k = 14, seed = 0 } = args;
    const normalized = looksLikeCounts(matrix);
    const m = analysisMatrix(matrix);
    progress(0.02, 'Selecting variable genes');
    const genes = highlyVariableGenes(m, nTopGenes);
    const comps = Math.min(nComps, genes.length - 1, m.nCells - 1);
    const { scores, varianceRatio } = pca(m, genes, comps, seed, stage(progress, 0.05, 0.2));
    release(m.indices);
    release(m.data);
    const knn = knnGraph(scores, m.nCells, comps, k, seed, stage(progress, 0.2, 0.9));
    const graph = umapConnectivities(knn, m.nCells, k);
    return {
      ...communities(graph, resolution, seed, stage(progress, 0.9, 1)),
      pca: scores,
      nComps: comps,
      varianceRatio,
      genes: Int32Array.from(genes),
      normalized,
      graph,
    };
  },

  /** The clusters `cluster` finds at `resolution`, from the graph it made. */
  leiden: ({ graph, resolution = 1, seed = 0 }: { graph: WeightedGraph; resolution?: number; seed?: number }, progress: Progress): LeidenResult =>
    communities(graph, resolution, seed, progress),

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
