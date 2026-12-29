import { useEffect, useRef } from 'react';
import StatusBadge, { type Status } from './StatusBadge';

interface DetailHeaderProps {
  title: string;
  status: Status;
  onClose: () => void;
  children?: React.ReactNode;
}

// Header shared by ComputeDetail/PlotDetail: a close icon, the namespace.function
// label, a status badge, and per-view action buttons passed in as children.
export function DetailHeader({ title, status, onClose, children }: DetailHeaderProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 p-4 border-b border-border shrink-0">
      <div className="flex min-w-0 items-center gap-3">
        <button onClick={onClose} className="text-muted hover:text-text transition-colors" aria-label="Close">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
        <span className="min-w-0 text-sm font-mono text-text [overflow-wrap:anywhere]">{title}</span>
        <StatusBadge status={status} />
      </div>
      {/* Wraps rather than clipping: a drawn plot carries an Expand, three exports, an
          edit and a redraw, which don't fit one row in a narrow detail panel. */}
      <div className="flex flex-wrap items-center justify-end gap-2">{children}</div>
    </div>
  );
}

// What an earlier version of the app got wrong in the result shown (lib/savedResults.ts).
export function SavedFault({ fault }: { fault: string | null }) {
  if (!fault) return null;
  return <p role="note" className="rounded border border-warn/40 bg-warn/10 text-warn text-xs leading-relaxed p-3">{fault}</p>;
}

// Parameters block shared by ComputeDetail/PlotDetail; callers keep their own
// outer wrapper since the two views embed it in different layouts.
export function ParametersSection({ params }: { params: Record<string, unknown> }) {
  return (
    <>
      <h3 className="text-xs font-mono text-muted uppercase tracking-wide mb-2">Parameters</h3>
      <pre className="bg-bg border border-border rounded p-3 text-xs font-mono text-text overflow-x-auto">
        {Object.keys(params).length ? JSON.stringify(params, null, 2) : 'No parameters.'}
      </pre>
    </>
  );
}

interface ModalHeaderProps {
  title: string;
  subtitle?: string;
  onClose: () => void;
}

// Header shared by the smaller dialogs (recipe gallery, Cirro upload,
// acknowledgements, transform editor): title + optional subtitle, a close icon.
export function ModalHeader({ title, subtitle, onClose }: ModalHeaderProps) {
  return (
    <div className="flex items-center justify-between px-4 py-3 border-b border-border shrink-0">
      <div>
        <h2 className="text-sm font-semibold text-text">{title}</h2>
        {subtitle && <p className="text-xs text-muted">{subtitle}</p>}
      </div>
      <button onClick={onClose} className="text-muted hover:text-text transition-colors" aria-label="Close">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M18 6L6 18M6 6l12 12" />
        </svg>
      </button>
    </div>
  );
}

interface ModalOverlayProps {
  onClose: () => void;
  widthClassName: string;
  children: React.ReactNode;
}

// Backdrop + centered panel shared by the smaller dialogs (recipe gallery, Cirro
// upload, acknowledgements, transform editor). Closes on backdrop click or Esc.
// The panel is capped at 80% of the viewport height; each dialog is responsible for
// giving its body `flex-1 min-h-0 overflow-y-auto` so the overflow scrolls rather
// than being clipped by the panel.
export function ModalOverlay({ onClose, widthClassName, children }: ModalOverlayProps) {
  const pointerDownOnBackdrop = useRef(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      // Close only when the press *starts* on the backdrop, so a drag that begins
      // inside (e.g. selecting text in an input) and releases outside won't close.
      onMouseDown={(e) => { pointerDownOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (pointerDownOnBackdrop.current && e.target === e.currentTarget) onClose(); }}
    >
      <div className={`bg-surface border border-border rounded-lg shadow-xl flex flex-col overflow-hidden max-h-[80vh] ${widthClassName}`}>
        {children}
      </div>
    </div>
  );
}
