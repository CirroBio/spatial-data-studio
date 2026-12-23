// The whole expression matrix, gene-major, for statistics over every gene. It is read in
// a worker (matrixWorker.ts): decoding a few hundred megabytes of chunks — and, for a
// store without the CSC mirror, transposing the matrix — would hold the page still for
// tens of seconds. The store stays on the page (a zip read by range, a signed folder, the
// web app's stack of saved versions), so the worker asks the page for each chunk's bytes.
import type { AbsolutePath, AsyncReadable, RangeQuery } from '@zarrita/storage';
import * as zarr from 'zarrita';
import { afterThisTask } from '../lib/afterThisTask';
import type { DenseMatrixLayout, ExpressionMatrix } from './types';
import { asTyped, readGroupAttrs, type NumericArray, type NumericArrayType, type Root } from './zarrRead';

export type MatrixArrays = Omit<ExpressionMatrix, 'genes'>;

/** The genes from `start` up to, not including, `stop`. */
export type GeneRange = [start: number, stop: number];

/** How far a read has got, from 0 to 1. */
export type Progress = (fraction: number) => void;

/** What the page and the worker post to each other: a `Worker`, the worker's own scope,
 * or either end of a `MessageChannel`. */
export interface Port {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent) => void) | null;
}

interface ByteRequest { id: number; key: AbsolutePath; range?: RangeQuery }
type ByteReply = { id: number; bytes: Uint8Array | undefined } | { id: number; error: string };

type PageMessage =
  | { kind: 'read'; table: string; nGenes: number; range?: GeneRange }
  | { kind: 'estimate'; table: string }
  | { kind: 'bytes'; replies: ByteReply[] };

type WorkerMessage =
  | { kind: 'get'; requests: ByteRequest[] }
  | { kind: 'progress'; fraction: number }
  | { kind: 'done'; answer: MatrixArrays | number }
  | { kind: 'error'; message: string };

const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The matrix as the worker behind `port` reads it from `store`, or the genes in `range`
 * alone. */
export async function readMatrixThrough(
  port: Port, store: Required<AsyncReadable>, table: string, genes: string[], onProgress?: Progress, range?: GeneRange,
): Promise<ExpressionMatrix> {
  const matrix = await askWorker(port, store, { kind: 'read', table, nGenes: genes.length, range }, onProgress);
  return { ...(matrix as MatrixArrays), genes: range ? genes.slice(...range) : genes };
}

/** `estimateDenseNonzeros` in the worker behind `port`. */
export async function estimateNonzerosThrough(port: Port, store: Required<AsyncReadable>, table: string): Promise<number> {
  return (await askWorker(port, store, { kind: 'estimate', table })) as number;
}

/** The page's half: answers the worker's byte requests from `store` (requests arrive in
 * batches, so a zip's reads of one array coalesce) and resolves with its answer. */
function askWorker(port: Port, store: Required<AsyncReadable>, question: PageMessage, onProgress?: Progress): Promise<MatrixArrays | number> {
  return new Promise((resolve, reject) => {
    let replies: ByteReply[] = [];
    const reply = (r: ByteReply) => {
      if (replies.push(r) === 1) afterThisTask(() => port.postMessage({ kind: 'bytes', replies: replies.splice(0) }));
    };
    port.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
      switch (data.kind) {
        case 'get':
          for (const { id, key, range } of data.requests) {
            (range ? store.getRange(key, range) : store.get(key)).then(
              (bytes) => reply({ id, bytes }),
              (err: unknown) => reply({ id, error: describe(err) }),
            );
          }
          return;
        case 'progress':
          onProgress?.(data.fraction);
          return;
        case 'done':
          resolve(data.answer);
          return;
        case 'error':
          reject(new Error(data.message));
      }
    };
    port.postMessage(question);
  });
}

/** The worker's half: reads the matrix through the page's store and posts it back, its
 * arrays transferred, or an estimate of its nonzeros. */
export function answerMatrixReads(port: Port): void {
  const waiting = new Map<number, { resolve: (bytes: Uint8Array | undefined) => void; reject: (err: Error) => void }>();
  let requests: ByteRequest[] = [];
  let nextId = 0;
  const ask = (key: AbsolutePath, range?: RangeQuery) => new Promise<Uint8Array | undefined>((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    if (requests.push(range ? { id, key, range } : { id, key }) === 1) {
      afterThisTask(() => port.postMessage({ kind: 'get', requests: requests.splice(0) }));
    }
  });
  const store: Required<AsyncReadable> = { get: (key) => ask(key), getRange: (key, range) => ask(key, range) };
  const post = (message: WorkerMessage, transfer: Transferable[] = []) => port.postMessage(message, transfer);

  port.onmessage = ({ data }: MessageEvent<PageMessage>) => {
    if (data.kind === 'bytes') {
      for (const r of data.replies) {
        const waiter = waiting.get(r.id)!;
        waiting.delete(r.id);
        if ('error' in r) waiter.reject(new Error(r.error));
        else waiter.resolve(r.bytes);
      }
      return;
    }
    const fail = (err: unknown) => post({ kind: 'error', message: describe(err) });
    if (data.kind === 'estimate') {
      estimateDenseNonzeros(zarr.root(store), data.table).then((answer) => post({ kind: 'done', answer }), fail);
      return;
    }
    // Whole percents: a read of thousands of chunks would otherwise post thousands of messages.
    let reported = 0;
    const progress: Progress = (fraction) => {
      if (fraction - reported < 0.01 && fraction < 1) return;
      reported = fraction;
      post({ kind: 'progress', fraction });
    };
    readExpressionMatrix(zarr.root(store), data.table, data.nGenes, progress, data.range).then(
      (matrix) => post({ kind: 'done', answer: matrix }, [matrix.indptr.buffer, matrix.indices.buffer, matrix.data.buffer]),
      fail,
    );
  };
}

async function openDenseMatrix(root: Root, table: string): Promise<zarr.Array<zarr.DataType, AsyncReadable> | null> {
  const node = await zarr.open.v3(root.resolve(`tables/${table}/X`));
  return node.kind === 'array' ? node : null;
}

/** How a dense `X` is laid out, or null when it is sparse. */
export async function readDenseMatrixLayout(root: Root, table: string): Promise<DenseMatrixLayout | null> {
  const x = await openDenseMatrix(root, table);
  return x && { nCells: x.shape[0], genesPerChunk: x.chunks[1] };
}

// Chunks read to estimate how much of a dense matrix is nonzero.
const DENSITY_SAMPLE_CHUNKS = 8;
// Coprime with the sample's size, so the sampled chunks fall in different runs of genes
// as well as of cells.
const GENE_STRIDE = 3;

/** The nonzeros of a dense `X`, estimated from chunks spread over its cells and its genes. */
export async function estimateDenseNonzeros(root: Root, table: string): Promise<number> {
  const x = await openDenseMatrix(root, table);
  if (!x) throw new Error(`"tables/${table}/X" is sparse; only a dense matrix's nonzeros are estimated.`);
  const grid = x.shape.map((length, axis) => Math.ceil(length / x.chunks[axis]));
  // The middle chunk along `axis` of the `i`th of equal runs of them.
  const middle = (i: number, axis: number) => Math.floor(((i + 0.5) * grid[axis]) / DENSITY_SAMPLE_CHUNKS);
  const sampled = new Map<string, number[]>();
  for (let i = 0; i < DENSITY_SAMPLE_CHUNKS; i++) {
    const coords = [middle(i, 0), middle((i * GENE_STRIDE) % DENSITY_SAMPLE_CHUNKS, 1)];
    sampled.set(coords.join(), coords);
  }
  let stored = 0;
  let nonzero = 0;
  await Promise.all([...sampled.values()].map(async (coords) => {
    const { data } = await x.getChunk(coords);
    const inside = coords.map((c, axis) => Math.min(x.chunks[axis], x.shape[axis] - c * x.chunks[axis]));
    stored += inside[0] * inside[1];
    for (const v of data as Iterable<number>) if (Number(v) !== 0) nonzero++;
  }));
  return stored ? Math.round((nonzero / stored) * x.shape[0] * x.shape[1]) : 0;
}

// The most values of a dense matrix unpacked at once (256 MB as float32), unless one
// chunk of genes holds more.
const DENSE_PART_VALUES = 2 ** 26;

/** The genes of a dense matrix from `start` to `stop`, unpacked a part at a time: one that
 * is mostly zeros can fit gene-major when its every value would not. */
async function readDense(
  x: zarr.Array<zarr.DataType, AsyncReadable>, [start, stop]: GeneRange, onProgress: Progress, partValues: number,
): Promise<MatrixArrays> {
  const [nCells] = x.shape;
  const [, chunk] = x.chunks;
  const size = Math.max(1, Math.floor(partValues / (nCells * chunk))) * chunk;
  const parts: MatrixArrays[] = [];
  for (let from = start; from < stop;) {
    const to = Math.min(stop, Math.floor(from / chunk) * chunk + size);
    const done = (from - start) / (stop - start);
    const share = (to - from) / (stop - start);
    const [data] = await readWhole([x], (f) => onProgress(to === stop && f === 1 ? 1 : done + share * f), [null, zarr.slice(from, to)]);
    parts.push(cscFromDense(nCells, to - from, data as ArrayLike<number>));
    from = to;
  }
  return parts.length === 1 ? parts[0] : joinGenes(nCells, parts);
}

/** Matrices of the same cells and successive genes as one. */
function joinGenes(nCells: number, parts: MatrixArrays[]): MatrixArrays {
  const total = (length: (m: MatrixArrays) => number) => parts.reduce((n, m) => n + length(m), 0);
  const indptr = new Float64Array(total((m) => m.indptr.length - 1) + 1);
  const indices = new Int32Array(total((m) => m.indices.length));
  const data = new Float32Array(indices.length);
  let gene = 0;
  let at = 0;
  for (const m of parts) {
    indices.set(m.indices, at);
    data.set(m.data, at);
    for (let g = 1; g < m.indptr.length; g++) indptr[++gene] = at + m.indptr[g];
    at += m.indices.length;
  }
  return { nCells, indptr, indices, data };
}

export async function readExpressionMatrix(
  root: Root, table: string, nGenes: number, onProgress: Progress, range?: GeneRange, partValues = DENSE_PART_VALUES,
): Promise<MatrixArrays> {
  if (range) {
    const x = await openDenseMatrix(root, table);
    if (!x) throw new Error(`"tables/${table}/X" is sparse; only a dense matrix is read a range of genes at a time.`);
    return readDense(x, range, onProgress, partValues);
  }
  const mirrorBase = `viewer/tables/${table}/X_csc`;
  const mirrorAttrs = await readGroupAttrs(root, mirrorBase);
  if (mirrorAttrs) return readCsc(root, mirrorBase, (mirrorAttrs.shape as [number, number])[0], onProgress);

  const path = `tables/${table}/X`;
  const node = await zarr.open.v3(root.resolve(path));
  if (node.kind === 'array') return readDense(node, [0, nGenes], onProgress, partValues);
  const attrs = (await node.attrs) as Record<string, unknown>;
  const [nCells] = attrs.shape as [number, number];
  if (attrs['encoding-type'] === 'csc_matrix') return readCsc(root, path, nCells, onProgress);
  if (attrs['encoding-type'] !== 'csr_matrix') {
    throw new Error(`cannot read "${path}" as a matrix: encoding-type ${JSON.stringify(attrs['encoding-type'] ?? null)}.`);
  }
  const [rowPtr, cols, values] = await readSparse(root, path, onProgress);
  return cscFromCsr(nCells, nGenes, rowPtr, cols, values);
}

async function readCsc(root: Root, base: string, nCells: number, onProgress: Progress): Promise<MatrixArrays> {
  const [indptr, indices, data] = await readSparse(root, base, onProgress);
  return { nCells, indptr, indices, data };
}

// A sparse group's offsets, indices and values, read together.
async function readSparse(root: Root, base: string, onProgress: Progress): Promise<[Float64Array, Int32Array, Float32Array]> {
  const parts: [string, NumericArrayType<NumericArray>][] = [['indptr', Float64Array], ['indices', Int32Array], ['data', Float32Array]];
  const arrays = await Promise.all(parts.map(([name]) => zarr.open.v3(root.resolve(`${base}/${name}`), { kind: 'array' })));
  const data = await readWhole(arrays, onProgress);
  return parts.map(([, ArrayType], i) => asTyped(data[i], ArrayType)) as [Float64Array, Int32Array, Float32Array];
}

// Whole arrays read at once — every chunk requested together, so a zip's reads coalesce
// into a few large GETs — with progress over all their chunks.
// `selection` reads that part of each array instead.
async function readWhole(
  arrays: zarr.Array<zarr.DataType, AsyncReadable>[], onProgress: Progress, selection: (null | zarr.Slice)[] | null = null,
): Promise<unknown[]> {
  const chunksAlong = (a: zarr.Array<zarr.DataType, AsyncReadable>, axis: number) => {
    const part = selection?.[axis];
    const [start, stop] = part ? [part.start ?? 0, part.stop ?? a.shape[axis]] : [0, a.shape[axis]];
    return Math.ceil(stop / a.chunks[axis]) - Math.floor(start / a.chunks[axis]);
  };
  const total = arrays.reduce((n, a) => n + a.shape.reduce((c, _, i) => c * chunksAlong(a, i), 1), 0);
  let landed = 0;
  const counted: zarr.GetOptions = {
    createQueue: () => {
      const chunks: Promise<void>[] = [];
      return {
        add: (fn) => { chunks.push(fn().then(() => onProgress(++landed / total))); },
        onIdle: () => Promise.all(chunks),
      };
    },
  };
  // zarrita can't read an array with nothing in it: a matrix with no nonzeros has two.
  return Promise.all(arrays.map(async (a) => (a.shape.includes(0) ? [] : (await zarr.get(a, selection, counted)).data)));
}

/** Gene-major copy of the nonzeros of a dense row-major (cells x genes) matrix. */
function cscFromDense(nCells: number, nGenes: number, dense: ArrayLike<number>): MatrixArrays {
  const indptr = new Float64Array(nGenes + 1);
  for (let cell = 0, i = 0; cell < nCells; cell++) {
    for (let g = 0; g < nGenes; g++, i++) if (Number(dense[i]) !== 0) indptr[g + 1] += 1;
  }
  for (let g = 0; g < nGenes; g++) indptr[g + 1] += indptr[g];
  const next = Float64Array.from(indptr.subarray(0, nGenes));
  const indices = new Int32Array(indptr[nGenes]);
  const data = new Float32Array(indptr[nGenes]);
  for (let cell = 0, i = 0; cell < nCells; cell++) {
    for (let g = 0; g < nGenes; g++, i++) {
      const v = Number(dense[i]);
      if (v === 0) continue;
      const at = next[g]++;
      indices[at] = cell;
      data[at] = v;
    }
  }
  return { nCells, indptr, indices, data };
}

/** Gene-major copy of a row-major matrix given as per-cell spans (CSR) — a counting
 * sort by gene, so cells stay in order within each gene. */
function cscFromCsr(
  nCells: number, nGenes: number, rowPtr: Float64Array, cols: Int32Array, values: Float32Array,
): MatrixArrays {
  const indptr = new Float64Array(nGenes + 1);
  for (const g of cols) indptr[g + 1] += 1;
  for (let g = 0; g < nGenes; g++) indptr[g + 1] += indptr[g];
  const next = Float64Array.from(indptr.subarray(0, nGenes));
  const indices = new Int32Array(cols.length);
  const data = new Float32Array(cols.length);
  for (let cell = 0; cell < nCells; cell++) {
    for (let k = rowPtr[cell]; k < rowPtr[cell + 1]; k++) {
      const at = next[cols[k]]++;
      indices[at] = cell;
      data[at] = values[k];
    }
  }
  return { nCells, indptr, indices, data };
}
