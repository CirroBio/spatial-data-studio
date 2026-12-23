import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AsyncReadable } from '@zarrita/storage';
import ZipFileStore from '@zarrita/storage/zip';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { openZarrStore, type ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CellGraph } from '../analysis/ops';
import type { NewVersion } from '../data/collection';
import { PublicProject } from '../data/publicProject';
import { FIGURE_FORMAT, keepFigure, readFigures, removeFigure, type FigureSpec } from '../figures/spec';
import { keepResult, readResults, readResultTable } from '../reports/store';
import { datasetRef } from '../stack/cirroRef';
import { StackEditor } from '../stack/editor';
import { LayeredStore, MemoryLayer } from '../stack/layeredStore';
import { FIGURES, LAYER_MANIFEST, RESULTS, UNS_ROOT } from '../stack/manifest';
import { versionFiles } from '../stack/version';
import { keepGraph, keptGraph, readExpression, readGroups, readMatrix } from '../tasks/data';
import { applyEdit, discardDraft, retryOpen, saveDraft, storeOf, useWorkbench, type Workbench } from './workbench';

// The draft is kept in IndexedDB, which the test DOM doesn't have.
const { kept, refused, full } = vi.hoisted(() => ({ kept: new Map<string, unknown>(), refused: new Set<string>(), full: { on: false } }));
vi.mock('../data/idb', () => {
  return {
    kvGet: async (_store: string, key: string) => {
      if (refused.has(key)) throw new Error('This browser would not open its local storage.');
      return kept.get(key);
    },
    kvPut: async (_store: string, key: string, value: unknown) => {
      if (full.on) throw new DOMException('no room', 'QuotaExceededError');
      kept.set(key, value);
    },
    kvDelete: async (_store: string, key: string) => {
      if (full.on) throw new DOMException('no room', 'QuotaExceededError');
      kept.delete(key);
    },
  };
});

const DEMO = resolve(__dirname, '../../../docs-site/viewer-data/visium-human-colon.sdata.zarr.zip');
const OPEN_TIMEOUT_MS = 30_000;

class DemoCollection extends PublicProject {
  override async openStore(): Promise<Required<AsyncReadable>> {
    return ZipFileStore.fromBlob(new Blob([readFileSync(DEMO)]));
  }
}

const SAVED_FIGURE: FigureSpec = {
  format: FIGURE_FORMAT, version: 1, id: 'fig_saved', title: 'Saved figure', caption: '', created_at: '', created_by: '',
  view: { kind: 'chart', chart: { type: 'heatmap', result: 'spatial_data_studio/results/r/table' } }, width_mm: 89,
};

// The demo with a figure beneath the draft, as a saved version would hold one.
class FigureBeneathCollection extends DemoCollection {
  override async openStore() {
    const zip = await super.openStore();
    const layer = new MemoryLayer();
    await new StackEditor(new LayeredStore(zip, [layer]), layer)
      .setUns('table', [UNS_ROOT, FIGURES, SAVED_FIGURE.id], { kind: 'string', value: JSON.stringify(SAVED_FIGURE) });
    return new LayeredStore(zip, [layer]);
  }
}

const UNREADABLE_FIGURE: FigureSpec = { ...SAVED_FIGURE, id: 'fig_unreadable', title: 'Unreadable figure' };
const UNREADABLE_RESULT = 'compare_unreadable';
const CHUNKLESS_BASE = datasetRef('chunkless-base', 'demo.zarr.zip');

// A version on the demo holding a figure and a result, whose collection serves its
// manifest and metadata but answers 403 for every chunk: what the public data's
// publication answered for versions copied without their chunk files.
class ChunklessVersionCollection extends DemoCollection {
  private readonly version = (async () => {
    const draft = new MemoryLayer();
    const editor = new StackEditor(new LayeredStore(ZipFileStore.fromBlob(new Blob([readFileSync(DEMO)])), [draft]), draft);
    const changes = [
      await editor.setUns('table', [UNS_ROOT, FIGURES, UNREADABLE_FIGURE.id], { kind: 'string', value: JSON.stringify(UNREADABLE_FIGURE) }),
      await editor.setUns('table', [UNS_ROOT, RESULTS, UNREADABLE_RESULT, 'meta'], {
        kind: 'string', value: JSON.stringify({ kind: 'compare', title: 'Unreadable result', created_at: '' }),
      }),
    ];
    return versionFiles(draft, { parent: CHUNKLESS_BASE, base: CHUNKLESS_BASE, depth: 1, title: 'Figures', message: '', createdBy: '', changes });
  })();

  override async manifest() {
    return (await this.version).manifest;
  }

  override async readFile(_datasetId: string, path: string): Promise<Uint8Array> {
    const file = (await this.version).files.find((f) => f.name === path);
    if (!file || !path.endsWith('zarr.json')) throw new Error(`Reading ${path} from Cirro failed: HTTP 403.`);
    return file.bytes;
  }
}

// The demo with a save that holds until `release` is called, so a test can act while
// the version is uploading.
function heldSave() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const saved: NewVersion[] = [];
  class HeldSaveCollection extends DemoCollection {
    override async saveVersion(version: NewVersion) {
      saved.push(version);
      await held;
      return { datasetId: 'held-save-version', notice: null };
    }
  }
  return { Collection: HeldSaveCollection, saved, release };
}

// Opened through its hook, as the page opens it; `seen.wb` follows its state.
async function openDemo(datasetId: string, Collection = DemoCollection, kind: 'store' | 'version' = 'store') {
  const seen: { wb: Workbench | null } = { wb: null };
  const top = { datasetId, path: kind === 'store' ? 'demo.zarr.zip' : LAYER_MANIFEST, kind };
  const collection = new Collection({ kind: 'publication', url: 'https://example.invalid/published/demo', id: 'demo', name: 'Demo', description: '' });
  function Probe() {
    seen.wb = useWorkbench(collection, top);
    return null;
  }
  createRoot(document.createElement('div')).render(createElement(Probe));
  await vi.waitFor(() => expect(seen.wb?.status).toBe('ready'), { timeout: OPEN_TIMEOUT_MS });
  return seen;
}

async function setNumeric(editor: StackEditor, column: string, value = 0) {
  const n = (await editor.node('tables/table/obs/_index'))!.shape as number[];
  return editor.setObs('table', column, { kind: 'numeric', values: new Float32Array(n[0]).fill(value) });
}

describe('workbench draft changes', () => {
  it('records deleting a column the store has, even after the draft replaced it', async () => {
    const seen = await openDemo('replace-then-delete');
    const { key, revision } = seen.wb!;
    await applyEdit(key, (e) => setNumeric(e, 'leiden'));
    await applyEdit(key, (e) => e.deleteObs('table', 'leiden'));
    await vi.waitFor(() => expect(seen.wb?.revision).toBe(revision + 2));
    expect(seen.wb!.changes).toEqual([{ op: 'delete-obs', table: 'table', column: 'leiden' }]);
    expect(seen.wb!.dataVersions['obs:leiden']).toBe(2);
  }, OPEN_TIMEOUT_MS);

  it('keeps a result with an empty table, and reads it back', async () => {
    const { key } = (await openDemo('empty-table')).wb!;
    const meta = { kind: 'quality', title: 'Nothing flagged', method: '', about: '', parameters: {}, summary: {} } as const;
    const kept = await keepResult(key, 'table', {
      table: { index: ['counts'], columns: { median: new Float64Array([7]) } }, cells: { index: [], columns: { local: new Float64Array(0) } },
    }, meta, '');
    expect(await readResultTable(storeOf(key), 'table', kept, 'cells')).toEqual({ index: [], columns: { local: [] } });
  }, OPEN_TIMEOUT_MS);

  it('records nothing for a column the draft added and then deleted', async () => {
    const seen = await openDemo('add-then-delete');
    const { key, revision } = seen.wb!;
    await applyEdit(key, (e) => setNumeric(e, 'sds_added'));
    await applyEdit(key, (e) => e.deleteObs('table', 'sds_added'));
    await vi.waitFor(() => expect(seen.wb?.revision).toBe(revision + 2));
    expect(seen.wb!.changes).toEqual([]);
  }, OPEN_TIMEOUT_MS);
});

const keep = (key: string, title: string) => keepFigure(key, 'table', {
  title, caption: '', created_by: '', width_mm: 89,
  view: { kind: 'chart', chart: { type: 'heatmap', result: 'spatial_data_studio/results/r/table' } },
});

describe('reading kept figures and reports', () => {
  it('names the ones a version holds but can\'t be read, and still lists one kept in the draft', async () => {
    const seen = await openDemo('chunkless-version', ChunklessVersionCollection, 'version');
    const { key } = seen.wb!;
    const refused = (path: string) => `Reading overlay/tables/table/uns/${UNS_ROOT}/${path}/c from Cirro failed: HTTP 403.`;
    const figureRefused = [{ id: UNREADABLE_FIGURE.id, reason: refused(`${FIGURES}/${UNREADABLE_FIGURE.id}`) }];
    expect(await readFigures(storeOf(key), 'table')).toEqual({ kept: [], unreadable: figureRefused });
    expect(await readResults(storeOf(key), 'table')).toEqual({
      kept: [], unreadable: [{ id: UNREADABLE_RESULT, reason: refused(`${RESULTS}/${UNREADABLE_RESULT}/meta`) }],
    });

    const figure = await keep(key, 'Kept on top');
    expect(await readFigures(storeOf(key), 'table')).toEqual({ kept: [figure], unreadable: figureRefused });
  }, OPEN_TIMEOUT_MS);
});

describe('removing a kept figure', () => {
  it('takes one kept in the draft back out, and the draft with nothing else goes with it', async () => {
    const seen = await openDemo('keep-then-remove');
    const { key } = seen.wb!;
    const figure = await keep(key, 'Clusters');
    expect(seen.wb!.changes).toEqual([{ op: 'set-figure', table: 'table', id: figure.id, title: 'Clusters' }]);
    await removeFigure(key, 'table', figure);
    expect(seen.wb!.changes).toEqual([]);
    expect(seen.wb!.draftBytes).toBe(0);
    expect(await readFigures(storeOf(key), 'table')).toEqual({ kept: [], unreadable: [] });
  }, OPEN_TIMEOUT_MS);

  it('takes out one of two alike, leaving the other', async () => {
    const seen = await openDemo('keep-twice-remove-one');
    const { key } = seen.wb!;
    const first = await keep(key, 'Clusters');
    const second = await keep(key, 'Clusters');
    await removeFigure(key, 'table', first);
    expect(seen.wb!.changes).toEqual([{ op: 'set-figure', table: 'table', id: second.id, title: 'Clusters' }]);
    expect((await readFigures(storeOf(key), 'table')).kept.map((f) => f.id)).toEqual([second.id]);
  }, OPEN_TIMEOUT_MS);

  it('records removing one a saved version holds', async () => {
    const seen = await openDemo('remove-saved-figure', FigureBeneathCollection);
    const { key } = seen.wb!;
    expect((await readFigures(storeOf(key), 'table')).kept.map((f) => f.id)).toEqual([SAVED_FIGURE.id]);
    await removeFigure(key, 'table', SAVED_FIGURE);
    expect(seen.wb!.changes).toEqual([{ op: 'delete-figure', table: 'table', id: SAVED_FIGURE.id, title: SAVED_FIGURE.title }]);
    expect(await readFigures(storeOf(key), 'table')).toEqual({ kept: [], unreadable: [] });
  }, OPEN_TIMEOUT_MS);
});

describe('edits, discards and saves on one dataset', () => {
  it('puts an edit asked for while a save uploads into the draft the save leaves', async () => {
    const save = heldSave();
    const seen = await openDemo('edit-during-save', save.Collection);
    const { key } = seen.wb!;
    const before = await keep(key, 'Before the save');
    const saving = saveDraft(key, { title: 'Saved', message: '', createdBy: '', name: 'Saved' });
    await vi.waitFor(() => expect(save.saved).toHaveLength(1));
    const keeping = keep(key, 'During the save');
    save.release();
    await saving;
    const during = await keeping;
    expect(save.saved[0].note.parameters.changes).toEqual([{ op: 'set-figure', table: 'table', id: before.id, title: 'Before the save' }]);
    expect(seen.wb!.changes).toEqual([{ op: 'set-figure', table: 'table', id: during.id, title: 'During the save' }]);
    expect((await readFigures(storeOf(key), 'table')).kept.map((f) => f.id)).toEqual([during.id]);
  }, OPEN_TIMEOUT_MS);

  it('takes back an edit still being written when the draft is discarded', async () => {
    const seen = await openDemo('discard-during-edit');
    const { key } = seen.wb!;
    const keeping = keep(key, 'Being written');
    await discardDraft(key);
    await keeping;
    expect(seen.wb!.changes).toEqual([]);
    expect(seen.wb!.draftBytes).toBe(0);
    expect(await readFigures(storeOf(key), 'table')).toEqual({ kept: [], unreadable: [] });
  }, OPEN_TIMEOUT_MS);
});

/** Run `work` with one lock for every tab, as the browser keeps. */
async function withLocks(work: () => Promise<void>) {
  let last: Promise<unknown> = Promise.resolve();
  vi.stubGlobal('navigator', { locks: { request: (_name: string, held: () => Promise<unknown>) => {
    const turn = last.then(held);
    last = turn.catch(() => undefined);
    return turn;
  } } });
  try {
    await work();
  } finally {
    vi.unstubAllGlobals();
  }
}

// The same page in another tab: its own modules, the same browser storage.
async function inAnotherTab(datasetId: string) {
  vi.resetModules();
  const other = await import('./workbench');
  const collection = new DemoCollection({ kind: 'publication', url: 'https://example.invalid/published/demo', id: 'demo', name: 'Demo', description: '' });
  const top = { datasetId, path: 'demo.zarr.zip', kind: 'store' as const };
  const seen: { wb: Workbench | null } = { wb: null };
  function Probe() {
    seen.wb = other.useWorkbench(collection, top);
    return null;
  }
  createRoot(document.createElement('div')).render(createElement(Probe));
  await vi.waitFor(() => expect(seen.wb?.status).toBe('ready'), { timeout: OPEN_TIMEOUT_MS });
  return { seen, ...other };
}

const columnsOf = (seen: { wb: Workbench | null }) => seen.wb!.changes.map((c) => ('column' in c ? c.column : c.op));
const request = { title: 'Saved', message: '', createdBy: '', name: 'Saved' };

describe('one dataset open in two tabs', () => {
  it('keeps the edits of both, whichever tab made them', async () => {
    const seen = await openDemo('two-tabs');
    const { key } = seen.wb!;
    const other = await inAnotherTab('two-tabs');
    await applyEdit(key, (e) => setNumeric(e, 'from_tab_1'));
    await other.applyEdit(key, (e) => setNumeric(e, 'from_tab_2'));
    expect(columnsOf(other.seen)).toEqual(['from_tab_1', 'from_tab_2']);
    await applyEdit(key, (e) => setNumeric(e, 'from_tab_1_again'));
    expect(columnsOf(seen)).toEqual(['from_tab_1', 'from_tab_2', 'from_tab_1_again']);
    expect(await storeOf(key).get('/tables/table/obs/from_tab_2/zarr.json')).toBeDefined();
    expect(kept.get(key)).toMatchObject({ changes: seen.wb!.changes });
  }, OPEN_TIMEOUT_MS);

  it('saves or discards only what this tab shows, and shows the rest first', async () => {
    const save = heldSave();
    save.release();
    const seen = await openDemo('two-tabs-save', save.Collection);
    const { key } = seen.wb!;
    await applyEdit(key, (e) => setNumeric(e, 'from_tab_1'));
    const other = await inAnotherTab('two-tabs-save');
    await other.applyEdit(key, (e) => setNumeric(e, 'from_tab_2'));
    await expect(saveDraft(key, request)).rejects.toThrow('Another tab changed');
    expect(save.saved).toHaveLength(0);
    expect(columnsOf(seen)).toEqual(['from_tab_1', 'from_tab_2']);

    await other.applyEdit(key, (e) => setNumeric(e, 'late'));
    await discardDraft(key);
    expect(columnsOf(seen)).toEqual(['from_tab_1', 'from_tab_2', 'late']);
    await saveDraft(key, request);
    expect(save.saved).toHaveLength(1);
    expect(kept.has(key)).toBe(false);

    // What the save took is not the other tab's to save again.
    await expect(other.saveDraft(key, request)).rejects.toThrow('Another tab changed or saved');
    expect(columnsOf(other.seen)).toEqual([]);
  }, OPEN_TIMEOUT_MS);
});

describe('two tabs in the ways that go wrong', () => {
  it('refuses to write over what the other tab just added, until asked again', async () => {
    const seen = await openDemo('same-name');
    const { key } = seen.wb!;
    const other = await inAnotherTab('same-name');
    await other.applyEdit(key, (e) => setNumeric(e, 'leiden'));
    const theirs = await other.storeOf(key).get('/tables/table/obs/leiden/c/0');
    await expect(applyEdit(key, (e) => setNumeric(e, 'leiden', 7))).rejects.toThrow('Another tab has just changed this too: Values “leiden”');
    expect(columnsOf(seen)).toEqual(['leiden']);
    expect(await storeOf(key).get('/tables/table/obs/leiden/c/0')).toEqual(theirs);
    await applyEdit(key, (e) => setNumeric(e, 'leiden', 7));
    expect(columnsOf(seen)).toEqual(['leiden']);
    expect(await storeOf(key).get('/tables/table/obs/leiden/c/0')).not.toEqual(theirs);
  }, OPEN_TIMEOUT_MS);

  it('loses neither of two edits made at once', () => withLocks(async () => {
    const seen = await openDemo('at-once');
    const { key } = seen.wb!;
    const other = await inAnotherTab('at-once');
    await Promise.all(['a', 'b', 'c'].flatMap((name) => [
      applyEdit(key, (e) => setNumeric(e, `one_${name}`)), other.applyEdit(key, (e) => setNumeric(e, `two_${name}`)),
    ]));
    const stored = kept.get(key) as { changes: { column: string }[] };
    expect(stored.changes.map((c) => c.column).sort()).toEqual(['one_a', 'one_b', 'one_c', 'two_a', 'two_b', 'two_c']);
  }), OPEN_TIMEOUT_MS);

  it('still takes turns once a first edit found no room', () => withLocks(async () => {
    const seen = await openDemo('first-no-room');
    const { key } = seen.wb!;
    const other = await inAnotherTab('first-no-room');
    full.on = true;
    await applyEdit(key, (e) => setNumeric(e, 'a'));
    full.on = false;
    await Promise.all([other.applyEdit(key, (e) => setNumeric(e, 'b')), applyEdit(key, (e) => setNumeric(e, 'c'))]);
    await applyEdit(key, (e) => setNumeric(e, 'd'));
    expect(columnsOf(seen)).toEqual(['a', 'c', 'd']);
    expect(columnsOf(other.seen)).toEqual(['b']);
  }), OPEN_TIMEOUT_MS);

  it('refuses several columns at once when the other tab just added one of them', async () => {
    const seen = await openDemo('import-clash');
    const { key } = seen.wb!;
    const other = await inAnotherTab('import-clash');
    await other.applyEdit(key, (e) => setNumeric(e, 'score'));
    await expect(applyEdit(key, async (e) => [await setNumeric(e, 'first'), await setNumeric(e, 'score', 7)])).rejects.toThrow('“score”');
    expect(columnsOf(seen)).toEqual(['score']);
    expect(await storeOf(key).get('/tables/table/obs/first/zarr.json')).toBeUndefined();
    await applyEdit(key, async (e) => [await setNumeric(e, 'first'), await setNumeric(e, 'score', 7)]);
    expect(columnsOf(seen)).toEqual(['first', 'score']);
  }, OPEN_TIMEOUT_MS);

  it('keeps an edit when the stored draft can no longer be read', async () => {
    const seen = await openDemo('unreadable');
    const { key } = seen.wb!;
    refused.add(key);
    await applyEdit(key, (e) => setNumeric(e, 'added'));
    expect(columnsOf(seen)).toEqual(['added']);
    expect(seen.wb!.draftKept).toBe(false);
  }, OPEN_TIMEOUT_MS);

  it('notices that a draft stored before tabs shared them was discarded in another', async () => {
    const seen = await openDemo('unmarked');
    const { key } = seen.wb!;
    await applyEdit(key, (e) => setNumeric(e, 'old'));
    delete (kept.get(key) as { rev?: string }).rev;
    const one = await inAnotherTab('unmarked');
    const two = await inAnotherTab('unmarked');
    await one.discardDraft(key);
    await two.applyEdit(key, (e) => setNumeric(e, 'new'));
    expect(columnsOf(two.seen)).toEqual(['new']);
  }, OPEN_TIMEOUT_MS);
});

describe('a browser with no room for the draft', () => {
  afterEach(() => { full.on = false; });

  it('keeps the edit in the page through what another tab does, and stores it once there is room', async () => {
    const seen = await openDemo('no-room');
    const { key } = seen.wb!;
    full.on = true;
    await applyEdit(key, (e) => setNumeric(e, 'big'));
    expect(seen.wb).toMatchObject({ draftKept: false });
    expect(await storeOf(key).get('/tables/table/obs/big/zarr.json')).toBeDefined();
    full.on = false;
    await applyEdit(key, (e) => setNumeric(e, 'small'));
    expect(seen.wb!.draftKept).toBe(true);
    expect(kept.get(key)).toMatchObject({ changes: [{ column: 'big' }, { column: 'small' }] });

    full.on = true;
    await applyEdit(key, (e) => setNumeric(e, 'big_2'));
    full.on = false;
    const other = await inAnotherTab('no-room');
    await other.applyEdit(key, (e) => setNumeric(e, 'theirs'));
    await applyEdit(key, (e) => setNumeric(e, 'mine'));
    expect(columnsOf(seen)).toEqual(['big', 'small', 'big_2', 'mine']);
    expect(seen.wb!.draftKept).toBe(false);
    expect(kept.get(key)).toMatchObject({ changes: [{ column: 'big' }, { column: 'small' }, { column: 'theirs' }] });
  }, OPEN_TIMEOUT_MS);

  it('says so when a saved or discarded draft could not be deleted', async () => {
    const save = heldSave();
    save.release();
    const seen = await openDemo('stuck-draft', save.Collection);
    const { key } = seen.wb!;
    await applyEdit(key, (e) => setNumeric(e, 'added'));
    full.on = true;
    expect(await saveDraft(key, request)).toMatchObject({ notice: expect.stringContaining('will offer to save them again') });
    full.on = false;
    await applyEdit(key, (e) => setNumeric(e, 'again'));
    full.on = true;
    await expect(discardDraft(key)).rejects.toThrow('back after a reload');
  }, OPEN_TIMEOUT_MS);
});

describe('saving', () => {
  it('refuses when nothing changed', async () => {
    const save = heldSave();
    const seen = await openDemo('save-nothing', save.Collection);
    await expect(saveDraft(seen.wb!.key, request)).rejects.toThrow('no unsaved changes');
    expect(save.saved).toHaveLength(0);
  }, OPEN_TIMEOUT_MS);

  it('succeeds once the version is stored, though the dataset then fails to reopen', async () => {
    const save = heldSave();
    save.release();
    const seen = await openDemo('save-then-fail', save.Collection);
    const { key } = seen.wb!;
    await applyEdit(key, (e) => setNumeric(e, 'added'));
    const reading = vi.spyOn(LayeredStore.prototype, 'get').mockRejectedValue(new TypeError('Failed to fetch'));
    try {
      await expect(saveDraft(key, request)).resolves.toMatchObject({ datasetId: 'held-save-version' });
    } finally {
      reading.mockRestore();
    }
    expect(kept.has(key)).toBe(false);
  }, OPEN_TIMEOUT_MS);
});

describe('opening a dataset', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('can be tried again after it fails', async () => {
    // A zip is opened before anything of it is read, so it is the first read that fails.
    const zip = readFileSync(DEMO);
    let online = false;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if (!online) throw new TypeError('Failed to fetch');
      const [, first, last] = /bytes=(\d+)-(\d+)/.exec(new Headers(init.headers).get('Range')!)!;
      return new Response(zip.subarray(Number(first), Number(last) + 1), {
        status: 206, headers: { 'Content-Range': `bytes ${first}-${last}/${zip.length}` },
      });
    });
    class OfflineCollection extends DemoCollection {
      override openStore() {
        return openZarrStore('https://example.invalid/demo.zarr.zip');
      }
    }
    const seen: { wb: Workbench | null } = { wb: null };
    const collection = new OfflineCollection({ kind: 'publication', url: 'https://example.invalid/published/demo', id: 'demo', name: 'Demo', description: '' });
    const top = { datasetId: 'offline', path: 'demo.zarr.zip', kind: 'store' as const };
    function Probe() {
      seen.wb = useWorkbench(collection, top);
      return null;
    }
    createRoot(document.createElement('div')).render(createElement(Probe));
    await vi.waitFor(() => expect(seen.wb?.status).toBe('error'), { timeout: OPEN_TIMEOUT_MS });
    online = true;
    retryOpen(seen.wb!.key);
    await vi.waitFor(() => expect(seen.wb?.status).toBe('ready'), { timeout: OPEN_TIMEOUT_MS });
    expect(seen.wb!.error).toBeNull();
  }, OPEN_TIMEOUT_MS);

  it('opens and takes edits where the browser refuses the app its storage', async () => {
    refused.add(datasetRef('no-storage', 'demo.zarr.zip'));
    const seen = await openDemo('no-storage');
    const { key } = seen.wb!;
    expect(seen.wb!.draftKept).toBe(false);
    await applyEdit(key, (e) => setNumeric(e, 'added'));
    expect(columnsOf(seen)).toEqual(['added']);
    expect(kept.has(key)).toBe(false);
  }, OPEN_TIMEOUT_MS);
});

describe('columns that name the cells', () => {
  it('are not written over or deleted', async () => {
    const seen = await openDemo('index-column');
    const { key } = seen.wb!;
    await expect(applyEdit(key, (e) => setNumeric(e, '_index'))).rejects.toThrow('holds the cells\' names');
    await expect(applyEdit(key, (e) => e.deleteObs('table', '_index'))).rejects.toThrow('holds the cells\' names');
    expect(seen.wb!.changes).toEqual([]);
  }, OPEN_TIMEOUT_MS);
});

describe('a column with no values', () => {
  it('reads back as cells in no group', async () => {
    const seen = await openDemo('blank-column');
    const { key } = seen.wb!;
    await applyEdit(key, async (e) => {
      const n = (await e.node('tables/table/obs/_index'))!.shape as number[];
      return e.setObs('table', 'blank', { kind: 'categorical', categories: [], codes: new Int32Array(n[0]).fill(-1) });
    });
    const groups = await readGroups(seen.wb!.handle!, 'blank');
    expect(groups.categories).toEqual([]);
    expect(groups.codes.every((c) => c === -1)).toBe(true);
  }, OPEN_TIMEOUT_MS);
});

describe('reading the expression matrix', () => {
  it('reads it once for a store and every version on it', async () => {
    // The version's store is the demo opened as `chunkless-base`. Each handle's read is
    // replaced below, so neither the chunks it refuses nor the demo's having no X comes
    // into it.
    const store = await openDemo('chunkless-base');
    const version = await openDemo('matrix-version', ChunklessVersionCollection, 'version');
    const matrix: ExpressionMatrix = { nCells: 0, genes: [], indptr: new Float64Array(1), indices: new Int32Array(0), data: new Float32Array(0) };
    const reads: string[] = [];
    for (const seen of [store, version]) {
      const { key, handle } = seen.wb!;
      handle!.source.getDenseMatrixLayout = async () => null;
      handle!.source.getExpressionMatrix = async () => {
        reads.push(key);
        return matrix;
      };
    }
    expect(await readMatrix(store.wb!.key, store.wb!.handle!)).toBe(matrix);
    expect(await readMatrix(version.wb!.key, version.wb!.handle!)).toBe(matrix);
    expect(reads).toEqual([store.wb!.key]);
  }, OPEN_TIMEOUT_MS);

  it('keeps what was made of it until another store\'s is read', async () => {
    const matrix: ExpressionMatrix = { nCells: 1, genes: ['A'], indptr: Float64Array.of(0, 1), indices: Int32Array.of(0), data: Float32Array.of(2) };
    const graph = { graph: {} } as CellGraph;
    const [one, two] = [await openDemo('matrix-one'), await openDemo('matrix-two')].map(({ wb }) => {
      const { key, handle } = wb!;
      const read = vi.fn(async () => ({ ...matrix }));
      handle!.source.getDenseMatrixLayout = async () => null;
      handle!.source.getExpressionMatrix = read;
      return { key, handle: handle!, read };
    });
    const blocks = await readExpression(one.key, one.handle);
    keepGraph(one.key, graph);
    expect(await readExpression(one.key, one.handle)).toBe(blocks);
    expect(keptGraph(one.key)).toBe(graph);
    await readExpression(two.key, two.handle);
    expect(keptGraph(one.key)).toBeUndefined();
    expect(await readExpression(one.key, one.handle)).not.toBe(blocks);
    expect([one.read, two.read].map((r) => r.mock.calls.length)).toEqual([2, 1]);
  }, OPEN_TIMEOUT_MS);
});
