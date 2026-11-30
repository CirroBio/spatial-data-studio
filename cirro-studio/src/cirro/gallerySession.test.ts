import { describe, expect, it, vi } from 'vitest';
import type { Context } from './cirro-gallery.js';
import { DatasetReader } from './datasetReader';
import { gallerySession, type GalleryHost } from './gallerySession';

const SANDBOX = 'https://sandbox.example.org/run/s1/';
const PROJECT = 'project-1';
const DATASET = 'dataset-1';

const CONTEXT: Context = {
  project: { id: PROJECT, name: 'Pipeline Development' },
  app: { datasetId: 'app-1', projectId: PROJECT, name: 'Spatial Data Studio', folders: [], publishedAt: null, publishedBy: 'someone' },
  user: { loggedIn: true, name: 'jdoe' },
  tenant: { name: 'dev' },
  sandbox: { base: SANDBOX },
  functions: [],
};

// Cirro's answers, by path, as the gallery passes them on from `api.request`.
const ANSWERS: Record<string, unknown> = {
  '/info': {
    tenantInfo: { id: 'tenant-dev', name: 'Cirro Dev', description: '', location: '', contactEmail: '', tenantLogoUrl: '', termsOfServiceUrl: '', privacyPolicyUrl: '', loginProviders: [], features: { sheetsEnabled: true } },
  },
  [`/projects/${PROJECT}/datasets/${DATASET}`]: {
    id: DATASET, name: 'Lung', description: '', s3: `s3://project-bucket/datasets/${DATASET}`, processId: 'custom_dataset', projectId: PROJECT,
    sourceDatasetIds: [], sourceDatasets: [], status: 'COMPLETED', tags: [], params: {}, info: {}, createdBy: 'jdoe', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
  },
};

function fakeGallery() {
  const requests: { method: string; path: string }[] = [];
  const gallery: GalleryHost = {
    call: async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      if (method === 'context') return CONTEXT as T;
      if (method !== 'api.request') throw new Error(`unexpected ${method}`);
      const { method: verb, path } = params as { method: string; path: string };
      requests.push({ method: verb, path });
      if (!(path in ANSWERS)) return { status: 404, body: { message: 'Not found' } } as T;
      return { status: 200, body: ANSWERS[path] } as T;
    },
    context: async () => CONTEXT,
    createDataset: vi.fn(),
    openWorkspace: vi.fn(),
  };
  return { gallery, requests };
}

describe('gallerySession', () => {
  it('is built from the gallery\'s context and Cirro\'s tenant info, with no sign-in of its own', async () => {
    const { gallery, requests } = fakeGallery();
    const { session, launchProject } = await gallerySession(gallery);
    expect(launchProject).toBe(PROJECT);
    expect(session).toMatchObject({
      tenant: { id: 'tenant-dev', url: null },
      username: 'jdoe',
      displayName: 'jdoe',
      tenantName: 'Cirro Dev',
      tenantId: 'tenant-dev',
      sheetsEnabled: true,
      signOut: null,
      gallery,
    });
    // Roles come from users.*, which the gallery refuses: none are asked for.
    expect(await session.projectAccess()).toEqual(new Map());
    expect(requests).toEqual([{ method: 'GET', path: '/info' }]);
  });

  it('reads a dataset\'s files from the sandbox address, without a credential or a signing request', async () => {
    const { gallery, requests } = fakeGallery();
    const { session } = await gallerySession(gallery);
    const reader = new DatasetReader({ dataService: session.data, fileService: session.files });
    const { url } = await reader.fileUrl(PROJECT, DATASET, 'lung.zarr/.zattrs');
    expect(url).toBe(`${SANDBOX}__cirro/data/${PROJECT}/${DATASET}/data/lung.zarr/.zattrs`);
    // The dataset's record, once; every file after it is worked out locally.
    await reader.fileUrl(PROJECT, DATASET, 'lung.zarr/obs/.zattrs');
    expect(requests.filter((r) => r.path.includes('/datasets/'))).toEqual([{ method: 'GET', path: `/projects/${PROJECT}/datasets/${DATASET}` }]);
  });
});
