// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../store/sessionStore';
import { useSSE } from './useSSE';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly CLOSED = 2;
  static last: FakeEventSource;
  readyState = FakeEventSource.CONNECTING;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { FakeEventSource.last = this; }
  addEventListener() {}
  close() {}
}

const RESYNC_MS = 2000;

let root: Root;
let server: Record<string, unknown>;
let asked: string[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  asked = [];
  server = {};
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    asked.push(path);
    return path in server ? Response.json(server[path]) : new Response('', { status: 404 });
  }));
  useAppStore.getState().setActiveSessionId('s1');
  useAppStore.getState().setBlockingJob({ id: 'save-1', label: 'Saving session…' });
  function Probe() {
    useSSE();
    return null;
  }
  root = createRoot(document.createElement('div'));
  act(() => root.render(createElement(Probe)));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const loseAndRegain = async () => {
  FakeEventSource.last.onerror!();
  FakeEventSource.last.onopen!();
  await vi.advanceTimersByTimeAsync(RESYNC_MS);
};

const messages = () => useAppStore.getState().notifications.map((n) => n.message);

describe('useSSE when the stream reconnects', () => {
  it('asks for nothing when it first opens', () => {
    FakeEventSource.last.onopen!();
    expect(asked).toEqual([]);
  });

  it('takes the overlay down when the job ended while out of touch', async () => {
    server['/api/sessions'] = { sessions: [{ id: 's1' }] };
    server['/api/sessions/s1/jobs/save-1'] = { status: 'completed' };
    await loseAndRegain();
    expect(useAppStore.getState().blockingJob).toBeNull();
    expect(asked).toContain('/api/sessions/s1');
    expect(useAppStore.getState().activeSessionId).toBe('s1');
  });

  it('keeps the overlay while the job still runs', async () => {
    server['/api/sessions'] = { sessions: [{ id: 's1' }] };
    server['/api/sessions/s1/jobs/save-1'] = { status: 'running' };
    await loseAndRegain();
    expect(asked).toContain('/api/sessions/s1/jobs/save-1');
    expect(useAppStore.getState().blockingJob?.id).toBe('save-1');
  });

  it('closes a session the server lost in a restart', async () => {
    server['/api/sessions'] = { sessions: [] };
    await loseAndRegain();
    expect(useAppStore.getState().activeSessionId).toBeNull();
    expect(useAppStore.getState().blockingJob).toBeNull();
    expect(messages()).toContainEqual(expect.stringContaining('no longer open'));
  });

  it('does the same from the polling fallback once a poll succeeds', async () => {
    server['/api/sessions'] = { sessions: [{ id: 's1' }] };
    server['/api/sessions/s1/jobs/save-1'] = { status: 'failed' };
    server['/api/events/poll'] = { last_id: 3, events: [] };
    FakeEventSource.last.readyState = FakeEventSource.CLOSED;
    FakeEventSource.last.onerror!();
    await vi.advanceTimersByTimeAsync(RESYNC_MS);
    expect(useAppStore.getState().blockingJob).toBeNull();
    expect(messages()).toContainEqual(expect.stringContaining('“Saving session…” failed'));
  });

  it('moves to the subset that replaced the session meanwhile', async () => {
    server['/api/sessions'] = { sessions: [{ id: 'child', parent_id: 's1' }] };
    const before = messages().length;
    await loseAndRegain();
    expect(useAppStore.getState().activeSessionId).toBe('child');
    expect(useAppStore.getState().blockingJob).toBeNull();
    expect(messages()).toHaveLength(before);
  });

  it('asks again when the first attempt fails', async () => {
    await loseAndRegain();
    expect(useAppStore.getState().blockingJob?.id).toBe('save-1');
    server['/api/sessions'] = { sessions: [{ id: 's1' }] };
    server['/api/sessions/s1/jobs/save-1'] = { status: 'completed' };
    await vi.advanceTimersByTimeAsync(RESYNC_MS);
    expect(useAppStore.getState().blockingJob).toBeNull();
  });

  it.each([
    [[{ id: 's2', status: 'ready' }], { done: true, status: 'ready' }],
    [[{ id: 's2', status: 'errored', error: 'corrupt' }], { done: true, status: 'errored', error: 'corrupt' }],
    [[], { done: true, status: 'errored', error: expect.stringContaining('restarted') }],
    [[{ id: 's2', status: 'loading' }], null],
  ])('tells the dialog waiting on a load what became of it: %j', async (sessions, progress) => {
    useAppStore.getState().setLoadProgress(null);
    useAppStore.getState().setAwaitedLoad({ load_id: 'load-1', session_id: 's2' });
    server['/api/sessions'] = { sessions };
    await loseAndRegain();
    if (progress) expect(useAppStore.getState().loadProgress).toMatchObject({ load_id: 'load-1', ...progress });
    else expect(useAppStore.getState().loadProgress).toBeNull();
    useAppStore.getState().setAwaitedLoad(null);
  });
});
