// @vitest-environment happy-dom
// Opening a checkpoint from the dialog.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useAppStore } from '../store/sessionStore';
import type { SessionSummary } from '../types';
import NewSessionDialog from './NewSessionDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LOADING = { id: 's1', name: 'liver-3f2a.sdata', status: 'loading' } as SessionSummary;
const loadIds: string[] = [];

vi.mock('../api', () => ({
  getDatasets: async () => ({ datasets: [{ name: 'liver', path: '/data/liver.sdata.zarr.zip', mtime: 0, size_mb: 1 }] }),
  createSession: async ({ load_id }: { load_id: string }) => {
    loadIds.push(load_id);
    return LOADING;
  },
}));

it('hands over a loaded session under the name saved in its file', async () => {
  const created = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(createElement(NewSessionDialog, { onClose: () => {}, onCreated: created })));
  const checkpoint = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('liver'))!;
  await act(async () => checkpoint.click());
  await act(async () => document.querySelector('form')!.requestSubmit());
  expect(loadIds).toHaveLength(1);

  const loaded = { ...LOADING, name: 'Liver, second look', status: 'ready' } as SessionSummary;
  const { upsertSession, setLoadProgress } = useAppStore.getState();
  await act(async () => {
    upsertSession(loaded);
    setLoadProgress({ load_id: loadIds[0], message: 'Ready', pct: null, done: true, status: 'ready' });
  });
  expect(created).toHaveBeenCalledExactlyOnceWith(loaded);
  await act(async () => root.unmount());
});
