// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useTileLoadProgress, type TileRequest } from './useTileLoadProgress';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('says why a part of the image is missing, until that part is read', async () => {
  const read = vi.fn(async () => ({}));
  const level = { getTile: read, getRaster: read };
  type Loader = NonNullable<Parameters<typeof useTileLoadProgress>[0]>;
  const loader = [level] as unknown as Loader;
  let progress!: ReturnType<typeof useTileLoadProgress>;
  function Probe() {
    progress = useTileLoadProgress(loader);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Probe)));
  const request = { x: 0, y: 0, selection: { c: 0 } };
  const settle = (reading: Promise<unknown>) => act(async () => {
    await reading.catch(() => {});
    await new Promise((done) => requestAnimationFrame(done));
  });

  read.mockRejectedValueOnce(new Error('its files are gone'));
  await settle(loader[0].getTile(request));
  expect(progress.error).toBe('its files are gone');
  await settle(loader[0].getTile({ ...request, x: 1 }));
  expect(progress.error).toBe('its files are gone');
  await settle(loader[0].getTile(request));
  expect(progress.error).toBeNull();

  read.mockRejectedValueOnce(new Error('out of view'));
  const ahead: TileRequest = { ...request, ahead: true };
  await settle(loader[0].getTile(ahead as typeof request));
  expect(progress.error).toBeNull();

  read.mockRejectedValueOnce(new Error('aborted'));
  await settle(loader[0].getTile({ ...request, signal: AbortSignal.abort() }));
  expect(progress.error).toBeNull();
  read.mockRejectedValueOnce(new Error('no overview'));
  await settle(loader[0].getRaster({ selection: { c: 0 } }));
  expect(progress.error).toBe('no overview');
  act(() => root.unmount());
});
