import { lazy, Suspense, useMemo, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../store/sessionStore';
import { disconnectFromCirro, getCirroAuth } from '../api';
import { reportError } from '@cirrobio/spatial-viewer';
import { useEditGate } from '../hooks/usePresence';
import { VIEW_PARAM, checkpointUrlFromLocation } from '../data/checkpointIndex';
import { flushUrlViewState } from '../hooks/useUrlViewSync';
import { isOverlayOversized } from '../lib/urlViewState';
import AcknowledgementsDialog from './AcknowledgementsDialog';
import CirroUploadDialog from './CirroUploadDialog';
import CirroConnectDialog from './CirroConnectDialog';
const SnapshotBrowser = lazy(() => import('./SnapshotBrowser'));
const SnapshotExportModal = lazy(() => import('./SnapshotExportModal'));
const SaveCheckpointDialog = lazy(() => import('./SaveCheckpointDialog'));
import { useTour, spatialDataStudioTour } from '../tours';

interface Props {
  onNewSession: () => void;
}

/** Copy `text`, falling back to a hidden textarea when the Clipboard API is missing or
 * refuses. It rejects rather than being absent under a restrictive permissions policy
 * (an iframe without `clipboard-write`, some browsers' defaults), so absence is not the
 * only case worth handling. */
function copyText(text: string): Promise<void> {
  const viaTextarea = () => {
    const field = document.createElement('textarea');
    field.value = text;
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.appendChild(field);
    field.select();
    try {
      if (!document.execCommand('copy')) throw new Error('the browser refused the copy');
    } finally {
      document.body.removeChild(field);
    }
  };
  if (!navigator.clipboard?.writeText) return Promise.resolve().then(viaTextarea);
  return navigator.clipboard.writeText(text).catch(viaTextarea);
}

// One row of the settings panel: icon + label, greyed and non-clickable when
// `disabled` (with `title` explaining why), optional second line (`sublabel`, used
// to name the connected Cirro account) and optional trailing status marker.
function PanelItem({ icon, label, sublabel, onClick, disabled, title, trailing }: {
  icon: ReactNode;
  label: string;
  sublabel?: string;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  trailing?: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={[
        'flex items-center gap-2.5 w-full px-3 py-2 text-xs text-left transition-colors',
        disabled ? 'opacity-40 cursor-default' : 'text-text/90 hover:bg-accent-lo/40 hover:text-text',
      ].join(' ')}
    >
      <span className="shrink-0">{icon}</span>
      <span className="flex-1 min-w-0">
        <span className="block">{label}</span>
        {sublabel && <span className="block text-[10px] text-muted/70 truncate">{sublabel}</span>}
      </span>
      {trailing}
    </button>
  );
}

// The collapsible right-hand sidebar holding the app-wide actions (new/save
// session, save/browse snapshots, theme, tour, about, Cirro upload). Shown/hidden
// only via the header hamburger or the in-panel chevron (store.menuOpen); actions
// never collapse it as a side effect. Dialogs render as siblings of the collapsing
// panel so its width animation never clips them.
export default function SettingsPanel({ onNewSession }: Props) {
  const [showAbout, setShowAbout] = useState(false);
  const [showCirroUpload, setShowCirroUpload] = useState(false);
  const [showCirroConnect, setShowCirroConnect] = useState(false);
  const {
    activeSessionId, summary, theme, setTheme, blockingJob,
    cirroAuth, setCirroAuth, cirroUploads, snapshotHandler, menuOpen, setMenuOpen,
    snapshotsOpen, snapshotsInitialSelect, openSnapshots, closeSnapshots,
    snapshotExport, closeSnapshotExport,
  } = useAppStore(useShallow((s) => ({
    activeSessionId: s.activeSessionId,
    summary: s.sessionState?.summary,
    theme: s.theme,
    setTheme: s.setTheme,
    blockingJob: s.blockingJob,
    cirroAuth: s.cirroAuth,
    setCirroAuth: s.setCirroAuth,
    cirroUploads: s.cirroUploads,
    snapshotHandler: s.snapshotHandler,
    menuOpen: s.menuOpen,
    setMenuOpen: s.setMenuOpen,
    snapshotsOpen: s.snapshotsOpen,
    snapshotsInitialSelect: s.snapshotsInitialSelect,
    openSnapshots: s.openSnapshots,
    closeSnapshots: s.closeSnapshots,
    snapshotExport: s.snapshotExport,
    closeSnapshotExport: s.closeSnapshotExport,
  })));
  const unsaved = !!activeSessionId && summary?.saved === false;
  const { canEdit, reason: editReason } = useEditGate();
  // Read from the URL, not the data source: the source is opened asynchronously, and
  // the tour's first-visit effect below fires on mount — it would have started before
  // a `kind === 'checkpoint'` check could say otherwise. Every serverless view that
  // renders this panel has `?checkpoint=` set (the collection landing page renders on
  // its own). A checkpoint has no backend to render a figure, so the snapshot action
  // becomes a plain canvas capture.
  const captureOnly = useMemo(() => checkpointUrlFromLocation() !== null, []);
  // The tour walks the analysis workflow (function picker, compute, saving), most of
  // which a checkpoint doesn't have — so neither auto-start it nor offer it there.
  const { start: startTour } = useTour(spatialDataStudioTour.id, !captureOnly);
  const cirroConnected = cirroAuth?.state === 'connected';
  // Uploads keep running after a disconnect, so this counts rows regardless of auth.
  const running = cirroUploads.filter((u) => u.state === 'pending' || u.state === 'uploading');
  const failed = cirroUploads.filter((u) => u.state === 'failed');
  const uploadsActive = running.length;
  const uploadTitle = [
    running.length ? `${running.length} uploading` : null,
    failed.length ? `${failed.length} failed` : null,
  ].filter(Boolean).join(', ') || undefined;

  function handleCirroDisconnect() {
    disconnectFromCirro()
      .catch((err) => reportError('Cirro disconnect failed', err))
      .finally(() => getCirroAuth().then(setCirroAuth).catch(() => setCirroAuth(null)));
  }

  const saveDisabledReason = !activeSessionId || canEdit
    ? undefined
    : summary?.read_only
    ? 'Viewing a read-only snapshot — save a new session from New Session instead.'
    : `${editReason} — they have to unlock it before the session can be saved.`;

  // A snapshot renders whatever's on the active canvas — it needs a session with a
  // Spatial or Embeddings view open, but no saved checkpoint (the figure is a
  // standalone artifact with embedded provenance, not a pointer to stored data).
  const snapshotLabel = captureOnly ? 'Export PNG' : 'Save snapshot';
  const snapshotNoun = captureOnly ? 'export a PNG' : 'save a snapshot';
  const snapshotDisabledReason = !activeSessionId
    ? `Load a session to ${snapshotNoun}.`
    : !canEdit && !captureOnly
    ? `${editReason} — the figure is rendered from the session's own display settings.`
    : !snapshotHandler
    ? `Open the Spatial or Embeddings view to ${snapshotNoun}.`
    : null;

  // The dialog owns the save itself: it lists the object's elements with their
  // estimated contribution to the file so a large raster can be left out, and issues
  // the request with whatever survived.
  const [saveOpen, setSaveOpen] = useState(false);

  const [linkCopied, setLinkCopied] = useState(false);

  function handleCopyLink() {
    // Force the pending URL write out first: the sync debounces, so a link copied
    // moments after a slider drag would otherwise be one edit stale.
    flushUrlViewState();
    const href = window.location.href;
    if (isOverlayOversized(new URLSearchParams(window.location.search).get(VIEW_PARAM))) {
      // Nothing is dropped — but some mail and chat clients wrap or truncate a URL this
      // long, and a half-pasted link fails in a way that looks like the app's fault.
      useAppStore.getState().pushNotification({
        kind: 'info',
        message: 'This link is unusually long — some chat and mail clients may break it.',
      });
    }
    copyText(href)
      .then(() => {
        setLinkCopied(true);
        setTimeout(() => setLinkCopied(false), 2000);
      })
      .catch((err) => reportError('Copy failed', err));
  }

  return (
    <>
      <aside className={`shrink-0 overflow-hidden border-l border-border bg-surface transition-[width] duration-200 ease-in-out ${menuOpen ? 'w-60' : 'w-0'}`}>
        <div className="w-60 h-full flex flex-col">
          <div className="flex items-center justify-between px-3 h-10 border-b border-border shrink-0">
            <span className="text-[11px] text-muted font-mono uppercase tracking-wide">Menu</span>
            <button
              type="button"
              onClick={() => setMenuOpen(false)}
              className="p-1 rounded text-muted hover:text-text hover:bg-accent-lo/30 transition-colors"
              title="Hide menu"
              aria-label="Hide menu"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 18l6-6-6-6" />
              </svg>
            </button>
          </div>

          <div className="flex flex-col py-1">
            {/* Session management and the snapshot gallery are backend features; a
                checkpoint opened over HTTP has no backend, so they are omitted
                rather than shown as controls that would 404. */}
            {!captureOnly && (
            <PanelItem
              label="New session"
              onClick={onNewSession}
              icon={
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M14 3v4a1 1 0 0 0 1 1h4" />
                  <path d="M17 21H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2z" />
                  <path d="M12 11v6M9 14h6" />
                </svg>
              }
            />
            )}
            {captureOnly && (
            <PanelItem
              label="Copy link to this view"
              onClick={handleCopyLink}
              title="Copies a link that reopens this checkpoint with the display settings you have now."
              trailing={linkCopied ? <span className="text-[10px] text-muted">Copied</span> : undefined}
              icon={
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                  <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                </svg>
              }
            />
            )}
            {!captureOnly && (
            <PanelItem
              label="Save session…"
              onClick={() => setSaveOpen(true)}
              disabled={!activeSessionId || !!blockingJob || !canEdit}
              title={saveDisabledReason ?? (unsaved ? 'Save session — unsaved changes' : undefined)}
              trailing={unsaved ? <span className="w-1.5 h-1.5 rounded-full bg-warn" title="Unsaved changes" /> : undefined}
              icon={
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />
                  <path d="M17 21v-8H7v8M7 3v5h8" />
                </svg>
              }
            />
            )}
            <PanelItem
              label={snapshotLabel}
              onClick={() => snapshotHandler?.()}
              disabled={snapshotDisabledReason !== null}
              title={snapshotDisabledReason ?? undefined}
              icon={
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                  <circle cx="12" cy="13" r="4" />
                </svg>
              }
            />
            {!captureOnly && (
            <PanelItem
              label="Browse snapshots"
              onClick={() => openSnapshots()}
              icon={
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="3" width="18" height="18" rx="2" />
                  <circle cx="8.5" cy="8.5" r="1.5" />
                  <path d="M21 15l-5-5L5 21" />
                </svg>
              }
            />
            )}

            <div className="my-1 h-px bg-border" />

            <PanelItem
              label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              icon={theme === 'dark' ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
                </svg>
              )}
            />
            {!captureOnly && (
            <PanelItem
              label="Take the tour"
              onClick={startTour}
              icon={
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10" />
                  <polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" />
                </svg>
              }
            />
            )}
            <PanelItem
              label="About / Acknowledgements"
              onClick={() => setShowAbout(true)}
              icon={
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10" />
                  <path d="M12 16v-4M12 8h.01" />
                </svg>
              }
            />

            {/* Cirro — one entry that connects this browser's own Cirro account, then
                becomes the upload action. Absent with no backend to talk to. */}
            {cirroAuth && (
              <PanelItem
                label={cirroConnected ? 'Upload to Cirro' : 'Connect to Cirro'}
                sublabel={cirroConnected
                  ? [cirroAuth.username, cirroAuth.domain].filter(Boolean).join(' · ')
                  : cirroAuth.state === 'pending' ? 'Authentication pending…'
                  : cirroAuth.state === 'expired' ? 'Login link expired'
                  : undefined}
                onClick={() => (cirroConnected ? setShowCirroUpload(true) : setShowCirroConnect(true))}
                title={uploadTitle}
                trailing={uploadsActive > 0 ? (
                  <span className="w-2 h-2 rounded-full border border-accent border-t-transparent animate-spin" />
                ) : undefined}
                icon={
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M7 18a4.5 4.5 0 0 1-1.44-8.77A5.5 5.5 0 0 1 16.3 6.03 4.5 4.5 0 0 1 17.5 15H17" />
                    <path d="M12 12v9M9 15l3-3 3 3" />
                  </svg>
                }
              />
            )}

            {cirroConnected && (
              <PanelItem
                label="Disconnect from Cirro"
                onClick={handleCirroDisconnect}
                icon={
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                    <path d="M16 17l5-5-5-5M21 12H9" />
                  </svg>
                }
              />
            )}
          </div>
        </div>
      </aside>

      {showAbout && <AcknowledgementsDialog withBackend={!captureOnly} onClose={() => setShowAbout(false)} />}
      {saveOpen && activeSessionId && (
        <Suspense fallback={null}>
          <SaveCheckpointDialog sessionId={activeSessionId} onClose={() => setSaveOpen(false)} />
        </Suspense>
      )}
      {snapshotExport && (
        <Suspense fallback={null}>
          <SnapshotExportModal params={snapshotExport} onClose={closeSnapshotExport} />
        </Suspense>
      )}
      {snapshotsOpen && (
        <Suspense fallback={null}>
          <SnapshotBrowser onClose={closeSnapshots} initialSelect={snapshotsInitialSelect} />
        </Suspense>
      )}
      {showCirroUpload && <CirroUploadDialog onClose={() => setShowCirroUpload(false)} />}
      {showCirroConnect && (
        <CirroConnectDialog
          onClose={() => setShowCirroConnect(false)}
          // Sign-in is only ever a step towards uploading, so hand straight over.
          onConnected={() => { setShowCirroConnect(false); setShowCirroUpload(true); }}
        />
      )}
    </>
  );
}
