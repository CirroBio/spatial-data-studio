import { describe, expect, it, vi } from 'vitest';
import { GalleryError, type Context } from './cirro-gallery.js';
import { isUserRefusal as adapterSaysRefusal } from './cirro-gallery-sdk';
import { DatasetReader } from './datasetReader';
import { gallerySession, type GalleryHost } from './gallerySession';
import { describeError, isUserRefusal } from './session';

const SANDBOX = 'https://sandbox.example.org/run/s1/';
const PROJECT = 'project-1';
const DATASET = 'dataset-1';

const CONTEXT: Context = {
  project: { id: PROJECT, name: 'Pipeline Development' },
  app: { datasetId: 'app-1', projectId: PROJECT, name: 'Spatial Data Studio', folders: [], publishedAt: null, publishedBy: 'someone' },
  user: { loggedIn: true, name: 'jdoe' },
  tenant: { name: 'dev', url: 'https://dev.cirro.bio' },
  sandbox: { base: SANDBOX },
  functions: [],
};

// Cirro's answers, by path, as the gallery passes them on from `api.request`.
const ANSWERS: Record<string, unknown> = {
  '/info': {
    tenantInfo: { id: 'tenant-dev', name: 'Cirro Dev', description: '', location: '', contactEmail: '', tenantLogoUrl: '', termsOfServiceUrl: '', privacyPolicyUrl: '', loginProviders: [], features: { sheetsEnabled: true } },
  },
  '/projects': [{ id: PROJECT, name: 'Pipeline Development', description: '', status: 'COMPLETED', tags: [] }],
  [`/projects/${PROJECT}/datasets/${DATASET}`]: {
    id: DATASET, name: 'Lung', description: '', s3: `s3://project-bucket/datasets/${DATASET}`, processId: 'custom_dataset', projectId: PROJECT,
    sourceDatasetIds: [], sourceDatasets: [], status: 'COMPLETED', tags: [], params: {}, info: {}, createdBy: 'jdoe', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
  },
};

const launchedWith = (params: Record<string, string>) =>
  ({ ...CONTEXT, launch: { link: 'https://gallery.example.org/', params } }) as Context;

function fakeGallery(context: Context = CONTEXT, projects?: { id: string; canWrite?: boolean | null }[]) {
  const requests: { method: string; path: string }[] = [];
  const gallery: GalleryHost = {
    call: async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      if (method === 'context') return context as T;
      if (method === 'listProjects' && projects) return { items: projects, cursor: null } as T;
      if (method !== 'api.request') throw new Error(`unexpected ${method}`);
      const { method: verb, path } = params as { method: string; path: string };
      requests.push({ method: verb, path });
      if (path === `/projects/${PROJECT}/workspaces`) throw Object.assign(new Error('The user said no.'), { code: 'denied' });
      if (path === `/projects/${PROJECT}/sheets`) return { status: 403, body: { message: 'Not allowed to VIEW_SHEET on project project-1' } } as T;
      if (!(path in ANSWERS)) return { status: 404, body: { message: 'Not found' } } as T;
      return { status: 200, body: ANSWERS[path] } as T;
    },
    context: async () => context,
    createDataset: vi.fn(),
    openWorkspace: vi.fn(),
  };
  return { gallery, requests };
}

describe('gallerySession', () => {
  it('is built from the gallery\'s context and Cirro\'s tenant info, with no sign-in of its own', async () => {
    const { gallery, requests } = fakeGallery();
    const { session, launch } = await gallerySession(gallery);
    expect(launch).toEqual({ project: PROJECT });
    expect(session).toMatchObject({
      tenant: { id: 'tenant-dev', name: 'Cirro Dev', url: 'https://dev.cirro.bio' },
      username: 'jdoe',
      displayName: 'jdoe',
      tenantName: 'Cirro Dev',
      tenantId: 'tenant-dev',
      sheetsEnabled: true,
      signedIn: true,
      signOut: null,
      gallery,
    });
    expect(requests).toEqual([{ method: 'GET', path: '/info' }]);
  });

  it('is read-only in a project the user can only view, which may be writable where the gallery doesn\'t know', async () => {
    const { gallery } = fakeGallery(CONTEXT, [{ id: PROJECT, canWrite: false }, { id: 'mine', canWrite: true }, { id: 'unknown', canWrite: null }, { id: 'older-gallery' }]);
    const { session } = await gallerySession(gallery);
    const access = await session.projectAccess();
    expect(access.get(PROJECT)).toBe('read');
    expect(['mine', 'unknown', 'older-gallery'].map((id) => access.get(id) ?? 'write')).toEqual(['write', 'write', 'write']);
    expect(session.openProject({ id: PROJECT, name: 'Pipeline Development', access: access.get(PROJECT)! }).saveTarget).toBe('this browser');
  });

  it('counts projects as writable when the gallery can\'t list them', async () => {
    const { session } = await gallerySession(fakeGallery().gallery);
    expect(await session.projectAccess()).toEqual(new Map());
  });

  it('is read-only on public data, where nobody is signed in and nothing has a page in Cirro', async () => {
    const { gallery } = fakeGallery({ ...CONTEXT, user: { loggedIn: false, name: '' }, tenant: { name: 'Examples', url: '' } });
    const { session } = await gallerySession(gallery);
    expect(session.signedIn).toBe(false);
    const access = await session.projectAccess();
    expect(access).toEqual(new Map([[PROJECT, 'read']]));
    const collection = session.openProject({ id: PROJECT, name: 'Examples', access: access.get(PROJECT)! });
    expect(collection.saveTarget).toBe('this browser');
    expect(collection.datasetUrl(DATASET)).toBeNull();
  });

  it('opens what the launch link names, in another project too', async () => {
    const params = { project: 'project-2', dataset: DATASET, section: 'item', 'spatial-data-studio.item': 'a.zarr' };
    const { gallery } = fakeGallery(launchedWith(params));
    expect((await gallerySession(gallery)).launch).toEqual(params);
  });

  it('leaves out what a launch link has no say in', async () => {
    const { gallery } = fakeGallery(launchedWith({ dataset: DATASET, tenant: 'other', open: 'https://example.org/a.zarr', code: 'x' }));
    expect((await gallerySession(gallery)).launch).toEqual({ project: PROJECT, dataset: DATASET });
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

describe('a refusal inside the gallery', () => {
  const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a failure'); }, (e: unknown) => e);

  it('is the user\'s no when they said no, and a missing permission when Cirro refused', async () => {
    const { session } = await gallerySession(fakeGallery().gallery);
    const no = await failure(session.data.workspaces.getWorkspaces({ projectId: PROJECT }));
    expect(adapterSaysRefusal(no)).toBe(true);
    expect(isUserRefusal(no)).toBe(true);
    expect(describeError(no, 'list workspaces')).toMatch(/^You didn't let the app list workspaces\./);

    const refused = await failure(session.data.sheets.getSheets({ projectId: PROJECT }));
    expect(adapterSaysRefusal(refused)).toBe(false);
    expect(isUserRefusal(refused)).toBe(false);
    expect(describeError(refused)).toMatch(/needs the VIEW_SHEET permission/);
  });

  it('is the user\'s no when the gallery\'s own client says so', () => {
    const no = new GalleryError('denied', 'The user did not allow this app to save or change datasets in this project.');
    expect(isUserRefusal(no)).toBe(true);
    expect(describeError(no, 'create datasets')).toBe('You didn\'t let the app create datasets. To change that, use Permissions in the gallery\'s top bar.');
    expect(isUserRefusal(new GalleryError('no-permission', 'Not allowed to CREATE_DATASET'))).toBe(false);
  });
});
