import { expect, it, vi } from 'vitest';
// The project loads this when first read; loaded here, it can't outlast the wait below.
import '../cirro/datasetReader';
import { PublicProject } from './publicProject';

const calls = vi.hoisted(() => ({
  getDatasets: vi.fn(async () => ({ data: [], nextToken: '' })),
  getProcesses: vi.fn(() => new Promise<never>(() => {})),
}));

vi.mock('../cirro/cirro-publication', () => ({
  createPublicationDataSource: () => ({
    dataService: { datasets: { getDatasets: calls.getDatasets }, processes: { getProcesses: calls.getProcesses } },
  }),
}));

it("asks for a publication's datasets and processes together", async () => {
  const project = new PublicProject({ kind: 'publication', url: 'https://b.example/lab', id: 'p', name: 'Lab', description: '' });
  void project.datasets();
  await vi.waitFor(() => expect(calls.getProcesses).toHaveBeenCalledTimes(1));
  expect(calls.getDatasets).toHaveBeenCalledTimes(1);
});
