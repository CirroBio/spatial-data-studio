import { FetchError, type Process } from '@cirrobio/api-client';
import { afterEach, expect, it, vi } from 'vitest';
import type { DataSource } from './cirro-publication';
import { DatasetReader } from './datasetReader';

const { dropped } = vi.hoisted(() => ({ dropped: { signing: 0 } }));
vi.mock('./cirro-publication', async (original) => ({
  ...await original<typeof import('./cirro-publication')>(),
  datasetFileUrl: async (_source: unknown, _project: string, _dataset: string, path: string) => {
    if (dropped.signing-- > 0) throw new FetchError(new TypeError('Failed to fetch'), 'The request failed');
    return `https://files.example/${path}`;
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('reads a file again when the connection drops, but not when the server refuses it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  const reader = new DatasetReader({} as DataSource);
  const fetched = vi.fn()
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(new Response(Uint8Array.of(1, 2)))
    .mockResolvedValueOnce(new Response('', { status: 403 }));
  vi.stubGlobal('fetch', fetched);
  const read = reader.readFile('p', 'd', 'table.csv');
  await vi.advanceTimersByTimeAsync(500);
  expect(await read).toEqual(Uint8Array.of(1, 2));
  await expect(reader.readFile('p', 'd', 'table.csv')).rejects.toThrow('HTTP 403');
  expect(fetched).toHaveBeenCalledTimes(3);
});

it('reads a file whose signing was what the network dropped', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  dropped.signing = 1;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(Uint8Array.of(1))));
  const read = new DatasetReader({} as DataSource).readFile('p', 'd', 'table.csv');
  await vi.advanceTimersByTimeAsync(500);
  expect(await read).toEqual(Uint8Array.of(1));
});

it('lists datasets while the processes that name them are read', async () => {
  const getDatasets = vi.fn(async () => ({
    data: [{ id: 'd1', name: 'Lung', processId: 'xenium', createdAt: '2026-01-01', tags: [], sourceDatasetIds: [] }], nextToken: '',
  }));
  const reader = new DatasetReader({ dataService: { datasets: { getDatasets } } } as unknown as DataSource);
  let name!: (processes: Map<string, Process>) => void;
  const listed = reader.list('p', new Promise((resolve) => { name = resolve; }));
  expect(getDatasets).toHaveBeenCalledTimes(1);
  name(new Map([['xenium', { name: 'Xenium' } as Process]]));
  expect((await listed).map((d) => d.processName)).toEqual(['Xenium']);
});
