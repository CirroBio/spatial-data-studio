// The session when the web app runs inside the Cirro App Gallery. The gallery holds the
// sign-in and makes every request as the user, so the session comes from its context and
// its data source (cirro-gallery-sdk.ts): no tenant list, no login, no token.
import { createGalleryDataSource } from './cirro-gallery-sdk';
import type { Context, GalleryClient } from './cirro-gallery.js';
import { appKey } from '../app/appInfo';
import { CirroCollection } from './cirroCollection';
import type { CirroSession } from './session';

export type GalleryHost = Pick<GalleryClient, 'call' | 'context' | 'createDataset' | 'openWorkspace'>;

// The gallery's answer holds the launch link's parameters, which this copy of its client
// (0.1.0) passes on but has no type for. Missing when the link has none to give.
type LaunchContext = Context & { launch?: { params: Record<string, string> } };

// A link can carry any parameter: only this app's own go into its address (app/route.ts). The
// tenant is the gallery's, and `open` would put a dataset from outside Cirro in the project's place.
const isRouteParam = (name: string) => ['project', 'dataset', 'section'].includes(name) || name.startsWith(appKey(''));

/** The session, and what to open: the launch link's parameters, on the project the gallery
 * opened the app in unless they name another. */
export async function gallerySession(gallery: GalleryHost): Promise<{ session: CirroSession; launch: Record<string, string> }> {
  const { dataService: data, fileService: files } = createGalleryDataSource(gallery);
  const [context, system] = await Promise.all([gallery.context() as Promise<LaunchContext>, data.system.info()]);
  const tenantName = system.tenantInfo.name || context.tenant.name;
  const signedIn = context.user.loggedIn;
  const session: CirroSession = {
    signedIn,
    tenant: { id: system.tenantInfo.id, name: tenantName, url: context.tenant.url },
    data,
    files,
    // The gallery names the user by username only.
    username: context.user.name,
    displayName: context.user.name,
    tenantName,
    tenantId: system.tenantInfo.id,
    sheetsEnabled: Boolean(system.tenantInfo.features?.sheetsEnabled),
    signOut: null,
    // The gallery refuses users.*, where roles are read: a signed-in user's projects all count
    // as writable until a save is refused. Public data is read-only.
    projectAccess: async () => new Map(signedIn ? [] : (await data.projects.getProjects()).map((p) => [p.id, 'read'])),
    openProject: (project) => new CirroCollection(session, project.id, project.name, project.access),
    gallery,
  };
  const asked = Object.entries(context.launch?.params ?? {}).filter(([name]) => isRouteParam(name));
  return { session, launch: { project: context.project.id, ...Object.fromEntries(asked) } };
}
