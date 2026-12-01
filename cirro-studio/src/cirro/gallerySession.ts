// The session when the web app runs inside the Cirro App Gallery. The gallery holds the
// sign-in and makes every request as the user, so the session comes from its context and
// its data source (cirro-gallery-sdk.ts): no tenant list, no login, no token.
import { createGalleryDataSource } from './cirro-gallery-sdk';
import type { GalleryClient } from './cirro-gallery.js';
import { CirroCollection } from './cirroCollection';
import type { CirroSession } from './session';

export type GalleryHost = Pick<GalleryClient, 'call' | 'context' | 'createDataset' | 'openWorkspace'>;

/** The session, and the project the gallery opened the app in. */
export async function gallerySession(gallery: GalleryHost): Promise<{ session: CirroSession; launchProject: string }> {
  const { dataService: data, fileService: files } = createGalleryDataSource(gallery);
  const [context, system] = await Promise.all([gallery.context(), data.system.info()]);
  const tenantName = system.tenantInfo.name || context.tenant.name;
  const session: CirroSession = {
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
    // The gallery refuses users.*, where roles are read: every project counts as writable
    // until a save is refused.
    projectAccess: async () => new Map(),
    openProject: (project) => new CirroCollection(session, project.id, project.name, project.access),
    gallery,
  };
  return { session, launchProject: context.project.id };
}
