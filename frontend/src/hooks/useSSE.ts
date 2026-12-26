import { useEffect, useRef } from 'react';
import { useAppStore } from '../store/sessionStore';
import { getJobStatus, getSessions, pollEvents } from '../api';
import type {
  JobQueuedEvent,
  JobStartedEvent,
  JobCompletedEvent,
  JobFailedEvent,
  JobLogEvent,
  PlotDrawnEvent,
  PlotInvalidatedEvent,
  DisplayUpdatedEvent,
  SessionCreatedEvent,
  SessionRemovedEvent,
  SessionLoadingEvent,
  ResourceSample,
  MemoryWarningEvent,
  PresenceView,
} from '../types';

import { editBlockReason } from '../lib/presence';

// Poll cadence for the fallback below. Matches the read-retry cadence elsewhere
// (fetchWhenIdle); the fallback only runs where SSE is blocked, so a few seconds
// of latency is the accepted trade for updates arriving at all.
const POLL_INTERVAL_MS = 2000;

/** Subscribes to the backend's event stream. `enabled` is false in serverless
 * (checkpoint) mode, where there is no backend and nothing can change. */
export function useSSE(enabled = true): void {
  const {
    upsertSession,
    setResourceSample,
    updateDataVersions,
    updateDisplay,
    addActiveJob,
    removeActiveJob,
    addQueuedEntry,
    setEntryStatus,
    setSessionState,
    refreshSessionState,
    refreshShapeAnnotations,
    resolveShapeJob,
    pushNotification,
    setActiveSessionId,
    setSessions,
    removeSession,
    refreshCirroUploads,
    setLoadProgress,
    appendLoadLog,
    appendJobLog,
    clearJobLog,
    setPresence,
    setBlockingJob,
  } = useAppStore.getState();

  // Last event id processed, kept across effect re-runs so the polling fallback
  // resumes where it left off — the JSON mirror of SSE's Last-Event-ID resume —
  // instead of re-baselining and dropping events.
  const cursor = useRef<number | undefined>(undefined);

  // Debounces the full-session refetch that job.completed/job.failed/plot.drawn/
  // plot.invalidated each trigger to reconcile fields the event itself doesn't carry
  // (queue view, obs/obsm field list, compute-history detail). Status badges and
  // data_versions already update instantly from the event payload, so delaying the
  // catch-up refetch by one tick is invisible to the user — but it collapses a
  // back-to-back batch (a recipe's N queued steps, or run-all) into one request
  // instead of N, each of which can land on another step's commit and wait for its
  // write lock.
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  function scheduleRefresh(sessionId: string) {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => { void refreshSessionState(sessionId); }, 250);
  }

  useEffect(() => {
    if (!enabled) return;
    let lastMemoryWarnAt = 0;

    // Session gating reads the store at event time, never the effect closure: closing
    // over activeSessionId would put it in the dependency array, and recreating the
    // EventSource on every session switch opens a fresh connection that sends no
    // Last-Event-ID (browsers only send it on auto-reconnect), silently dropping any
    // events published during the gap.
    const activeSession = () => useAppStore.getState().activeSessionId;

    // One handler per event type, driven identically by the SSE stream and by the
    // polling fallback. Data arrives already parsed (JSON.parse for SSE frames,
    // native JSON for the poll), so each handler just narrows the payload type.
    const handlers: Record<string, (data: unknown) => void> = {
      'session.created': (data) => {
        upsertSession((data as SessionCreatedEvent).summary);
      },

      // A session's summary changed after creation — most importantly its status
      // flipping loading -> ready/errored once an async load / read bootstrap
      // finishes. upsertSession replaces the row by id, so the picker's status
      // updates live without a page reload. Same payload shape as session.created.
      'session.updated': (data) => {
        const summary = (data as SessionCreatedEvent).summary;
        upsertSession(summary);
        // This fires on a status transition (loading -> ready/errored). If it's the
        // session currently being viewed (e.g. the user switched to it while it loaded),
        // refetch its state so the loading view resolves to the canvas or the error.
        if (summary.id === activeSession()) void refreshSessionState(summary.id);
      },

      // Progress of an asynchronous checkpoint load (Session._run_load, on the session's
      // worker), routed by the client-minted load_id rather than the session id. The
      // New Session dialog mints the load_id, subscribes via the store, and clears it.
      // A `log` chunk is the reader's live output (appended); a milestone event (no
      // `log`) carries the stage message/pct.
      'session.loading': (data) => {
        const d = data as SessionLoadingEvent;
        if (d.log != null) appendLoadLog(d.log);
        else setLoadProgress(d);
      },

      // Live log lines from a running reader (read bootstrap). Session-gated like the
      // other job events so another session's import never streams into this viewer.
      'job.log': (data) => {
        const d = data as JobLogEvent;
        if (d.session_id !== activeSession()) return;
        appendJobLog(d.job_id, d.chunk);
      },

      // A session another user (or a subset eviction) closed drops out of everyone's
      // list. reason==="subset" means the parent's own viewers are being moved to the
      // child by the job.completed(child_id) handler, so don't null/notify them here.
      'session.removed': (data) => {
        const d = data as SessionRemovedEvent;
        removeSession(d.session_id);
        if (d.reason !== 'subset' && d.session_id === activeSession()) {
          setActiveSessionId(null);
          setSessionState(null);
          pushNotification(d.warning
            ? { kind: 'error', message: `This session was saved and closed. ${d.warning}` }
            : { kind: 'info', message: 'This session was closed.' });
        }
      },

      // Show the row immediately from the event itself rather than from a refetch.
      // GET /api/sessions/{id} takes the session read lock: a job computes without
      // the write lock and takes it only to commit, but whatever holds it when the
      // refetch arrives — an earlier job's commit (minutes when it adopts and re-tiles
      // an object), a save, a checkpoint load — makes that read wait, then 503 and
      // retry. The event is already here. Insert on queued, flip to running on
      // started, and let the terminal events below refetch to reconcile the full
      // record. Job tracking is scoped to the active session so another session's
      // activity never spins this viewer's UI.
      'job.queued': (data) => {
        const d = data as JobQueuedEvent;
        if (d.session_id !== activeSession()) return;
        addActiveJob(d.job_id);
        if (d.effect_class) {
          const desc = d.descriptor as { namespace: string; function: string; params?: Record<string, unknown> };
          addQueuedEntry(d.effect_class, {
            id: d.job_id, namespace: desc.namespace, function: desc.function, params: desc.params ?? {},
          });
        }
      },

      'job.started': (data) => {
        const d = data as JobStartedEvent;
        if (d.session_id !== activeSession()) return;
        addActiveJob(d.job_id);
        setEntryStatus(d.job_id, 'running');
      },

      'job.completed': (data) => {
        const d = data as JobCompletedEvent;
        removeActiveJob(d.job_id);
        // The full log is now fetchable from the store; drop the live buffer.
        clearJobLog(d.job_id);
        // Save, the persisted transform edit, and lasso subset all block the UI behind
        // the blocking overlay; clear it once the matching job lands (this is always the
        // viewer's own job, keyed by job_id, so it's not session-gated).
        if (useAppStore.getState().blockingJob?.id === d.job_id) {
          setBlockingJob(null);
        }
        // Everything below reflects a change to a specific session; only apply it to a
        // viewer who is actually looking at that session so another user's work never
        // moves this viewer, re-renders their canvas, or toasts at them.
        if (d.session_id !== activeSession()) return;
        updateDataVersions(d.data_versions);
        // Flip the row to its terminal status from the event, not the refetch below:
        // that refetch is debounced, and in a back-to-back queue (recipe / run-all)
        // the read it makes can still wait on the read lock behind a later step's
        // commit — so without this the finished row would keep showing "running"
        // after it ended.
        if (d.kind === 'compute') setEntryStatus(d.job_id, 'completed');
        // Save runs as a background job with no visible result; confirm it finished.
        // A changed transform is saved too, and is confirmed only when it left something out.
        if (d.warning) {
          pushNotification({ kind: 'error', message: `Session saved. ${d.warning}` });
        } else if (d.kind === 'save') {
          pushNotification({ kind: 'info', message: 'Session saved.' });
        }
        // A lasso subset produces a child session and evicts the parent: move the
        // parent's viewers to the child and refresh the list. session.removed prunes
        // the evicted parent from every other viewer's list.
        if (d.child_id) {
          setActiveSessionId(d.child_id);
          getSessions().then(({ sessions }) => setSessions(sessions)).catch(console.error);
          return;
        }
        // Shape-annotation geometry lives in sdata.shapes, not app_state, so a
        // job.completed for it needs its own refetch alongside the session-state one.
        // Clear this shape's locally-owned mark first so the refetch adopts the now-
        // persisted server copy instead of preserving the stale optimistic one.
        if (d.kind === 'shape_annotate') {
          resolveShapeJob(d.job_id);
          void refreshShapeAnnotations(d.session_id);
        }
        scheduleRefresh(d.session_id);
      },

      'job.failed': (data) => {
        const d = data as JobFailedEvent;
        removeActiveJob(d.job_id);
        clearJobLog(d.job_id);
        if (useAppStore.getState().blockingJob?.id === d.job_id) {
          setBlockingJob(null);
        }
        // Surface the error so the user isn't left with a silently-closed form and no
        // feedback — but only to the viewer of that session, so another user's failure
        // doesn't toast here.
        if (d.session_id !== activeSession()) return;
        // Failed jobs stay in history as deletable rows (audit-log model, DESIGN §6.1),
        // so flip the row from the event rather than waiting on a refetch that may be
        // blocked behind the next job's write lock.
        setEntryStatus(d.job_id, 'failed');
        const prefix = d.source ? `[${d.source} @ ${d.timestamp}] ` : '';
        pushNotification({ kind: 'error', message: `${prefix}${d.error ?? 'unknown error'}` });
        // Shape edits/deletes apply optimistically to local state before the job runs;
        // if it failed, drop this shape's locally-owned mark and re-read the authoritative
        // geometry so the canvas doesn't keep a change (or deletion) that never persisted.
        if (d.kind === 'shape_annotate') {
          resolveShapeJob(d.job_id);
          void refreshShapeAnnotations(d.session_id);
        }
        scheduleRefresh(d.session_id);
      },

      // Cirro upload isn't tied to a session (it uploads selected checkpoint files),
      // so this is NOT session-gated — the toast reaches the user who started the
      // upload even after switching sessions. The event carries no payload on
      // purpose: upload rows name a Cirro project and dataset, and this bus is
      // broadcast to every client, so each one re-fetches its own rows instead
      // (backend: UploadQueue). Toasts come from diffing those rows.
      'cirro.upload.state': () => { void refreshCirroUploads(); },

      'plot.drawn': (data) => {
        const d = data as PlotDrawnEvent;
        if (d.session_id === activeSession()) {
          setEntryStatus(d.plot_id, 'drawn');
          scheduleRefresh(d.session_id);
        }
      },

      'plot.invalidated': (data) => {
        const d = data as PlotInvalidatedEvent;
        if (d.session_id === activeSession()) {
          d.plot_ids.forEach((id) => setEntryStatus(id, 'invalidated'));
          scheduleRefresh(d.session_id);
        }
      },

      'display.updated': (data) => {
        const d = data as DisplayUpdatedEvent;
        // Same-session viewers see the lock holder's encoding edits live (real
        // collaboration); a viewer of another session must not have their displays
        // touched. A viewer without the lock has their own local display settings
        // (the PUT is skipped), so leave those alone rather than snapping their canvas
        // to the holder's — that divergence is the point of view-only access.
        const store = useAppStore.getState();
        if (d.session_id === store.activeSessionId && !editBlockReason(store.sessionState, store.presence)) {
          updateDisplay(d.spec);
        }
      },

      // Who is viewing what, and who holds each session's edit lock. Published only when
      // the picture actually changes, so this is not a per-heartbeat event.
      'presence.updated': (data) => {
        setPresence((data as PresenceView).sessions);
      },

      'resource.sample': (data) => {
        setResourceSample(data as ResourceSample);
      },

      // Backend memory pressure: a job held at the admission boundary, or a store opened
      // read-only because its app_state schema is newer. Throttled, since a held job
      // re-publishes every retry until the pressure clears.
      'memory.warning': (data) => {
        if (Date.now() - lastMemoryWarnAt < 10000) return;
        lastMemoryWarnAt = Date.now();
        pushNotification({ kind: 'info', message: (data as MemoryWarningEvent).message });
      },
    };

    // Set while the server is out of reach. What it published meanwhile may be gone when it
    // answers again: its ring of recent events is finite, and a restart empties it (and
    // closes the sessions it held).
    let outOfTouch = false;
    let stopped = false;

    async function resync() {
      const { activeSessionId: id, blockingJob, activeJobIds, awaitedLoad } = useAppStore.getState();
      const { sessions } = await getSessions();
      setSessions(sessions);
      if (awaitedLoad) {
        const loaded = sessions.find((s) => s.id === awaitedLoad.session_id);
        if (loaded?.status !== 'loading') {
          setLoadProgress({
            load_id: awaitedLoad.load_id, message: null, pct: null, done: true,
            status: loaded?.status === 'ready' ? 'ready' : 'errored',
            error: loaded ? loaded.error ?? undefined : 'The server restarted before the checkpoint had loaded.',
          });
        }
      }
      if (!id || activeSession() !== id) return;
      if (!sessions.some((s) => s.id === id)) {
        setBlockingJob(null);
        // A lasso subset replaces the session it was made from.
        const child = sessions.find((s) => s.parent_id === id);
        setActiveSessionId(child?.id ?? null);
        if (child) return;
        setSessionState(null);
        pushNotification({ kind: 'error', message: 'The connection to the server was lost, and this session is no longer open there.' });
        return;
      }
      void refreshSessionState(id);
      const jobIds = new Set(activeJobIds);
      if (blockingJob) jobIds.add(blockingJob.id);
      await Promise.all([...jobIds].map(async (jobId) => {
        const status = await getJobStatus(id, jobId);
        if (status === 'queued' || status === 'running') return;
        removeActiveJob(jobId);
        clearJobLog(jobId);
        resolveShapeJob(jobId);
        if (useAppStore.getState().blockingJob?.id !== jobId) return;
        setBlockingJob(null);
        if (status === 'failed') {
          pushNotification({ kind: 'error', message: `“${blockingJob!.label}” failed while the connection to the server was lost.` });
        }
      }));
      void refreshShapeAnnotations(id);
    }

    // After a pause, since a reconnected stream first replays what the server still holds,
    // and those events say more than this can find out.
    let resyncTimer: ReturnType<typeof setTimeout> | undefined;
    function scheduleResync() {
      clearTimeout(resyncTimer);
      resyncTimer = setTimeout(() => {
        resync().catch(() => { if (!stopped) scheduleResync(); });
      }, POLL_INTERVAL_MS);
    }

    function backInTouch() {
      if (!outOfTouch) return;
      outOfTouch = false;
      scheduleResync();
    }

    const es = new EventSource('/api/events');
    es.onopen = backInTouch;
    for (const type of Object.keys(handlers)) {
      es.addEventListener(type, (e) => {
        const me = e as MessageEvent;
        handlers[type](JSON.parse(me.data as string));
        if (me.lastEventId) cursor.current = Number(me.lastEventId);
      });
    }

    // Polling fallback: some deployments front the app with a proxy that rejects the
    // SSE content type (text/event-stream) or buffers the stream, so live updates
    // never arrive. When the browser reports the stream fatally closed — a 406 / wrong
    // content type does NOT auto-reconnect, unlike a transient network blip which
    // leaves readyState === CONNECTING — poll the same events as JSON (which such a
    // proxy passes through) and run them through the handlers above. Lock-free on the
    // backend: reads the event ring, never a session lock.
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let polling = false;

    async function pollOnce() {
      try {
        const { last_id, events } = await pollEvents(cursor.current);
        if (stopped) return;
        for (const ev of events) handlers[ev.event]?.(ev.data);
        cursor.current = last_id;
        backInTouch();
      } catch {
        // Transient failure (busy proxy, network blip): keep polling.
        outOfTouch = true;
      } finally {
        if (!stopped) pollTimer = setTimeout(pollOnce, POLL_INTERVAL_MS);
      }
    }

    es.onerror = () => {
      outOfTouch = true;
      // `polling` is set synchronously here, whereas pollTimer is only assigned in
      // pollOnce's `finally` — so two onerror events arriving while the first poll is
      // still in flight both saw pollTimer === undefined and started independent loops
      // that duplicated every handler and fought over `cursor`.
      if (es.readyState === EventSource.CLOSED && !polling && !stopped) {
        polling = true;
        void pollOnce();
      }
    };

    return () => {
      stopped = true;
      es.close();
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      clearTimeout(resyncTimer);
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    };
  }, [enabled, upsertSession, setResourceSample, updateDataVersions, updateDisplay, addActiveJob, removeActiveJob, addQueuedEntry, setEntryStatus, setSessionState, refreshSessionState, refreshShapeAnnotations, resolveShapeJob, pushNotification, setActiveSessionId, setSessions, removeSession, refreshCirroUploads, setLoadProgress, appendLoadLog, appendJobLog, clearJobLog, setPresence, setBlockingJob]);
}
