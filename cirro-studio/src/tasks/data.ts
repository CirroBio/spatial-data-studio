// What tasks read from an opened dataset, through the same reader the canvases use.
import { arrowToColorSource, type CheckpointHandle, type ExpressionMatrix } from '@cirrobio/spatial-viewer';
import type { GeneBlocks } from '../analysis/blocks';
import { formatCount } from '../app/ui';
import { baseOf } from '../workbench/workbench';

export type ObsValues =
  | { kind: 'categorical'; codes: Int32Array; categories: string[] }
  | { kind: 'numeric'; values: Float32Array };

export async function readObs(handle: CheckpointHandle, column: string): Promise<ObsValues> {
  const source = arrowToColorSource(await handle.source.getFieldData(`obs:${column}`));
  if (!source) throw new Error(`Couldn't read “${column}”.`);
  return source.kind === 'categorical'
    ? { kind: 'categorical', codes: source.codes, categories: source.categories }
    : { kind: 'numeric', values: source.values };
}

/** A column that sorts the cells into groups; a column of values can't. */
export async function readGroups(handle: CheckpointHandle, column: string): Promise<Extract<ObsValues, { kind: 'categorical' }>> {
  const obs = await readObs(handle, column);
  if (obs.kind !== 'categorical') throw new Error(`“${column}” holds values, not groups.`);
  return obs;
}

/** Cell positions as interleaved x, y, in the coordinates the tissue canvas draws. */
export async function readCoords(handle: CheckpointHandle, field: string): Promise<Float32Array> {
  const table = await handle.source.getFieldData(field);
  const x = table.getChild('d0');
  const y = table.getChild('d1');
  if (!x || !y) throw new Error(`“${field}” has no x and y.`);
  const n = table.numRows;
  const xy = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    xy[2 * i] = Number(x.get(i));
    xy[2 * i + 1] = Number(y.get(i));
  }
  return xy;
}

// The most nonzeros a matrix is held whole with. Each takes 8 bytes on the page and 8
// more in the analysis worker, so this is about 2 GB in the tab.
const MAX_HELD_NONZEROS = 2 ** 27;
// About how many values a block of genes holds.
const BLOCK_VALUES = 2 ** 24;

interface Blocks extends GeneBlocks { nonzeros: number }

const blocksOf = new Map<string, Promise<Blocks | null>>();

/** The matrix in blocks of genes when it has too many nonzeros to hold, else null. */
function geneBlocks(key: string, handle: CheckpointHandle): Promise<Blocks | null> {
  const base = baseOf(key);
  let blocks = blocksOf.get(base);
  if (!blocks) {
    blocks = planBlocks(handle);
    blocksOf.set(base, blocks);
    blocks.catch(() => blocksOf.delete(base));
  }
  return blocks;
}

async function planBlocks({ source }: CheckpointHandle): Promise<Blocks | null> {
  const layout = await source.getDenseMatrixLayout?.();
  if (!layout || layout.nonzeros <= MAX_HELD_NONZEROS) return null;
  const { nCells, genesPerChunk, nonzeros } = layout;
  const genes = await source.searchVarNames('', Infinity);
  // Whole chunks, so none is read for two blocks.
  const size = Math.max(1, Math.floor(BLOCK_VALUES / (nCells * genesPerChunk))) * genesPerChunk;
  return {
    nCells, genes, nonzeros,
    count: Math.ceil(genes.length / size),
    read: (b) => source.getExpressionMatrix!(undefined, [b * size, Math.min(genes.length, (b + 1) * size)]),
  };
}

/** The expression matrix for a test of each gene on its own (`job.testGenes`): whole, or in
 * blocks of genes when it has too many nonzeros to hold. */
export async function readExpression(key: string, handle: CheckpointHandle, onProgress?: (fraction: number) => void): Promise<ExpressionMatrix | GeneBlocks> {
  return (await geneBlocks(key, handle)) ?? readMatrix(key, handle, onProgress);
}

/** A matrix that holds at least `genes`: the whole one, or those genes alone when it has
 * too many nonzeros to hold. */
export async function readGenes(key: string, handle: CheckpointHandle, genes: string[]): Promise<ExpressionMatrix> {
  const blocks = await geneBlocks(key, handle);
  if (!blocks) return readMatrix(key, handle);
  const { nCells } = blocks;
  const indices = new Int32Array(genes.length * nCells);
  const data = new Float32Array(genes.length * nCells);
  await Promise.all(genes.map(async (gene, g) => {
    const table = await handle.source.getFieldData(`X:${gene}`);
    data.set(table.getChild('value')!.toArray() as Float32Array, g * nCells);
    for (let c = 0; c < nCells; c++) indices[g * nCells + c] = c;
  }));
  return { nCells, genes, indptr: Float64Array.from({ length: genes.length + 1 }, (_, g) => g * nCells), indices, data };
}

// No version writes a table's X or the viewer's mirror of it (edits are to obs, obsm and
// uns), so the matrix is the same for every version on a store: it is read once per base
// store, by whichever version asks first, and everyone waiting on that read hears how far
// it has got.
const matrices = new Map<string, { matrix: Promise<ExpressionMatrix>; listeners: Set<(fraction: number) => void> }>();

/** The expression matrix of the opened dataset `key` (its workbench key), read through
 * `handle` unless a version on the same store has read it already. Fails for one with too
 * many nonzeros to hold. */
export function readMatrix(key: string, handle: CheckpointHandle, onProgress?: (fraction: number) => void): Promise<ExpressionMatrix> {
  const base = baseOf(key);
  let read = matrices.get(base);
  if (!read) {
    if (!handle.source.getExpressionMatrix) return Promise.reject(new Error('This store\'s reader can\'t give the expression matrix.'));
    const listeners = new Set<(fraction: number) => void>();
    const matrix = geneBlocks(key, handle).then((blocks) => {
      if (blocks) {
        throw new Error(`This needs the whole expression matrix at once, and this dataset's has about ${formatCount(blocks.nonzeros)} nonzero values, too many to hold in the browser.`);
      }
      return handle.source.getExpressionMatrix!((fraction) => listeners.forEach((l) => l(fraction)));
    });
    read = { matrix, listeners };
    matrices.set(base, read);
    matrix.catch(() => matrices.delete(base));
  }
  if (onProgress) {
    const { listeners } = read;
    listeners.add(onProgress);
    const stop = () => listeners.delete(onProgress);
    read.matrix.then(stop, stop);
  }
  return read.matrix;
}

/** A column name not taken yet: `base`, else `base_2`, `base_3`… */
export function freeName(base: string, taken: string[]): string {
  const clean = base.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '') || 'column';
  if (!taken.includes(clean)) return clean;
  for (let i = 2; ; i++) if (!taken.includes(`${clean}_${i}`)) return `${clean}_${i}`;
}
