// Range-queried cell boundaries for the serverless viewer: reads the viewport's
// polygons out of a checkpoint's `shapes/<element>/shapes.parquet` over HTTP Range,
// with no backend, and returns the same GeoArrow table the live
// `/shapes/{element}/geoarrow` route serves.
//
// The write side (`persistence.store._index_shapes`) Hilbert-sorts the rows and adds a
// GeoParquet 1.1 `covering` bbox column in small row groups; this reader is the half
// that makes that pay. The sequence per viewport, in order of increasing cost:
//
//  1. Reject on the element's `bounds` from the sidecar — no request at all.
//  2. Parse the footer, sized exactly from the sidecar's `footer_bytes` — one request,
//     cached for the element's lifetime, so later viewports skip it.
//  3. Prune row groups by intersecting the viewport against each one's `covering`
//     statistics. Free: the statistics are already in the footer.
//  4. Read only the `bbox` column of the surviving row groups (~10% of the file's
//     bytes) and test each row exactly. This is what makes the `limit` cheap: a
//     zoomed-out viewport is rejected here, before a byte of geometry moves.
//  5. Read `geometry` for the surviving row groups only, and decode just the hit rows.
//
// A file that resists pruning degrades on its own rather than through a separate code
// path: if nothing prunes, every row group survives step 3 and steps 4-5 read the file
// whole — the right answer for the small elements where that happens, and bounded by
// `MAX_QUERY_DOWNLOAD_BYTES` either way.
//
// A plain SpatialData store's parquet has no `covering` column at all. Nothing prunes
// there either, and step 4 has no boxes to read, so the element's geometry is read whole
// once, each row's box computed from its vertices, and both kept for the element's
// lifetime: later viewports are answered from memory.
import type { AsyncBuffer, ColumnData, FileMetaData, RowGroup } from 'hyparquet';
import { parquetMetadata, parquetMetadataAsync, parquetRead } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import type { AbsolutePath, AsyncReadable } from '@zarrita/storage';
import type { Table } from 'apache-arrow';
import { applyAffineXy, boxThrough, invertAffine } from '../canvas/imageAffine';
import { type PolygonBuffers, decodeWkbPolygons, polygonTable } from './wkbGeoArrow';
import type { RangeReadOptions } from './zipStore';

/** One entry of the viewer sidecar's `shapes` map — `store._index_shapes`' report.
 * Schema: `backend/app/schemas/checkpoint/viewer_sidecar.schema.json#/$defs/shape_index`. */
export interface ShapeIndexEntry {
  geometry_types: string[];
  num_rows: number;
  row_groups: number;
  file_bytes: number;
  footer_bytes: number;
  bounds: [number, number, number, number];
  selectivity: number;
  /** The column `cell_index` was matched by; absent from checkpoints before 1.18.1. */
  label_column?: string | null;
}

// Ceiling on the bytes one viewport query may transfer. The `limit` check in step 4
// normally binds long before this; it is here so a pathological file (one row group
// holding the whole slide, an element that resisted the sort) cannot turn a pan into a
// multi-hundred-megabyte download. Hitting it yields an empty table, which the boundary
// layer already renders as "not shown", the same as being over `limit`.
const MAX_QUERY_DOWNLOAD_BYTES = 32 * 1024 * 1024;

// Column chunks separated by less than this are fetched as one request. RTT dominates
// an HTTP range read, so fetching some slack beats a second round trip.
//
// The value sits in the gap between the two chunk spacings the writer produces (measured
// on a 428k-cell element, 4096-row row groups): the four `bbox` leaves of one row group
// are contiguous, consecutive row groups' `geometry` chunks are ~71 KiB apart (the
// non-geometry columns in between), and consecutive `bbox` blocks are ~478 KiB apart (a
// whole geometry chunk). So this merges the first two and never the third — bridging
// geometry to join two bbox reads is exactly the waste the bbox-first pass exists to
// avoid. It generalizes: the geometry gap is the small columns of one row group, while
// the bbox gap is a geometry chunk, which row-group sizing keeps large.
const COALESCE_GAP_BYTES = 128 * 1024;

// Slack over the sidecar's `footer_bytes` for the one-shot footer fetch, covering the
// 8-byte length+magic trailer and any page-index growth since the report was written.
// Sized so a footer read is a single request even if the file was rewritten.
const FOOTER_SLACK_BYTES = 16 * 1024;

// First suffix read for a footer no sidecar sized (`readParquetFooter`). A geopandas
// footer is a few KiB; a larger one costs a second read of exactly its length.
const FOOTER_PROBE_BYTES = 64 * 1024;

// Chrome answers concurrent range requests to one URL one after another while they go
// through its cache, and a column read is hundreds of small ranges. The image tiles keep
// the cache: the idle look-ahead (canvas/useImageTilePrefetch) fetches them into it.
const UNCACHED: RangeReadOptions = { cache: 'no-store' };

/** Why a query returned nothing, for the console when boundaries don't appear. */
export type ShapeQueryOutcome =
  | 'ok'              // geometry returned
  | 'outside-bounds'  // viewport misses the element entirely
  | 'pruned-empty'    // no row group intersects
  | 'over-limit'      // more cells in view than the caller will draw
  | 'over-budget';    // surviving row groups exceed MAX_QUERY_DOWNLOAD_BYTES

export interface ShapeQueryReport {
  element: string;
  outcome: ShapeQueryOutcome;
  rowGroupsTotal: number;
  rowGroupsKept: number;
  candidateRows: number;     // rows in the surviving row groups
  hitRows: number;           // rows whose own bbox intersects the viewport
  projectedBytes: number;    // compressed geometry bytes the surviving row groups hold
  // Column bytes fetched for this query, which `over-limit` keeps small. Excludes the
  // footer, which is read once per element and then cached for every later viewport.
  transferredBytes: number;
}

export type Bbox = [number, number, number, number];

/**
 * A byte-range view of one zip entry, plus the span cache that keeps hyparquet's
 * many small reads from becoming many HTTP requests.
 *
 * `byteLength` comes from the sidecar rather than from the zip's central directory:
 * the zip store doesn't expose per-entry sizes, and the report already carries the
 * number.
 */
class EntryBuffer implements AsyncBuffer {
  // Spans held in memory for hyparquet to slice out of. Replaced wholesale by each
  // `prefetch`, so at most one column read's worth is retained at a time.
  private spans: { start: number; end: number; bytes: Uint8Array }[] = [];

  constructor(
    private readonly store: Required<AsyncReadable>,
    private readonly key: AbsolutePath,
    readonly byteLength: number,
  ) {}

  /** Fetch the given spans concurrently so the reads that follow hit memory. Returns the
   * bytes transferred, which is what the query reports as its download cost. */
  async prefetch(spans: { start: number; end: number }[]): Promise<number> {
    const clamped = spans
      .map(({ start, end }) => ({ start: Math.max(0, start), end: Math.min(this.byteLength, end) }))
      .filter((span) => span.end > span.start);
    this.spans = await Promise.all(clamped.map(async (span) => ({
      ...span, bytes: await this.read(span.start, span.end),
    })));
    return clamped.reduce((sum, span) => sum + (span.end - span.start), 0);
  }

  async slice(start: number, end?: number): Promise<ArrayBuffer> {
    // A negative start is a suffix range (hyparquet's footer probe).
    const from = start < 0 ? Math.max(0, this.byteLength + start) : start;
    const to = end === undefined ? this.byteLength : end;
    const cached = this.spans.find((span) => span.start <= from && span.end >= to);
    if (cached) {
      const offset = from - cached.start;
      return toArrayBuffer(cached.bytes.subarray(offset, offset + (to - from)));
    }
    return toArrayBuffer(await this.read(from, to));
  }

  private async read(start: number, end: number): Promise<Uint8Array> {
    const bytes = await this.store.getRange(this.key, { offset: start, length: end - start }, UNCACHED);
    if (!bytes) throw new Error(`checkpoint has no entry ${this.key}`);
    return bytes;
  }
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** Boundary reader over a checkpoint's indexed shape parquets. */
export interface ShapeReader {
  /**
   * The viewport's boundaries as a GeoArrow table (`geometry` + int32 `cell_index`) in
   * world space. `bbox` is `[minx, miny, maxx, maxy]`, also world space.
   *
   * The table has 0 rows whenever nothing should be drawn — outside the element, nothing
   * in view, or more in view than `limit` allows. That is the same all-or-nothing
   * contract the live route has, and what `usePolygonBbox` reads as "leave the points
   * showing"; `report` says which case it was.
   */
  query(element: string, bbox: Bbox, limit?: number): Promise<{
    table: Table; report: ShapeQueryReport;
  }>;
}

/**
 * `store` must be the raw zip store, not the consolidated-metadata wrapper: the
 * parquet is a plain zip entry, not a zarr node.
 *
 * `affines` is per element — the sidecar's `shapes_transform[element][table]`, which the
 * backend derived with `transport/geometry.py:element_to_world` for the same table this
 * reader gathers colors for. Each boundary element is placed by its OWN transform: on
 * Xenium `cell_boundaries` declares a 4.7x micron->pixel scale the derivation divides
 * back out, and where a table annotates several regions there is no table-wide points
 * affine to borrow in the first place. `index` and `affines` must agree on their keys;
 * the caller drops any element it has no placement for rather than drawing it somewhere
 * unverifiable.
 */
export function createShapeReader(
  store: Required<AsyncReadable>,
  index: Record<string, ShapeIndexEntry>,
  affines: Record<string, number[]>,
  readCellIndex: (
    element: string, start: number, stop: number, footer: FileMetaData,
  ) => Promise<Int32Array>,
  preloadedFooters: Record<string, FileMetaData> = {},
): ShapeReader {
  // Seeded with the footers already read to build a plain store's index, which the
  // sidecar-sized fetch below could not locate: their `file_bytes` only bounds the file.
  const footers = new Map<string, Promise<FileMetaData>>(
    Object.entries(preloadedFooters).map(([element, metadata]) => [element, Promise.resolve(metadata)]));
  const inverses = new Map<string, number[]>();
  // A covering-less element's geometry and per-row boxes, read once (see the header).
  const uncovered = new Map<string, Promise<UncoveredRows>>();

  // The world->intrinsic direction, cached: it is inverted once per element, not once
  // per viewport.
  function inverseOf(element: string): number[] {
    const cached = inverses.get(element);
    if (cached) return cached;
    const inverse = invertAffine(affines[element]);
    if (!inverse) throw new Error('shapes transform is not invertible');
    inverses.set(element, inverse);
    return inverse;
  }

  function buffer(element: string): EntryBuffer {
    return new EntryBuffer(
      store, `/shapes/${element}/shapes.parquet` as AbsolutePath, index[element].file_bytes);
  }

  function footer(element: string, file: EntryBuffer): Promise<FileMetaData> {
    const cached = footers.get(element);
    if (cached) return cached;
    // Sized from the report, so this is one request of a few KiB rather than
    // hyparquet's 512 KiB speculative default — which on a small element would be a
    // third of the whole file.
    const pending = parquetMetadataAsync(file, {
      initialFetchSize: index[element].footer_bytes + FOOTER_SLACK_BYTES,
      geoparquet: false,
    }).catch((err: unknown) => {
      footers.delete(element);
      throw err;
    });
    footers.set(element, pending);
    return pending;
  }

  return {
    async query(
      element: string, bbox: Bbox, limit?: number,
    ): Promise<{ table: Table; report: ShapeQueryReport }> {
      const entry = index[element];
      if (!entry) throw new Error(`checkpoint has no spatial index for shapes "${element}"`);
      if (!affines[element]) {
        throw new Error(
          `checkpoint carries no placement for shapes "${element}", so its boundaries `
          + 'cannot be drawn in the coordinate space the cells are in.');
      }
      const multi = entry.geometry_types.includes('MultiPolygon');
      const empty = (outcome: ShapeQueryOutcome, rest: Partial<ShapeQueryReport> = {}) => ({
        table: polygonTable(decodeWkbPolygons([], multi), new Int32Array(0), multi),
        report: {
          element, outcome, rowGroupsTotal: entry.row_groups, rowGroupsKept: 0,
          candidateRows: 0, hitRows: 0, projectedBytes: 0, transferredBytes: 0, ...rest,
        },
      });

      // The covering statistics are in the element's intrinsic space, so the query
      // window goes the other way: all four corners through the inverse affine, then
      // their AABB, because the affine may rotate.
      const window = boxThrough(inverseOf(element), bbox);
      if (!intersects(window, entry.bounds)) return empty('outside-bounds');

      const file = buffer(element);
      const metadata = await footer(element, file);
      const groups = metadata.row_groups.map((group) => ({
        rows: Number(group.num_rows),
        box: coveringBox(metadata, group),
      }));

      const kept = selectRowRuns(groups, window);
      if (kept.length === 0) return empty('pruned-empty');

      const candidateRows = kept.reduce((sum, run) => sum + (run.end - run.start), 0);
      const projectedBytes = projectedColumnBytes(metadata, kept, 'geometry');
      const partial = { rowGroupsKept: keptGroupCount(groups, kept), candidateRows, projectedBytes };
      if (projectedBytes > MAX_QUERY_DOWNLOAD_BYTES) return empty('over-budget', partial);

      // Step 4: each surviving row's own box. Exact per-row test, matching the live
      // route's `sindex.intersection` (also a bbox test, so both sources return the same
      // set).
      let rowBoxes: (Bbox | null)[];
      let boxBytes: number;
      let readGeometry: () => Promise<{ values: Uint8Array[]; bytes: number }>;
      if (coveringPaths(metadata)) {
        // The covering column for the surviving runs, ~4 doubles a row against the
        // geometry's hundreds of bytes.
        const boxes = await readColumn<Record<string, number | null> | null>(
          file, metadata, kept, 'bbox');
        // An empty or missing geometry has a *null* bbox, not a NaN one. Nulls must be
        // tested for rather than compared: `-5 <= null` coerces to `-5 <= 0` and is
        // true, so such a row would read as a hit near the origin and then hand
        // `decodeWkbPolygons` a null blob.
        rowBoxes = boxes.values.map(asFiniteBox);
        boxBytes = boxes.bytes;
        readGeometry = () => readColumn<Uint8Array>(file, metadata, kept, 'geometry');
      } else {
        // Nothing prunes without statistics, so `kept` is every row and the cached
        // rows line up with it.
        let pending = uncovered.get(element);
        const fresh = !pending;
        if (!pending) {
          pending = readUncoveredRows(file, metadata, kept, multi);
          uncovered.set(element, pending);
          pending.catch(() => uncovered.delete(element));
        }
        const rows = await pending;
        rowBoxes = rows.boxes;
        boxBytes = fresh ? rows.bytes : 0;
        readGeometry = async () => ({ values: rows.blobs, bytes: 0 });
      }
      const hits: number[] = [];
      for (let i = 0; i < rowBoxes.length; i++) {
        const box = rowBoxes[i];
        if (box && intersects(window, box)) hits.push(i);
      }
      if (hits.length === 0) {
        return empty('pruned-empty', { ...partial, transferredBytes: boxBytes });
      }
      if (limit !== undefined && hits.length > limit) {
        // The whole point of reading `bbox` first: a zoomed-out viewport costs the
        // covering column and nothing else.
        return empty('over-limit',
                     { ...partial, hitRows: hits.length, transferredBytes: boxBytes });
      }

      const blobs = await readGeometry();
      const buffers = decodeWkbPolygons(hits.map((i) => blobs.values[i]), multi);
      // Intrinsic -> world, over the interleaved coordinate buffer.
      applyAffineXy(affines[element], buffers.xy, buffers.xy.subarray(1), 2);
      const cellIndex = await gatherCellIndex(
        (start, stop) => readCellIndex(element, start, stop, metadata), kept, hits);
      return {
        table: polygonTable(buffers, cellIndex, multi),
        report: {
          element, outcome: 'ok', rowGroupsTotal: entry.row_groups, hitRows: hits.length,
          transferredBytes: boxBytes + blobs.bytes, ...partial,
        },
      };
    },
  };
}

/**
 * Row ranges to read: the row groups whose bounding box intersects `window`, with
 * adjacent survivors merged into one run so a contiguous stretch costs one request.
 *
 * A row group with no usable box is kept. Pruning is only ever allowed to be
 * conservative — a false negative here drops cells from the display with no error
 * anywhere, so "don't know" must mean "read it".
 */
export function selectRowRuns(
  groups: { rows: number; box: Bbox | null }[], window: Bbox,
): { start: number; end: number }[] {
  const runs: { start: number; end: number }[] = [];
  let rowStart = 0;
  for (const group of groups) {
    const start = rowStart;
    rowStart += group.rows;
    if (group.box !== null && !intersects(window, group.box)) continue;
    const last = runs[runs.length - 1];
    if (last && last.end === start) last.end = rowStart;
    else runs.push({ start, end: rowStart });
  }
  return runs;
}

/** Read one top-level column over the given row runs, flattened in row order. All the
 * bytes are prefetched up front, so the per-run `parquetRead` calls below decompress out
 * of memory and the sequential awaits cost no round trips. */
async function readColumn<T>(
  file: EntryBuffer, metadata: FileMetaData, runs: { start: number; end: number }[],
  column: string,
): Promise<{ values: T[]; bytes: number }> {
  // Every run's chunks in one prefetch, so the whole column read is one concurrent
  // burst of requests rather than a round trip per run.
  const bytes = await file.prefetch(runs.flatMap((run) => coalescedSpans(metadata, run, column)));
  const values: T[] = [];
  for (const run of runs) {
    const chunks: ColumnData[] = [];
    await parquetRead({
      file, metadata, columns: [column], rowStart: run.start, rowEnd: run.end,
      compressors,
      // Raw WKB, not the GeoJSON hyparquet would build for a geometry column, and not
      // UTF-8 — an unannotated BYTE_ARRAY column is decoded as text by default, which
      // would mangle the geometry.
      geoparquet: false,
      utf8: false,
      onChunk: (chunk) => chunks.push(chunk),
    });
    chunks.sort((a, b) => a.rowStart - b.rowStart);
    for (const chunk of chunks) {
      // A chunk may overhang the requested range at either end.
      const from = Math.max(0, run.start - chunk.rowStart);
      const to = Math.min(chunk.columnData.length, run.end - chunk.rowStart);
      for (let i = from; i < to; i++) values.push(chunk.columnData[i] as T);
    }
  }
  return { values, bytes };
}

interface UncoveredRows {
  // Typed as present: a null blob has a null box, so it is never a hit and never decoded.
  blobs: Uint8Array[];
  boxes: (Bbox | null)[];
  bytes: number;
}

async function readUncoveredRows(
  file: EntryBuffer, metadata: FileMetaData, runs: { start: number; end: number }[], multi: boolean,
): Promise<UncoveredRows> {
  const geometry = await readColumn<Uint8Array>(file, metadata, runs, 'geometry');
  return { blobs: geometry.values, boxes: wkbRowBoxes(geometry.values, multi), bytes: geometry.bytes };
}

/** Each WKB row's bounding box, null for a null or empty geometry — what the `covering`
 * column would have held. */
export function wkbRowBoxes(blobs: (Uint8Array | null)[], multi: boolean): (Bbox | null)[] {
  const rows = blobs.flatMap((blob, row) => (blob ? [row] : []));
  const { xy, ringOffsets, partOffsets, polygonOffsets } = decodeWkbPolygons(
    blobs.filter((blob): blob is Uint8Array => blob !== null), multi);
  const boxes: (Bbox | null)[] = blobs.map(() => null);
  rows.forEach((row, k) => {
    const [first, last] = vertexRange({ ringOffsets, partOffsets, polygonOffsets }, k);
    if (last === first) return;
    const box: Bbox = [Infinity, Infinity, -Infinity, -Infinity];
    for (let v = first; v < last; v++) {
      const x = xy[2 * v];
      const y = xy[2 * v + 1];
      if (x < box[0]) box[0] = x;
      if (y < box[1]) box[1] = y;
      if (x > box[2]) box[2] = x;
      if (y > box[3]) box[3] = y;
    }
    boxes[row] = box;
  });
  return boxes;
}

// Row `k`'s vertices are one contiguous span of `xy`: its parts' rings, back to back.
function vertexRange(
  { ringOffsets, partOffsets, polygonOffsets }: Omit<PolygonBuffers, 'xy'>, k: number,
): [number, number] {
  const firstPart = polygonOffsets ? polygonOffsets[k] : k;
  const endPart = polygonOffsets ? polygonOffsets[k + 1] : k + 1;
  return [ringOffsets[partOffsets[firstPart]], ringOffsets[partOffsets[endPart]]];
}

/**
 * The footer of a parquet no sidecar reported on (a plain store's), from suffix reads
 * alone: no store here exposes an entry's size, and a presigned URL refuses HEAD.
 *
 * `fileBytes` is the end of the footer as the metadata places it — exact for any writer
 * that puts the footer straight after the data, and otherwise an underestimate of the
 * file that still bounds every column chunk, which is all the reader uses it for once
 * the footer is in hand.
 */
export async function readParquetFooter(
  store: Required<AsyncReadable>, key: AbsolutePath,
): Promise<{ metadata: FileMetaData; fileBytes: number; footerBytes: number }> {
  const suffix = async (length: number): Promise<Uint8Array> => {
    const bytes = await store.getRange(key, { suffixLength: length });
    if (!bytes) throw new Error(`store has no entry ${key}`);
    return bytes;
  };
  let tail = await suffix(FOOTER_PROBE_BYTES);
  const footerBytes = new DataView(tail.buffer, tail.byteOffset, tail.byteLength)
    .getUint32(tail.byteLength - 8, true);
  if (footerBytes + 8 > tail.byteLength) tail = await suffix(footerBytes + 8);
  const metadata = parquetMetadata(toArrayBuffer(tail), { geoparquet: false });
  let dataEnd = 0;
  const reach = (offset: bigint | undefined, length: number | undefined): void => {
    if (offset !== undefined && length !== undefined) dataEnd = Math.max(dataEnd, Number(offset) + length);
  };
  for (const group of metadata.row_groups) {
    for (const chunk of group.columns) {
      const meta = chunk.meta_data;
      if (meta) reach(meta.dictionary_page_offset ?? meta.data_page_offset, Number(meta.total_compressed_size));
      reach(chunk.column_index_offset, chunk.column_index_length);
      reach(chunk.offset_index_offset, chunk.offset_index_length);
      if (meta) reach(meta.bloom_filter_offset, meta.bloom_filter_length);
    }
  }
  return { metadata, fileBytes: dataEnd + footerBytes + 8, footerBytes };
}

// `transport/geometry.py:CELL_ID_COLUMN`: names each shape's cell in an element whose
// index counts something else, as Xenium's nuclei do.
const CELL_ID_COLUMN = 'cell_id';

/** The column a shapes parquet's rows are matched to cells by, as
 * `persistence.store._label_column` picks it; null for the implicit 0..n-1 of a
 * RangeIndex. */
function labelColumn(metadata: FileMetaData): string | null {
  if (metadata.schema.some((field) => field.name === CELL_ID_COLUMN)) return CELL_ID_COLUMN;
  const pandas = metadata.key_value_metadata?.find((kv) => kv.key === 'pandas')?.value;
  const indexColumns = pandas ? (JSON.parse(pandas) as { index_columns?: unknown[] }).index_columns ?? [] : [];
  return indexColumns.find((c): c is string => typeof c === 'string') ?? null;
}

/** Whether a checkpoint's baked `cell_index` matched this element by its index although
 * it names its cells in a column, which pairs nuclei with unrelated cells. */
export function hasMismatchedCellIndex(entry: ShapeIndexEntry, metadata: FileMetaData): boolean {
  return entry.label_column === undefined && labelColumn(metadata) === CELL_ID_COLUMN;
}

/** A shapes parquet's row labels in file order, as `persistence.store._parquet_row_labels`
 * reads them. Int64 labels come back as numbers, to compare equal to a numeric obs
 * column. */
export async function readRowLabels(
  store: Required<AsyncReadable>, element: string, metadata: FileMetaData, fileBytes: number,
): Promise<(string | number)[]> {
  const column = labelColumn(metadata);
  const rows = Number(metadata.num_rows);
  if (column === null) return Array.from({ length: rows }, (_, i) => i);
  const file = new EntryBuffer(store, `/shapes/${element}/shapes.parquet` as AbsolutePath, fileBytes);
  const { values } = await readColumn<unknown>(file, metadata, [{ start: 0, end: rows }], column);
  // `readColumn` leaves byte arrays undecoded, which a string column is.
  const text = new TextDecoder();
  return values.map((value) => (typeof value === 'bigint' ? Number(value)
    : value instanceof Uint8Array ? text.decode(value) : value as string | number));
}

/** `column`'s chunk byte ranges over a run of row groups, with neighbours closer than
 * `COALESCE_GAP_BYTES` merged into one range. */
function coalescedSpans(
  metadata: FileMetaData, run: { start: number; end: number }, column: string,
): { start: number; end: number }[] {
  const chunks: { start: number; end: number }[] = [];
  forEachChunk(metadata, run, column, (offset, size) => {
    chunks.push({ start: offset, end: offset + size });
  });
  chunks.sort((a, b) => a.start - b.start);
  const merged: { start: number; end: number }[] = [];
  for (const chunk of chunks) {
    const last = merged[merged.length - 1];
    if (last && chunk.start - last.end <= COALESCE_GAP_BYTES) {
      last.end = Math.max(last.end, chunk.end);
    } else {
      merged.push({ ...chunk });
    }
  }
  return merged;
}

function projectedColumnBytes(
  metadata: FileMetaData, runs: { start: number; end: number }[], column: string,
): number {
  let total = 0;
  for (const run of runs) forEachChunk(metadata, run, column, (_offset, size) => { total += size; });
  return total;
}

/** Visit the column chunks of every row group overlapping `run`, for the leaf columns
 * under the top-level name `column` (`bbox` has four leaves, `geometry` one). */
function forEachChunk(
  metadata: FileMetaData, run: { start: number; end: number }, column: string,
  visit: (offset: number, size: number) => void,
): void {
  let rowStart = 0;
  for (const group of metadata.row_groups) {
    const rows = Number(group.num_rows);
    const overlaps = rowStart < run.end && rowStart + rows > run.start;
    rowStart += rows;
    if (!overlaps) continue;
    for (const chunk of group.columns) {
      const meta = chunk.meta_data;
      if (!meta || meta.path_in_schema[0] !== column) continue;
      // `dictionary_page_offset` precedes the data pages when a dictionary is written,
      // so it — not `data_page_offset` — is where the chunk's bytes begin.
      const offset = Number(meta.dictionary_page_offset ?? meta.data_page_offset);
      visit(offset, Number(meta.total_compressed_size));
    }
  }
}

function keptGroupCount(
  groups: { rows: number }[], runs: { start: number; end: number }[],
): number {
  let rowStart = 0;
  let count = 0;
  for (const group of groups) {
    const start = rowStart;
    rowStart += group.rows;
    if (runs.some((run) => run.start < rowStart && run.end > start)) count++;
  }
  return count;
}

/** A row group's bounding box from its `covering` column statistics, or null when the
 * file carries none — note the asymmetry: the box needs the *min* of xmin and the *max*
 * of xmax, and getting that backwards drops cells with no error anywhere. */
function coveringBox(metadata: FileMetaData, group: RowGroup): Bbox | null {
  const paths = coveringPaths(metadata);
  if (!paths) return null;
  const bounds: number[] = [];
  for (const [member, path] of paths) {
    const chunk = group.columns.find((c) => c.meta_data?.path_in_schema.join('.') === path);
    const stats = chunk?.meta_data?.statistics;
    // Parquet permits a Statistics object with min/max unset; that must read as absent,
    // not as an empty range.
    const value = member === 'xmin' || member === 'ymin'
      ? stats?.min_value ?? stats?.min
      : stats?.max_value ?? stats?.max;
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    bounds.push(value);
  }
  return bounds as Bbox;
}

// [xmin, ymin, xmax, ymax] leaf paths from the `geo` metadata's `covering` key. Read
// from `covering` rather than assumed to be a column called `bbox` — that is the
// convention, but the spec puts the paths here for a reason.
const coveringCache = new WeakMap<FileMetaData, [string, string][] | null>();

function coveringPaths(metadata: FileMetaData): [string, string][] | null {
  if (coveringCache.has(metadata)) return coveringCache.get(metadata) ?? null;
  let paths: [string, string][] | null = null;
  const raw = metadata.key_value_metadata?.find((kv) => kv.key === 'geo')?.value;
  if (typeof raw === 'string') {
    const geo = JSON.parse(raw) as {
      primary_column: string;
      columns: Record<string, { covering?: { bbox: Record<string, string[]> } }>;
    };
    const covering = geo.columns[geo.primary_column]?.covering?.bbox;
    if (covering) {
      paths = (['xmin', 'ymin', 'xmax', 'ymax'] as const)
        .map((member) => [member, covering[member].join('.')] as [string, string]);
    }
  }
  coveringCache.set(metadata, paths);
  return paths;
}

/** `cell_index` for the hit rows, read from the sidecar mirror one run at a time (each
 * run is a contiguous zarr slice covering a whole number of chunks). */
async function gatherCellIndex(
  read: (start: number, stop: number) => Promise<Int32Array>,
  runs: { start: number; end: number }[], hits: number[],
): Promise<Int32Array> {
  const spans = await Promise.all(runs.map((run) => read(run.start, run.end)));
  const flat = new Int32Array(spans.reduce((sum, span) => sum + span.length, 0));
  let at = 0;
  for (const span of spans) {
    flat.set(span, at);
    at += span.length;
  }
  const out = new Int32Array(hits.length);
  for (let i = 0; i < hits.length; i++) out[i] = flat[hits[i]];
  return out;
}

/** A feature's `covering` bbox as a `Bbox`, or null when any member is absent or
 * non-finite — an empty or missing geometry, which has no extent to intersect. */
export function asFiniteBox(box: Record<string, number | null> | null): Bbox | null {
  if (!box) return null;
  const { xmin, ymin, xmax, ymax } = box;
  return [xmin, ymin, xmax, ymax].every((v) => typeof v === 'number' && Number.isFinite(v))
    ? [xmin as number, ymin as number, xmax as number, ymax as number]
    : null;
}

export function intersects(a: Bbox, b: Bbox | number[]): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}
