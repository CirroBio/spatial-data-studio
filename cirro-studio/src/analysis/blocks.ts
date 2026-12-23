// The tests that take each gene on its own, a few blocks of genes at a time, each in a
// worker of its own. A matrix with too many nonzeros to hold is read, tested and dropped
// this way, and one that is held is tested sooner, and copied to the workers a part at a
// time. Only the correction for multiple tests needs every gene, and it is made here once
// all are in.
import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { mapLimit } from '../lib/async';
import { runInWorker, type RunOptions } from './client';
import { addCellTotals, largestCount, looksLikeCounts } from './matrix';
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
  // Each cell's total over every gene, or null when the values are not counts. The first
  // run over the blocks fills it in, so later ones over the same object skip that pass.
  cellTotals?: Float64Array | null;
}

// About how many nonzeros a block of a held matrix has (32 MB): enough that starting its
// worker is a small part of the work.
const HELD_BLOCK_NONZEROS = 2 ** 22;
const HELD_AT_ONCE = 8;

/** A matrix already in memory as blocks for `runInBlocks`: views of it, copied only as each
 * is sent to its worker. */
export function heldBlocks(m: ExpressionMatrix, blockNonzeros = HELD_BLOCK_NONZEROS): GeneBlocks {
  const starts = [0];
  for (let g = 1; g < m.genes.length; g++) {
    if (m.indptr[g + 1] - m.indptr[starts[starts.length - 1]] > blockNonzeros) starts.push(g);
  }
  return {
    nCells: m.nCells,
    genes: m.genes,
    count: starts.length,
    atOnce: Math.min(HELD_AT_ONCE, navigator.hardwareConcurrency),
    read: async (block) => {
      const start = starts[block];
      const stop = starts[block + 1] ?? m.genes.length;
      const [from, to] = [m.indptr[start], m.indptr[stop]];
      return {
        nCells: m.nCells,
        genes: m.genes.slice(start, stop),
        indptr: m.indptr.slice(start, stop + 1).map((p) => p - from),
        indices: m.indices.subarray(from, to),
        data: m.data.subarray(from, to),
      };
    },
    // Settled over the whole matrix, as clustering it does: a block's own sample could differ.
    cellTotals: looksLikeCounts(m) ? addCellTotals(m, new Float64Array(m.nCells)) : null,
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

export type GeneTestOp = 'compareGroups' | 'markersForAll' | 'moransI';

const POOL: { [O in GeneTestOp]: (blocks: OpResult<O>[]) => OpResult<O> } = {
  compareGroups: (blocks) => pooled(blocks, byScore),
  markersForAll: (blocks) => blocks[0].map((_, group) => pooled(blocks.map((b) => b[group]), byScore)),
  moransI: (blocks) => pooled(blocks, (r) => r.I),
};

export type BlockArgs<O extends GeneTestOp> = Omit<OpArgs<O>, 'matrix' | 'cellTotals'>;

const TESTING = 'Reading and testing the genes';

/** Each cell's total over every gene when the matrix holds counts, null when it doesn't.
 * Values that are not whole numbers settle it from the first block; otherwise every
 * block is read. */
async function countTotals(blocks: GeneBlocks, first: ExpressionMatrix, { onProgress }: RunOptions, stop: AbortSignal): Promise<Float64Array | null> {
  let whole = true;
  let largest = 0;
  let summed = 0;
  const totals = new Float64Array(blocks.nCells);
  await mapLimit(blockNumbers(blocks), blocks.atOnce, async (b) => {
    if (!whole) return;
    const matrix = b === 0 ? first : await blocks.read(b);
    const count = largestCount(matrix);
    if (count === null) {
      whole = false;
      return;
    }
    largest = Math.max(largest, count);
    const sum = await runInWorker('cellTotals', { matrix }, { signal: stop });
    for (let c = 0; c < totals.length; c++) totals[c] += sum[c];
    onProgress?.(++summed / blocks.count, 'Reading each cell\'s total count');
  }, stop);
  stop.throwIfAborted();
  return whole && largest > 1 ? totals : null;
}

const blockNumbers = (blocks: GeneBlocks) => Array.from({ length: blocks.count }, (_, b) => b);

/** `op` over every gene of `blocks`, with the result it gives for the whole matrix. */
export async function runInBlocks<O extends GeneTestOp>(op: O, blocks: GeneBlocks, args: BlockArgs<O>, options: RunOptions = {}): Promise<OpResult<O>> {
  const { signal, onProgress } = options;
  // Stops the blocks under way when the run is cancelled, or when one of them fails.
  const stop = new AbortController();
  const cancel = () => stop.abort();
  let first: ExpressionMatrix | null = null;
  let tested = 0;
  const testBlock = async (b: number) => {
    const matrix = first ?? await blocks.read(b);
    first = null;
    const result = await runInWorker(op, { ...args, matrix, cellTotals: blocks.cellTotals } as OpArgs<O>, { signal: stop.signal });
    onProgress?.(++tested / blocks.count, TESTING);
    return result;
  };
  signal?.addEventListener('abort', cancel);
  try {
    signal?.throwIfAborted();
    onProgress?.(0, TESTING);
    if (blocks.cellTotals === undefined) {
      first = await blocks.read(0);
      stop.signal.throwIfAborted();
      blocks.cellTotals = await countTotals(blocks, first, options, stop.signal);
    }
    const results = await mapLimit(blockNumbers(blocks), blocks.atOnce, testBlock, stop.signal);
    stop.signal.throwIfAborted();
    return POOL[op](results);
  } finally {
    stop.abort();
    signal?.removeEventListener('abort', cancel);
  }
}
