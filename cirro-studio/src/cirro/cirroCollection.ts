// A Cirro project as the app's collection: its datasets, what each holds (from the
// project's catalog, listing files only for datasets nobody has scanned), signed reads of
// their files, and new versions uploaded as datasets of their own. A user who can only
// read the project saves versions in this browser instead, as on a public project.
import { EntityType, ProjectAccessType, type Process, type Tag } from '@cirrobio/api-client';
import { ProjectFileAccessContext, uploadFile } from '@cirrobio/sdk';
import { APP_TAG } from '../app/appInfo';
import { browserFile, browserListing, browserRecord, listBrowserDatasets, saveInBrowser } from '../data/browserStore';
import type { Collection, NewVersion, PipelineLink, PipelinePurpose, ProjectAccess, UploadStage, UploadType } from '../data/collection';
import { datasetContents } from '../data/discover';
import { FOLDER_PREFIX, type DatasetRecord } from '../data/model';
import { summarizeVersion, type ScanRecord } from '../data/scan';
import { mapLimit } from '../lib/async';
import { parseManifest } from '@cirrobio/spatial-viewer';
import { browserFallback, openCatalog, type CatalogCache } from './catalogSheet';
import { DatasetReader, datasetRecord } from './datasetReader';
import { addProvenanceNote, withAppTag } from './provenance';
import { refusedPermission, retryRateLimited, type CirroSession, type GalleryCalls } from './session';

const FILES_PROCESS = 'custom_dataset';
const COMPLETION_WAIT_MS = 60_000;

// Pipelines by what they do, read from their ID and name (IDs differ between tenants).
const PURPOSE: Record<PipelinePurpose, RegExp> = {
  segment: /segment|cellpose|stardist|sopa|proseg|baysor|mcmicro/i,
  encode: /spatial data studio|encode spatial|sopa|space ?ranger/i,
  images: /ome-?tiff|convert image/i,
  runs: /space ?ranger|xenium ?ranger|mcmicro/i,
  spatial: /spatial data studio|encode spatial|sopa|proseg|baysor|cellpose|stardist/i,
};
// Pipelines whose names match a purpose but which build a reference rather than process data.
const REFERENCE_BUILDER = /reference|mkref/i;
// The data types each stage's data is uploaded as, read the same way. Anything can also be
// uploaded as plain files.
const UPLOAD: Record<UploadStage, RegExp> = {
  images: /image|ome-?tiff|codex|qptiff/i,
  runs: /xenium|visium|space ?ranger|cosmx|merscope|curio|steinbock|mcmicro/i,
  spatial: /spatialdata/i,
};

// Which datasets could hold anything the app shows, judged by the process that made them
// (IDs differ between tenants, so the rule reads the ID and the name). Raw instrument
// output is often uploaded as plain files, so those are scanned too.
const SPATIAL_PROCESS = /spatial|xenium|visium|cosmx|merscope|sopa|proseg|space ?ranger|segment|cellpose|stardist|mcmicro|codex|ome-?tiff|image|qupath|artist|custom_dataset|\bfiles\b/i;

/** Whether a dataset is worth scanning: made by a spatial or imaging process, or by this
 * app; not another app's saved figure or table, and finished. */
function worthScanning(d: Pick<DatasetRecord, 'processId' | 'processName' | 'tags' | 'status'>): boolean {
  if (d.status !== 'COMPLETED') return false;
  // By value: the app once wrote it as { key: 'cirro-app', value: APP_ID }, which this finds too.
  const ours = d.tags.some((t) => t.value === APP_TAG.value);
  // Other apps mark their saved assets with an `asset` tag: keyed, or as the plain text
  // "asset: <kind>" they move to now that Cirro has deprecated tag keys.
  const othersAsset = d.tags.some((t) => t.key === 'asset' || t.value.startsWith('asset:')) && !ours;
  return !othersAsset && (ours || SPATIAL_PROCESS.test(`${d.processId} ${d.processName}`));
}

// Cirro refused to add the dataset: through the SDK, or through the gallery, whose refusals
// carry a code instead.
const refusedCreate = (e: unknown) =>
  refusedPermission(e) === 'CREATE_DATASET' || (e as { code?: unknown } | null)?.code === 'no-permission';

export class CirroCollection implements Collection {
  readonly kind = 'cirro' as const;

  private processes: Promise<Map<string, Process>> | null = null;
  // Cirro refused the process list: its empty map says nothing about which processes exist.
  private processesRefused = false;
  private listed: Promise<DatasetRecord[]> | null = null;
  private catalog: Promise<CatalogCache> | null = null;
  private cached: Promise<Map<string, ScanRecord>> | null = null;
  // Datasets referenced from other projects, by ID: the project they were found in.
  private readonly elsewhere = new Map<string, string>();
  private readonly reader: DatasetReader;
  private readonly scans = new Map<string, Promise<ScanRecord>>();
  // Scans found this visit, written to the catalog together.
  private unsaved: ScanRecord[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  // A version was saved to the project this visit, so the user has let the app change it.
  private wroteToProject = false;
  private catalogWhere: CatalogCache['where'] | null = null;
  // Versions saved in this browser while the project was read-only to this user.
  private readonly inBrowser = new Set<string>();

  constructor(private readonly cirro: CirroSession, readonly id: string, readonly name: string, private role: ProjectAccess) {
    this.reader = new DatasetReader({ dataService: cirro.data, fileService: cirro.files });
  }

  get access(): ProjectAccess {
    return this.role;
  }

  get saveTarget(): string {
    return this.role === 'write' ? `a new dataset in ${this.name}` : 'this browser';
  }

  get catalogNote(): string | null {
    return this.catalogWhere?.kind === 'browser' ? this.catalogWhere.reason : null;
  }

  worthScanning(d: DatasetRecord): boolean {
    return worthScanning(d);
  }

  private processMap(): Promise<Map<string, Process>> {
    // Pipelines only name datasets and link to what runs next, and VIEW_PROCESS may be
    // granted globally rather than on the project: refused, datasets keep their process ids.
    this.processes ??= this.cirro.data.processes.getProcesses({}).then(
      (list) => new Map(list.map((p) => [p.id, p])),
      (e: unknown) => {
        if (!refusedPermission(e)) throw e;
        this.processesRefused = true;
        return new Map<string, Process>();
      },
    );
    this.processes.catch(() => (this.processes = null));
    return this.processes;
  }

  datasets(): Promise<DatasetRecord[]> {
    // The scans that follow need the catalog, so it is read alongside. Failing here, it
    // fails them too, and they say so.
    this.cachedScans().catch(() => undefined);
    this.listed ??= Promise.all([this.reader.list(this.id, this.processMap()), this.savedInBrowser()])
      .then(([listed, saved]) => [...listed, ...saved]);
    this.listed.catch(() => (this.listed = null));
    return this.listed;
  }

  private async savedInBrowser(): Promise<DatasetRecord[]> {
    const saved = (await listBrowserDatasets()).filter((d) => d.projectId === this.id);
    for (const d of saved) this.inBrowser.add(d.id);
    return saved.map(browserRecord);
  }

  /** Forget the dataset list, so the next call lists again (after a save). */
  refresh(): void {
    this.listed = null;
  }

  private projectOf(datasetId: string): string {
    return this.elsewhere.get(datasetId) ?? this.id;
  }

  private catalogCache(): Promise<CatalogCache> {
    this.catalog ??= openCatalog(this.cirro, this.id).then((c) => {
      this.catalogWhere = c.where;
      return c;
    });
    return this.catalog;
  }

  private cachedScans(): Promise<Map<string, ScanRecord>> {
    this.cached ??= this.catalogCache().then((c) => c.load()).catch(async (e: unknown) => {
      // A catalog that can't be read is a catalog this visit keeps in the browser.
      const fallback = browserFallback(this.id, e);
      this.catalog = Promise.resolve(fallback);
      this.catalogWhere = fallback.where;
      return fallback.load();
    });
    return this.cached;
  }

  scan(dataset: DatasetRecord): Promise<ScanRecord> {
    let pending = this.scans.get(dataset.id);
    if (!pending) {
      pending = (async () => {
        if (this.inBrowser.has(dataset.id)) {
          const contents = datasetContents(await browserListing(dataset.id));
          const version = contents.version ? summarizeVersion(await this.manifest(dataset.id, contents.version)) : null;
          return { datasetId: dataset.id, contents, version, scannedAt: new Date().toISOString() };
        }
        const hit = (await this.cachedScans()).get(dataset.id);
        if (hit) return hit;
        const { files } = await this.reader.listing(this.projectOf(dataset.id), dataset.id);
        const contents = datasetContents(files);
        const version = contents.version ? summarizeVersion(await this.manifest(dataset.id, contents.version)) : null;
        const scanned: ScanRecord = { datasetId: dataset.id, contents, version, scannedAt: new Date().toISOString() };
        this.queueSave(scanned);
        return scanned;
      })();
      this.scans.set(dataset.id, pending);
      pending.catch(() => this.scans.delete(dataset.id));
    }
    return pending;
  }

  // Scans arrive one by one while the project opens; the catalog takes them in batches.
  // Inside the gallery, writing the catalog sheet asks the user to let the app change the
  // project, which opening it shouldn't: the findings wait for the first version saved
  // here, which asks that once. Left unwritten, they are found again on the next visit.
  private queueSave(scan: ScanRecord): void {
    this.unsaved.push(scan);
    if (this.cirro.gallery && !this.wroteToProject && this.catalogWhere?.kind === 'sheet') return;
    this.scheduleCatalogSave();
  }

  private scheduleCatalogSave(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      const batch = this.unsaved;
      this.unsaved = [];
      void this.catalogCache().then((c) => c.save(batch)).catch(async (e: unknown) => {
        const fallback = browserFallback(this.id, e);
        this.catalog = Promise.resolve(fallback);
        this.catalogWhere = fallback.where;
        await fallback.save(batch);
      });
    }, 1500);
  }

  async manifest(datasetId: string, path: string) {
    return parseManifest(await this.readFile(datasetId, path));
  }

  async resolveDataset(datasetId: string): Promise<DatasetRecord | null> {
    const here = (await this.datasets()).find((d) => d.id === datasetId);
    if (here) return here;
    const processes = await this.processMap();
    for (const project of await this.cirro.data.projects.getProjects()) {
      if (project.id === this.id) continue;
      try {
        const detail = await this.cirro.data.datasets.getDataset({ projectId: project.id, datasetId });
        this.elsewhere.set(datasetId, project.id);
        this.reader.remember(detail);
        return datasetRecord(detail, processes);
      } catch {
        // Not in this project (404) or not visible to this user (403): try the next.
      }
    }
    return null;
  }

  openStore(datasetId: string, path: string, isFolder: boolean) {
    return this.reader.openStore(this.projectOf(datasetId), datasetId, path, isFolder);
  }

  readFile(datasetId: string, path: string): Promise<Uint8Array> {
    if (this.inBrowser.has(datasetId)) return browserFile(datasetId, path);
    return this.reader.readFile(this.projectOf(datasetId), datasetId, path);
  }

  fileUrl(datasetId: string, path: string) {
    return this.reader.fileUrl(this.projectOf(datasetId), datasetId, path);
  }

  async saveVersion(version: NewVersion, onProgress?: (fraction: number) => void) {
    if (this.role === 'read') return this.saveInBrowser(version);
    try {
      return await this.saveToProject(version, onProgress);
    } catch (e) {
      // The user's role, when Cirro didn't say it up front, is learned here.
      if (!refusedCreate(e)) throw e;
      this.role = 'read';
      const saved = await this.saveInBrowser(version);
      return { ...saved, notice: `Your role in ${this.name} doesn't let you add datasets to it, so this version was saved in this browser.` };
    }
  }

  private async saveInBrowser(version: NewVersion) {
    const datasetId = await saveInBrowser(this.id, version);
    this.refresh();
    return { datasetId, notice: null };
  }

  private async saveToProject(version: NewVersion, onProgress?: (fraction: number) => void) {
    const processes = await this.processMap();
    if (!this.processesRefused && !processes.has(FILES_PROCESS)) throw new Error(`This Cirro has no "${FILES_PROCESS}" (Files) data type to save versions as.`);
    const parent = version.sourceIds[0];
    const parentRecord = parent ? await this.resolveDataset(parent) : null;
    // A version files itself in its parent's Cirro folders, so they sit together there.
    const tags = withAppTag((parentRecord?.tags ?? []).filter((t) => t.value.startsWith(FOLDER_PREFIX)));
    const datasetId = this.cirro.gallery
      ? await this.uploadThroughGallery(this.cirro.gallery, version, tags, onProgress)
      : await this.upload(version, tags, onProgress);
    this.wroteToProject = true;
    if (this.unsaved.length) this.scheduleCatalogSave();
    const notice = await addProvenanceNote(this.cirro, this.id, { type: EntityType.Dataset, id: datasetId }, {
      what: version.note.what,
      inputs: parentRecord ? [{ name: parentRecord.name, id: parentRecord.id }] : [],
      parameters: version.note.parameters,
    });
    await this.untilCompleted(datasetId);
    this.refresh();
    return { datasetId, notice };
  }

  private async upload(version: NewVersion, tags: Tag[], onProgress?: (fraction: number) => void): Promise<string> {
    const created = await this.cirro.data.datasets.uploadDataset({
      projectId: this.id,
      uploadDatasetRequest: {
        name: version.name,
        description: version.description,
        processId: FILES_PROCESS,
        expectedFiles: version.files.map((f) => f.name),
        tags,
      },
    });
    const detail = await this.cirro.data.datasets.getDataset({ projectId: this.id, datasetId: created.id });
    const ctx = new ProjectFileAccessContext({ id: this.id }, detail, { accessType: ProjectAccessType.DatasetUpload, datasetId: created.id });
    const credentials = await retryRateLimited(() => this.cirro.files.getProjectAccessCredentials(ctx));
    const base = created.uploadPath.replace(/\/+$/, '');
    const total = version.files.reduce((s, f) => s + f.bytes.length, 0) || 1;
    let done = 0;
    await mapLimit(version.files, 4, async (f) => {
      const file = new File([f.bytes as BlobPart], f.name.split('/').pop()!);
      await uploadFile({ bucket: created.bucket, path: `${base}/${f.name}`, file, credentials }).done();
      done += f.bytes.length;
      onProgress?.(done / total);
    });
    return created.id;
  }

  // The gallery uploads the files itself, after asking once per project, and reports no
  // progress.
  private async uploadThroughGallery(gallery: GalleryCalls, version: NewVersion, tags: Tag[], onProgress?: (fraction: number) => void): Promise<string> {
    const created = await gallery.createDataset({
      projectId: this.id,
      name: version.name,
      description: version.description,
      type: FILES_PROCESS,
      tags: tags.map((t) => t.value),
      files: version.files.map((f) => ({ path: f.name, data: f.bytes })),
    });
    onProgress?.(1);
    return created.id;
  }

  // Cirro marks an upload COMPLETED once it has seen every expected file; until then the
  // catalog passes the new version over. Past the wait the version still exists and still
  // opens (opening reads its files directly); it joins the map on a later visit. A status
  // that can't be read is asked for again: failing the save here would have it retried, as
  // a second dataset.
  private async untilCompleted(datasetId: string): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < COMPLETION_WAIT_MS) {
      const status = await this.cirro.data.datasets.getDataset({ projectId: this.id, datasetId }).then((d) => d.status, () => null);
      if (status === 'COMPLETED') return;
      if (status === 'FAILED') throw new Error('Cirro marked the new version\'s dataset as failed after its files were uploaded.');
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  datasetUrl(datasetId: string): string | null {
    if (!this.cirro.signedIn) return null;
    return `${this.cirro.tenant.url}/project/${this.projectOf(datasetId)}/dataset/${datasetId}`;
  }

  // A process the project can use: offered to every project, or linked to this one.
  private usable(p: Process): boolean {
    return !p.isArchived && (p.isTenantWide || p.linkedProjectIds.includes(this.id));
  }

  async pipelines(datasetId: string | null, purpose: PipelinePurpose): Promise<PipelineLink[]> {
    if (!this.cirro.signedIn) return [];
    const [processes, input] = await Promise.all([this.processMap(), datasetId ? this.reader.detail(this.projectOf(datasetId), datasetId) : null]);
    const launch = datasetId ? `${this.datasetUrl(datasetId)}/pipeline` : `${this.cirro.tenant.url}/project/${this.id}/pipeline`;
    return [...processes.values()]
      .filter((p) => this.usable(p) && p.executor !== 'INGEST' && (!input || p.parentProcessIds.includes(input.processId)))
      .filter((p) => PURPOSE[purpose].test(`${p.id} ${p.name}`) && !REFERENCE_BUILDER.test(p.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => ({ id: p.id, name: p.name, description: p.description, url: `${launch}/${p.id}` }));
  }

  async uploadTypes(stage: UploadStage): Promise<UploadType[]> {
    const processes = await this.processMap();
    const files = processes.get(FILES_PROCESS);
    // Refused the process list, the Files type is still the one every Cirro has.
    if (this.processesRefused) return [{ id: FILES_PROCESS, name: 'Files', requirements: null }];
    const specific = [...processes.values()]
      .filter((p) => this.usable(p) && p.executor === 'INGEST' && p.id !== FILES_PROCESS && UPLOAD[stage].test(`${p.id} ${p.name}`))
      // The shortest name first: the most general type (Images before CODEX Images (raw)).
      .sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
    return [...specific, ...(files ? [files] : [])]
      .map((p) => ({ id: p.id, name: p.name, requirements: p.fileRequirementsMessage || null }));
  }
}
