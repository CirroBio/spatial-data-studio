// The signed-in Cirro session, and plain words for what Cirro answers.
import type { DataService, FileService } from '@cirrobio/sdk';
import type { Collection, ProjectAccess } from '../data/collection';
import type { Tenant } from '../tenants';
import type { GalleryClient } from './cirro-gallery.js';

// What the app asks of the Cirro App Gallery when it runs inside it: the gallery holds the
// sign-in and the credentials, so it uploads a new dataset's files and connects to a
// workspace itself.
export type GalleryCalls = Pick<GalleryClient, 'createDataset' | 'openWorkspace'>;

export interface CirroSession {
  // False where the gallery opens the app on public data: the session reads a publication, so
  // every project is read-only, there is no user, and the tenant's `url` is ''.
  signedIn: boolean;
  tenant: Tenant;
  data: DataService;
  // One per session: it caches file credentials until they expire.
  files: FileService;
  username: string;
  // How notes the app writes name the user: their email where the ID token has it.
  displayName: string;
  tenantName: string;
  // tenantInfo.id from /info/system, used in sheet references.
  tenantId: string;
  sheetsEnabled: boolean;
  // Null inside the gallery, which owns the sign-in.
  signOut: (() => Promise<void>) | null;
  // The user's access to each project, from their role in it; a project missing from the
  // map (Cirro didn't say) counts as writable until a save is refused.
  projectAccess: () => Promise<Map<string, ProjectAccess>>;
  // A project as a collection. Made here, where the Cirro code is loaded, so a visitor
  // to the public projects never downloads it.
  openProject: (project: { id: string; name: string; access: ProjectAccess }) => Collection;
  // Set when the app runs inside the Cirro App Gallery.
  gallery: GalleryCalls | null;
}

// Cirro's Collaborator role is view-only: it can't add datasets, run pipelines or start
// workspaces (docs: features/users.md, project-level role permissions).
export const accessOfRole = (role: string): ProjectAccess => (role === 'COLLABORATOR' ? 'read' : 'write');

// The SDK's ApiError, recognized by its shape: every page uses this module, and importing
// the class would load the whole Cirro client for visitors who never sign in.
interface ApiError extends Error { errorCode: number; errors: string[] }
export const isApiError = (e: unknown): e is ApiError => e instanceof Error && typeof (e as Partial<ApiError>).errorCode === 'number';

/** The user said no to one of the Cirro App Gallery's prompts. The gallery's adapter puts its
 * code first in the error's list (its isUserRefusal), and a call made on the gallery's client
 * itself (createDataset, openWorkspace) throws its GalleryError with that code. Read by shape
 * here, as isApiError is, so that every page needn't load the adapter and the Cirro client. */
export const isUserRefusal = (e: unknown) =>
  (isApiError(e) && e.errors?.[0] === 'denied') || (e instanceof Error && 'code' in e && e.code === 'denied');

const RATE_LIMIT_WAITS_MS = [2000, 5000, 10000];
const isRateLimited = (e: unknown) => isApiError(e) && e.errorCode === 429;

/** Retries a call Cirro answered with 429: the file-credential endpoint is rate-limited
 * per user, and every app signed in as one person shares it. */
export async function retryRateLimited<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!isRateLimited(e) || attempt >= RATE_LIMIT_WAITS_MS.length) throw e;
      await new Promise((r) => setTimeout(r, RATE_LIMIT_WAITS_MS[attempt]));
    }
  }
}

/** The permission a refusal names ("Not allowed to CREATE_DATASET on project …"). */
export const refusedPermission = (e: unknown): string | null =>
  isApiError(e) && (e.errorCode === 403 || e.errorCode === 401)
    ? /Not allowed to ([A-Z_]+)/.exec([e.message, ...(e.errors ?? [])].join(' '))?.[1] ?? null
    : null;

export const needsPermission = (perm: string) =>
  `This needs the ${perm} permission, which your role in this project or this app's registration doesn't grant. `
  + 'A project owner can change your role, or a Cirro admin can grant the app the permission.';

/** Plain words for a failure; a refusal names who can fix it. */
export function describeError(e: unknown, action?: string): string {
  if (isUserRefusal(e)) return `You didn't let the app ${action ?? 'do this'}. To change that, use Permissions in the gallery's top bar.`;
  if (isApiError(e)) {
    const perm = refusedPermission(e);
    if (perm) return needsPermission(perm);
    // File-credential refusals come back as 401 with "Not allowed to …"; a bare 401 is
    // an ended session.
    if (e.errorCode === 401) return 'Your Cirro session has ended. Log in again.';
    if (isRateLimited(e)) return 'Cirro is limiting how fast this account can make requests. Wait a minute and try again.';
    if (e.errorCode === 403) {
      return `You don't have permission to ${action ?? 'do this'} in this project. A project owner can change your role, `
        + `or a Cirro admin can grant this app the permission. (${e.message})`;
    }
    return e.message;
  }
  if (e instanceof Error) return e.message;
  return String(e);
}

