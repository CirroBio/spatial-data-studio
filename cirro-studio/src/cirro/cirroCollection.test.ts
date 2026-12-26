import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Executor, type Process } from '@cirrobio/api-client';
import type { NewVersion } from '../data/collection';
import type { DatasetRecord } from '../data/model';
import { CirroCollection } from './cirroCollection';
import type { CirroSession } from './session';

// This browser's saved versions, in memory: the tests have no IndexedDB.
const savedInBrowser: { projectId: string; name: string }[] = [];
vi.mock('../data/browserStore', () => ({
  listBrowserDatasets: async () => [],
  saveInBrowser: async (projectId: string, v: { name: string }) => {
    savedInBrowser.push({ projectId, name: v.name });
    return `saved-${savedInBrowser.length}`;
  },
  browserRecord: () => null,
  browserFile: async () => new Uint8Array(),
  browserListing: async () => [],
}));
beforeEach(() => {
  savedInBrowser.length = 0;
});

// Each file sent to storage, in place of an S3 upload.
const uploadedFiles: { bucket: string; path: string; name: string }[] = [];
vi.mock('@cirrobio/sdk', async (importOriginal) => ({
  ...await importOriginal<typeof import('@cirrobio/sdk')>(),
  uploadFile: ({ bucket, path, file }: { bucket: string; path: string; file: File }) => ({
    done: async () => { uploadedFiles.push({ bucket, path, name: file.name }); },
  }),
}));
beforeEach(() => {
  uploadedFiles.length = 0;
});

const PROJECT = 'project-1';

// Named after processes in a real Cirro, where the IDs differ between tenants.
function process(id: string, name: string, more: Partial<Process> = {}): Process {
  return {
    id, name, description: `${name}.`, dataType: '', executor: Executor.Nextflow, childProcessIds: [], parentProcessIds: [],
    linkedProjectIds: [], isTenantWide: true, allowMultipleSources: false, usesSampleSheet: false, requiresInternet: false,
    executionModes: [], isArchived: false, tags: [], ...more,
  };
}

const PROCESSES = [
  process('process-convert-vsi-1-0', 'Convert Image to OME-TIFF'),
  process('process-hutch-spaceranger-count-1-0', 'Analyze Visium Spatial Transcriptomics'),
  process('process-hutch-spaceranger-mkref-1-0', 'Build SpaceRanger Reference'),
  process('xeniumranger-resegment-1-0', 'Resegment Cells (Xenium Ranger)'),
  process('proseg-resegment-1-0', 'Resegment Cells (Proseg)'),
  process('process-cirro-spatial-data-studio-1-0', 'Analyze Spatial Data (Spatial Data Studio)'),
  process('process-nf-core-sopa-1-0-1', 'Spatial Omics Analysis (nf-core/sopa)'),
  process('process-cirro-cellpose-1_0', 'Segment Cells (Cellpose)', { isArchived: true }),
  process('their-stardist', 'Segment Cells (StarDist)', { isTenantWide: false, linkedProjectIds: ['another-project'] }),
  process('our-stardist', 'Segment Cells (StarDist)', { isTenantWide: false, linkedProjectIds: [PROJECT] }),
  process('xenium', 'Spatial Transcriptomics (Xenium)', { executor: Executor.Ingest, fileRequirementsMessage: 'An experiment.xenium file.' }),
  process('cosmx', 'CosMx Single-Cell Imaging', { executor: Executor.Ingest }),
  process('codex_raw', 'CODEX Images (raw)', { executor: Executor.Ingest }),
  process('images', 'Images', { executor: Executor.Ingest }),
  process('custom_dataset', 'Files', { executor: Executor.Ingest }),
  process('spatialdata_zarr', 'SpatialData (Zarr)', { executor: Executor.Ingest }),
  process('paired_dnaseq', 'Paired DNAseq (FASTQ)', { executor: Executor.Ingest }),
];

const session = {
  signedIn: true,
  tenant: { id: 'dev', name: 'Cirro (dev)', url: 'https://dev.cirro.bio' },
  data: { processes: { getProcesses: async () => PROCESSES } },
} as unknown as CirroSession;

const collection = () => new CirroCollection(session, PROJECT, 'Project', 'write');

describe('CirroCollection, adding data', () => {
  it('lists the pipelines that make each stage, launched from the project', async () => {
    const names = async (stage: 'images' | 'runs' | 'spatial') => (await collection().pipelines(null, stage)).map((p) => p.id);
    expect(await names('images')).toEqual(['process-convert-vsi-1-0']);
    // A reference builder matches by name but makes no data.
    expect(await names('runs')).toEqual(['process-hutch-spaceranger-count-1-0', 'xeniumranger-resegment-1-0']);
    // The archived pipeline and the one linked to another project are left out.
    expect(await names('spatial')).toEqual([
      'process-cirro-spatial-data-studio-1-0', 'proseg-resegment-1-0', 'our-stardist', 'process-nf-core-sopa-1-0-1',
    ]);
    const [convert] = await collection().pipelines(null, 'images');
    expect(convert).toEqual({
      id: 'process-convert-vsi-1-0', name: 'Convert Image to OME-TIFF', description: 'Convert Image to OME-TIFF.',
      url: 'https://dev.cirro.bio/project/project-1/pipeline/process-convert-vsi-1-0',
    });
  });

  it('offers each stage its own data types first, then Files', async () => {
    expect(await collection().uploadTypes('runs')).toEqual([
      { id: 'cosmx', name: 'CosMx Single-Cell Imaging', requirements: null },
      { id: 'xenium', name: 'Spatial Transcriptomics (Xenium)', requirements: 'An experiment.xenium file.' },
      { id: 'custom_dataset', name: 'Files', requirements: null },
    ]);
    // The general type comes before the specific ones.
    expect((await collection().uploadTypes('images')).map((t) => t.id)).toEqual(['images', 'codex_raw', 'custom_dataset']);
    expect((await collection().uploadTypes('spatial')).map((t) => t.id)).toEqual(['spatialdata_zarr', 'custom_dataset']);
  });

  it('asks for the data types again after Cirro failed to list them', async () => {
    const getProcesses = vi.fn().mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValue(PROCESSES);
    const failing = new CirroCollection({ ...session, data: { processes: { getProcesses } } } as unknown as CirroSession, PROJECT, 'Project', 'write');
    await expect(failing.uploadTypes('spatial')).rejects.toThrow('Failed to fetch');
    expect((await failing.uploadTypes('spatial')).map((t) => t.id)).toEqual(['spatialdata_zarr', 'custom_dataset']);
  });
});

describe('CirroCollection, a project the user can only read', () => {
  const version: NewVersion = { name: 'v', description: '', files: [], sourceIds: [], note: { what: '', parameters: {} } };
  const refusing = (upload: () => Promise<never>) => new CirroCollection({
    ...session, data: { ...session.data, datasets: { uploadDataset: upload } },
  } as unknown as CirroSession, PROJECT, 'Project', 'write');

  it('saves versions in this browser', async () => {
    const readOnly = new CirroCollection(session, PROJECT, 'Project', 'read');
    expect(readOnly.saveTarget).toBe('this browser');
    expect(await readOnly.saveVersion(version)).toEqual({ datasetId: 'saved-1', notice: null });
    expect(savedInBrowser).toEqual([{ projectId: PROJECT, name: 'v' }]);
  });

  it('learns it from a refused save, and saves in this browser instead', async () => {
    const c = refusing(async () => {
      throw Object.assign(new Error('Not allowed to CREATE_DATASET on project project-1'), { errorCode: 403, errors: [] });
    });
    const { notice } = await c.saveVersion(version);
    expect(notice).toMatch(/saved in this browser/);
    expect(c.access).toBe('read');
    expect(c.saveTarget).toBe('this browser');
  });

  it('passes on any other failure', async () => {
    const c = refusing(async () => {
      throw Object.assign(new Error('Service unavailable'), { errorCode: 503, errors: [] });
    });
    await expect(c.saveVersion(version)).rejects.toThrow('Service unavailable');
    expect(c.access).toBe('write');
  });
});

describe('CirroCollection, saving a version to the project', () => {
  const PARENT = 'parent-1';
  const parent = {
    id: PARENT, name: 'Lung', description: '', processId: 'custom_dataset', status: 'COMPLETED', createdAt: new Date('2026-11-01'), createdBy: 'jdoe',
    tags: [{ value: 'folder://Lung study' }, { value: 'unrelated' }], sourceDatasetIds: [],
  };
  const version: NewVersion = {
    name: 'Lung · clusters', description: 'Leiden clusters.',
    files: [{ name: 'overlay/zarr.json', bytes: new TextEncoder().encode('{}') }, { name: 'version.json', bytes: new TextEncoder().encode('{}') }],
    sourceIds: [PARENT], note: { what: 'Clustered the cells.', parameters: { resolution: 1 } },
  };

  it('creates the dataset, uploads its files, notes it, and waits for Cirro to finish it', async () => {
    vi.useFakeTimers();
    try {
      const steps: string[] = [];
      // The dataset as read for the upload's credentials, then three times while waiting,
      // the first of them lost to the network.
      const statuses = ['PENDING', null, 'PENDING', 'COMPLETED'];
      const calls = {
        uploadDataset: vi.fn(async () => { steps.push('create'); return { id: 'new-1', bucket: 'project-bucket', uploadPath: 'datasets/new-1/data/' }; }),
        getDataset: vi.fn(async () => {
          const status = statuses.shift();
          if (status === null) throw new TypeError('Failed to fetch');
          return { id: 'new-1', s3: 's3://project-bucket/datasets/new-1', status: status ?? 'COMPLETED' };
        }),
        getProjectAccessCredentials: vi.fn(async () => { steps.push('credentials'); return { accessKeyId: 'k', secretAccessKey: 's', sessionToken: 't' }; }),
        createDiscussion: vi.fn(async () => { steps.push('note'); return { id: 'note-1' }; }),
        postMessage: vi.fn(async () => ({})),
      };
      const c = new CirroCollection({
        ...session,
        username: 'jdoe',
        displayName: 'jdoe',
        data: {
          ...session.data,
          datasets: { getDatasets: async () => ({ data: [parent], nextToken: '' }), getDataset: calls.getDataset, uploadDataset: calls.uploadDataset },
          feed: { createDiscussion: calls.createDiscussion, postMessage: calls.postMessage },
        },
        files: { getProjectAccessCredentials: calls.getProjectAccessCredentials },
        gallery: null,
      } as unknown as CirroSession, PROJECT, 'Project', 'write');
      const progress: number[] = [];
      const saving = c.saveVersion(version, (f) => progress.push(f));
      await vi.advanceTimersByTimeAsync(4000);
      expect(await saving).toEqual({ datasetId: 'new-1', notice: null });

      expect(calls.uploadDataset.mock.calls).toEqual([[{
        projectId: PROJECT,
        uploadDatasetRequest: {
          name: 'Lung · clusters',
          description: 'Leiden clusters.',
          processId: 'custom_dataset',
          expectedFiles: ['overlay/zarr.json', 'version.json'],
          // The app's tag, and the parent's folder.
          tags: [expect.objectContaining({ value: 'spatial-data-studio' }), { key: '', value: 'folder://Lung study' }],
        },
      }]]);
      expect(uploadedFiles).toEqual([
        { bucket: 'project-bucket', path: 'datasets/new-1/data/overlay/zarr.json', name: 'zarr.json' },
        { bucket: 'project-bucket', path: 'datasets/new-1/data/version.json', name: 'version.json' },
      ]);
      expect(progress.at(-1)).toBe(1);
      expect(steps).toEqual(['create', 'credentials', 'note']);
      expect(calls.createDiscussion).toHaveBeenCalledWith(expect.objectContaining({
        discussionInput: expect.objectContaining({ entity: { type: 'DATASET', id: 'new-1' }, projectId: PROJECT }),
      }));
      expect(calls.postMessage.mock.calls[0]).toEqual([{ discussionId: 'note-1', messageInput: { message: expect.stringMatching(/- Lung \(parent-1\)/) } }]);
      expect(calls.getDataset).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('CirroCollection, inside the gallery', () => {
  const PARENT = 'parent-1';
  const parent = {
    id: PARENT, name: 'Lung', description: '', processId: 'custom_dataset', status: 'COMPLETED', createdAt: new Date('2026-11-01'), createdBy: 'jdoe',
    tags: [{ value: 'folder://Lung study' }, { value: 'unrelated' }], sourceDatasetIds: [],
  };
  const version: NewVersion = {
    name: 'Lung · clusters', description: 'Leiden clusters.',
    files: [{ name: 'overlay/zarr.json', bytes: new TextEncoder().encode('{}') }, { name: 'version.json', bytes: new TextEncoder().encode('{}') }],
    sourceIds: [PARENT], note: { what: 'Clustered the cells.', parameters: { resolution: 1 } },
  };

  function inGallery(createDataset: () => Promise<unknown>, statuses: string[] = ['COMPLETED']) {
    const calls = {
      createDataset: vi.fn(createDataset),
      getDataset: vi.fn(async () => ({ status: statuses.shift() ?? 'COMPLETED' })),
      uploadDataset: vi.fn(),
      createDiscussion: vi.fn(async () => ({ id: 'note-1' })),
      postMessage: vi.fn(async () => ({})),
    };
    const c = new CirroCollection({
      ...session,
      username: 'jdoe',
      displayName: 'jdoe',
      data: {
        ...session.data,
        datasets: { getDatasets: async () => ({ data: [parent], nextToken: '' }), getDataset: calls.getDataset, uploadDataset: calls.uploadDataset },
        feed: { createDiscussion: calls.createDiscussion, postMessage: calls.postMessage },
      },
      gallery: { createDataset: calls.createDataset, openWorkspace: vi.fn() },
    } as unknown as CirroSession, PROJECT, 'Project', 'write');
    return { c, calls };
  }

  it('saves a version with the gallery\'s createDataset, notes it, and waits for Cirro to finish it', async () => {
    vi.useFakeTimers();
    try {
      const { c, calls } = inGallery(async () => ({ id: 'new-1' }), ['PENDING', 'COMPLETED']);
      const saving = c.saveVersion(version);
      await vi.advanceTimersByTimeAsync(4000);
      expect(await saving).toEqual({ datasetId: 'new-1', notice: null });
      expect(calls.createDataset).toHaveBeenCalledTimes(1);
      expect(calls.createDataset.mock.calls[0]).toEqual([{
        projectId: PROJECT,
        name: 'Lung · clusters',
        description: 'Leiden clusters.',
        type: 'custom_dataset',
        // The app's tag, and the parent's folder, as plain text tags.
        tags: ['spatial-data-studio', 'folder://Lung study'],
        files: [{ path: 'overlay/zarr.json', data: version.files[0].bytes }, { path: 'version.json', data: version.files[1].bytes }],
      }]);
      expect(calls.createDiscussion).toHaveBeenCalledWith(expect.objectContaining({
        discussionInput: expect.objectContaining({ entity: { type: 'DATASET', id: 'new-1' }, projectId: PROJECT }),
      }));
      expect(calls.postMessage.mock.calls[0]).toEqual([{ discussionId: 'note-1', messageInput: { message: expect.stringMatching(/- Lung \(parent-1\)/) } }]);
      expect(calls.uploadDataset).not.toHaveBeenCalled();
      expect(calls.getDataset).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('saves in this browser when Cirro refuses the new dataset', async () => {
    const { c } = inGallery(async () => {
      throw Object.assign(new Error('Not allowed to CREATE_DATASET'), { code: 'no-permission' });
    });
    expect((await c.saveVersion(version)).notice).toMatch(/saved in this browser/);
    expect(c.access).toBe('read');
  });

  it('passes on the user\'s no', async () => {
    const { c } = inGallery(async () => {
      throw Object.assign(new Error('You didn\'t allow it.'), { code: 'denied' });
    });
    await expect(c.saveVersion(version)).rejects.toThrow('You didn\'t allow it.');
    expect(c.access).toBe('write');
  });

  it('links into Cirro\'s web app at the address the gallery gives', async () => {
    const { c } = inGallery(async () => ({ id: 'new-1' }));
    expect(c.datasetUrl(PARENT)).toBe(`https://dev.cirro.bio/project/${PROJECT}/dataset/${PARENT}`);
  });
});

describe('CirroCollection, the catalog inside the gallery', () => {
  const dataset: DatasetRecord = {
    id: 'd1', name: 'Lung', description: '', processId: 'custom_dataset', processName: 'Files', status: 'COMPLETED',
    createdAt: '2026-11-01T00:00:00.000Z', createdBy: 'jdoe', tags: [], folders: [], sourceIds: [], share: null,
  };

  function withSheet(gallery: boolean) {
    const insertSheetData = vi.fn(async () => ({}));
    const c = new CirroCollection({
      ...session,
      sheetsEnabled: true,
      tenantId: 'tenant-dev',
      data: {
        ...session.data,
        sheets: {
          getSheets: async () => [{ id: 'sheet-1', namespaceName: 'spatial_data_studio', tableName: 'catalog', sheetType: 'TABLE' }],
          querySheetData: async () => ({ columns: [], rows: [], totalRowCount: 0 }),
          insertSheetData,
        },
        datasets: { getDatasetManifest: async () => ({ domain: '', files: [{ path: 'data/lung.zarr.zip', size: 10 }], totalFiles: 1 }) },
      },
      gallery: gallery ? { createDataset: vi.fn(), openWorkspace: vi.fn() } : null,
    } as unknown as CirroSession, PROJECT, 'Project', 'write');
    return { c, insertSheetData };
  }

  it('reads the catalog while the datasets are listed', async () => {
    const querySheetData = vi.fn(async () => ({ columns: [], rows: [], totalRowCount: 0 }));
    const c = new CirroCollection({
      ...session,
      sheetsEnabled: true,
      data: {
        ...session.data,
        sheets: {
          getSheets: async () => [{ id: 'sheet-1', namespaceName: 'spatial_data_studio', tableName: 'catalog', sheetType: 'TABLE' }],
          querySheetData,
        },
        datasets: { getDatasets: () => new Promise(() => {}) },
      },
    } as unknown as CirroSession, PROJECT, 'Project', 'write');
    void c.datasets();
    await vi.waitFor(() => expect(querySheetData).toHaveBeenCalledTimes(1));
  });

  it('doesn\'t write what opening a project found until the user saves into it', async () => {
    vi.useFakeTimers();
    try {
      const inside = withSheet(true);
      await inside.c.scan(dataset);
      await vi.advanceTimersByTimeAsync(2000);
      expect(inside.insertSheetData).not.toHaveBeenCalled();

      const standalone = withSheet(false);
      await standalone.c.scan(dataset);
      await vi.advanceTimersByTimeAsync(2000);
      expect(standalone.insertSheetData).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
