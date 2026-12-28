// Opening an item as a stack: follow a version's `parent` references down to its base
// store, then read the base with every saved version over it, bottom to top.
import type { AsyncReadable } from '@zarrita/storage';
import { datasetRef, requireCirroRef } from './cirroRef';
import { CachedStore, SavedLayer } from './layeredStore';
import { LAYER_MANIFEST, type LayerManifest } from './manifest';

/** Where a stack's datasets are read from. Paths are relative to a dataset's data directory. */
export interface StackSource {
  /** A saved version's manifest (`layer.json`). */
  manifest(datasetId: string, path: string): Promise<LayerManifest>;
  /** A zarrita store over a SpatialData store in a dataset. */
  openStore(datasetId: string, path: string, isFolder: boolean): Promise<Required<AsyncReadable>>;
  /** One file's bytes. */
  readFile(datasetId: string, path: string): Promise<Uint8Array>;
}

export interface StackLevel {
  datasetId: string;
  // Relative to the dataset's data directory: the base store, or a version's layer.json.
  path: string;
  // Null for the base store.
  manifest: LayerManifest | null;
}

export interface StackTop {
  datasetId: string;
  path: string;
  kind: 'store' | 'version';
}

// A stack this deep is a reference loop, or something no person would build by hand.
const MAX_DEPTH = 500;

// A store's path names its container: `.zarr.zip` is a zip, anything else a folder.
export const isZipStore = (path: string) => /\.zip$/i.test(path);

/** The levels of the stack whose top is `top`, base first. */
export async function resolveChain(source: StackSource, top: StackTop): Promise<StackLevel[]> {
  if (top.kind === 'store') return [{ datasetId: top.datasetId, path: top.path, manifest: null }];
  const levels: StackLevel[] = [];
  const seen = new Set<string>();
  let at = { datasetId: top.datasetId, path: top.path };
  for (;;) {
    const ref = datasetRef(at.datasetId, at.path);
    if (seen.has(ref)) throw new Error(`The versions under ${ref} refer back to themselves.`);
    if (seen.size >= MAX_DEPTH) throw new Error(`The stack goes on past ${MAX_DEPTH} versions, to ${ref}.`);
    seen.add(ref);
    const manifest = await source.manifest(at.datasetId, at.path);
    levels.unshift({ ...at, manifest });
    const parent = requireCirroRef(manifest.parent);
    at = { datasetId: parent.datasetId, path: parent.path };
    if (!parent.path.endsWith(LAYER_MANIFEST)) {
      levels.unshift({ ...at, manifest: null });
      return levels;
    }
  }
}

/** Where a version's overlay object is, relative to its dataset's data directory. */
export function overlayPath(level: StackLevel, key: string): string {
  const dir = level.path.includes('/') ? level.path.slice(0, level.path.lastIndexOf('/') + 1) : '';
  return `${dir}${level.manifest!.overlay}/${key}`;
}

/** The store at the bottom of a stack, with what it answers kept in memory. Fails when it
 * can't be read: a zip whose directory didn't arrive never answers, so must not be kept. */
export async function openBase(source: StackSource, base: StackLevel): Promise<Required<AsyncReadable>> {
  const store = new CachedStore(await source.openStore(base.datasetId, base.path, !isZipStore(base.path)));
  await store.get('/zarr.json');
  return store;
}

/** The saved versions of a stack as layers, bottom to top. */
export function savedLayers(source: StackSource, levels: StackLevel[]): SavedLayer[] {
  return levels.slice(1).map((level) => new SavedLayer(
    level.manifest!.files.map((f) => f.key),
    level.manifest!.deleted,
    (key) => source.readFile(level.datasetId, overlayPath(level, key)),
  ));
}

/** The reference a version saved on top of `levels` names as its parent. */
export function topRef(levels: StackLevel[]): string {
  const top = levels[levels.length - 1];
  return datasetRef(top.datasetId, top.path);
}

export const baseRef = (levels: StackLevel[]) => datasetRef(levels[0].datasetId, levels[0].path);
