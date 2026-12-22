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
  | { kind: 'bytes'; replies: ByteReply[] };

type WorkerMessage =
  | { kind: 'get'; requests: ByteRequest[] }
  | { kind: 'progress'; fraction: number }
  | { kind: 'done'; matrix: MatrixArrays }
  | { kind: 'error'; message: string };

const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The page's half: answers the worker's byte requests from `store` (requests arrive in
 * batches, so a zip's reads of one array coalesce) and resolves with the matrix, or with
 * the genes in `range` alone. */
export function readMatrixThrough(
  port: Port, store: Required<AsyncReadable>, table: string, genes: string[], onProgress?: Progress, range?: GeneRange,
): Promise<ExpressionMatrix> {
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
          resolve({ ...data.matrix, genes: range ? genes.slice(...range) : genes });
          return;
        case 'error':
          reject(new Error(data.message));
      }
    };
    const start: PageMessage = { kind: 'read', table, nGenes: genes.length, range };
    port.postMessage(start);
  });
}

/** The worker's half: reads the matrix through the page's store and posts it back, its
 * arrays transferred. */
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
    // Whole percents: a read of thousands of chunks would otherwise post thousands of messages.
    let reported = 0;
    const progress: Progress = (fraction) => {
      if (fraction - reported < 0.01 && fraction < 1) return;
      reported = fraction;
      post({ kind: 'progress', fraction });
    };
    readExpressionMatrix(zarr.root(store), data.table, data.nGenes, progress, data.range).then(
      (matrix) => post({ kind: 'done', matrix }, [matrix.indptr.buffer, matrix.indices.buffer, matrix.data.buffer]),
      (err: unknown) => post({ kind: 'error', message: describe(err) }),
    );
  };
}

async function openDenseMatrix(root: Root, table: string): Promise<zarr.Array<zarr.DataType, AsyncReadable> | null> {
  const node = await zarr.open.v3(root.resolve(`tables/${table}/X`));
  return node.kind === 'array' ? node : null;
}

// Chunks read to estimate how much of a dense matrix is nonzero.
const DENSITY_SAMPLE_CHUNKS = 8;

/** How a dense `X` is laid out, or null when it is sparse. */
export async function readDenseMatrixLayout(root: Root, table: string): Promise<DenseMatrixLayout | null> {
  const x = await openDenseMatrix(root, table);
  if (!x) return null;
  const [nCells, nGenes] = x.shape;
  const grid = x.shape.map((length, axis) => Math.ceil(length / x.chunks[axis]));
  const nChunks = grid[0] * grid[1];
  const sampled = Math.min(DENSITY_SAMPLE_CHUNKS, nChunks);
  // The middle chunk of each of `sampled` equal runs of them.
  const at = Array.from({ length: sampled }, (_, i) => Math.floor(((i + 0.5) * nChunks) / sampled));
  let stored = 0;
  let nonzero = 0;
  await Promise.all(at.map(async (chunk) => {
    const coords = [Math.floor(chunk / grid[1]), chunk % grid[1]];
    const { data } = await x.getChunk(coords);
    const inside = coords.map((c, axis) => Math.min(x.chunks[axis], x.shape[axis] - c * x.chunks[axis]));
    stored += inside[0] * inside[1];
    for (const v of data as Iterable<number>) if (Number(v) !== 0) nonzero++;
  }));
  return { nCells, genesPerChunk: x.chunks[1], nonzeros: stored ? Math.round((nonzero / stored) * nCells * nGenes) : 0 };
}

export async function readExpressionMatrix(
  root: Root, table: string, nGenes: number, onProgress: Progress, range?: GeneRange,
): Promise<MatrixArrays> {
  if (range) {
    const x = await openDenseMatrix(root, table);
    if (!x) throw new Error(`"tables/${table}/X" is sparse; only a dense matrix is read a range of genes at a time.`);
    const [data] = await readWhole([x], onProgress, [null, zarr.slice(...range)]);
    return cscFromDense(x.shape[0], range[1] - range[0], data as ArrayLike<number>);
  }
  const mirrorBase = `viewer/tables/${table}/X_csc`;
  const mirrorAttrs = await readGroupAttrs(root, mirrorBase);
  if (mirrorAttrs) return readCsc(root, mirrorBase, (mirrorAttrs.shape as [number, number])[0], onProgress);

  const path = `tables/${table}/X`;
  const node = await zarr.open.v3(root.resolve(path));
  if (node.kind === 'array') {
    const [data] = await readWhole([node], onProgress);
    return cscFromDense(node.shape[0], nGenes, data as ArrayLike<number>);
  }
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
  return Promise.all(arrays.map(async (a) => (await zarr.get(a, selection, counted)).data));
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
