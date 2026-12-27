// The app as the gallery gives it to a visitor on public data, where nobody is signed in and
// there is no Cirro to add to, beside the same project opened by signed-in users who can add to it
// and who can only view it.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Context } from '../cirro/cirro-gallery.js';
import { gallerySession, type GalleryHost } from '../cirro/gallerySession';
import { App } from './App';
// Loaded here too, so that the page is ready when App asks for it.
import '../add/AddData';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT = 'project-1';
// The app keeps one collection per project while its page is open, so each signed-in user has another.
const OWN_PROJECT = 'project-3';
const VIEWED_PROJECT = 'project-4';
const EXAMPLES = 'Spatial Data Studio examples';

// This browser's own list of public projects holds the one the gallery opened, as it does by default.
vi.mock('../data/publicProjects', () => {
  const listed = [
    { url: 'https://example.org/a', isDefault: true, status: 'ready', project: { id: 'project-1', name: 'Spatial Data Studio examples' } },
    { url: 'https://example.org/b', isDefault: false, status: 'ready', project: { id: 'project-2', name: 'Another publication' } },
  ];
  return { usePublicProjects: () => listed };
});
vi.mock('../data/browserStore', () => ({ listBrowserDatasets: async () => [] }));
vi.mock('../map/MapView', () => ({ default: () => createElement('p', null, 'The map') }));
vi.mock('../workspaces/Workspaces', () => ({ default: () => createElement('button', null, 'Workspaces') }));

const answers = (project: string): Record<string, unknown> => ({
  '/info': { tenantInfo: { id: 'tenant', name: EXAMPLES, loginProviders: [], features: { sheetsEnabled: false } } },
  '/projects': [{ id: project, name: EXAMPLES, description: '', status: 'COMPLETED', tags: [] }],
  '/processes': [],
  [`/projects/${project}/datasets`]: { data: [], nextToken: '' },
});

function gallery(project: string, user: Context['user'], tenantUrl: string, canWrite = false): GalleryHost {
  const context: Context = {
    project: { id: project, name: EXAMPLES },
    app: { datasetId: '', projectId: '', name: 'Spatial Data Studio', folders: [], publishedAt: null, publishedBy: '' },
    user, tenant: { name: EXAMPLES, url: tenantUrl }, sandbox: { base: 'https://sandbox.example.org/run/s1/' }, functions: [],
  };
  return {
    call: async <T>(method: string, params: Record<string, unknown> = {}) => {
      if (method === 'listProjects') return { items: [{ id: project, name: EXAMPLES, description: '', canWrite }], cursor: null } as T;
      const body = answers(project)[params.path as string];
      return (body ? { status: 200, body } : { status: 404, body: { message: 'Not found' } }) as T;
    },
    context: async () => context, createDataset: vi.fn(), openWorkspace: vi.fn(),
  };
}

let at: HTMLElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  at = document.body.appendChild(document.createElement('div'));
  root = createRoot(at);
});
afterEach(() => {
  act(() => root.unmount());
  at.remove();
});

async function open(section: string, host: GalleryHost) {
  const { session, launch } = await gallerySession(host);
  window.history.replaceState(null, '', `?${new URLSearchParams({ ...launch, section })}`);
  await act(async () => root.render(createElement(App, { session })));
  await vi.waitFor(() => act(async () => expect(at.querySelector('.shell-main')?.textContent).not.toMatch(/^Loading/)));
}
const visitor = () => gallery(PROJECT, { loggedIn: false, name: '' }, '');
const signedIn = () => gallery(OWN_PROJECT, { loggedIn: true, name: 'jdoe' }, 'https://dev.cirro.bio', true);
const viewer = () => gallery(VIEWED_PROJECT, { loggedIn: true, name: 'jdoe' }, 'https://dev.cirro.bio');
const buttons = () => [...at.querySelectorAll('.shell-topbar > button, .shell-topbar > a')].map((b) => b.textContent);
const press = (selector: string) => act(() => at.querySelector<HTMLElement>(selector)!.click());

it('opens Add Data for a visitor as a page that says why nothing can be added, and how to add their own', async () => {
  await open('add', visitor());
  expect(at.querySelector('.page-message')!.textContent).toBe('You can only read this project, so nothing can be added to it. '
    + 'To add your own data, sign in to the gallery and open Spatial Data Studio in a project you can add to.');
});

it('offers a visitor nothing that needs an account, and says how to work on their own data', async () => {
  await open('home', visitor());
  expect(buttons()).toEqual(['Spatial Data Studio', 'Settings', 'About']);
  press('.shell-access button');
  expect(at.querySelector('.shell-access')!.textContent).toMatch(/sign in to the gallery/);
  expect(at.querySelector('.shell-access-panel button')).toBeNull();
});

it('lists the project a visitor is in once, as a public one', async () => {
  await open('home', visitor());
  press('.shell-breadcrumb button');
  expect([...at.querySelectorAll('.menu-heading, .menu-item')].map((e) => e.textContent))
    .toEqual(['Public projects', EXAMPLES, 'Another publication', 'Manage public projects…']);
});

it('still offers a signed-in user everything', async () => {
  await open('add', signedIn());
  expect(at.querySelector('h1')?.textContent).toBe(`Add data to ${EXAMPLES}`);
  expect(buttons()).toEqual(['Spatial Data Studio', 'Add Data', 'Workspaces']);
  expect(at.querySelector('.shell-account')?.textContent).toContain(`${EXAMPLES} · jdoe`);
  press('.shell-breadcrumb button');
  expect([...at.querySelectorAll('.menu-heading')].map((e) => e.textContent)).toEqual(['Your Cirro projects', 'Public projects']);
});

it('offers someone who can only view the project nothing that changes it', async () => {
  await open('add', viewer());
  expect(at.querySelector('.page-message')!.textContent).toBe('You can only read this project, so nothing can be added to it. Choose a project you can add to.');
  expect(buttons()).toEqual(['Spatial Data Studio']);
  expect(at.querySelector('.shell-account')?.textContent).toContain(`${EXAMPLES} · jdoe`);
  press('.shell-access button');
  expect(at.querySelector('.shell-access')!.textContent).toMatch(/open a project you can add to/);
});
