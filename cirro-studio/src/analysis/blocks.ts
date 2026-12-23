// The tests that take each gene on its own, a block of genes to a worker: a held matrix is
// shared out among a few, and of one with too many nonzeros to hold a few blocks at a time
// are read, tested and dropped. Only the correction for multiple tests and the order need
// every gene, and both are made here once all are in.
import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { mapLimit } from '../lib/async';
import { runInWorker, type RunOptions } from './client';
import { addCellTotals, largestCount } from './matrix';
import type { OpArgs, OpResult } from './ops';
import type { GeneTest } from './rankGenes';
import { benjaminiHochberg } from './stats';

export interface GeneBlocks {
  nCells: number;
  genes: string[];
  count: number;
  // How many blocks are read and tested side by side.
  atOnce: number;
  read: (block: number) => Promise<ExpressionMatrix>;
}

// The most workers a held matrix is shared among, and the fewest nonzeros worth one.
const MAX_SHARES = 4;
const MIN_SHARE = 500_000;

/** A held matrix as blocks for workers to test side by side, of about as many nonzeros
 * each. One processor is left to the page. */
export function inShares(m: ExpressionMatrix, processors = navigator.hardwareConcurrency): GeneBlocks {
  const nonzeros = m.data.length;
  const shares = Math.max(1, Math.min(MAX_SHARES, processors - 1, Math.floor(nonzeros / MIN_SHARE), m.genes.length));
  const starts = [0];
  for (let g = 1; g < m.genes.length && starts.length < shares; g++) {
    if (m.indptr[g] >= (nonzeros * starts.length) / shares) starts.push(g);
  }
  return {
    nCells: m.nCells,
    genes: m.genes,
    count: starts.length,
    atOnce: starts.length,
    // Views of the matrix: `runInWorker` sends a copy of what it is given.
    read: async (b) => {
      const [start, end] = [starts[b], starts[b + 1] ?? m.genes.length];
      const [from, to] = [m.indptr[start], m.indptr[end]];
      return {
        nCells: m.nCells,
        genes: m.genes.slice(start, end),
        indptr: m.indptr.slice(start, end + 1).map((p) => p - from),
        indices: m.indices.subarray(from, to),
        data: m.data.subarray(from, to),
      };
    },
  };
}

/** Rows of tests made a block at a time, adjusted over all of them and sorted by `rank`,
 * highest first, as the test itself does over a whole matrix. */
function pooled<T extends { pval: number; padj: number }>(blocks: T[][], rank: (row: T) => number): T[] {
  const rows = blocks.flat();
  const padj = benjaminiHochberg(rows.map((r) => r.pval));
  return rows.map((r, i) => ({ ...r, padj: padj[i] })).sort((a, b) => rank(b) - rank(a));
}

const byScore = (t: GeneTest) => t.score;

export type GeneTestOp = 'compareGroups' | 'markersForAll' | 'moransI' | 'distanceTrends';

const POOL: { [O in GeneTestOp]: (blocks: OpResult<O>[]) => OpResult<O> } = {
  compareGroups: (blocks) => pooled(blocks, byScore),
  markersForAll: (blocks) => blocks[0].map((_, group) => pooled(blocks.map((b) => b[group]), byScore)),
  moransI: (blocks) => pooled(blocks, (r) => r.I),
  distanceTrends: (blocks) => blocks.flat().sort((a, b) => b.rho - a.rho),
};

export type BlockArgs<O extends GeneTestOp> = Omit<OpArgs<O>, 'matrix' | 'cellTotals'>;

const TESTING = 'Testing the genes';

/** Each cell's total over every gene when the matrix holds counts, null when it doesn't.
 * Values that are not whole numbers settle it from the first block; otherwise every
 * block is read. */
async function countTotals(blocks: GeneBlocks, first: ExpressionMatrix, { signal, onProgress }: RunOptions): Promise<Float64Array | null> {
  const totals = new Float64Array(blocks.nCells);
  let largest = 0;
  for (let b = 0; b < blocks.count; b++) {
    const matrix = b === 0 ? first : await blocks.read(b);
    signal?.throwIfAborted();
    const count = largestCount(matrix);
    if (count === null) return null;
    largest = Math.max(largest, count);
    addCellTotals(matrix, totals);
    onProgress?.((b + 1) / blocks.count, 'Adding up each cell\'s counts');
  }
  return largest > 1 ? totals : null;
}

/** `op` over every gene of `blocks`, with the result it gives for the whole matrix. */
export async function runInBlocks<O extends GeneTestOp>(op: O, blocks: GeneBlocks, args: BlockArgs<O>, options: RunOptions = {}): Promise<OpResult<O>> {
  const { signal, onProgress } = options;
  onProgress?.(0, TESTING);
  let first: ExpressionMatrix | null = await blocks.read(0);
  const cellTotals = await countTotals(blocks, first, options);
  // Stops the blocks under way when the run is cancelled, or when one of them fails.
  const stop = new AbortController();
  const cancel = () => stop.abort();
  const tested = new Float64Array(blocks.count);
  const testBlock = async (b: number) => {
    const matrix = first ?? await blocks.read(b);
    first = null;
    const reached = (fraction: number) => {
      tested[b] = fraction;
      onProgress?.(tested.reduce((sum, f) => sum + f, 0) / blocks.count, TESTING);
    };
    const result = await runInWorker(op, { ...args, matrix, cellTotals } as OpArgs<O>, { signal: stop.signal, onProgress: reached });
    reached(1);
    return result;
  };
  signal?.addEventListener('abort', cancel);
  try {
    signal?.throwIfAborted();
    const results = await mapLimit(Array.from({ length: blocks.count }, (_, b) => b), blocks.atOnce, testBlock, stop.signal);
    signal?.throwIfAborted();
    return POOL[op](results);
  } finally {
    stop.abort();
    signal?.removeEventListener('abort', cancel);
  }
}
