// What tasks read from an opened dataset, through the same reader the canvases use.
import { arrowToColorSource, type CheckpointHandle, type ExpressionMatrix } from '@cirrobio/spatial-viewer';
import type { AsyncReadable } from '@zarrita/storage';
import * as zarr from 'zarrita';
import { heldBlocks, type GeneBlocks } from '../analysis/blocks';
import { geneIndex } from '../analysis/matrix';
import type { CellGraph } from '../analysis/ops';
import { formatCount } from '../app/ui';
import { childNames, readString } from '../figures/spec';
import { sharedLimit } from '../lib/async';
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

/** Each group and how many cells it holds, only those marked in `among` when it is given. */
export function countGroups({ codes, categories }: { codes: Int32Array; categories: string[] }, among?: Uint8Array | null): { label: string; count: number }[] {
  const counts = new Array<number>(categories.length).fill(0);
  codes.forEach((code, cell) => { if (code >= 0 && (!among || among[cell])) counts[code] += 1; });
  return categories.map((label, i) => ({ label, count: counts[i] }));
}

// A test of a single cell against the others calls any gene seen only in it a marker.
export const MIN_GROUP = 2;

/** The groups with enough cells to test, and only those cells in them; only the cells marked
 * in `among` when it is given. */
export function groupsAmong({ codes, categories }: { codes: Int32Array; categories: string[] }, among: Uint8Array | null): { codes: Int32Array; categories: string[] } {
  const present = countGroups({ codes, categories }, among).flatMap((g, code) => (g.count >= MIN_GROUP ? [code] : []));
  const renumbered = new Map(present.map((code, i) => [code, i]));
  return {
    codes: codes.map((code, cell) => (!among || among[cell] ? renumbered.get(code) ?? -1 : -1)),
    categories: present.map((code) => categories[code]),
  };
}

/** Whether a column's groups, as they are now, are not those a test was run on: one has
 * another number of cells, or is gone, or a new one is large enough to test. */
export function groupsMoved(now: { label: string; count: number }[], tested: string[], sizes: number[]): boolean {
  const sizeOf = new Map(tested.map((label, i) => [label, sizes[i]]));
  return tested.some((label) => !now.some((g) => g.label === label))
    || now.some(({ label, count }) => (sizeOf.has(label) ? sizeOf.get(label) !== count : count >= MIN_GROUP));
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

/** Positions in microns, given how many one unit of them is; as they are when that isn't known. */
export const inMicrons = (xy: Float32Array, microns: number | null) => (microns ? xy.map((v) => v * microns) : xy);

/** The column naming each cell's region when the positions in `coords` are each region's
 * own, with nothing placing one region beside another: a table over several regions, read
 * at `obsm['spatial']` (the stitched positions of one whose regions share a space have a
 * key of their own). Those regions lie on top of one another, so an analysis of neighbors
 * has to keep to each. Null when the cells share one space. The Analysis Workspace's
 * `separate_regions_key` (backend/app/sessions/transform.py) is the same rule. */
export async function separateRegions(store: Required<AsyncReadable>, handle: CheckpointHandle, coords: string): Promise<string | null> {
  if (coords !== 'obsm:spatial') return null;
  const attrs = `tables/${handle.tableKey}/uns/spatialdata_attrs`;
  const names = await childNames(store, attrs);
  if (!names.includes('region') || !names.includes('region_key')) return null;
  // One region is a scalar; several are a list.
  const region = await zarr.open.v3(zarr.root(store).resolve(`${attrs}/region`), { kind: 'array' });
  if ((region.shape[0] ?? 1) < 2) return null;
  const key = await readString(store, `${attrs}/region_key`);
  return handle.fields.obs.some((f) => f.name === key && f.kind === 'categorical') ? key : null;
}

/** The samples an analysis of neighbors kept to, as its report says it. */
export type SamplesSummary = {
  column: string;
  // How many were large enough to use, and the cells in none of them.
  count: number;
  left_out: number;
};

/** Each cell's sample in `column`, and what an analysis of each cell's `k` nearest
 * neighbors makes of them: a sample of k cells or fewer is left out (`sampleKnn`). */
export async function readSamples(handle: CheckpointHandle, column: string, k: number): Promise<{ codes: Int32Array; summary: SamplesSummary }> {
  const { codes, categories } = await readGroups(handle, column);
  const sizes = categories.map(() => 0);
  for (const c of codes) if (c >= 0) sizes[c] += 1;
  const used = sizes.filter((size) => size > k);
  return { codes, summary: { column, count: used.length, left_out: codes.length - used.reduce((sum, size) => sum + size, 0) } };
}

/** What an analysis of the groups around each cell reads: the groups of `column`, the
 * positions, and the samples in `sampleColumn` ('' for one sample). Refuses more than
 * `maxGroups` groups. */
export async function readNeighborhoods(handle: CheckpointHandle, column: string, coords: string, sampleColumn: string, k: number, maxGroups = Infinity) {
  if (column === sampleColumn) throw new Error(`“${column}” names the samples, so each sample holds only one of its groups. Choose another column of groups.`);
  const [groups, xy, samples] = await Promise.all([
    readGroups(handle, column), readCoords(handle, coords), sampleColumn ? readSamples(handle, sampleColumn, k) : undefined,
  ]);
  const n = groups.categories.length;
  if (n > maxGroups) throw new Error(`“${column}” has ${n} groups; this compares at most ${maxGroups}.`);
  if (samples) {
    const groupOf = new Map<number, number>();
    const mixed = groups.codes.some((group, i) => {
      const sample = samples.codes[i];
      if (group < 0 || sample < 0) return false;
      if (!groupOf.has(sample)) groupOf.set(sample, group);
      return groupOf.get(sample) !== group;
    });
    if (!mixed) throw new Error(`Each sample in “${sampleColumn}” holds only one group of “${column}”, so no two groups can be neighbors. Choose another column of groups.`);
  }
  return { groups, xy, samples };
}

// The most nonzeros a matrix is held whole with. Each takes 8 bytes on the page and 8
// more in the analysis worker, so this is about 2 GB in the tab.
const MAX_HELD_NONZEROS = 2 ** 27;
// About how many values a block of genes holds, and how many the blocks tested side by
// side hold together: about 1 GB in the tab when every value is nonzero. One chunk of
// genes can hold more than either, and is then a block tested alone.
const BLOCK_VALUES = 2 ** 24;
const VALUES_AT_ONCE = 2 ** 26;

interface Blocks extends GeneBlocks {
  nonzeros: number;
  // Each gene's stored values, a value per cell, kept once read.
  columns: (genes: string[]) => Promise<Float32Array[]>;
}

/** What is kept of a store's expression matrix from one analysis to the next. No version
 * writes a table's X or the viewer's mirror of it (edits are to obs, obsm and uns), so it is
 * the same for every version on a store: read once, by whichever version asks first. */
interface Expression {
  base: string;
  // The blocks it is read in when it has too many nonzeros to hold, else null.
  blocks?: Promise<Blocks | null>;
  matrix?: Promise<ExpressionMatrix>;
  // Everyone waiting on that read hears how far it has got.
  listeners: Set<(fraction: number) => void>;
  // The matrix as blocks, which keep the cells' totals.
  held?: GeneBlocks;
  // What clustering made of it, which clusters again at another resolution.
  graph?: CellGraph;
}

// One store's at a time: each runs to a gigabyte, and a tab has room for a few. A read for
// a store left since goes on into the record it started with, and is dropped with it.
let kept: Expression | null = null;

function expressionOf(key: string): Expression {
  const base = baseOf(key);
  if (kept?.base !== base) kept = { base, listeners: new Set() };
  return kept;
}

/** The clustering graph kept for the opened dataset `key`. */
export const keptGraph = (key: string): CellGraph | undefined => expressionOf(key).graph;
export const keepGraph = (key: string, graph: CellGraph): void => { expressionOf(key).graph = graph; };

function geneBlocks(expression: Expression, handle: CheckpointHandle): Promise<Blocks | null> {
  if (!expression.blocks) {
    expression.blocks = planBlocks(handle);
    expression.blocks.catch(() => { expression.blocks = undefined; });
  }
  return expression.blocks;
}

async function planBlocks({ source }: CheckpointHandle): Promise<Blocks | null> {
  const layout = await source.getDenseMatrixLayout?.();
  if (!layout) return null;
  const { nCells, genesPerChunk } = layout;
  const genes = await source.searchVarNames('', Infinity);
  if (nCells * genes.length <= MAX_HELD_NONZEROS) return null;
  const nonzeros = await source.estimateDenseNonzeros!();
  if (nonzeros <= MAX_HELD_NONZEROS) return null;
  const readFrom = (start: number, size: number) => source.getExpressionMatrix!(undefined, [start, Math.min(genes.length, start + size)]);
  // Whole chunks, so none is read for two blocks.
  const size = Math.max(1, Math.floor(BLOCK_VALUES / (nCells * genesPerChunk))) * genesPerChunk;
  const atOnce = Math.max(1, Math.min(VALUES_AT_ONCE / BLOCK_VALUES, Math.floor(VALUES_AT_ONCE / (nCells * size))));
  return {
    nCells, genes, nonzeros, atOnce,
    count: Math.ceil(genes.length / size),
    read: (b) => readFrom(b * size, size),
    columns: columnReader(genes, genesPerChunk, atOnce, readFrom),
  };
}

/** Reads genes' columns, at most `atOnce` chunks of genes at a time. A chunk is read once for
 * all of its genes asked for by the time it lands, by whichever caller. */
function columnReader(
  genes: string[], genesPerChunk: number, atOnce: number, readFrom: (start: number, size: number) => Promise<ExpressionMatrix>,
): Blocks['columns'] {
  // Of genes that share a name, the first, as `geneIndex` finds.
  const indexOf = new Map(genes.map((gene, g) => [gene, g] as const).reverse());
  const kept = new Map<string, Promise<Float32Array>>();
  // Chunks being read, by their first gene.
  const underWay = new Map<number, Promise<ExpressionMatrix>>();
  const inTurn = sharedLimit(atOnce);
  const readChunk = (start: number) => {
    let chunk = underWay.get(start);
    if (!chunk) {
      chunk = inTurn(() => readFrom(start, genesPerChunk));
      underWay.set(start, chunk);
      const landed = () => underWay.delete(start);
      chunk.then(landed, landed);
    }
    return chunk;
  };
  const read = async (gene: string) => {
    const g = indexOf.get(gene);
    if (g === undefined) throw new Error(`gene not found: ${gene}`);
    const start = g - (g % genesPerChunk);
    return denseColumn(await readChunk(start), g - start);
  };
  return (wanted) => Promise.all(wanted.map((gene) => {
    let column = kept.get(gene);
    if (!column) {
      column = read(gene);
      kept.set(gene, column);
      column.catch(() => kept.delete(gene));
    }
    return column;
  }));
}

function denseColumn(m: ExpressionMatrix, gene: number): Float32Array {
  const column = new Float32Array(m.nCells);
  for (let p = m.indptr[gene]; p < m.indptr[gene + 1]; p++) column[m.indices[p]] = m.data[p];
  return column;
}

/** The expression matrix for a test of each gene on its own (`job.testGenes`), in blocks of
 * genes: read as they are tested when it has too many nonzeros to hold, else parts of the
 * one held. The same blocks each time, since they keep what a first test finds out. */
export async function readExpression(key: string, handle: CheckpointHandle, onProgress?: (fraction: number) => void): Promise<GeneBlocks> {
  const expression = expressionOf(key);
  const unheld = await geneBlocks(expression, handle);
  if (unheld) return unheld;
  const matrix = await wholeMatrix(expression, handle, onProgress);
  expression.held ??= heldBlocks(matrix);
  return expression.held;
}

/** A matrix that holds at least `genes`: the whole one, or those genes alone when it has
 * too many nonzeros to hold. */
export async function readGenes(key: string, handle: CheckpointHandle, genes: string[]): Promise<ExpressionMatrix> {
  const expression = expressionOf(key);
  const blocks = await geneBlocks(expression, handle);
  if (!blocks) return wholeMatrix(expression, handle);
  const { nCells } = blocks;
  const indices = new Int32Array(genes.length * nCells);
  const data = new Float32Array(genes.length * nCells);
  (await blocks.columns(genes)).forEach((column, g) => {
    data.set(column, g * nCells);
    for (let c = 0; c < nCells; c++) indices[g * nCells + c] = c;
  });
  return { nCells, genes, indptr: Float64Array.from({ length: genes.length + 1 }, (_, g) => g * nCells), indices, data };
}

/** The expression matrix of the opened dataset `key` (its workbench key), read through
 * `handle` unless a version on the same store has read it already. Fails for one with too
 * many nonzeros to hold. */
export function readMatrix(key: string, handle: CheckpointHandle, onProgress?: (fraction: number) => void): Promise<ExpressionMatrix> {
  return wholeMatrix(expressionOf(key), handle, onProgress);
}

function wholeMatrix(expression: Expression, handle: CheckpointHandle, onProgress?: (fraction: number) => void): Promise<ExpressionMatrix> {
  const { listeners } = expression;
  if (!expression.matrix) {
    if (!handle.source.getExpressionMatrix) return Promise.reject(new Error('This store\'s reader can\'t give the expression matrix.'));
    expression.matrix = geneBlocks(expression, handle).then((blocks) => {
      if (blocks) {
        throw new Error(`This needs the whole expression matrix at once, and this dataset's has about ${formatCount(blocks.nonzeros)} nonzero values, too many to hold in the browser.`);
      }
      return handle.source.getExpressionMatrix!((fraction) => listeners.forEach((l) => l(fraction)));
    });
    expression.matrix.catch(() => { expression.matrix = undefined; });
  }
  if (onProgress) {
    listeners.add(onProgress);
    const stop = () => listeners.delete(onProgress);
    expression.matrix.then(stop, stop);
  }
  return expression.matrix;
}

/** The genes a typed or pasted list names, as the store spells them, and the entries it has
 * no gene for. Entries are split at commas, semicolons, tabs and line breaks, and at spaces
 * too unless the whole entry is a gene (a protein panel's markers can hold one). */
export function matchGenes(list: string, names: string[]): { found: string[]; missing: string[] } {
  const entries = list.split(/[,;\t\r\n]+/).map((entry) => entry.trim()).filter(Boolean);
  const whole = geneIndex({ genes: names }, entries);
  const asked = entries.flatMap((entry, i) => (whole[i] >= 0 ? [entry] : entry.split(/\s+/)));
  const at = geneIndex({ genes: names }, asked);
  return {
    found: [...new Set(at.filter((g) => g >= 0))].map((g) => names[g]),
    missing: [...new Set(asked.filter((_, i) => at[i] < 0))],
  };
}

/** What clusters and domains are found from: the graph kept from an earlier run, which
 * neither the resolution nor the tissue changes, or else the matrix to make one from. */
export async function readForGraph(
  key: string, handle: CheckpointHandle, onProgress?: (fraction: number) => void,
): Promise<{ made: CellGraph } | { matrix: ExpressionMatrix }> {
  const made = keptGraph(key);
  return made ? { made } : { matrix: await readMatrix(key, handle, onProgress) };
}

/** A run button's words, which name the column the run would replace. */
export const runLabel = (action: string, column: string, taken: string[]) => (taken.includes(column.trim()) ? `${action}, replacing “${column.trim()}”` : action);

/** A column name not taken yet: `base`, else `base_2`, `base_3`… */
export function freeName(base: string, taken: string[]): string {
  const clean = base.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '') || 'column';
  if (!taken.includes(clean)) return clean;
  for (let i = 2; ; i++) if (!taken.includes(`${clean}_${i}`)) return `${clean}_${i}`;
}
