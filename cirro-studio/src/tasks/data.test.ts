import type { CheckpointHandle, ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { describe, expect, it, vi } from 'vitest';
import { readExpression, readGenes, readMatrix } from './data';

// No dataset is opened here: each key stands for a store of its own.
vi.mock('../workbench/workbench', () => ({ baseOf: (key: string) => key }));

const HELD = 2 ** 27;
const names = (n: number) => Array.from({ length: n }, (_, g) => `g${g}`);

/** A store with a dense X whose gene g is g + 1 in every cell, listing what is read of it:
 * the ranges of genes, null for all of them. */
function denseStore({ nCells, nGenes, genesPerChunk, nonzeros }: { nCells: number; nGenes: number; genesPerChunk: number; nonzeros: number }) {
  const reads: ([number, number] | null)[] = [];
  const estimate = vi.fn(async () => nonzeros);
  const source = {
    getDenseMatrixLayout: async () => ({ nCells, genesPerChunk }),
    estimateDenseNonzeros: estimate,
    searchVarNames: async () => names(nGenes),
    // One cell's values stand for every cell's.
    getExpressionMatrix: async (_: unknown, range?: [number, number]): Promise<ExpressionMatrix> => {
      reads.push(range ?? null);
      const genes = names(nGenes).slice(...(range ?? []));
      return {
        nCells, genes,
        indptr: Float64Array.from({ length: genes.length + 1 }, (_g, g) => g),
        indices: new Int32Array(genes.length),
        data: Float32Array.from(genes, (gene) => Number(gene.slice(1)) + 1),
      };
    },
  };
  return { handle: { source } as unknown as CheckpointHandle, reads, estimate };
}

describe('a dense matrix with too many nonzeros to hold', () => {
  it('is read for gene tests in blocks of whole chunks that cover every gene', async () => {
    // The AtlasXomics stomach section's shape and chunks.
    const { handle, reads } = denseStore({ nCells: 38_957, nGenes: 24_919, genesPerChunk: 16, nonzeros: 9.5e8 });
    const blocks = await readExpression('stomach', handle);
    expect(blocks).toMatchObject({ count: 60, atOnce: 4 });
    for (let b = 0; b < blocks.count; b++) await blocks.read(b);
    expect(reads.slice(0, 2)).toEqual([[0, 416], [416, 832]]);
    expect(reads.at(-1)).toEqual([24_544, 24_919]);
  });

  it('is tested fewer blocks at a time the more a chunk of genes holds', async () => {
    const atOnce = async (key: string, nCells: number, genesPerChunk: number) => (
      await readExpression(key, denseStore({ nCells, nGenes: 20_000, genesPerChunk, nonzeros: 1e9 }).handle)).atOnce;
    expect(await atOnce('wide', 40_000, 780)).toBe(2);
    expect(await atOnce('wider', 500_000, 625)).toBe(1);
  });

  it('is not read whole, and says why', async () => {
    const { handle, reads } = denseStore({ nCells: 1e5, nGenes: 1e4, genesPerChunk: 10, nonzeros: 1e9 });
    await expect(readMatrix('refused', handle)).rejects.toThrow('1,000,000,000 nonzero values');
    expect(reads).toEqual([]);
  });

  it('gives the genes asked for alone, reading each chunk of them once', async () => {
    const { handle, reads } = denseStore({ nCells: 40_000, nGenes: 20_000, genesPerChunk: 4, nonzeros: 5e8 });
    const m = await readGenes('a-few', handle, ['g9', 'g1', 'g2']);
    expect(m.genes).toEqual(['g9', 'g1', 'g2']);
    expect([...m.indptr]).toEqual([0, 40_000, 80_000, 120_000]);
    // Each gene's value is in cell 0, and the other cells have none.
    expect([0, 1, 2].map((g) => [...m.data.subarray(g * 40_000, g * 40_000 + 2)])).toEqual([[10, 0], [2, 0], [3, 0]]);
    expect(reads).toEqual([[8, 12], [0, 4]]);
    await readGenes('a-few', handle, ['g2', 'g9']);
    expect(reads).toHaveLength(2);
  });

  it('shares chunks and the limit on them among readers at the same time', async () => {
    // Chunks wide enough to be read one at a time.
    const { handle, reads } = denseStore({ nCells: 120_000, nGenes: 20_000, genesPerChunk: 500, nonzeros: 5e8 });
    const read = handle.source.getExpressionMatrix!;
    let reading = 0;
    let most = 0;
    handle.source.getExpressionMatrix = async (...args) => {
      most = Math.max(most, ++reading);
      await new Promise((resolve) => setTimeout(resolve));
      reading--;
      return read(...args);
    };
    const cards = await Promise.all([['g1', 'g600'], ['g2', 'g1200'], ['g3', 'g601']].map((genes) => readGenes('cards', handle, genes)));
    expect(cards.map((m) => [m.data[0], m.data[120_000]])).toEqual([[2, 601], [3, 1201], [4, 602]]);
    expect(reads).toEqual([[0, 500], [500, 1000], [1000, 1500]]);
    expect(most).toBe(1);
  });

  it('reads a gene again after a read of it failed', async () => {
    const { handle, reads } = denseStore({ nCells: 40_000, nGenes: 20_000, genesPerChunk: 4, nonzeros: 5e8 });
    const read = handle.source.getExpressionMatrix!;
    handle.source.getExpressionMatrix = async () => { throw new Error('range GET failed: 403'); };
    await expect(readGenes('retried', handle, ['g1'])).rejects.toThrow('403');
    handle.source.getExpressionMatrix = read;
    expect((await readGenes('retried', handle, ['g1'])).genes).toEqual(['g1']);
    expect(reads).toEqual([[0, 4]]);
  });
});

it('keeps the matrix of the dataset on screen when a read for one left since comes in', async () => {
  const left = denseStore({ nCells: 1000, nGenes: 100, genesPerChunk: 10, nonzeros: 1e5 });
  const open = denseStore({ nCells: 1000, nGenes: 100, genesPerChunk: 10, nonzeros: 1e5 });
  const late = readExpression('left', left.handle);
  const matrix = await readMatrix('open', open.handle);
  await late;
  expect(await readMatrix('open', open.handle)).toBe(matrix);
});

describe('a dense matrix that fits', () => {
  it('is read whole, its nonzeros estimated only when its values are too many', async () => {
    const small = denseStore({ nCells: 1000, nGenes: 100, genesPerChunk: 10, nonzeros: 1e5 });
    expect(await readExpression('small', small.handle)).toMatchObject({ nCells: 1000 });
    expect(small.estimate).not.toHaveBeenCalled();
    const sparse = denseStore({ nCells: 1e5, nGenes: 1e4, genesPerChunk: 10, nonzeros: HELD });
    const blocks = await readExpression('mostly-zeros', sparse.handle);
    const whole = await readMatrix('mostly-zeros', sparse.handle);
    expect(await readGenes('mostly-zeros', sparse.handle, ['g1'])).toBe(whole);
    expect(blocks.genes).toBe(whole.genes);
    await blocks.read(0);
    expect(sparse.estimate).toHaveBeenCalledTimes(1);
    expect(sparse.reads).toEqual([null]);
  });

  it('is not held with one nonzero more than the limit', async () => {
    const { handle, reads } = denseStore({ nCells: 1e5, nGenes: 1e4, genesPerChunk: 10, nonzeros: HELD + 1 });
    const blocks = await readExpression('over', handle);
    expect(reads).toEqual([]);
    await blocks.read(0);
    expect(reads).toEqual([[0, 160]]);
  });
});
