import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { Collection } from '../data/collection';
import type { DatasetRecord } from '../data/model';
import { useCatalog } from './catalog';

it.each([['public', 12], ['cirro', 4]] as const)('scans a %s project %i datasets at a time', async (kind, atOnce) => {
  const datasets = Array.from({ length: 30 }, (_, i) => ({ id: `d${i}`, createdAt: '' }) as DatasetRecord);
  const scan = vi.fn(() => new Promise<never>(() => {}));
  const collection = { kind, id: 'p', datasets: async () => datasets, worthScanning: () => true, scan } as unknown as Collection;
  function Probe() {
    useCatalog(collection);
    return null;
  }
  createRoot(document.createElement('div')).render(createElement(Probe));
  await vi.waitFor(() => expect(scan).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve));
  expect(scan).toHaveBeenCalledTimes(atOnce);
});
