// The whole-matrix read, from each layout a store may hold X in, and through the
// page/worker split it runs under.
import type { AbsolutePath, RangeQuery } from '@zarrita/storage';
import { describe, expect, it } from 'vitest';
import * as zarr from 'zarrita';
import {
  answerMatrixReads, estimateDenseNonzeros, estimateNonzerosThrough, readDenseMatrixLayout, readExpressionMatrix, readMatrixThrough,
} from './expressionMatrix';

// 4 cells x 3 genes:  [1 0 2]
//                     [0 3 0]
//                     [0 0 0]
//                     [4 5 6]
const DENSE = [1, 0, 2, 0, 3, 0, 0, 0, 0, 4, 5, 6];
const CSR = { indptr: [0, 2, 3, 3, 6], indices: [0, 2, 1, 0, 1, 2], data: [1, 2, 3, 4, 5, 6] };
const CSC = { indptr: [0, 2, 4, 6], indices: [0, 3, 1, 3, 0, 3], data: [1, 4, 3, 5, 2, 6] };
const GENES = ['a', 'b', 'c'];
// Small enough that each array spans several chunks.
const CHUNK = 2;

type Layout = 'mirror' | 'csr' | 'csc' | 'dense';

async function sparseGroup(root: zarr.Location<Map<string, Uint8Array>>, path: string, attrs: object, m: typeof CSR) {
  await zarr.create(root.resolve(path), { attributes: { shape: [4, 3], ...attrs } });
  for (const [name, values, dtype] of [['indptr', m.indptr, 'int32'], ['indices', m.indices, 'int32'], ['data', m.data, 'float32']] as const) {
    const arr = await zarr.create(root.resolve(`${path}/${name}`), { shape: [values.length], chunkShape: [CHUNK], dtype });
    const data = dtype === 'int32' ? Int32Array.from(values) : Float32Array.from(values);
    await zarr.set(arr, null, { data, shape: [values.length], stride: [1] });
  }
}

/** A table whose X is held as `layout` — `mirror` adds the viewer's CSC copy to a CSR X. */
async function storeWith(layout: Layout): Promise<Map<string, Uint8Array>> {
  const store = new Map<string, Uint8Array>();
  const root = zarr.root(store);
  if (layout === 'dense') {
    const x = await zarr.create(root.resolve('tables/table/X'), { shape: [4, 3], chunkShape: [CHUNK, CHUNK], dtype: 'float32' });
    await zarr.set(x, null, { data: Float32Array.from(DENSE), shape: [4, 3], stride: [3, 1] });
  } else if (layout === 'csc') {
    await sparseGroup(root, 'tables/table/X', { 'encoding-type': 'csc_matrix' }, CSC);
  } else {
    await sparseGroup(root, 'tables/table/X', { 'encoding-type': 'csr_matrix' }, CSR);
  }
  if (layout === 'mirror') await sparseGroup(root, 'viewer/tables/table/X_csc', {}, CSC);
  return store;
}

const plain = (m: { indptr: Float64Array; indices: Int32Array; data: Float32Array }) => ({
  indptr: [...m.indptr], indices: [...m.indices], data: [...m.data],
});

const last = (values: number[]) => values[values.length - 1];

/** The page's side of a store over `map`, which zarrita's Map store isn't (no getRange). */
const pageStore = (map: Map<string, Uint8Array>) => ({
  get: async (key: AbsolutePath) => map.get(key),
  getRange: async (key: AbsolutePath, range: RangeQuery) => {
    const bytes = map.get(key);
    return 'suffixLength' in range ? bytes?.slice(-range.suffixLength) : bytes?.slice(range.offset, range.offset + range.length);
  },
});

describe('readExpressionMatrix', () => {
  it.each(['mirror', 'csr', 'csc', 'dense'] as const)('reads %s X as the same gene-major matrix', async (layout) => {
    const fractions: number[] = [];
    const m = await readExpressionMatrix(zarr.root(pageStore(await storeWith(layout))), 'table', GENES.length, (f) => fractions.push(f));
    expect(m.nCells).toBe(4);
    expect(plain(m)).toEqual(CSC);
    expect(last(fractions)).toBe(1);
    expect(fractions).toEqual([...fractions].sort((a, b) => a - b));
  });
});

describe('a range of genes', () => {
  it('is read alone from a dense X, across a chunk edge', async () => {
    const fractions: number[] = [];
    const m = await readExpressionMatrix(zarr.root(pageStore(await storeWith('dense'))), 'table', GENES.length, (f) => fractions.push(f), [1, 3]);
    expect(m.nCells).toBe(4);
    expect(plain(m)).toEqual({ indptr: [0, 2, 4], indices: [1, 3, 0, 3], data: [3, 5, 2, 6] });
    // Two chunks of cells by two of genes.
    expect(fractions).toEqual([0.25, 0.5, 0.75, 1]);
  });

  it('is refused for a sparse X', async () => {
    const root = zarr.root(pageStore(await storeWith('csr')));
    await expect(readExpressionMatrix(root, 'table', GENES.length, () => {}, [0, 1])).rejects.toThrow('is sparse');
  });
});

/** A dense X of `nCells` by `nGenes` in chunks of `chunk`, its values from `value`. */
async function denseStore(nCells: number, nGenes: number, chunk: [number, number], value: (cell: number, gene: number) => number) {
  const store = new Map<string, Uint8Array>();
  const x = await zarr.create(zarr.root(store).resolve('tables/table/X'), { shape: [nCells, nGenes], chunkShape: chunk, dtype: 'float32' });
  const data = Float32Array.from({ length: nCells * nGenes }, (_, i) => value(Math.floor(i / nGenes), i % nGenes));
  await zarr.set(x, null, { data, shape: [nCells, nGenes], stride: [nGenes, 1] });
  return pageStore(store);
}

describe('a dense X read in parts', () => {
  // Chunks of 5 cells by 3 genes, the last of each cut short.
  const value = (cell: number, gene: number) => ((cell + gene) % 3 ? cell * 10 + gene + 1 : 0);
  const root = async () => zarr.root(await denseStore(7, 11, [5, 3], value));

  it.each([undefined, [2, 10]] as const)('is the same as read at once, for genes %j', async (range) => {
    const once = await readExpressionMatrix(await root(), 'table', 11, () => {}, range && [...range]);
    const fractions: number[] = [];
    // Room for one chunk of genes a part.
    const parts = await readExpressionMatrix(await root(), 'table', 11, (f) => fractions.push(f), range && [...range], 1);
    expect(plain(parts)).toEqual(plain(once));
    expect(last(fractions)).toBe(1);
    expect(fractions).toEqual([...fractions].sort((a, b) => a - b));
  });
});

describe('readDenseMatrixLayout', () => {
  it('gives the cells and the genes a chunk holds', async () => {
    expect(await readDenseMatrixLayout(zarr.root(await denseStore(7, 11, [5, 3], () => 1)), 'table')).toEqual({ nCells: 7, genesPerChunk: 3 });
  });

  it('is null for a sparse X', async () => {
    expect(await readDenseMatrixLayout(zarr.root(pageStore(await storeWith('mirror'))), 'table')).toBeNull();
  });
});

describe('estimateDenseNonzeros', () => {
  it('leaves out the padding of edge chunks', async () => {
    expect(await estimateDenseNonzeros(zarr.root(await denseStore(7, 11, [5, 3], () => 1)), 'table')).toBe(77);
  });

  it('samples genes throughout when the chunks of cells are a multiple of its samples', async () => {
    // Over a 16 x 8 grid of chunks, each chunk of ten genes has one fewer that is ever nonzero.
    const root = zarr.root(await denseStore(64, 80, [4, 10], (_, gene) => (gene % 10 < 10 - Math.floor(gene / 10) ? 1 : 0)));
    expect(await estimateDenseNonzeros(root, 'table')).toBe(64 * (10 + 9 + 8 + 7 + 6 + 5 + 4 + 3));
  });

  it('runs through the page and worker split', async () => {
    const { port1: page, port2: worker } = new MessageChannel();
    answerMatrixReads(worker);
    expect(await estimateNonzerosThrough(page, await denseStore(7, 11, [5, 3], () => 1), 'table')).toBe(77);
    page.close();
  });
});

describe('readMatrixThrough', () => {
  it('names the genes of the range it was asked for', async () => {
    const { port1: page, port2: worker } = new MessageChannel();
    answerMatrixReads(worker);
    const m = await readMatrixThrough(page, pageStore(await storeWith('dense')), 'table', GENES, undefined, [1, 3]);
    page.close();
    expect(m.genes).toEqual(['b', 'c']);
    expect([...m.data]).toEqual([3, 5, 2, 6]);
  });

  it('reads through the page in one batch per array set, and reports progress', async () => {
    const { port1: page, port2: worker } = new MessageChannel();
    answerMatrixReads(worker);
    const fractions: number[] = [];
    const read = readMatrixThrough(page, pageStore(await storeWith('mirror')), 'table', GENES, (f) => fractions.push(f));
    const batches: number[] = [];
    page.addEventListener('message', ({ data }) => {
      if (data.kind === 'get') batches.push(data.requests.length);
    });
    const m = await read;
    page.close();
    expect(m.genes).toEqual(GENES);
    expect(plain(m)).toEqual(CSC);
    expect(last(fractions)).toBe(1);
    // Every chunk of the mirror's three arrays (3 + 3 + 2) in a single request batch.
    expect(Math.max(...batches)).toBe(8);
  });

  it('fails with the page store\'s error', async () => {
    const { port1: page, port2: worker } = new MessageChannel();
    answerMatrixReads(worker);
    const store = pageStore(await storeWith('csr'));
    const failing = {
      ...store,
      get: async (key: AbsolutePath) => {
        if (key.includes('/c/')) throw new Error('range GET failed: 403 Forbidden');
        return store.get(key);
      },
    };
    await expect(readMatrixThrough(page, failing, 'table', GENES)).rejects.toThrow('403 Forbidden');
    page.close();
  });
});
