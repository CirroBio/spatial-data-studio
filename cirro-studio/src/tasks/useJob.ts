// One analysis at a time in a task panel: read its inputs, run it in the worker, show its
// progress from the first click, let the user cancel it, and keep the error if it fails.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { runInBlocks, type BlockArgs, type GeneBlocks, type GeneTestOp } from '../analysis/blocks';
import { runInWorker, type RunOptions } from '../analysis/client';
import type { OpArgs, OpName, OpResult } from '../analysis/ops';
import { describeError } from '../cirro/session';

export interface Job {
  running: boolean;
  progress: number;
  message: string;
  error: string | null;
  /** Shows the job as running, with `message`, while its inputs are read: reading a large
   * expression matrix takes a while. A failure there ends the job, so checks on the inputs
   * belong in that promise: once it resolves, only a run ends the job. */
  prepare: <T>(message: string, work: Promise<T>) => Promise<T>;
  /** Moves the progress bar while `prepare` waits, for a read that says how far it has got. */
  prepareProgress: (fraction: number) => void;
  run: <O extends OpName>(op: O, args: OpArgs<O>) => Promise<OpResult<O> | null>;
  /** `run` for a test of each gene, a block of genes to a worker. */
  testGenes: <O extends GeneTestOp>(op: O, expression: GeneBlocks, args: BlockArgs<O>) => Promise<OpResult<O> | null>;
  /** Shows the job as running while the page does `work`. Null when it fails, as the job's
   * error, or is cancelled. */
  work: <R>(work: (options: RunOptions) => Promise<R>) => Promise<R | null>;
  cancel: () => void;
}

/** `promise`, failing as soon as `signal` aborts: a read under way can't be stopped, but
 * nobody need wait for it. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    promise.then(resolve, reject);
  });
}

// The jobs under way on the page, for a control that would close their task and so stop them.
let runningJobs = 0;
const runningListeners = new Set<() => void>();
function countJob(change: 1 | -1) {
  runningJobs += change;
  runningListeners.forEach((l) => l());
}
const subscribeRunning = (l: () => void) => {
  runningListeners.add(l);
  return () => runningListeners.delete(l);
};
export const useAnalysisRunning = () => useSyncExternalStore(subscribeRunning, () => runningJobs > 0);

const IDLE = { running: false, progress: 0, message: '', error: null as string | null };

export function useJob(): Job {
  const [state, setState] = useState(IDLE);
  const abort = useRef<AbortController | null>(null);
  // The inputs are still being read; the run that follows reports its own progress.
  const preparing = useRef(false);
  // Leaving the task stops what it started, and what it would start next.
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
      abort.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!state.running) return;
    countJob(1);
    return () => countJob(-1);
  }, [state.running]);
  // Cancelled, or left behind by a later run, it never settles: the code waiting on it goes
  // no further, so what it was reading for doesn't start.
  const prepare = useCallback(<T,>(message: string, work: Promise<T>): Promise<T> => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    preparing.current = true;
    setState({ running: true, progress: 0, message, error: null });
    return new Promise((resolve, reject) => {
      work.then((value) => {
        if (!controller.signal.aborted) resolve(value);
      }, (e: unknown) => {
        if (controller.signal.aborted) return;
        preparing.current = false;
        setState(IDLE);
        reject(e);
      });
    });
  }, []);
  const prepareProgress = useCallback((progress: number) => {
    if (preparing.current) setState((s) => ({ ...s, progress }));
  }, []);
  const work = useCallback(async <R,>(steps: (options: RunOptions) => Promise<R>): Promise<R | null> => {
    if (left.current) return null;
    preparing.current = false;
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    // A later run aborts this one and owns the state from then on.
    const current = () => abort.current === controller;
    setState({ running: true, progress: 0, message: 'Starting', error: null });
    try {
      const result = await untilAborted(steps({
        signal: controller.signal,
        onProgress: (progress, message) => {
          if (current()) setState((s) => ({ ...s, progress, message }));
        },
      }), controller.signal);
      if (current()) setState({ running: false, progress: 1, message: '', error: null });
      return result;
    } catch (e) {
      if (current()) setState({ running: false, progress: 0, message: '', error: controller.signal.aborted ? null : describeError(e) });
      return null;
    }
  }, []);
  const run = useCallback(<O extends OpName>(op: O, args: OpArgs<O>) => work((options) => runInWorker(op, args, options)), [work]);
  const testGenes = useCallback(<O extends GeneTestOp>(op: O, expression: GeneBlocks, args: BlockArgs<O>) => (
    work((options) => runInBlocks(op, expression, args, options))
  ), [work]);
  const cancel = useCallback(() => {
    if (preparing.current) {
      preparing.current = false;
      setState(IDLE);
    }
    abort.current?.abort();
  }, []);
  return { ...state, prepare, prepareProgress, run, testGenes, work, cancel };
}
