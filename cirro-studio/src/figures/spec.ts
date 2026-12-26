// A saved figure is a spec, not a picture: what to draw and how, stored in the table's
// `uns` (`uns["spatial_data_studio"]["figures"][<id>]`, a JSON string) of the version it
// was saved in. Opening the version redraws it from the data it sits on; export draws it
// to SVG, PNG or PDF on demand. A Python reader gets it with
// `json.loads(adata.uns["spatial_data_studio"]["figures"][id])`.
import type { AsyncReadable } from '@zarrita/storage';
import * as zarr from 'zarrita';
import type { DisplaySpec } from '@cirrobio/spatial-viewer';
import type { ValueScale } from '../analysis/scale';
import { describeError } from '../cirro/session';
import type { CellFilter } from '../item/cellFilter';
import { FIGURES, UNS_ROOT } from '../stack/manifest';
import { applyEdit } from '../workbench/workbench';

export const FIGURE_FORMAT = 'spatial-data-studio.figure';

export type ChartSpec =
  // `scale` as in the result's summary (reports/effect.ts).
  | { type: 'volcano'; result: string; labels: number; padj: number; logfc: number; scale?: ValueScale }
  // `marks`: a table shaped like `result` whose values under `below` get a dot.
  | { type: 'heatmap'; result: string; marks?: { result: string; below: number } }
  // Stacked bars of a counts table (rows: the bars, columns: their segments, in
  // `segments`' order and `colors`), with the overall mix first.
  | { type: 'composition'; result: string; segments: string[]; colors: string[]; unit: string };

export interface FigureSpec {
  format: typeof FIGURE_FORMAT;
  version: 1;
  id: string;
  title: string;
  caption: string;
  created_at: string;
  created_by: string;
  // A canvas view (exact display: colors, channels, camera) or a chart over a result.
  // A canvas view kept while cells were filtered has the filter too.
  view: { kind: 'canvas'; display: DisplaySpec; filter?: CellFilter } | { kind: 'chart'; chart: ChartSpec };
  // The physical size it was laid out for, in mm.
  width_mm: number;
}

/** The children of `prefix` in the consolidated index, as names. */
export async function childNames(store: Required<AsyncReadable>, prefix: string): Promise<string[]> {
  const bytes = await store.get('/zarr.json');
  if (!bytes) return [];
  const root = JSON.parse(new TextDecoder().decode(bytes)) as { consolidated_metadata?: { metadata: Record<string, unknown> } };
  const keys = Object.keys(root.consolidated_metadata?.metadata ?? {});
  return keys.filter((k) => k.startsWith(`${prefix}/`) && !k.slice(prefix.length + 1).includes('/')).map((k) => k.slice(prefix.length + 1));
}

/** A string kept in the store (a scalar zarr array). */
export async function readString(store: Required<AsyncReadable>, path: string): Promise<string> {
  const location = zarr.root(store).resolve(path);
  const arr = await zarr.open.v3(location, { kind: 'array' });
  return String(await zarr.get(arr));
}

/** A figure or result the store lists but whose objects couldn't be read, by its id. */
export interface Unreadable { id: string; reason: string }

export interface Kept<T> { kept: T[]; unreadable: Unreadable[] }

/** Each of `ids` read on its own, so one that can't be read (a version copied without
 * some of its chunks answers 403 for them) leaves the rest listed. `read` answers null
 * for an entry that isn't one of this app's. */
export async function readEach<T>(ids: string[], read: (id: string) => Promise<T | null>): Promise<Kept<T>> {
  const settled = await Promise.allSettled(ids.map(read));
  const kept: T[] = [];
  const unreadable: Unreadable[] = [];
  settled.forEach((s, i) => {
    if (s.status === 'rejected') unreadable.push({ id: ids[i], reason: describeError(s.reason) });
    else if (s.value !== null) kept.push(s.value);
  });
  return { kept, unreadable };
}

export async function readFigures(store: Required<AsyncReadable>, table: string): Promise<Kept<FigureSpec>> {
  const prefix = `tables/${table}/uns/${UNS_ROOT}/${FIGURES}`;
  const { kept, unreadable } = await readEach(await childNames(store, prefix), async (id) => {
    const parsed = JSON.parse(await readString(store, `${prefix}/${id}`)) as FigureSpec;
    return parsed.format === FIGURE_FORMAT ? parsed : null;
  });
  return { kept: kept.sort((a, b) => a.created_at.localeCompare(b.created_at)), unreadable };
}

/** A short, path-safe id, unique enough for one dataset's figures and results. */
export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** Stage a figure in the draft, in the table's `uns`, and record it as a change. */
export async function keepFigure(
  wbKey: string, table: string, figure: Omit<FigureSpec, 'format' | 'version' | 'id' | 'created_at'>,
): Promise<FigureSpec> {
  const spec: FigureSpec = { format: FIGURE_FORMAT, version: 1, id: newId('fig'), created_at: new Date().toISOString(), ...figure };
  await applyEdit(wbKey, async (e) => {
    await e.setUns(table, [UNS_ROOT, FIGURES, spec.id], { kind: 'string', value: JSON.stringify(spec) });
    return { op: 'set-figure', table, id: spec.id, title: spec.title };
  });
  return spec;
}

/** Take a figure out of the draft (or, saved in a version, out of the next one). */
export function removeFigure(wbKey: string, table: string, figure: FigureSpec): Promise<void> {
  return applyEdit(wbKey, async (e) => {
    await e.deleteUns(table, [UNS_ROOT, FIGURES, figure.id]);
    return { op: 'delete-figure', table, id: figure.id, title: figure.title };
  });
}

/** What a figure shows and says, without who kept it or when: two figures alike in this
 * are the same figure. Keys are sorted, since a display's key order follows the edits that
 * made it, and a kept spec has been through JSON. */
export function figureContent(f: Pick<FigureSpec, 'title' | 'caption' | 'view' | 'width_mm'>): string {
  return JSON.stringify([f.title, f.caption, f.width_mm, f.view], (_key, value: unknown) => (
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value
  ));
}
