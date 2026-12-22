import { makeTable } from 'apache-arrow';
import type { CheckpointHandle, ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { describe, expect, it, vi } from 'vitest';
import { readExpression, readGenes, readMatrix } from './data';

// No dataset is opened here: each key stands for a store of its own.
vi.mock('../workbench/workbench', () => ({ baseOf: (key: string) => key }));

const GENES = ['a', 'b', 'c', 'd', 'e'];
const WHOLE: ExpressionMatrix = { nCells: 2, genes: GENES, indptr: new Float64Array(6), indices: new Int32Array(0), data: new Float32Array(0) };

/** A store with a dense X of `nonzeros`, listing the gene ranges read from it in `ranges`. */
function denseStore(nonzeros: number, ranges: unknown[] = []): CheckpointHandle {
  return {
    source: {
      // Two genes a chunk, and cells enough that a block is one chunk.
      getDenseMatrixLayout: async () => ({ nCells: 2 ** 23, genesPerChunk: 2, nonzeros }),
      searchVarNames: async () => GENES,
      getExpressionMatrix: async (_: unknown, range?: [number, number]) => {
        ranges.push(range);
        return WHOLE;
      },
    },
  } as unknown as CheckpointHandle;
}

describe('a dense matrix with too many nonzeros to hold', () => {
  it('is read for gene tests in blocks of whole chunks that cover every gene', async () => {
    const ranges: unknown[] = [];
    const blocks = await readExpression('too-many', denseStore(1e9, ranges));
    if (!('read' in blocks)) throw new Error('read whole');
    expect(blocks.genes).toEqual(GENES);
    for (let b = 0; b < blocks.count; b++) await blocks.read(b);
    expect(ranges).toEqual([[0, 2], [2, 4], [4, 5]]);
  });

  it('is not read whole, and says why', async () => {
    const ranges: unknown[] = [];
    await expect(readMatrix('refused', denseStore(1e9, ranges))).rejects.toThrow('1,000,000,000 nonzero values');
    expect(ranges).toEqual([]);
  });

  it('gives the genes asked for alone', async () => {
    const values: Record<string, number[]> = { 'X:d': [0, 3, 1], 'X:b': [2, 0, 5] };
    const handle = {
      source: {
        getDenseMatrixLayout: async () => ({ nCells: 3, genesPerChunk: 1, nonzeros: 1e9 }),
        searchVarNames: async () => GENES,
        getFieldData: async (field: string) => makeTable({ value: Float32Array.from(values[field]) }),
      },
    } as unknown as CheckpointHandle;
    const m = await readGenes('a-few', handle, ['d', 'b']);
    expect(m.genes).toEqual(['d', 'b']);
    expect([...m.indptr]).toEqual([0, 3, 6]);
    expect([...m.indices]).toEqual([0, 1, 2, 0, 1, 2]);
    expect([...m.data]).toEqual([0, 3, 1, 2, 0, 5]);
  });
});

it('reads a dense matrix that fits whole', async () => {
  const handle = denseStore(1e6);
  expect(await readExpression('fits', handle)).toBe(WHOLE);
  expect(await readGenes('fits', handle, ['a'])).toBe(WHOLE);
});
