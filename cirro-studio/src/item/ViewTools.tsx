// The tools over the canvas, at the right of the views bar: a scale bar, zoom and fit under
// the names the Display drawer's View tab gives them, kept in reach with the drawers away,
// and saving the view as a figure.
import type { EmbeddingCanvasControls, SpatialCanvasControls } from '@cirrobio/spatial-viewer';
import { scaleBar } from '../figures/scaleBar';
import { useAnalysisRunning } from '../tasks/useJob';
import { useWorldPerPixel } from './displayState';

// The bar's longest length on screen; it shows the roundest length that fits.
const SCALE_MAX_PX = 96;

function ScaleBar({ wbKey }: { wbKey: string }) {
  const perPixel = useWorldPerPixel(wbKey);
  if (!perPixel) return null;
  // scaleBar picks a length near a fifth of the width it's given.
  const bar = scaleBar(5 * SCALE_MAX_PX * perPixel);
  return (
    <span className="view-scale" title="Scale">
      <span className="view-scale-bar" style={{ width: bar.fraction * 5 * SCALE_MAX_PX }} />
      {bar.label}
    </span>
  );
}

function FigureTool({ onOpen }: { onOpen: () => void }) {
  // It opens in place of the task at work, which would stop its analysis.
  const running = useAnalysisRunning();
  return (
    <button type="button" className="view-tool" title={running ? 'Save as a figure, once the analysis has finished' : 'Save as a figure'}
      aria-label="Save as a figure" disabled={running} onClick={onOpen}>
      <svg className="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 5h2.6l1.2-2h4.4l1.2 2H14v8H2z" />
        <circle cx="8" cy="8.8" r="2.3" />
      </svg>
    </button>
  );
}

/** `onFigure` opens Save as a figure; none where the store has no cells to run it on. */
export function SpatialTools({ api, wbKey, unit, onFigure }: {
  api: SpatialCanvasControls; wbKey: string; unit: 'µm' | null; onFigure: (() => void) | null;
}) {
  return (
    <div className="view-tools" role="toolbar" aria-label="View">
      {unit && <ScaleBar wbKey={wbKey} />}
      <button type="button" className="view-tool" title="Zoom out" aria-label="Zoom out" onClick={() => api.onZoom(-1)}>−</button>
      <button type="button" className="view-tool" title="Zoom in" aria-label="Zoom in" onClick={() => api.onZoom(1)}>+</button>
      <button type="button" className="view-tool" onClick={api.onFit}>Fit to data</button>
      {onFigure && <FigureTool onOpen={onFigure} />}
    </div>
  );
}

export function EmbeddingTools({ api, onFigure }: { api: EmbeddingCanvasControls; onFigure: (() => void) | null }) {
  return (
    <div className="view-tools" role="toolbar" aria-label="View">
      <button type="button" className="view-tool" onClick={api.onFit}>Fit to data</button>
      {onFigure && <FigureTool onOpen={onFigure} />}
    </div>
  );
}
