// Cirro App Gallery data source for @cirrobio/sdk.
// Canonical source: the Cirro App Gallery repository, client/sdk/cirro-gallery-sdk.ts. Copy this
// file into an app unchanged; to change it, edit the canonical copy and bump GALLERY_SDK_VERSION.
//
// Lets an app written against @cirrobio/sdk run inside the Cirro App Gallery with the same calls:
// `createGalleryDataSource(gallery)` returns a DataService and a FileService, as the publication
// shim's createCirroDataSource does. The app holds no token. Every API request goes to the gallery
// (`api.request`), which makes it as the signed-in user after the approval its route needs, and
// every file is read from the app's own sandbox address, which the gallery serves with ranges.
//
// The app's cirro-app.json must say "cirroApi": true. What the gallery passes on, and what it
// refuses (credentials, uploads, admin), is listed in its src/host/apiRoutes.ts. Three things work
// differently inside the gallery:
//   - uploads: call the gallery's createDataset with the files, instead of uploadDataset, file
//     credentials and uploadFile;
//   - workspaces: open one with the gallery's openWorkspace; connecting is the gallery's job;
//   - outside links: the sandbox opens no tabs; ask the gallery with openUrl.
// Requires @cirrobio/sdk and @cirrobio/api-client 0.13.39 or later.

import {
  AppRegistrationsApi, AuditApi, BillingApi, ComputeEnvironmentApi, Configuration, DashboardsApi, DatasetsApi, ExecutionApi,
  FeedApi, FileApi, GovernanceApi, MetadataApi, MetricsApi, ProcessesApi, ProjectRequestsApi, ProjectsApi, ReferencesApi,
  SharedFilesystemsApi, SharingApi, SheetsApi, SystemApi, ToolsApi, UsersApi, WorkspacesApi,
  type AWSCredentials, type FetchAPI, type Middleware, type ResponseContext,
} from "@cirrobio/api-client";
import { ApiError, DataService, FileService, type DownloadableFile, type ProjectFileAccessContext } from "@cirrobio/sdk";

export const GALLERY_SDK_VERSION = 1;

// What the adapter needs from the gallery client library: its raw call.
export interface GalleryCaller {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

export interface GalleryDataSource {
  dataService: DataService;
  fileService: FileService;
}

// A base the SDK builds request addresses on. Nothing is ever sent there: the fetch below takes
// the path and hands it to the gallery.
const API_BASE = "https://gallery.invalid/api";

// How the gallery's refusals reach the SDK: as the HTTP status Cirro would have answered with.
const STATUS_FOR: Record<string, number> = {
  denied: 403, "no-permission": 403, "not-found": 404, "needs-login": 401, unsupported: 501, failed: 400,
};
const NO_BODY = new Set([204, 205, 304]);

export function createGalleryFetch(gallery: GalleryCaller): FetchAPI {
  return async (input, init) => {
    const url = new URL(typeof input === "string" ? input : (input as Request).url);
    const path = url.pathname.startsWith("/api/") ? url.pathname.slice(4) : url.pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown;
    if (typeof init?.body === "string" && init.body) body = JSON.parse(init.body);
    else if (init?.body != null) throw new Error("The gallery passes on JSON request bodies only.");
    let status: number;
    let answer: unknown;
    try {
      ({ status, body: answer } = await gallery.call<{ status: number; body: unknown }>("api.request", {
        method, path, query: url.search.slice(1), body,
      }));
    } catch (e) {
      const code = (e as { code?: string }).code ?? "failed";
      status = STATUS_FOR[code] ?? 500;
      answer = { message: (e as Error).message, code };
    }
    const text = NO_BODY.has(status) ? null : typeof answer === "string" ? answer : JSON.stringify(answer);
    return new Response(text, { status, headers: { "content-type": "application/json" } });
  };
}

// Raises ApiError for error responses, as the SDK's own (unexported) error middleware does.
class ApiErrorMiddleware implements Middleware {
  async post({ response }: ResponseContext): Promise<Response> {
    if (response.ok) return response;
    let message = "Unknown Error";
    try {
      message = (await response.clone().json()).message ?? message;
    } catch {
      // The body was not JSON; the status still says what failed.
    }
    throw new ApiError(message, [], response.status);
  }
}

// A DataService whose every API goes through the gallery. The released SDK takes no fetchApi, so
// each API getter is overridden.
export class GalleryDataService extends DataService {
  private readonly galleryConfig: Configuration;

  constructor(gallery: GalleryCaller) {
    super({ tokenGetter: async () => "", basePath: API_BASE });
    this.galleryConfig = new Configuration({ basePath: API_BASE, fetchApi: createGalleryFetch(gallery), middleware: [new ApiErrorMiddleware()] });
  }

  override get appRegistrations() { return new AppRegistrationsApi(this.galleryConfig); }
  override get audit() { return new AuditApi(this.galleryConfig); }
  override get billing() { return new BillingApi(this.galleryConfig); }
  override get computeEnvironments() { return new ComputeEnvironmentApi(this.galleryConfig); }
  override get dashboards() { return new DashboardsApi(this.galleryConfig); }
  override get datasets() { return new DatasetsApi(this.galleryConfig); }
  override get execution() { return new ExecutionApi(this.galleryConfig); }
  override get feed() { return new FeedApi(this.galleryConfig); }
  override get file() { return new FileApi(this.galleryConfig); }
  override get governance() { return new GovernanceApi(this.galleryConfig); }
  override get metadata() { return new MetadataApi(this.galleryConfig); }
  override get metrics() { return new MetricsApi(this.galleryConfig); }
  override get processes() { return new ProcessesApi(this.galleryConfig); }
  override get projectRequests() { return new ProjectRequestsApi(this.galleryConfig); }
  override get projects() { return new ProjectsApi(this.galleryConfig); }
  override get references() { return new ReferencesApi(this.galleryConfig); }
  override get sharedFilesystems() { return new SharedFilesystemsApi(this.galleryConfig); }
  override get sharing() { return new SharingApi(this.galleryConfig); }
  override get sheets() { return new SheetsApi(this.galleryConfig); }
  override get system() { return new SystemApi(this.galleryConfig); }
  override get tools() { return new ToolsApi(this.galleryConfig); }
  override get users() { return new UsersApi(this.galleryConfig); }
  override get workspaces() { return new WorkspacesApi(this.galleryConfig); }
}

// Turns a dataset file's storage address into its address in the app's sandbox, which the gallery
// serves (with ranges) from the dataset the app may read: <base>__cirro/data/<project>/<dataset>/<path>.
export function sandboxFileUrl(base: string, context: ProjectFileAccessContext, url: string): string {
  const dataset = context.dataset;
  if (!dataset?.s3) throw new Error("Only files inside a dataset can be read in the gallery.");
  const root = `${dataset.s3.replace(/\/+$/, "")}/`;
  if (!url.startsWith(root)) throw new Error(`${url} is not inside the dataset ${dataset.id}.`);
  const path = url.slice(root.length).split("/").map(encodeURIComponent).join("/");
  return `${base}__cirro/data/${encodeURIComponent(context.project.id)}/${encodeURIComponent(dataset.id)}/${path}`;
}

// Reads files from the app's sandbox address instead of signing storage addresses. Credentials
// are never available inside the gallery.
export class GalleryFileService extends FileService {
  private base?: Promise<string>;

  constructor(private readonly gallery: GalleryCaller) {
    super({ generateProjectFileAccessToken: () => Promise.reject(new Error("Apps in the gallery get no storage credentials.")) });
  }

  private sandboxBase(): Promise<string> {
    if (!this.base) {
      this.base = this.gallery.call<{ sandbox: { base: string } }>("context").then((c) => c.sandbox.base);
      this.base.catch(() => { this.base = undefined; });
    }
    return this.base;
  }

  override async getSignedUrlFromProjectFile(file: DownloadableFile): Promise<string> {
    if (!file.url.startsWith("s3://")) return file.url;
    return sandboxFileUrl(await this.sandboxBase(), file.fileAccessContext, file.url);
  }

  override async getSignedUrlFromProjectPath(context: ProjectFileAccessContext, path: string): Promise<string> {
    return this.getSignedUrlFromProjectFile({ url: path, fileAccessContext: context });
  }

  override async getProjectFile(file: DownloadableFile): Promise<Response> {
    return fetch(await this.getSignedUrlFromProjectFile(file));
  }

  override getProjectAccessCredentials(): Promise<AWSCredentials> {
    return Promise.reject(new Error("Apps in the gallery get no storage credentials. Save files with the gallery's createDataset."));
  }
}

export function createGalleryDataSource(gallery: GalleryCaller): GalleryDataSource {
  return { dataService: new GalleryDataService(gallery), fileService: new GalleryFileService(gallery) };
}

// Whether this page runs inside the gallery: in a frame on the gallery's sandbox site, under
// /run/<session>/. An app with another way to sign in uses it to choose its data source.
export function inGallery(location: Pick<Location, "pathname"> = window.location): boolean {
  return window.parent !== window && /^\/run\/[^/]+\//.test(location.pathname);
}
