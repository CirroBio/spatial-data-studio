// The tests that take each gene on its own, over a matrix with too many nonzeros to hold:
// a few blocks of genes at a time are read, tested and dropped. Only the correction for
// multiple tests needs every gene, and it is made here once all are in.
import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { runInWorker, type RunOptions } from './client';
import { addCellTotals, largestCount } from './matrix';
import type { OpArgs, OpResult } from './ops';
import type { GeneTest } from './rankGenes';
import { benjaminiHochberg } from './stats';

export interface GeneBlocks {
  nCells: number;
  genes: string[];
  count: number;
  read: (block: number) => Promise<ExpressionMatrix>;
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

// Blocks read and tested side by side: ranking a gene with a value in every cell takes
// longer than reading it on a fast connection.
const BLOCKS_AT_ONCE = 4;
const TESTING = 'Reading and testing the genes';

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
    onProgress?.((b + 1) / blocks.count, 'Reading each cell\'s total count');
  }
  return largest > 1 ? totals : null;
}

/** `op` over every gene of `blocks`, with the result it gives for the whole matrix. */
export async function runInBlocks<O extends GeneTestOp>(op: O, blocks: GeneBlocks, args: BlockArgs<O>, options: RunOptions = {}): Promise<OpResult<O>> {
  const { signal, onProgress } = options;
  onProgress?.(0, TESTING);
  const first = await blocks.read(0);
  const cellTotals = await countTotals(blocks, first, options);
  const results: OpResult<O>[] = [];
  let next = 0;
  let tested = 0;
  const testBlocks = async () => {
    while (next < blocks.count) {
      signal?.throwIfAborted();
      const b = next++;
      const matrix = b === 0 ? first : await blocks.read(b);
      results[b] = await runInWorker(op, { ...args, matrix, cellTotals } as OpArgs<O>, { signal });
      onProgress?.(++tested / blocks.count, TESTING);
    }
  };
  try {
    await Promise.all(Array.from({ length: BLOCKS_AT_ONCE }, testBlocks));
  } catch (e) {
    // The other blocks under way are the last.
    next = blocks.count;
    throw e;
  }
  return POOL[op](results);
}
