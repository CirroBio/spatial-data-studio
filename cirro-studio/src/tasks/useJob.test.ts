import { createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeWorker } from '../analysis/fakeWorker';
import { randomCounts } from '../analysis/testData';
import { useJob, type Job } from './useJob';

let root: Root;
let job: Job;

beforeEach(async () => {
  FakeWorker.instances = [];
  FakeWorker.respond = true;
  vi.stubGlobal('Worker', FakeWorker);
  let seen: Job | null = null;
  function Probe() {
    seen = useJob();
    return null;
  }
  root = createRoot(document.createElement('div'));
  root.render(createElement(StrictMode, null, createElement(Probe)));
  await vi.waitFor(() => expect(seen).toBeTruthy());
  await new Promise((resolve) => setTimeout(resolve));
  job = seen!;
});

afterEach(() => vi.unstubAllGlobals());

const matrix = randomCounts(50, 5, 0.5, 1);

it('runs once its inputs are read', async () => {
  await job.prepare('Reading', Promise.resolve());
  expect(await job.run('scoreGenes', { matrix, genes: [0] })).toHaveLength(50);
});

it('starts nothing once its task is left, though the inputs were still being read', async () => {
  let land!: () => void;
  const reading = job.prepare('Reading', new Promise<void>((resolve) => { land = resolve; }));
  root.unmount();
  land();
  await reading;
  expect(await job.run('scoreGenes', { matrix, genes: [0] })).toBeNull();
  expect(FakeWorker.instances).toHaveLength(0);
});
