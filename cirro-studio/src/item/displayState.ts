// How an opened dataset is being looked at: the spatial and embedding display specs the
// canvases draw, kept per dataset for the life of the page. Camera moves are kept out
// of React (they arrive every frame), save for what `useFreshDisplay` reads from them;
// every other edit re-renders the page.
import { useCallback, useSyncExternalStore } from 'react';
import {
  boundarySets, EMBEDDING_ENCODING_DEFAULTS, isEmbeddingDisplay, isSpatialDisplay, type CheckpointHandle, type DisplaySpec, type EmbeddingDisplaySpec,
  type EmbeddingEncoding, type SpatialDisplaySpec, type Viewport,
} from '@cirrobio/spatial-viewer';
import { readObs } from '../tasks/data';
import { cellFilterOf, setCellFilter } from './cellFilter';

export interface Displays {
  spatial: SpatialDisplaySpec | null;
  embedding: EmbeddingDisplaySpec | null;
}

interface Entry {
  displays: Displays;
  viewports: Record<string, Viewport | null>;
  listeners: Set<() => void>;
  // Told of every camera move as well.
  cameraListeners: Set<() => void>;
  // The canvases asked to fit to their data, until they next render (`takeFit`).
  fits: Set<keyof Displays>;
}

const entries = new Map<string, Entry>();

// The tissue and the cell map color their cells one way: a color chosen on either is the
// color on the other, and the one Composition counts.
type CellColor = Pick<EmbeddingEncoding, 'color_by' | 'colormap' | 'legend_title' | 'category_colors' | 'color_limits'>;
const cellColor = ({ color_by, colormap, legend_title, category_colors, color_limits }: CellColor): CellColor =>
  ({ color_by, colormap, legend_title, category_colors, color_limits });

function shareColor(d: Displays, from: keyof Displays): Displays {
  if (from === 'spatial') {
    return d.spatial && d.embedding ? { ...d, embedding: { ...d.embedding, encoding: { ...d.embedding.encoding, ...cellColor(d.spatial.encoding) } } } : d;
  }
  return d.spatial && d.embedding ? { ...d, spatial: { ...d.spatial, encoding: { ...d.spatial.encoding, ...cellColor(d.embedding.encoding) } } } : d;
}

/** The cell map of the embedding `obsmKey`, as `current` shows one or else with the look
 * the viewer gives a store that names none. */
function embeddingDisplay(obsmKey: string, current: EmbeddingDisplaySpec | null): EmbeddingDisplaySpec {
  return {
    id: 'auto-embedding', type: 'embedding_canvas', ...current, viewport: null,
    encoding: {
      color_by: null, ...EMBEDDING_ENCODING_DEFAULTS, ...current?.encoding,
      obsm_key: obsmKey, x_component: 0, y_component: 1, z_component: 2, is_3d: false,
    },
  };
}

function fromHandle(handle: CheckpointHandle): Displays {
  const displays = (handle.appState.displays ?? []) as DisplaySpec[];
  const spatial = displays.find(isSpatialDisplay) ?? null;
  // A UMAP added to a store saved without a cell map is one all the same.
  const added = handle.fields.obsm.find((f) => f.name.startsWith('X_umap'));
  const embedding = displays.find(isEmbeddingDisplay) ?? (added ? embeddingDisplay(added.name, null) : null);
  return shareColor({
    spatial: spatial && {
      ...spatial, viewport: null,
      encoding: { ...spatial.encoding, background: spatial.encoding.background ?? 'light' },
    },
    embedding: embedding && { ...embedding, viewport: null },
  }, 'spatial');
}

// A color with one group shows nothing. Stores saved by tools that color by the first
// grouping they find often name one like that (`region`, which every cell shares), so
// the store opens colored by its first grouping with a useful number of groups instead.
// A store with no such grouping opens with its cells as outlines where it has a boundary
// set: dots all one color would only cover the image under them.
const GROUPS = { min: 2, max: 50 };

async function chooseCellLook(key: string, handle: CheckpointHandle) {
  const current = entries.get(key)?.displays.spatial?.encoding.color_by;
  if (current === undefined) return;
  // A gene, a layer or a numeric column was chosen on purpose.
  if (current && !current.startsWith('obs:')) return;
  const readGroupCount = async (column: string) => {
    const values = await readObs(handle, column);
    return values.kind === 'categorical' ? values.categories.length : null;
  };
  const column = current?.slice('obs:'.length);
  const currentGroups = column ? await handle.countGroups(column) ?? await readGroupCount(column) : 0;
  if (currentGroups === null || currentGroups >= GROUPS.min) return;
  // Unless the color was changed while the columns were read.
  const unchanged = () => entries.get(key)?.displays.spatial?.encoding.color_by === current;
  const chosen = (name: string, n: number | null) => {
    if (n === null || n < GROUPS.min || n > GROUPS.max) return false;
    if (unchanged()) updateEncoding(key, 'spatial', { color_by: `obs:${name}` });
    return true;
  };
  // Columns of plain text have to be read to be counted, so they come last.
  const uncounted: string[] = [];
  for (const { name } of handle.fields.obs.filter((f) => f.kind === 'categorical')) {
    const n = await handle.countGroups(name);
    if (chosen(name, n)) return;
    if (n === null) uncounted.push(name);
  }
  for (const name of uncounted) {
    if (chosen(name, await readGroupCount(name))) return;
  }
  const elements = await handle.source.getElements?.();
  if (elements && boundarySets(elements).length > 0 && unchanged()) {
    updateEncoding(key, 'spatial', { render_mode: 'points+shapes', boundary_style: 'outline' });
  }
}

/** Behind the tissue, unless the store's display names a backdrop: light behind a
 * brightfield (RGB) image or none, dark behind fluorescence, whose channels add light to
 * black and wash out on white. */
function chooseBackdrop(key: string, handle: CheckpointHandle) {
  const display = ((handle.appState.displays ?? []) as DisplaySpec[]).find(isSpatialDisplay);
  const image = display?.encoding.image_layer;
  if (!image || display.encoding.background) return;
  handle.source.getImageInfo(image).then(
    (info) => { if (!info.is_rgb) updateEncoding(key, 'spatial', { background: 'dark' }); },
    // An image that can't be read keeps the light backdrop; the canvas reports it.
    () => undefined,
  );
}

function entryFor(key: string, handle: CheckpointHandle | null): Entry | null {
  let e = entries.get(key);
  if (!e && handle) {
    e = { displays: fromHandle(handle), viewports: {}, listeners: new Set(), cameraListeners: new Set(), fits: new Set() };
    entries.set(key, e);
    chooseBackdrop(key, handle);
    // A column that can't be read keeps the store's color; the canvas reports it.
    chooseCellLook(key, handle).catch(() => undefined);
  }
  return e ?? null;
}

const NONE: Displays = { spatial: null, embedding: null };

export function useDisplays(key: string, handle: CheckpointHandle | null): Displays {
  const e = entryFor(key, handle);
  const subscribe = useCallback((l: () => void) => {
    if (!e) return () => undefined;
    e.listeners.add(l);
    return () => e.listeners.delete(l);
  }, [e]);
  return useSyncExternalStore(subscribe, () => e?.displays ?? NONE);
}

/** A display edit from the canvas or the page. Camera-only edits are remembered without
 * a re-render, so the next encoding edit keeps the camera where the user left it. */
export function setDisplay(key: string, next: DisplaySpec) {
  const e = entries.get(key);
  if (!e) return;
  const slot = isSpatialDisplay(next) ? 'spatial' : 'embedding';
  const current = e.displays[slot];
  e.viewports[slot] = next.viewport;
  e.cameraListeners.forEach((l) => l());
  if (current && JSON.stringify(current.encoding) === JSON.stringify(next.encoding)) return;
  e.displays = shareColor({ ...e.displays, [slot]: { ...next } }, slot);
  e.listeners.forEach((l) => l());
}

/** The freshest spec, camera included. */
export function currentDisplay<T extends DisplaySpec>(key: string, display: T): T {
  const e = entries.get(key);
  if (!e) return display;
  const slot = isSpatialDisplay(display) ? 'spatial' : 'embedding';
  const latest = (e.displays[slot] ?? display) as T;
  return { ...latest, viewport: e.viewports[slot] ?? latest.viewport };
}

/** What `read` makes of the freshest spec in `slot`, camera included, read again as the
 * camera moves. The page re-renders only when that changes, so `read` returns a value
 * that compares equal while it means the same: a string, or an object it already had. */
export function useFreshDisplay<T>(key: string, slot: keyof Displays, read: (display: DisplaySpec | null) => T): T {
  const e = entries.get(key) ?? null;
  const subscribe = useCallback((l: () => void) => {
    if (!e) return () => undefined;
    e.listeners.add(l);
    e.cameraListeners.add(l);
    return () => {
      e.listeners.delete(l);
      e.cameraListeners.delete(l);
    };
  }, [e]);
  return useSyncExternalStore(subscribe, () => {
    const display = e?.displays[slot];
    return read(display ? currentDisplay(key, display) : null);
  });
}

/** Patch the spatial (or embedding) encoding, e.g. to color by another field. */
export function updateEncoding(key: string, slot: keyof Displays, patch: Record<string, unknown>) {
  const e = entries.get(key);
  const current = e?.displays[slot];
  if (!e || !current) return;
  e.displays = shareColor({ ...e.displays, [slot]: { ...current, encoding: { ...current.encoding, ...patch } } }, slot);
  e.listeners.forEach((l) => l());
}

/** Make the cell map show the embedding `obsmKey`, fit to it; a store without a cell map
 * gains one. */
export function showEmbedding(key: string, obsmKey: string) {
  const e = entries.get(key);
  if (e) showCellMap(e, embeddingDisplay(obsmKey, e.displays.embedding));
}

function showCellMap(e: Entry, embedding: EmbeddingDisplaySpec | null) {
  e.displays = shareColor({ ...e.displays, embedding }, 'spatial');
  e.viewports.embedding = null;
  if (embedding) e.fits.add('embedding');
  e.listeners.forEach((l) => l());
}

/** Once a store has lost the embedding its cell map shows (a draft discarded), the map goes
 * back to the one the store opens on, or away. */
export function settleEmbedding(key: string, handle: CheckpointHandle) {
  const e = entries.get(key);
  const shown = e?.displays.embedding?.encoding.obsm_key;
  if (!e || !shown || handle.fields.obsm.some((f) => f.name === shown)) return;
  const own = fromHandle(handle).embedding;
  const held = own && handle.fields.obsm.some((f) => f.name === own.encoding.obsm_key) ? own : null;
  showCellMap(e, held);
}

/** Show a display exactly as given, camera included: a figure as saved, or the display
 * with no camera to fit the canvas to its data. */
export function showDisplay(key: string, display: DisplaySpec) {
  const e = entries.get(key);
  if (!e) return;
  const slot = isSpatialDisplay(display) ? 'spatial' : 'embedding';
  // A copy: the canvas moves to each viewport object once, and it may already have moved
  // to this one before the user panned away. A null one (fit to the data) has no copy
  // the canvas could tell from the null it may already have, since camera moves don't
  // reach the display's own viewport: the canvas is asked to fit instead.
  const viewport = display.viewport && { ...display.viewport };
  e.viewports[slot] = viewport;
  if (!viewport) e.fits.add(slot);
  e.displays = shareColor({ ...e.displays, [slot]: { ...display, viewport } }, slot);
  e.listeners.forEach((l) => l());
}

/** Whether the canvas in `slot` was asked to fit to its data; true once per asking. */
export function takeFit(key: string, slot: keyof Displays): boolean {
  return entries.get(key)?.fits.delete(slot) ?? false;
}

/** A version about to be saved opens looking as its parent does now: takes the look, and
 * returns what gives it to the version. The save resets the parent, whose cell map may
 * have been in the draft. */
export function carryDisplays(fromKey: string): (toKey: string) => void {
  const e = entries.get(fromKey);
  const look = e && { displays: e.displays, viewports: { ...e.viewports } };
  const filter = cellFilterOf(fromKey);
  return (toKey) => {
    if (look) entries.set(toKey, { ...look, listeners: new Set(), cameraListeners: new Set(), fits: new Set() });
    setCellFilter(toKey, filter);
  };
}

// World units per screen pixel of each dataset's spatial canvas, as the canvas reports it:
// what the scale bars, on the canvas and in a figure, are measured from.
const worldPerPixel = new Map<string, number>();
const scaleListeners = new Set<() => void>();
export function setWorldPerPixel(key: string, value: number) {
  worldPerPixel.set(key, value);
  scaleListeners.forEach((l) => l());
}
export const worldPerPixelOf = (key: string) => worldPerPixel.get(key) ?? null;
const subscribeScale = (l: () => void) => {
  scaleListeners.add(l);
  return () => scaleListeners.delete(l);
};
export const useWorldPerPixel = (key: string) => useSyncExternalStore(subscribeScale, () => worldPerPixelOf(key));

// The element each dataset's tissue, or cell map, is drawn in while a lens shows it: what
// a figure's download captures.
const viewCanvases = new Map<string, HTMLElement>();
export function setViewCanvas(key: string, slot: keyof Displays, el: HTMLElement | null) {
  if (el) viewCanvases.set(`${slot}:${key}`, el);
  else viewCanvases.delete(`${slot}:${key}`);
}
export const viewCanvasOf = (key: string, slot: keyof Displays) => viewCanvases.get(`${slot}:${key}`) ?? null;
