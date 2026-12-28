// A saved version opened by the address of its `layer.json`, with no collection to ask where
// the datasets under it are. They are looked for beside it: in folders named by dataset ID,
// laid out as its own is (`<datasets>/<id>/data/<path>`, or `<datasets>/<id>/<path>`). A
// Cirro publication and a download both keep them so.
import type { AsyncReadable } from '@zarrita/storage';
import { ApiError } from '../lib/apiError';
import { networkRetry } from '../lib/retryNetworkError';
import { LayeredStore } from './layeredStore';
import { LAYER_MANIFEST, parseManifest } from './manifest';
import { openBase, resolveChain, savedLayers, type StackSource } from './openStack';

// The first group is as short as it can be, so that `data/` is read as the dataset's own
// folder and not as a dataset.
const VERSION_PATH = /^(.*?\/)([^/]+)\/(data\/)?layer\.json$/;

/** Whether a URL names a saved version rather than a store. */
export function isVersionUrl(url: string): boolean {
  return new URL(url, globalThis.location?.href).pathname.endsWith(`/${LAYER_MANIFEST}`);
}

/** The store a saved version and everything under it read as. */
export async function openVersionUrl(
  url: string, openStore: (url: string) => Promise<Required<AsyncReadable>>,
): Promise<Required<AsyncReadable>> {
  const address = new URL(url, globalThis.location?.href);
  const match = VERSION_PATH.exec(address.pathname);
  if (!match) throw new Error(`${url} is not in a dataset's folder, so the data under this version can't be found.`);
  const [, datasets, id, dataDir = ''] = match;
  const fileUrl = (datasetId: string, path: string) =>
    new URL([datasetId, ...`${dataDir}${path}`.split('/')].map(encodeURIComponent).join('/'), `${address.origin}${datasets}`).href;
  const retry = networkRetry();
  const readFile = (datasetId: string, path: string) => retry(async () => {
    const res = await fetch(fileUrl(datasetId, path));
    if (!res.ok) throw new ApiError(res.status, `Reading ${fileUrl(datasetId, path)} failed: HTTP ${res.status}.`);
    return new Uint8Array(await res.arrayBuffer());
  });
  const source: StackSource = {
    readFile,
    manifest: async (datasetId, path) => parseManifest(await readFile(datasetId, path)),
    openStore: (datasetId, path, isFolder) => openStore(`${fileUrl(datasetId, path)}${isFolder ? '/' : ''}`),
  };
  const levels = await resolveChain(source, { datasetId: decodeURIComponent(id), path: LAYER_MANIFEST, kind: 'version' });
  return new LayeredStore(await openBase(source, levels[0]), savedLayers(source, levels));
}
