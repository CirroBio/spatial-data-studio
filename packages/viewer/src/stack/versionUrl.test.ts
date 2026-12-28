import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AsyncReadable } from '@zarrita/storage';
import { datasetRef } from './cirroRef';
import { LAYER_FORMAT, LAYER_FORMAT_VERSION } from './manifest';
import { isVersionUrl, openVersionUrl } from './versionUrl';

const DATASETS = 'https://example.org/files/project/datasets';

const manifest = (parent: string, files: string[], deleted: string[] = []) => JSON.stringify({
  format: LAYER_FORMAT, format_version: LAYER_FORMAT_VERSION, parent, base: parent, depth: 1, title: 'v',
  created_at: '', app: { id: 'test', version: '0' }, overlay: 'overlay',
  files: files.map((key) => ({ key, size: 1 })), deleted, changes: [],
});

/** Serves `files` by address, and any other address as missing. */
function serve(files: Record<string, string>) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    (url in files ? new Response(files[url]) : new Response(null, { status: 404 }))));
}

const base = (objects: Record<string, string>): Required<AsyncReadable> => ({
  get: async (key) => (key in objects ? new TextEncoder().encode(objects[key]) : undefined),
  getRange: async () => undefined,
});

async function text(store: Required<AsyncReadable>, key: `/${string}`) {
  const bytes = await store.get(key);
  return bytes && new TextDecoder().decode(bytes);
}

afterEach(() => vi.unstubAllGlobals());

describe('a version opened by address', () => {
  it('is told from a store by its file name', () => {
    expect(isVersionUrl(`${DATASETS}/v1/data/layer.json?x=1`)).toBe(true);
    expect(isVersionUrl(`${DATASETS}/v1/data/run.sdata.zarr.zip`)).toBe(false);
    expect(isVersionUrl(`${DATASETS}/v1/data/layer.json/`)).toBe(false);
  });

  it('reads two versions over a zip, each in the dataset folder its reference names', async () => {
    serve({
      [`${DATASETS}/v2/data/layer.json`]: manifest(datasetRef('v1', 'layer.json'), ['obs/cell type/0']),
      [`${DATASETS}/v2/data/overlay/obs/cell%20type/0`]: 'from v2',
      [`${DATASETS}/v1/data/layer.json`]: manifest(datasetRef('base', 'results/my run.sdata.zarr.zip'), ['a', 'obs/cell type/0'], ['gone/']),
      [`${DATASETS}/v1/data/overlay/a`]: 'from v1',
    });
    const openStore = vi.fn(async () => base({ '/zarr.json': '{}', '/a': 'from the base', '/gone/x': 'hidden', '/kept': 'from the base' }));
    const store = await openVersionUrl(`${DATASETS}/v2/data/layer.json`, openStore);
    expect(openStore).toHaveBeenCalledExactlyOnceWith(`${DATASETS}/base/data/results/my%20run.sdata.zarr.zip`);
    expect(await text(store, '/obs/cell type/0')).toBe('from v2');
    expect(await text(store, '/a')).toBe('from v1');
    expect(await text(store, '/gone/x')).toBeUndefined();
    expect(await text(store, '/kept')).toBe('from the base');
  });

  it('follows datasets kept without a data folder, and a folder base', async () => {
    serve({ 'https://example.org/v1/layer.json': manifest(datasetRef('base', 'run.zarr'), []) });
    const openStore = vi.fn(async () => base({ '/zarr.json': '{}' }));
    await openVersionUrl('https://example.org/v1/layer.json', openStore);
    expect(openStore).toHaveBeenCalledExactlyOnceWith('https://example.org/base/run.zarr/');
  });

  it('names the address of a parent that is not there', async () => {
    serve({ [`${DATASETS}/v2/data/layer.json`]: manifest(datasetRef('v1', 'layer.json'), []) });
    await expect(openVersionUrl(`${DATASETS}/v2/data/layer.json`, async () => base({}))).rejects.toThrow(
      `Reading ${DATASETS}/v1/data/layer.json failed: HTTP 404.`);
  });

  it('refuses a manifest with no dataset folder around it', async () => {
    await expect(openVersionUrl('https://example.org/layer.json', async () => base({}))).rejects.toThrow(/not in a dataset's folder/);
  });
});
