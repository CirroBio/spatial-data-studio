// An opened spatial dataset: its stack (base store, saved versions, unsaved draft), the
// viewer's handle on the composed store, and the changes staged in the draft. Edits go
// into the draft as the objects a saved version will hold, and the handle is reopened
// over them, so what the page shows is exactly what saving would write.
import { useCallback, useSyncExternalStore } from 'react';
import type { AsyncReadable } from '@zarrita/storage';
import { openCheckpointStore, type CheckpointHandle } from '@cirrobio/spatial-viewer';
import { appKey } from '../app/appInfo';
import { describeError } from '../cirro/session';
import { describeChange } from '../item/changes';
import type { Collection } from '../data/collection';
import { kvDelete, kvDeleteWhere, kvGet, kvPut, kvValues } from '../data/idb';
import { datasetRef } from '../stack/cirroRef';
import { SerialQueue, StackEditor } from '../stack/editor';
import { LayeredStore, MemoryLayer } from '../stack/layeredStore';
import { FIGURES, LAYER_MANIFEST, UNS_ROOT, type Change } from '../stack/manifest';
import { baseRef, openBase, resolveChain, savedLayers, topRef, type StackLevel, type StackTop } from '../stack/openStack';
import type { SavedLayer } from '../stack/layeredStore';
import { versionFiles } from '../stack/version';
import { decodeJson } from '../stack/zarrWrite';

export interface Workbench {
  key: string;
  status: 'opening' | 'ready' | 'error';
  error: string | null;
  levels: StackLevel[];
  handle: CheckpointHandle | null;
  // Staged in the draft, oldest first; a later change to the same target replaces an
  // earlier one.
  changes: Change[];
  draftBytes: number;
  // Whether this browser holds the draft for after a reload; it may refuse the app its
  // storage, or have no room.
  draftKept: boolean;
  // Cache-bust keys for fields an edit replaced (the canvas's `dataVersions`).
  dataVersions: Record<string, number>;
  // Bumped by every reopen, for views that read the store themselves.
  revision: number;
}

interface OpenedStack {
  levels: StackLevel[];
  base: Required<AsyncReadable>;
  saved: SavedLayer[];
  // The nodes the stack beneath the draft holds, by its consolidated index.
  beneath: Set<string>;
}

interface Internal {
  state: Workbench;
  top: StackTop;
  listeners: Set<() => void>;
  collection: Collection;
  opened: OpenedStack | null;
  draft: MemoryLayer;
  // The `rev` of the stored draft this one was last read from or written to, or null when
  // none was stored.
  rev: string | null;
  // Whether this browser has let the app read its storage, so that tabs share the draft.
  shared: boolean;
  // Fields replaced since the store was last opened over the draft.
  stale: string[];
  store: LayeredStore | null;
  editor: StackEditor | null;
  // Edits, discards and saves each read or replace the whole draft and reopen over it, so
  // they run one at a time: an edit asked for during a save goes into the draft it leaves.
  queue: SerialQueue;
}

const benches = new Map<string, Internal>();
// Base stores are shared by every stack on them, so a zip's directory is read once.
const bases = new Map<string, Promise<Required<AsyncReadable>>>();

function emit(b: Internal, patch: Partial<Workbench>) {
  b.state = { ...b.state, ...patch };
  b.listeners.forEach((l) => l());
}

// The store node a change writes or deletes; two changes to one node are one target.
const changeNode = (c: Change) => `tables/${c.table}/${'column' in c ? `obs/${c.column}` : 'key' in c ? `obsm/${c.key}`
  : 'path' in c ? `uns/${c.path.join('/')}` : `uns/${UNS_ROOT}/${FIGURES}/${c.id}`}`;

// The viewer's fields whose cached data a change makes stale.
const staleFields = (c: Change) => ('column' in c ? [`obs:${c.column}`] : 'key' in c ? [`obsm:${c.key}`] : []);

// The draft outlives the page: it is kept in this browser until it is saved or
// discarded, so a reload or a closed tab loses nothing. A Cirro project's drafts are
// also discarded at log-out, so the next person to sign in here can't open them.
interface StoredDraft {
  source: Collection['kind'];
  // New with every write, so a tab can tell that another one wrote since. A draft stored
  // before tabs shared them has none.
  rev?: string;
  objects: [string, Uint8Array][];
  deleted: string[];
  changes: Change[];
}

const isCirroDraft = (d: StoredDraft) => d.source === 'cirro';
export const countCirroDrafts = () => kvValues<StoredDraft>('drafts').then((all) => all.filter(isCirroDraft).length);
export const forgetCirroDrafts = () => kvDeleteWhere('drafts', isCirroDraft);

const revOf = (stored: StoredDraft | undefined) => (stored ? stored.rev ?? 'unmarked' : null);

/** Store the draft as it stands. When the browser won't take it, or another tab has written
 * its own since, this one stays in the page alone and `draftKept` says so; each later edit
 * tries again. */
async function persist(b: Internal): Promise<void> {
  const { key } = b.state;
  try {
    if (!b.state.draftKept && revOf(await kvGet<StoredDraft>('drafts', key)) !== b.rev) {
      // With nothing left here to lose, the next edit can take up the other tab's.
      if (b.draft.isEmpty) emit(b, { draftKept: true });
      return;
    }
    if (b.draft.isEmpty) {
      await kvDelete('drafts', key);
      b.rev = null;
    } else {
      const rev = `${Date.now()}-${Math.random()}`;
      const stored: StoredDraft = {
        source: b.collection.kind, rev, objects: [...b.draft.objects], deleted: [...b.draft.deleted], changes: b.state.changes,
      };
      await kvPut('drafts', key, stored);
      b.rev = rev;
    }
    emit(b, { draftKept: true });
  } catch {
    emit(b, { draftKept: false });
  }
}

function adopt(b: Internal, stored: StoredDraft | undefined) {
  b.draft = new MemoryLayer();
  if (stored) {
    b.draft.put(stored.objects);
    for (const d of stored.deleted) b.draft.deleted.add(d);
  }
  b.rev = revOf(stored);
  b.shared = true;
  emit(b, { changes: stored?.changes ?? [], draftKept: true });
}

/** Take up the draft as another tab left it, when one has written it since this tab last
 * did: the changes that are new here, or null when none has. What is stored includes this
 * tab's own edits, unless they could not be stored; then this tab keeps to its own. */
async function catchUp(b: Internal): Promise<Change[] | null> {
  if (!b.state.draftKept) return null;
  let stored: StoredDraft | undefined;
  try {
    stored = await kvGet<StoredDraft>('drafts', b.state.key);
  } catch {
    emit(b, { draftKept: false });
    return null;
  }
  if (revOf(stored) === b.rev) return null;
  const before = b.state.changes;
  adopt(b, stored);
  await reopen(b, [...before, ...b.state.changes].flatMap(staleFields));
  const known = new Set(before.map((c) => JSON.stringify(c)));
  return b.state.changes.filter((c) => !known.has(JSON.stringify(c)));
}

/** Run `work` on the dataset's draft after everything already asked for on it, in this tab
 * and in any other: tabs share one stored draft. A browser that refuses the app its storage
 * may refuse the lock too. */
function inTurn<T>(b: Internal, work: () => Promise<T>): Promise<T> {
  return b.queue.run(() => (navigator.locks && b.shared
    ? navigator.locks.request(`${appKey('draft')}:${b.state.key}`, work) as Promise<T>
    : work()));
}

async function reopen(b: Internal, changedFields: string[] = []) {
  b.stale.push(...changedFields);
  b.store = new LayeredStore(b.opened!.base, [...b.opened!.saved, b.draft]);
  b.editor = new StackEditor(b.store, b.draft);
  // A stable id keeps the viewer's field cache across reopens; replaced fields are
  // re-read through `dataVersions`.
  const handle = await openCheckpointStore(b.store, b.state.key);
  const dataVersions = { ...b.state.dataVersions };
  for (const f of b.stale) dataVersions[f] = (dataVersions[f] ?? 0) + 1;
  b.stale = [];
  emit(b, { status: 'ready', handle, dataVersions, revision: b.state.revision + 1, draftBytes: b.draft.bytes });
}

async function open(b: Internal) {
  try {
    const levels = await resolveChain(b.collection, b.top);
    const bottom = baseRef(levels);
    let base = bases.get(bottom);
    if (!base) {
      base = openBase(b.collection, levels[0]);
      bases.set(bottom, base);
      base.catch(() => bases.delete(bottom));
    }
    const baseStore = await base;
    const saved = savedLayers(b.collection, levels);
    // A store without a consolidated index can't be edited, so nothing beneath it matters.
    const root = await new LayeredStore(baseStore, saved).get('/zarr.json');
    const index = root && decodeJson<{ consolidated_metadata?: { metadata: Record<string, unknown> } }>(root).consolidated_metadata?.metadata;
    b.opened = { levels, base: baseStore, saved, beneath: new Set(Object.keys(index ?? {})) };
    emit(b, { levels });
    try {
      adopt(b, await kvGet<StoredDraft>('drafts', b.state.key));
    } catch {
      emit(b, { draftKept: false });
    }
    await reopen(b);
  } catch (e) {
    emit(b, { status: 'error', error: describeError(e) });
  }
}

export const workbenchKey = (top: StackTop) => datasetRef(top.datasetId, top.path);

function benchFor(collection: Collection, top: StackTop): Internal {
  const key = workbenchKey(top);
  let b = benches.get(key);
  if (!b) {
    b = {
      state: { key, status: 'opening', error: null, levels: [], handle: null, changes: [], draftBytes: 0, draftKept: true, dataVersions: {}, revision: 0 },
      top, listeners: new Set(), collection, opened: null, draft: new MemoryLayer(), rev: null, shared: false, stale: [], store: null, editor: null, queue: new SerialQueue(),
    };
    benches.set(key, b);
    void open(b);
  } else {
    // A publication keeps its origin's dataset IDs, so the same store can be open from two
    // projects; a save goes to the one the user is in now, as its dialog says.
    b.collection = collection;
  }
  return b;
}

/** Open again a dataset that failed to open. */
export function retryOpen(key: string): void {
  const b = benches.get(key);
  if (b?.state.status !== 'error') return;
  emit(b, { status: 'opening', error: null });
  void open(b);
}

export function useWorkbench(collection: Collection, top: StackTop): Workbench {
  const b = benchFor(collection, top);
  const subscribe = useCallback((l: () => void) => {
    b.listeners.add(l);
    return () => b.listeners.delete(l);
  }, [b]);
  return useSyncExternalStore(subscribe, () => b.state);
}

function bench(key: string): Internal {
  const b = benches.get(key);
  if (!b?.editor) throw new Error('This dataset is not open yet.');
  return b;
}

/** The composed store (saved versions and the draft), for readers outside the viewer. */
export function storeOf(key: string): Required<AsyncReadable> {
  return bench(key).store!;
}

/** The reference to the store at the bottom of an opened stack: the same for every
 * version on it. */
export function baseOf(key: string): string {
  return baseRef(bench(key).opened!.levels);
}

/** Run an edit into the draft, record the change or changes it returns, and reopen over it;
 * one that fails leaves the draft as it was. It runs after every edit, discard and save
 * already asked for on this dataset, here or in another tab, and on top of what they left,
 * so `edit` must not ask for one itself: it would wait on its own turn. */
export async function applyEdit(key: string, edit: (editor: StackEditor) => Promise<Change | Change[]>): Promise<void> {
  const b = bench(key);
  return inTurn(b, async () => {
    const theirs = new Set((await catchUp(b))?.map(changeNode));
    const before = { objects: [...b.draft.objects], deleted: [...b.draft.deleted] };
    let made: Change[];
    try {
      made = [await edit(b.editor!)].flat();
      // Both tabs offer the same free name for a new column, so this one would replace what
      // the user has not seen.
      const clash = made.find((c) => theirs.has(changeNode(c)));
      if (clash) throw new Error(`Another tab has just changed this too: ${describeChange(clash, false)}. It is shown here now. Choose another name, or do this again to replace it.`);
    } catch (e) {
      b.draft = new MemoryLayer();
      b.draft.put(before.objects);
      for (const d of before.deleted) b.draft.deleted.add(d);
      await reopen(b);
      throw e;
    }
    let changes = b.state.changes;
    for (const change of made) {
      const node = changeNode(change);
      changes = changes.filter((c) => changeNode(c) !== node);
      // Deleting what this draft itself added leaves nothing to record. A node the stack
      // beneath holds is deleted from it, so that is recorded even when the draft had
      // replaced the node first.
      const addedHere = change.op.startsWith('delete-') && !b.opened!.beneath.has(node);
      if (!addedHere) changes = [...changes, change];
    }
    // With every change taken back, the draft holds only what those edits left behind (the
    // empty groups they made), which nobody asked to save.
    if (!changes.length) b.draft = new MemoryLayer();
    emit(b, { changes });
    // Kept before the reopen, so a store that then fails to open loses no work.
    await persist(b);
    await reopen(b, made.flatMap(staleFields));
  });
}

// For work already on the dataset's queue; queued again from there it would wait on itself.
async function emptyDraft(b: Internal): Promise<void> {
  const stale = b.state.changes.flatMap(staleFields);
  b.draft = new MemoryLayer();
  emit(b, { changes: [] });
  await persist(b);
  await reopen(b, stale);
}

/** Whether the browser still holds a draft this tab has emptied. */
const leftBehind = (b: Internal) => !b.state.draftKept && b.rev !== null;

export async function discardDraft(key: string): Promise<void> {
  const b = bench(key);
  // Changes another tab added were not on screen to be discarded; they are now.
  return inTurn(b, async () => {
    if (await catchUp(b)) return;
    await emptyDraft(b);
    if (leftBehind(b)) throw new Error('The changes are discarded here, but this browser could not delete its copy of them: they will be back after a reload.');
  });
}

export interface SaveRequest {
  title: string;
  message: string;
  createdBy: string;
  // Dataset name for the new version.
  name: string;
}

/** Save the draft as a version on top of the stack; resolves to the new version's
 * dataset ID, its workbench key and any problem with its provenance note. The draft is
 * then empty: the version holds it. */
export async function saveDraft(key: string, req: SaveRequest, onProgress?: (fraction: number) => void) {
  const b = bench(key);
  return inTurn(b, async () => {
    if (await catchUp(b)) throw new Error('Another tab changed or saved this dataset\'s unsaved changes. They are up to date here now: check them, then save.');
    if (!b.state.changes.length) throw new Error('There are no unsaved changes to save.');
    const levels = b.opened!.levels;
    const { manifest, files } = versionFiles(b.draft, {
      parent: topRef(levels),
      base: baseRef(levels),
      depth: levels.length,
      title: req.title,
      message: req.message,
      createdBy: req.createdBy,
      changes: b.state.changes,
    });
    const top = levels[levels.length - 1];
    const result = await b.collection.saveVersion({
      name: req.name,
      description: req.message || req.title,
      files,
      sourceIds: [top.datasetId],
      note: {
        what: `Version "${req.title}" of a SpatialData store, saved by Spatial Data Studio: only what changed, on top of ${manifest.parent}.`,
        parameters: { parent: manifest.parent, base: manifest.base, depth: manifest.depth, changes: manifest.changes, objects: manifest.files.length },
      },
    }, onProgress);
    // The version holds the draft now; keeping it here too would offer to save it twice.
    // It is saved whatever happens here, so a failure to reopen is not the save's: the
    // dataset is opened afresh the next time it is shown.
    await emptyDraft(b).catch(() => benches.delete(key));
    const notice = leftBehind(b)
      ? 'The version is saved, but this browser could not delete its copy of the changes: after a reload it will offer to save them again. Discard them then.'
      : result.notice;
    return { ...result, notice, key: workbenchKey({ datasetId: result.datasetId, path: LAYER_MANIFEST, kind: 'version' }) };
  });
}
