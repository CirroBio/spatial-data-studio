// DataSource backed by a SpatialData store read directly over HTTP with zarrita — no
// backend (DESIGN §14). Two containers:
//  - a `.zarr.zip` checkpoint, read by HTTP Range: the zip is `ZIP_STORED`, so a zarr
//    chunk is a contiguous byte span, and `ZipRangeStore` pulls the central directory once
//    and range-reads entries after that;
//  - a `.zarr/` folder, one object per key (`folderStore`).
// A saved version's `layer.json` opens as the stack of its overlay over either (`stack/`).
// Either may be an app-saved checkpoint (with the `viewer/` sidecar) or a plain
// SpatialData store, whose sidecar is derived instead (`plainSpatialData`).
//
// Field data is materialized into the *same* Arrow schemas the live
// `/data/{field_path}` route emits (`transport/arrow.py:resolve_field`), so
// `useArrowPositions` and `arrowToColorSource` consume either source unchanged.
import { loadOmeZarrFromStore } from '@vivjs/loaders';
import { Schema, Table, makeTable } from 'apache-arrow';
import type { AbsolutePath, AsyncReadable, RangeQuery } from '@zarrita/storage';
import FetchStore from '@zarrita/storage/fetch';
import { BlobReader } from 'unzipit';
import * as zarr from 'zarrita';
import {
  FIGURE_MEDIA_TYPES,
  type FigureFormat, type FigureIndex, type ImageInfo, type ObsField, type ObsmField,
  type SessionFields,
} from '../types';
import { applyAffineXy } from '../canvas/imageAffine';
import { afterThisTask } from '../lib/afterThisTask';
import { networkRetry } from '../lib/retryNetworkError';
import { sanitizeSvg } from '../lib/sanitizeSvg';
import { SHAPE_ANNOTATIONS_ELEMENT } from '../lib/shapeAnnotations';
import type { ShapeAnnotation } from '../schemas/annotations';
import type { FileMetaData } from 'hyparquet';
import type { ShapeIndexEntry, ShapeReader } from './parquetShapes';
import type { DataSource, ElementInventory, ImageLoader, LocalCategorical } from './types';
import { estimateNonzerosThrough, readDenseMatrixLayout, readMatrixThrough, type Port } from './expressionMatrix';
import { type FolderAccess, HostSignedFolderStore } from './folderStore';
import { isVersionUrl, openVersionUrl } from '../stack/versionUrl';
import { readGroupAttrs, readTyped, readValues, type Root } from './zarrRead';
import { TailReader, ZipRangeStore, type RangeReadOptions } from './zipStore';
import {
  autoDisplays, cellIndexOf, childrenOf, type Contents, deriveSidecar, UnrenderableStoreError,
} from './plainSpatialData';

// Highest `viewer/` sidecar layout this build understands. Mirrors
// `persistence.store.VIEWER_SIDECAR_VERSION`; bumped only by a breaking layout change.
const VIEWER_SIDECAR_VERSION = 2;

/**
 * Resolves a currently-valid URL for the checkpoint. A host that hands out
 * short-lived presigned URLs (Cirro signs for minutes; a session lasts as long as
 * someone keeps looking) supplies this so the reader can re-sign instead of
 * failing once the URL it opened with expires.
 */
export type CheckpointUrlRefresher = () => Promise<string>;

// What S3 answers a presigned URL with once it has expired (`AccessDenied` /
// `ExpiredToken`). A genuine permission failure looks the same, so the reader
// re-signs at most once per expiry and surfaces a second failure as-is.
const EXPIRED_URL_STATUSES = new Set([401, 403]);

// Coalescing limits for RangeGetReader: ranges at most this far apart join one GET, and
// a joined GET is at most this long.
const MAX_COALESCE_GAP = 64 * 1024;
const MAX_COALESCED_BYTES = 16 * 1024 * 1024;

interface PendingRead {
  offset: number;
  size: number;
  cache: RequestCache | undefined;
  signal: AbortSignal | undefined;
  resolve: (bytes: Uint8Array<ArrayBuffer>) => void;
  reject: (err: unknown) => void;
}

// Range-GET reader for ZipRangeStore. Unlike zarrita's built-in HTTPRangeReader it
// never issues a HEAD: Cirro serves checkpoints as method-specific presigned S3 GET
// URLs, which reject HEAD with 403 (SignatureDoesNotMatch), so getLength()'s HEAD
// would abort the open before a single chunk was read. The total comes from the
// `Content-Range` of a one-byte GET instead.
export class RangeGetReader {
  private length?: number;
  private url: string;
  private refreshing: Promise<string> | null = null;
  private pending: PendingRead[] = [];
  private flushScheduled = false;
  private readonly retry = networkRetry();

  constructor(url: string, private readonly refreshUrl?: CheckpointUrlRefresher) {
    this.url = url;
  }

  /**
   * Re-sign once per expiry, not once per failed read: an expired URL fails every
   * in-flight tile request at the same moment, and each one must retry against the
   * same replacement rather than asking the host for its own.
   */
  private async refresh(refreshUrl: CheckpointUrlRefresher, staleUrl: string): Promise<void> {
    // Another read's refresh already replaced the URL this attempt used.
    if (this.url !== staleUrl) return;
    if (!this.refreshing) {
      this.refreshing = refreshUrl().then(
        (url) => { this.url = url; this.refreshing = null; return url; },
        (err: unknown) => { this.refreshing = null; throw err; },
      );
    }
    await this.refreshing;
  }

  private async fetchRange(range: string, cache?: RequestCache): Promise<Response> {
    const attemptUrl = this.url;
    const res = await fetch(attemptUrl, { headers: { Range: range }, cache });
    if (res.ok || !this.refreshUrl || !EXPIRED_URL_STATUSES.has(res.status)) return res;
    await this.refresh(this.refreshUrl, attemptUrl);
    return fetch(this.url, { headers: { Range: range }, cache });
  }

  async getLength(): Promise<number> {
    if (this.length === undefined) {
      const res = await this.retry(() => this.fetchRange('bytes=0-0'));
      if (!res.ok) throw new Error(`length probe failed for ${this.url}: ${res.status} ${res.statusText}`);
      const contentRange = res.headers.get('content-range'); // "bytes 0-0/<total>"
      const total = contentRange?.split('/')[1];
      const length = total ? Number(total) : Number(res.headers.get('content-length'));
      if (!Number.isFinite(length)) throw new Error(`could not determine length of ${this.url}`);
      this.length = length;
    }
    return this.length;
  }

  /** Reads requested in the same tick, coalesced: a whole-array read asks for thousands
   * of chunks that sit next to each other in a ZIP_STORED zip, and one GET per chunk
   * makes such a read take minutes (or fail with ERR_INSUFFICIENT_RESOURCES). Nearby
   * ranges become one GET of up to MAX_COALESCED_BYTES, sliced back to each caller. Reads
   * asking for different `cache` modes never share a GET. */
  read(offset: number, size: number, { cache, signal }: RangeReadOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
    if (size === 0) return Promise.resolve(new Uint8Array(0));
    return new Promise((resolve, reject) => {
      this.pending.push({ offset, size, cache, signal, resolve, reject });
      if (!this.flushScheduled) {
        this.flushScheduled = true;
        afterThisTask(() => this.flush());
      }
    });
  }

  private flush(): void {
    this.flushScheduled = false;
    const batch = this.pending.splice(0).sort((a, b) => a.offset - b.offset);
    let group: PendingRead[] = [];
    let start = 0;
    let end = 0;
    const send = () => {
      const members = group;
      // A read already handed its bytes ignores the rejection.
      this.readSpan(start, end - start, members).catch((err: unknown) => members.forEach((m) => m.reject(err)));
    };
    for (const r of batch) {
      const fits = group.length > 0 && r.cache === group[0].cache && r.offset <= end + MAX_COALESCE_GAP && r.offset + r.size - start <= MAX_COALESCED_BYTES;
      if (!fits) {
        if (group.length) send();
        group = [];
        start = r.offset;
        end = r.offset;
      }
      group.push(r);
      end = Math.max(end, r.offset + r.size);
    }
    if (group.length) send();
  }

  /** GETs one coalesced span and hands each read in it its bytes as soon as they have
   * arrived: a span runs to megabytes, and the chunks at its start can be decoded (and
   * counted as progress) while the rest is still downloading. A connection that drops
   * partway is picked up from the last byte that arrived. */
  private async readSpan(offset: number, size: number, members: PendingRead[]): Promise<void> {
    // Allocated once a response opens: a whole-array read queues many spans at once.
    let span = new Uint8Array(0);
    const waiting = [...members].sort((a, b) => a.offset + a.size - (b.offset + b.size));
    let received = 0;
    const readRest = async () => {
      const body = await this.openSpan(offset + received, size - received, members[0].cache);
      if (!span.length) span = new Uint8Array(size);
      for (let part = await body.read(); !part.done; part = await body.read()) {
        span.set(part.value.subarray(0, size - received), received);
        received = Math.min(size, received + part.value.length);
        while (waiting.length && waiting[0].offset + waiting[0].size - offset <= received) {
          const m = waiting.shift()!;
          m.resolve(span.slice(m.offset - offset, m.offset - offset + m.size));
        }
      }
    };
    await this.retry(readRest, () => waiting.every((m) => m.signal?.aborted), () => received);
    // A span reaching past the end of the file comes back short, and so do the reads at
    // its end.
    for (const m of waiting) m.resolve(span.slice(m.offset - offset, Math.min(received, m.offset - offset + m.size)));
  }

  private async openSpan(
    offset: number, size: number, cache: RequestCache | undefined,
  ): Promise<ReadableStreamDefaultReader<Uint8Array>> {
    const res = await this.fetchRange(`bytes=${offset}-${offset + size - 1}`, cache);
    if (!res.ok) {
      throw new Error(`range GET failed for ${this.url} at ${offset}+${size}: ${res.status} ${res.statusText}`);
    }
    // 206 is the only status whose body IS the requested span. A 200 means the server
    // (or a proxy in front of it) ignored the Range header and answered with the whole
    // object, which ZipRangeStore would then read as the entry at `offset` — every
    // central-directory lookup and chunk decode silently off. getLength() tolerates a
    // 200 because it only needs the total size; a data read cannot.
    if (res.status !== 206) {
      throw new Error(
        `range GET for ${this.url} at ${offset}+${size} was answered ${res.status}, not 206: `
        + 'the server or a proxy in front of it ignored the Range header.');
    }
    if (!res.body) throw new Error(`range GET for ${this.url} at ${offset}+${size} had no body.`);
    return res.body.getReader();
  }
}

// A store view rooted at `prefix` inside another store. Viv's loader opens the
// multiscale group at the store root, but a checkpoint holds every element in one
// zip, so the image group needs to look like its own store. zarrita keys are
// absolute ("/zarr.json"), so this is a prefix concat.
function subStore(store: Required<AsyncReadable>, prefix: string): Required<AsyncReadable> {
  const at = (key: AbsolutePath): AbsolutePath => `/${prefix}${key}` as AbsolutePath;
  return {
    get: (key: AbsolutePath) => store.get(at(key)),
    getRange: (key: AbsolutePath, range: RangeQuery) => store.getRange(at(key), range),
  };
}

// Written by `persistence.store._write_viewer_sidecar`. Required: a Zarr v3 store has
// no child index, so without it (and the consolidated metadata written alongside it)
// the reader cannot even name the table. `openCheckpoint` rejects a checkpoint that
// predates it rather than presenting an empty session.
interface ViewerSidecar {
  sidecar_version: number;
  table_keys: string[];
  images: Record<string, Record<string, ImageInfo>>;
  coords_transform: Record<string, number[]>;
  // Which `obsm` key `coords_transform` belongs to (`transform.world_key`). Absent in a
  // v1 sidecar, which always meant `spatial`.
  world_key?: Record<string, string>;
  // Absent in a checkpoint saved without figures, and in every one written before
  // they were persisted at all.
  figures?: FigureIndex;
  // Polygonal shapes elements that carry a spatial index. Absent in a checkpoint
  // written before the index existed, whose boundaries stay unread (`parquetShapes`).
  shapes?: Record<string, ShapeIndexEntry>;
  // element -> table key -> that element's intrinsic->world affine, which is what places
  // its polygons (`transport.geometry.element_to_world`). Absent in a v1 sidecar; an
  // element the backend could not place is absent from a v2 one.
  shapes_transform?: Record<string, Record<string, number[]>>;
}

// True for a zarr array holding strings rather than numbers. AnnData writes an
// object-dtype (plain string) obs column as such an ARRAY, while a pandas Categorical
// becomes a group of `codes` + `categories` — so array-ness alone does not mean numeric,
// and reading one of these through readTyped yields an all-NaN column. The backend
// treats object dtype as categorical too (`arrow._is_categorical`), so this keeps the
// serverless viewer and the live route agreeing on the same column.
function isStringArray(arr: { dtype?: unknown }): boolean {
  const dtype = String(arr.dtype ?? '');
  return dtype.startsWith('v2:U') || dtype.startsWith('v2:S') || dtype.startsWith('v2:O')
    || dtype === 'string' || dtype.startsWith('r*') || /^[<>|]?[USO]\d*$/.test(dtype);
}

// Codes + levels for a string column, in the order the levels first appear — the shape a
// categorical read returns, so a plain string column colors like a categorical one.
function encodeCategories(values: string[]): { codes: Int32Array; categories: string[] } {
  const categories: string[] = [];
  const indexOf = new Map<string, number>();
  const codes = new Int32Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    let code = indexOf.get(v);
    if (code === undefined) {
      code = categories.length;
      indexOf.set(v, code);
      categories.push(v);
    }
    codes[i] = code;
  }
  return { codes, categories };
}

// A text column as an obs read returns it. Its levels stay in row order, which kept reports
// hold their groups against; `row_order`, and the name a missing value was given, let
// `levelsAsPandas` tell them from a categorical's.
function textColumn(values: string[], mask?: Float64Array): Table {
  const { codes, categories } = encodeCategories(mask ? values.map((v, i) => (mask[i] ? MISSING_LEVEL : v)) : values);
  return withMetadata(makeTable({ code: codes }), new Map([
    ['kind', 'categorical'],
    ['categories', JSON.stringify(categories)],
    ['row_order', 'true'],
    ...(mask?.some(Boolean) ? [['missing', MISSING_LEVEL] as const] : []),
  ]));
}

/** The levels of an obs column in the order its values have on the backend, null for a
 * numeric one: a categorical's own, or a text column's by name, with none for a missing value. */
export function levelsAsPandas({ schema: { metadata } }: Table): string[] | null {
  const categories = metadata.get('categories');
  if (!categories) return null;
  const levels = JSON.parse(categories) as string[];
  return metadata.has('row_order') ? levels.filter((level) => level !== metadata.get('missing')).sort() : levels;
}

// A whole uint8 array — a persisted figure, written as one chunk so this is a single
// range read of the zip entry.
async function readBytes(root: Root, path: string): Promise<Uint8Array<ArrayBuffer>> {
  const arr = await zarr.open.v3(root.resolve(path), { kind: 'array' });
  const chunk = await zarr.get(arr);
  // dtype is uint8, so this is the decoded buffer itself — no copy, figures run to
  // megabytes.
  return chunk.data as Uint8Array<ArrayBuffer>;
}

/** Where a dataframe group keeps its index: AnnData names the array after the index when that
 * has a name, and says which in `_index`. */
async function indexPath(root: Root, frame: string): Promise<string> {
  return `${frame}/${((await readGroupAttrs(root, frame))?._index as string) ?? '_index'}`;
}

// A string column that may be a plain array or AnnData's nullable string group (newer
// AnnData writes `obs`/`var` indexes and string columns this way; sopa's stores do).
async function readStringColumn(root: Root, path: string): Promise<string[]> {
  const node = await zarr.open.v3(root.resolve(path));
  return readStrings(root, node.kind === 'group' ? `${path}/values` : path);
}

async function readStrings(root: Root, path: string): Promise<string[]> {
  return globalThis.Array.from(await readValues(root, path) as ArrayLike<unknown>, String);
}

// A single slice of a 1-D array — the CSC mirror's per-gene span. zarrita fetches
// only the chunks the slice covers.
async function readSpan(root: Root, path: string, start: number, stop: number): Promise<Float64Array> {
  const arr = await zarr.open.v3(root.resolve(path), { kind: 'array' });
  const chunk = await zarr.get(arr, [zarr.slice(start, stop)]);
  return Float64Array.from(chunk.data as ArrayLike<number>, Number);
}

function withMetadata(table: Table, metadata: Map<string, string>): Table {
  return new Table(new Schema(table.schema.fields, metadata), table.batches);
}

export interface CheckpointHandle {
  source: DataSource;
  // `attrs["app_state"]` from the store root — the displays, compute history and
  // regions the live app gets from `GET /api/sessions/{id}`.
  appState: Record<string, unknown>;
  // What the pickers enumerate, in the shape `GET /api/sessions/{id}` returns.
  fields: SessionFields;
  // Which plots this file carries a rendered figure for, same shape as the live
  // session's `figures`.
  figures: FigureIndex;
  // The `annotations` shapes element, as `GET /api/sessions/{id}/shape-annotations`
  // lists it; empty when the store has none. Separate from the open so that a damaged
  // element costs the annotations, not the whole checkpoint.
  readShapeAnnotations(): Promise<ShapeAnnotation[]>;
  // Each cell's name (the obs index), or with `column`, that obs column's values as text:
  // what a table of cells from elsewhere is matched against.
  readCellLabels(column?: string): Promise<string[]>;
  // How many groups a categorical obs column sorts the cells into, from metadata alone;
  // null for any other column, plain text among them, whose groups only its values tell.
  countGroups(column: string): Promise<number | null>;
  // How many of the canvas's units one unit of `obsm/spatial`, as stored, is drawn as. A
  // reader that keeps positions in microns may place them among the image's pixels (as
  // MERSCOPE's does), so what the drawn coordinates measure is known only through this.
  // Null when no one number says it: no table, positions stitched from several regions, or
  // an affine that stretches the two axes differently.
  worldPerSpatialUnit: number | null;
  // The `tables/<key>` the source reads, so a host can point another AnnData reader
  // at the same table.
  tableKey: string;
}

/** A URL whose path ends in `/` names a `.zarr/` folder rather than a `.zarr.zip`. */
export function isFolderUrl(url: string): boolean {
  return new URL(url, globalThis.location?.href).pathname.endsWith('/');
}

/** The zarrita store behind `openCheckpoint`, for a host that composes stores itself
 * before handing the result to `openCheckpointStore`. Same targets as `openCheckpoint`. */
export async function openZarrStore(
  target: string | File, refreshUrl?: CheckpointUrlRefresher, folder?: FolderAccess,
): Promise<Required<AsyncReadable>> {
  if (typeof target !== 'string') return new ZipRangeStore(new BlobReader(target));
  if (isVersionUrl(target)) return openVersionUrl(target, openZarrStore);
  if (!isFolderUrl(target)) return new ZipRangeStore(new TailReader(new RangeGetReader(target, refreshUrl)));
  return limitRequests(retryReads(folder ? await HostSignedFolderStore.open(folder) : new FetchStore(target)));
}

// A folder store reads each response whole, so a retry covers a body that breaks partway.
function retryReads(store: Required<AsyncReadable>): Required<AsyncReadable> {
  const retry = networkRetry();
  return {
    get: (key, options) => retry(() => store.get(key, options), () => options?.signal?.aborted ?? false),
    getRange: (key, range, options) =>
      retry(() => store.getRange(key, range, options), () => options?.signal?.aborted ?? false),
  };
}

// Requests a folder store has in flight at once. It makes one request per key, and a
// whole-array read asks for every chunk together (`readTyped`): a table's X runs to
// thousands of chunks, which the browser fails with ERR_INSUFFICIENT_RESOURCES. A zip's
// reads coalesce instead, so it needs no limit.
const FOLDER_CONCURRENCY = 256;

function limitRequests(store: Required<AsyncReadable>): Required<AsyncReadable> {
  let running = 0;
  const waiting: (() => void)[] = [];
  const limited = async <T>(request: () => Promise<T>): Promise<T> => {
    // A finished request hands its slot straight to the next waiting one.
    if (running < FOLDER_CONCURRENCY) running += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await request();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
  return {
    get: (key, options) => limited(() => store.get(key, options)),
    getRange: (key, range, options) => limited(() => store.getRange(key, range, options)),
  };
}

// Every store this reader opens is Zarr v3, rooted at `zarr.json`. Say what the store
// is instead when it is not, rather than surfacing zarrita's "Not found: group at /".
async function requireZarrV3Root(store: AsyncReadable): Promise<void> {
  if (await store.get('/zarr.json')) return;
  if (await store.get('/.zgroup') ?? await store.get('/.zmetadata')) {
    throw new UnrenderableStoreError(
      'This is a Zarr v2 store, and the viewer reads SpatialData stores written as Zarr v3 '
      + '(spatialdata 0.6 and later). If it is a SpatialData store, re-save it with a current '
      + 'spatialdata to view it.');
  }
  throw new UnrenderableStoreError('This is not a zarr store: it has no zarr.json at its root.');
}

/** Open a SpatialData store for reading. `target` is a `blob:`/`http(s):` URL — of a
 * `.zarr.zip`, of a `.zarr/` folder when its path ends in `/`, or of a saved version's
 * `layer.json` (`stack/versionUrl`) — or a File the user
 * picked (which `file://` pages need — range GETs don't work there). `refreshUrl`
 * re-signs an expiring zip URL mid-session; a File needs none. `folder` reads a folder
 * whose objects must each be signed (an embed host's S3 bucket); without it a folder URL
 * is fetched as-is. */
export async function openCheckpoint(
  target: string | File,
  refreshUrl?: CheckpointUrlRefresher,
  folder?: FolderAccess,
): Promise<CheckpointHandle> {
  const url = typeof target === 'string' ? target : target.name;
  return openCheckpointStore(await openZarrStore(target, refreshUrl, folder), url);
}

/** Open a SpatialData store from a zarrita store the host built itself — for example
 * several stores layered over one another. `id` keys every field cache
 * (`useArrowField`), so two stores whose contents differ must not share one. */
export async function openCheckpointStore(
  rawStore: Required<AsyncReadable>, id: string,
): Promise<CheckpointHandle> {
  await requireZarrV3Root(rawStore);
  // Every open is pinned to v3 (`open.v3`) rather than letting zarrita auto-detect:
// checkpoints are always Zarr v3, and the auto-detect path probes v2 first, which
// costs a 404 per node and leaves the losing probe's rejection unhandled — surfacing
// as `Uncaught (in promise) NotFoundError` in every consumer's console.
// Consolidated metadata turns every later `zarr.open` into a memory lookup and
  // supplies the group listing `deriveFields` needs (Zarr v3 stores carry no child
  // index). It is written alongside the sidecar, which the check below requires.
  const store = await zarr.withMaybeConsolidatedMetadata(rawStore, { format: 'v3' });
  const contents = 'contents' in store ? store.contents() : [];
  const root = zarr.root(store);
  const rootAttrs = (await (await zarr.open.v3(root, { kind: 'group' })).attrs) as Record<string, unknown>;
  const savedAppState = (rootAttrs.app_state ?? {}) as Record<string, unknown>;

  // A store without the sidecar is a plain SpatialData store (or a checkpoint saved
  // before the sidecar existed): derive what the sidecar would have said, or explain why
  // there is nothing to show.
  const saved = await readGroupAttrs(root, 'viewer');
  const derived = saved ? null : await deriveSidecar(root, rawStore, contents, rootAttrs);
  const sidecar = (saved ?? derived) as unknown as ViewerSidecar;
  if (sidecar.sidecar_version > VIEWER_SIDECAR_VERSION) {
    throw new Error(
      `This checkpoint was written for a newer viewer (sidecar v${sidecar.sidecar_version}; ` +
      `this build reads v${VIEWER_SIDECAR_VERSION}).`,
    );
  }
  // Mirrors `Session._default_table_key`: the app has no table picker, it uses the
  // first one.
  const table = sidecar.table_keys[0] ?? '';
  // The `obsm` key `coords_transform` was derived for. Resolved by the backend
  // (`transform.world_key`) rather than assumed to be `spatial`: a table spanning several
  // regions keeps region-local coordinates in `spatial` and the stitched ones under
  // another key, and the affine belongs to the stitched one. `spatial` is the right
  // reading of a v1 sidecar, which is what its writer always meant.
  const worldKey = sidecar.world_key?.[table] ?? 'spatial';

  // var_names back a gene's column index and the gene picker; a few thousand short
  // strings, read once.
  let varNames: Promise<string[]> | null = null;
  const varNamesOnce = (): Promise<string[]> => {
    if (!varNames) {
      varNames = indexPath(root, `tables/${table}/var`).then((path) => readStringColumn(root, path));
      varNames.catch(() => { varNames = null; });
    }
    return varNames;
  };

  // Columns the user created in this browser session (lasso labels). Checked before
  // the store, so a local column can also shadow one of the same name.
  const localColumns = new Map<string, LocalCategorical>();

  // Where each boundary element's polygons go, for the table this session reads.
  // Sidecar v2 onwards: the backend bakes one affine per (element, table) because a
  // shapes element is placed by its OWN transform, not by the table's `coords_transform`
  // (see `transport/geometry.py:element_to_world`).
  //
  // A v1 sidecar carries only `coords_transform`, which places boundaries correctly when
  // it happens to be the boundary element's own transform and puts them somewhere
  // arbitrary when it does not — and nothing in the file says which case it is. The
  // failure is silent and looks like corrupt geometry, so v1 boundaries are withheld
  // instead of guessed at. Everything else in such a checkpoint still opens and renders;
  // the overlay falls back to its points-only path, the same as for a checkpoint written
  // before the shape index existed.
  const shapeAffines: Record<string, number[]> = {};
  for (const [element, byTable] of Object.entries(sidecar.shapes_transform ?? {})) {
    if (byTable[table]) shapeAffines[element] = byTable[table];
  }
  const shapeIndex = sidecar.shapes
    ? Object.fromEntries(Object.entries(sidecar.shapes).filter(([name]) => shapeAffines[name]))
    : {};
  const hasShapes = Object.keys(shapeIndex).length > 0;
  if (!hasShapes && sidecar.shapes && Object.keys(sidecar.shapes).length > 0) {
    console.warn(
      '[shapes] this checkpoint (viewer sidecar v%d) carries no boundary placement for '
      + 'table "%s", so its cell boundaries are not drawn. Open it in the app and save it '
      + 'again to get them back.', sidecar.sidecar_version, table);
  }

  // A plain store has no baked `cell_index` mirror. Its mapping is computed whole, once
  // per element, on the first viewport that draws the element.
  const plainCellIndexes = new Map<string, Promise<Int32Array>>();
  const plainCellIndex = (element: string, footer: FileMetaData): Promise<Int32Array> => {
    let pending = plainCellIndexes.get(element);
    if (!pending) {
      pending = (async () => {
        const { readRowLabels } = await import('./parquetShapes');
        const indexName = ((await readGroupAttrs(root, `tables/${table}/obs`))?._index as string) ?? '_index';
        // `instance_key in obs.columns`, as `geometry.cell_index` asks: the index is not
        // a column.
        const instanceKey = (await readGroupAttrs(root, `tables/${table}`))?.instance_key;
        const hasInstances = typeof instanceKey === 'string' && instanceKey !== indexName
          && childrenOf(contents, `tables/${table}/obs`).includes(instanceKey);
        const [labels, names, instances] = await Promise.all([
          readRowLabels(rawStore, element, footer, shapeIndex[element].file_bytes),
          readStringColumn(root, `tables/${table}/obs/${indexName}`),
          hasInstances ? readObsValues(root, table, instanceKey) : null,
        ]);
        return cellIndexOf(labels, names, instances);
      })();
      plainCellIndexes.set(element, pending);
      pending.catch(() => plainCellIndexes.delete(element));
    }
    return pending;
  };

  // Boundary reader, code-split: a parquet reader plus a zstd decompressor is ~100 KB
  // gzipped, and most sessions (every live one, and any checkpoint without boundaries)
  // never touch it.
  let shapesOnce: Promise<ShapeReader> | null = null;
  const shapeReader = (): Promise<ShapeReader> => {
    if (!shapesOnce) {
      // Reads the parquet as a plain zip entry, so it takes `rawStore` rather than the
      // consolidated-metadata wrapper.
      shapesOnce = import('./parquetShapes').then(({ createShapeReader }) => createShapeReader(
        rawStore, shapeIndex, shapeAffines,
        derived
          ? async (element, start, stop) => (
            await plainCellIndex(element, derived.shape_footers[element])).slice(start, stop)
          : async (element, start, stop) => Int32Array.from(
            await readSpan(root, `viewer/shapes/${element}/${table}/cell_index`, start, stop)),
        derived?.shape_footers,
      ));
    }
    return shapesOnce;
  };

  const source: DataSource = {
    kind: 'checkpoint',
    id,

    setLocalColumn(fieldPath, column) {
      localColumns.set(fieldPath, column);
    },

    async getFieldData(fieldPath: string): Promise<Table> {
      const local = localColumns.get(fieldPath);
      if (local) {
        return withMetadata(makeTable({ code: local.codes }), new Map([
          ['kind', 'categorical'],
          ['categories', JSON.stringify(local.categories)],
        ]));
      }
      const separator = fieldPath.indexOf(':');
      if (separator < 0) throw new Error(`bad field path: ${fieldPath}`);
      const element = fieldPath.slice(0, separator);
      const key = fieldPath.slice(separator + 1);

      if (element === 'obsm') {
        const coords = await readObsm(root, table, key, worldKey, sidecar.coords_transform[table]);
        // Once the cells can be drawn: picking a gene then waits for its values alone. A
        // failure is met again, and reported, by the pick.
        varNamesOnce().catch(() => undefined);
        return coords;
      }
      if (element === 'obs') return readObs(root, table, key);
      if (element === 'X') {
        return readGene(root, table, 'X', await varNamesOnce(), key);
      }
      if (element === 'layers') {
        const slash = key.indexOf('/');
        if (slash < 0) throw new Error(`layer field needs \`layers:<layer>/<gene>\` form: ${key}`);
        return readGene(root, table, `layers/${key.slice(0, slash)}`,
                        await varNamesOnce(), key.slice(slash + 1));
      }
      throw new Error(`unsupported element for a checkpoint: ${element}`);
    },

    async getImageInfo(element: string): Promise<ImageInfo> {
      const baked = sidecar.images[element]?.[table] ?? sidecar.images[element]?.[''];
      if (!baked) throw new Error(`checkpoint has no manifest for image "${element}"`);
      // `client_compositing` gates the Viv path; the checkpoint reader has no other.
      // The URL fields stay unset — `openImageLoader` owns store construction here.
      return { ...baked, client_compositing: true };
    },

    async openImageLoader(element: string): Promise<ImageLoader> {
      const { data } = await loadOmeZarrFromStore(subStore(store, `images/${element}`));
      return data;
    },

    // Boundaries come from `shapes/<name>/shapes.parquet` by HTTP Range, pruned to the
    // viewport against its GeoParquet covering index (`parquetShapes`). Both methods
    // stay undefined without an index, which leaves the overlay on its points-only
    // fallback rather than reading every boundary in the sample to draw a screenful.
    ...(hasShapes ? {
      async getShapesGeoArrow(
        element: string, bbox: [number, number, number, number], limit?: number,
      ): Promise<Table> {
        const { table: geometry, report } = await (await shapeReader()).query(element, bbox, limit);
        // The 0-row table the caller reads as "not shown" covers four different
        // reasons; without this the overlay silently failing to appear is unexplainable
        // from the browser.
        if (report.outcome !== 'ok') {
          console.debug('[shapes] %s: %s (%d/%d row groups, %d candidates, %d hits)',
            report.element, report.outcome, report.rowGroupsKept, report.rowGroupsTotal,
            report.candidateRows, report.hitRows);
        }
        return geometry;
      },

      async getElements(): Promise<ElementInventory> {
        // Only what the boundary overlay reads is populated: it picks the polygonal
        // shape sets out of `shapes` and ignores the rest. The data inspector, which
        // uses the other facets, is a live-session panel.
        // The annotations element must never stand in for cell boundaries. The writer
        // leaves it out of the spatial index, so it is normally absent already; it is
        // drawn from `readShapeAnnotations` instead.
        return {
          tables: [], points: [], labels: [],
          images: Object.keys(sidecar.images).map((name) => ({ name })),
          shapes: Object.entries(shapeIndex)
            .filter(([name]) => name !== SHAPE_ANNOTATIONS_ELEMENT)
            .map(([name, entry]) => ({
              name, count: entry.num_rows, geometry: entry.geometry_types, columns: [],
            })),
        };
      },
    } : {}),

    // No server to composite one, and the minimap already falls back to the cell
    // scatter. Compositing the coarsest level in JS just for an inset isn't worth
    // carrying a second, divergent copy of the channel blend.
    imageThumbnailUrl: () => null,

    async getPlotFigure(plotId: string, format: FigureFormat): Promise<Blob | null> {
      if (!sidecar.figures?.[plotId]?.[format]) return null;
      const bytes = await readBytes(root, `viewer/figures/${plotId}/${format}`);
      // The store may be one somebody else chose (`?checkpoint=<url>`), and an SVG blob
      // is a same-origin document as soon as its URL is opened outside an <img>. Cleaned
      // here so the display and the download are both handed the safe copy.
      const body = format === 'svg' ? sanitizeSvg(new TextDecoder().decode(bytes)) : bytes;
      return new Blob([body], { type: FIGURE_MEDIA_TYPES[format] });
    },

    async getExpressionMatrix(onProgress, range) {
      const genes = await varNamesOnce();
      return inMatrixWorker((worker) => readMatrixThrough(worker, store, table, genes, onProgress, range));
    },

    getDenseMatrixLayout: () => readDenseMatrixLayout(root, table),

    estimateDenseNonzeros: () => inMatrixWorker((worker) => estimateNonzerosThrough(worker, store, table)),

    async searchVarNames(query: string, limit = 50): Promise<string[]> {
      // Same ranking as `GET /var-names`: prefix hits first, then substring hits.
      const names = await varNamesOnce();
      const needle = query.trim().toLowerCase();
      if (!needle) return names.slice(0, limit);
      const starts = names.filter((n) => n.toLowerCase().startsWith(needle));
      if (starts.length >= limit) return starts.slice(0, limit);
      const contains = names.filter(
        (n) => n.toLowerCase().includes(needle) && !n.toLowerCase().startsWith(needle));
      return starts.concat(contains).slice(0, limit);
    },
  };

  const fields = await deriveFields(root, contents, table, sidecar);
  // A store saved by anything but this app has no displays; give it the ones a live
  // session would have started with. Like the backend, they color by the first pandas
  // Categorical — not any string column, which is as likely an id with a level per cell.
  const categoricals: string[] = [];
  for (const { name } of fields.obs) {
    const attrs = await readGroupAttrs(root, `tables/${table}/obs/${name}`).catch(() => null);
    if (attrs?.['encoding-type'] === 'categorical') categoricals.push(name);
  }
  const savedDisplays = savedAppState.displays as unknown[] | undefined;
  const appState = savedDisplays?.length ? savedAppState : {
    schema_version: 3, compute_history: [], plots: [], regions: [],
    ...savedAppState,
    displays: autoDisplays(fields, categoricals),
  };
  async function readShapeAnnotations(): Promise<ShapeAnnotation[]> {
    if (!fields.shapes.includes(SHAPE_ANNOTATIONS_ELEMENT)) return [];
    // A plain zip entry rather than a zarr node, like the boundary parquets — but small
    // enough to read whole.
    const path = `/shapes/${SHAPE_ANNOTATIONS_ELEMENT}/shapes.parquet` as AbsolutePath;
    const bytes = await rawStore.get(path);
    if (!bytes) throw new Error(`checkpoint has no entry ${path}`);
    const { readShapeAnnotations: decode } = await import('./parquetAnnotations');
    return decode(bytes);
  }

  async function readCellLabels(column?: string): Promise<string[]> {
    if (column === undefined) {
      return readStringColumn(root, await indexPath(root, `tables/${table}/obs`));
    }
    return (await readObsValues(root, table, column)).map(String);
  }

  async function countGroups(column: string): Promise<number | null> {
    const path = `tables/${table}/obs/${column}`;
    return childrenOf(contents, path).includes('categories') ? arrayLength(root, `${path}/categories`) : null;
  }

  const worldPerSpatialUnit = table && worldKey === 'spatial' ? uniformScale(sidecar.coords_transform[table]) : null;
  return { source, appState, figures: sidecar.figures ?? {}, fields, readShapeAnnotations, readCellLabels, countGroups, worldPerSpatialUnit, tableKey: table };
}

// The inventory the Color By / obsm pickers read, in the shape `GET /api/sessions/{id}`
// returns. Every read here hits consolidated metadata, so this costs no requests.
async function deriveFields(
  root: Root, contents: Contents, table: string, sidecar: ViewerSidecar,
): Promise<SessionFields> {
  const obsAttrs = (await readGroupAttrs(root, `tables/${table}/obs`)) ?? {};
  const indexName = (obsAttrs._index as string) ?? '_index';
  const columnOrder = (obsAttrs['column-order'] as string[]) ?? [];
  // AnnData stores a pandas Categorical as a group (`codes` + `categories`); a plain
  // column is an array, whose dtype then decides — a STRING array is categorical too
  // (`arrow._is_categorical` counts object dtype as categorical, and reading one as
  // numeric produces an all-NaN column). Opening each plain column costs no request:
  // its metadata is already in the consolidated tree.
  const kindByPath = new Map(contents.map((e) => [e.path.replace(/^\//, ''), e.kind]));
  const obs: ObsField[] = [];
  for (const name of columnOrder.filter((n) => n !== indexName)) {
    const path = `tables/${table}/obs/${name}`;
    if (kindByPath.get(path) === 'group') {
      // A group is a pandas Categorical or one of AnnData's nullable arrays; only the
      // nullable numeric ones plot as numbers.
      const encoding = (await readGroupAttrs(root, path))?.['encoding-type'];
      obs.push({ name, kind: NULLABLE_NUMERIC.has(String(encoding)) ? 'numeric' : 'categorical' });
      continue;
    }
    const arr = await zarr.open.v3(root.resolve(path), { kind: 'array' });
    obs.push({ name, kind: isStringArray(arr) ? 'categorical' : 'numeric' });
  }

  const obsm: ObsmField[] = [];
  for (const name of childrenOf(contents, `tables/${table}/obsm`)) {
    // AnnData may store an obsm entry as a dataframe (a group of columns — sopa writes
    // per-channel `intensities` that way); only an array is an embedding to plot.
    if (kindByPath.get(`tables/${table}/obsm/${name}`) !== 'array') continue;
    const arr = await zarr.open.v3(root.resolve(`tables/${table}/obsm/${name}`), { kind: 'array' });
    // A 1-D obsm array has one component, not zero — `arrow.py` reports 1 for the same
    // element, and 0 made the picker offer an embedding with no axes to choose.
    obsm.push({ name, n_components: arr.shape.length > 1 ? arr.shape[1] : 1 });
  }

  const images = Object.keys(sidecar.images);
  return {
    obs,
    obsm,
    n_obs: await arrayLength(root, `tables/${table}/obs/${indexName}`),
    // A checkpoint saved without X (`store.trim_table`) simply has no `X` node — the
    // backend reports the same absence as `has_x` off the live object.
    has_x: kindByPath.has(`tables/${table}/X`),
    var_names_count: await arrayLength(root, await indexPath(root, `tables/${table}/var`)),
    obsp: childrenOf(contents, `tables/${table}/obsp`),
    layers: childrenOf(contents, `tables/${table}/layers`),
    images,
    image_dims: images.map((name) => {
      const manifest = sidecar.images[name][table] ?? sidecar.images[name][''];
      return { name, width: manifest.width, height: manifest.height };
    }),
    shapes: childrenOf(contents, 'shapes'),
  };
}

// 0 only when the array is genuinely not in the store (a table saved without `var`, an
// index the writer omitted). Anything else propagates, for the same reason readGroupAttrs
// re-throws: a 403 or a dropped connection reported as `n_obs: 0` is a confident wrong
// answer about a healthy checkpoint.
async function arrayLength(root: Root, path: string): Promise<number> {
  try {
    const node = await zarr.open.v3(root.resolve(path));
    // A nullable column (a group of `values` + `mask`) is as long as its values.
    const array = node.kind === 'group' ? await zarr.open.v3(root.resolve(`${path}/values`), { kind: 'array' }) : node;
    return array.shape[0];
  } catch (err) {
    if (zarr.isZarritaError(err, 'NotFoundError')) return 0;
    throw err;
  }
}

// Coefficients within this fraction of the scale are the same: a fitted alignment is not exact.
const SCALE_TOLERANCE = 0.01;

/** The one factor an affine (`[a, b, c, d, e, f]`) scales every length by, or null when it
 * scales some directions more than others. */
export function uniformScale(affine: number[] | undefined): number | null {
  if (!affine) return 1;
  const [a, b, , d, e] = affine;
  const scale = Math.hypot(a, d);
  const same = (x: number, y: number) => Math.abs(x - y) <= SCALE_TOLERANCE * scale;
  // The axes stay as long as each other and at a right angle.
  return scale > 0 && same(Math.hypot(b, e), scale) && same((a * b + d * e) / scale, 0) ? scale : null;
}

// obsm -> d0/d1(/d2) float32, matching `resolve_field`'s obsm branch. The live route
// additionally applies the points->global affine to the world key's coordinates; the
// sidecar bakes both the affine and which key that is, so the same mapping happens here.
async function readObsm(
  root: Root, table: string, key: string, worldKey: string, affine: number[] | undefined,
): Promise<Table> {
  const arr = await zarr.open.v3(root.resolve(`tables/${table}/obsm/${key}`), { kind: 'array' });
  const chunk = await zarr.get(arr);
  // Destructuring a 1-D shape left `d` undefined and the table came back empty; treat such
  // an array as a single d0 column, matching deriveFields' n_components.
  const [n, d = 1] = chunk.shape;
  const flat = chunk.data as ArrayLike<number>;
  const columns: Record<string, Float32Array> = {};
  for (let axis = 0; axis < d; axis++) {
    const column = new Float32Array(n);
    for (let i = 0; i < n; i++) column[i] = Number(flat[i * d + axis]);
    columns[`d${axis}`] = column;
  }
  // A 6-element affine is a map of the xy plane, so it needs both columns; a 1-D
  // world key (the `d = 1` case above) has no d1 to pass and is left as stored rather
  // than dereferencing undefined.
  if (key === worldKey && d >= 2 && affine) applyAffineXy(affine, columns.d0, columns.d1);
  return makeTable(columns);
}

// AnnData's nullable arrays: a group of `values` plus a boolean `mask` (true = missing).
const NULLABLE_NUMERIC = new Set(['nullable-integer', 'nullable-boolean']);
const NULLABLE_STRING = 'nullable-string-array';
// A missing value reads as its own level, as the backend's categorical read shows NaN.
const MISSING_LEVEL = 'NaN';

// AnnData writes a categorical obs column as a group of `codes` + `categories`, a
// nullable column as a group of `values` + `mask`, and a plain column as an array.
async function readObs(root: Root, table: string, key: string): Promise<Table> {
  const path = `tables/${table}/obs/${key}`;
  const node = await zarr.open.v3(root.resolve(path));
  const encoding = node.kind === 'group' ? String(((await node.attrs) as Record<string, unknown>)['encoding-type']) : '';
  if (encoding === NULLABLE_STRING || NULLABLE_NUMERIC.has(encoding)) {
    const [values, mask] = await Promise.all([
      encoding === NULLABLE_STRING ? readStrings(root, `${path}/values`) : readTyped(root, `${path}/values`, Float64Array),
      readTyped(root, `${path}/mask`, Float64Array),
    ]);
    if (encoding === NULLABLE_STRING) {
      return textColumn(values as string[], mask);
    }
    const numbers = Float64Array.from(values as Float64Array, (v, i) => (mask[i] ? NaN : v));
    return withMetadata(makeTable({ value: numbers }), new Map([['kind', 'numeric']]));
  }
  if (node.kind === 'group') {
    const [categories, codes] = await Promise.all([
      readStrings(root, `${path}/categories`), readTyped(root, `${path}/codes`, Int32Array),
    ]);
    return withMetadata(makeTable({ code: codes }), new Map([
      ['kind', 'categorical'],
      ['categories', JSON.stringify(categories)],
    ]));
  }
  if (isStringArray(node)) {
    return textColumn(await readStrings(root, path));
  }
  const values = await readTyped(root, path, Float64Array);
  return withMetadata(makeTable({ value: values }), new Map([['kind', 'numeric']]));
}

// An obs column's values as `obs[key].to_numpy()` gives them: a categorical's levels
// per row, a numeric column's numbers.
async function readObsValues(root: Root, table: string, key: string): Promise<(string | number)[]> {
  const column = await readObs(root, table, key);
  const categories = column.schema.metadata.get('categories');
  if (categories) {
    const levels = JSON.parse(categories) as string[];
    return globalThis.Array.from(column.getChild('code')?.toArray() as Int32Array, (code) => levels[code]);
  }
  return globalThis.Array.from(column.getChild('value')?.toArray() as Float64Array);
}

async function inMatrixWorker<T>(ask: (worker: Port) => Promise<T>): Promise<T> {
  const worker = new Worker(new URL('./matrixWorker.ts', import.meta.url), { type: 'module' });
  const failed = new Promise<never>((_, reject) => {
    worker.onerror = (event) => reject(new Error(event.message || 'The expression matrix reader failed to start.'));
  });
  try {
    return await Promise.race([ask(worker), failed]);
  } finally {
    worker.terminate();
  }
}

// One gene's column as a dense float32 `value` column, matching `_gene_batch`.
// Prefers the sidecar's gene-major CSC mirror — one gene is then a contiguous span
// of `data`/`indices` covering one or two chunks. Without the mirror (a checkpoint
// saved before it existed) falls back to the on-disk layout: a dense `X` is column-
// sliceable, but a CSR one has to be read whole, which is why the mirror exists.
async function readGene(
  root: Root, table: string, matrix: string, varNames: string[], gene: string,
): Promise<Table> {
  const geneIndex = varNames.indexOf(gene);
  if (geneIndex < 0) throw new Error(`gene not found: ${gene}`);

  if (matrix === 'X') {
    const mirrorBase = `viewer/tables/${table}/X_csc`;
    // Absent in a checkpoint saved before the mirror existed, and in one whose `X` is
    // dense — `_write_csc_mirror` writes it only for a sparse `X`.
    const mirrorAttrs = await readGroupAttrs(root, mirrorBase);
    if (mirrorAttrs) {
      return makeTable({ value: await readGeneFromCsc(root, mirrorBase, mirrorAttrs, geneIndex) });
    }
  }
  return makeTable({ value: await readGeneFromMatrix(root, `tables/${table}/${matrix}`, geneIndex) });
}

// One gene's column out of a CSC group: `data`/`indices`/`indptr` plus a `shape` attr
// of [n_obs, n_vars]. The sidecar's `X_csc` mirror and an AnnData `csc_matrix` group
// are the same layout, so both read through here.
async function readGeneFromCsc(
  root: Root, base: string, attrs: Record<string, unknown>, geneIndex: number,
): Promise<Float32Array> {
  const [nCells] = attrs.shape as [number, number];
  // Two adjacent offsets bound the column; an empty column has start === stop.
  const bounds = await readSpan(root, `${base}/indptr`, geneIndex, geneIndex + 2);
  const [start, stop] = [bounds[0], bounds[1]];
  const column = new Float32Array(nCells);
  if (stop > start) {
    const [values, rows] = await Promise.all([
      readSpan(root, `${base}/data`, start, stop),
      readSpan(root, `${base}/indices`, start, stop),
    ]);
    for (let i = 0; i < values.length; i++) column[rows[i]] = values[i];
  }
  return column;
}

async function readGeneFromMatrix(
  root: Root, path: string, geneIndex: number,
): Promise<Float32Array> {
  const node = await zarr.open.v3(root.resolve(path));
  if (node.kind === 'array') {
    const column = await zarr.get(node, [null, geneIndex]);
    return Float32Array.from(column.data as ArrayLike<number>, Number);
  }
  // AnnData tags every sparse group with the layout it wrote. The two encodings put
  // the gene on opposite axes and index by opposite dimensions, so decoding one as the
  // other yields a column of the wrong length filled with unrelated values and no
  // error — refuse anything this reader cannot name instead.
  const attrs = (await node.attrs) as Record<string, unknown>;
  const encoding = attrs['encoding-type'];
  if (encoding === 'csc_matrix') return readGeneFromCsc(root, path, attrs, geneIndex);
  if (encoding !== 'csr_matrix') {
    throw new Error(
      `cannot read a gene from "${path}": expected a dense array or a csr_matrix/`
      + `csc_matrix group, got encoding-type ${JSON.stringify(encoding ?? null)}.`);
  }
  // CSR: scan every row's span for this gene. Reads the whole `data`/`indices` pair —
  // tens of megabytes on a real table.
  const [values, columns, offsets] = await Promise.all([
    readTyped(root, `${path}/data`, Float64Array),
    readTyped(root, `${path}/indices`, Float64Array),
    readTyped(root, `${path}/indptr`, Float64Array),
  ]);
  const nCells = offsets.length - 1;
  const column = new Float32Array(nCells);
  for (let cell = 0; cell < nCells; cell++) {
    for (let k = offsets[cell]; k < offsets[cell + 1]; k++) {
      if (columns[k] === geneIndex) {
        column[cell] = values[k];
        break;
      }
    }
  }
  return column;
}
