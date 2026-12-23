import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useJob, type Job } from './useJob';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let job: Job;

beforeEach(() => {
  function Task() {
    job = useJob();
    return null;
  }
  root = createRoot(document.createElement('div'));
  act(() => root.render(createElement(StrictMode, null, createElement(Task))));
});
afterEach(() => act(() => root.unmount()));

/** A read a test settles when it chooses. */
function heldRead<T>() {
  let finish!: (value: T) => void;
  let fail!: (e: unknown) => void;
  const read = new Promise<T>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { read, finish, fail };
}

/** A task as the panels write one: read its inputs, run on them, keep the result. */
async function runTask(read: Promise<string>, kept: string[]) {
  const input = await job.prepare('Reading', read);
  const result = await job.work(async () => `result of ${input}`);
  if (result) kept.push(result);
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve)); });

describe('useJob', () => {
  it('runs on its inputs once they are read', async () => {
    const kept: string[] = [];
    const { read, finish } = heldRead<string>();
    act(() => void runTask(read, kept));
    expect(job).toMatchObject({ running: true, message: 'Reading' });
    act(() => job.prepareProgress(0.5));
    expect(job.progress).toBe(0.5);
    finish('a');
    await settle();
    expect(kept).toEqual(['result of a']);
    expect(job.running).toBe(false);
  });

  it('starts nothing once the task is left while its inputs are read', async () => {
    const kept: string[] = [];
    const { read, finish } = heldRead<string>();
    act(() => void runTask(read, kept));
    act(() => root.unmount());
    finish('a');
    await settle();
    expect(kept).toEqual([]);
  });

  it('starts nothing it is asked to once the task is left', async () => {
    act(() => root.unmount());
    const steps = vi.fn();
    expect(await job.work(steps)).toBeNull();
    expect(steps).not.toHaveBeenCalled();
  });

  it('runs only the second of two runs when the first was cancelled while reading', async () => {
    const kept: string[] = [];
    const first = heldRead<string>();
    const second = heldRead<string>();
    act(() => void runTask(first.read, kept));
    act(() => job.cancel());
    expect(job.running).toBe(false);
    act(() => void runTask(second.read, kept));
    first.finish('first');
    await settle();
    expect(kept).toEqual([]);
    expect(job).toMatchObject({ running: true, message: 'Reading' });
    second.finish('second');
    await settle();
    expect(kept).toEqual(['result of second']);
  });

  it('passes on a read that fails, unless it was cancelled', async () => {
    const failed = vi.fn();
    const first = heldRead<string>();
    act(() => void job.prepare('Reading', first.read).catch(failed));
    act(() => job.cancel());
    first.fail(new Error('cancelled read'));
    await settle();
    expect(failed).not.toHaveBeenCalled();

    const second = heldRead<string>();
    act(() => void job.prepare('Reading', second.read).catch(failed));
    second.fail(new Error('network'));
    await settle();
    expect(failed).toHaveBeenCalledWith(new Error('network'));
    expect(job.running).toBe(false);
  });
});
