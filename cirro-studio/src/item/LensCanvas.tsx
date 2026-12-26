// The viewer's canvases inside the app: the CanvasHost that feeds them the opened
// dataset's fields and data versions, takes their display edits, and holds their cell
// selection. Their display settings are the Studio's own panel, docked in the page's
// Display drawer (`settings`) rather than floating over the canvas.
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { EmbeddingSettings, SpatialSettings } from '@cirrobio/studio-ui';
import {
  CanvasHostProvider, colorByLabel, DataSourceProvider, EmbeddingCanvas, SpatialCanvas, type CanvasHost, type CheckpointHandle, type DisplaySpec,
  type EmbeddingDisplaySpec, type OverlayInset, type SpatialDisplaySpec,
} from '@cirrobio/spatial-viewer';
import {
  currentDisplay, setDisplay, setViewCanvas, setWorldPerPixel, showDisplay, takeFit, useDisplays, type Displays,
} from './displayState';
import { useCellFilter } from './cellFilter';
import { regionHost, useSelection } from './selection';
import { EmbeddingTools, SpatialTools } from './ViewTools';

// One empty list, so a host built with no group isolated keeps its identity.
const NO_CATEGORIES: string[] = [];

const darkScheme = window.matchMedia('(prefers-color-scheme: dark)');
const subscribeScheme = (l: () => void) => {
  darkScheme.addEventListener('change', l);
  return () => darkScheme.removeEventListener('change', l);
};
// A theme set on <html> wins over the system's, as in tokens.css.
function useTheme(): 'light' | 'dark' {
  return useSyncExternalStore(subscribeScheme, () => {
    const set = document.documentElement.dataset.theme;
    if (set === 'light' || set === 'dark') return set;
    return darkScheme.matches ? 'dark' : 'light';
  });
}

export function DatasetCanvases({ wbKey, handle, dataVersions, selecting, inset, children }: {
  wbKey: string; handle: CheckpointHandle; dataVersions: Record<string, number>; selecting: boolean;
  // The page's drawers and views bar, which the canvases' legends and overview keep clear of.
  inset: OverlayInset; children: ReactNode;
}) {
  const theme = useTheme();
  // Subscribed so the host changes identity when the selection does.
  useSelection(wbKey);
  const regions = regionHost(wbKey);
  // The groups picked in a legend to be shown on their own, for the field they were picked
  // in. The tissue and the cell map share their coloring (displayState), so they hold on
  // both, and coloring by another field shows every cell again.
  const displays = useDisplays(wbKey, handle);
  const colorBy = (displays.spatial ?? displays.embedding)?.encoding.color_by ?? null;
  const [isolated, setIsolated] = useState<{ colorBy: string | null; categories: string[] } | null>(null);
  const isolatedCategories = isolated && isolated.colorBy === colorBy ? isolated.categories : NO_CATEGORIES;
  const { kept } = useCellFilter(wbKey);
  const hiddenCells = useMemo(() => {
    if (!kept) return null;
    const hidden = new Set<number>();
    kept.mask.forEach((shown, cell) => { if (!shown) hidden.add(cell); });
    return hidden;
  }, [kept]);
  const host = useMemo((): CanvasHost => ({
    viewName: handle.source.id,
    fields: handle.fields,
    dataVersions,
    theme,
    canEdit: true,
    onDisplayChange: (next: DisplaySpec) => setDisplay(wbKey, next),
    currentSpec: (d: DisplaySpec) => currentDisplay(wbKey, d),
    isolatedCategories,
    onIsolateCategories: (categories) => setIsolated({ colorBy, categories }),
    hiddenCells,
    cellReadout: true,
    regions: selecting ? regions : undefined,
    onView: ({ worldPerScreenPixel }) => setWorldPerPixel(wbKey, worldPerScreenPixel),
    drawHint: (gesture) => `Selecting cells: ${gesture}`,
    overlayInset: inset,
  }), [handle, dataVersions, theme, wbKey, regions, selecting, inset, isolatedCategories, colorBy, hiddenCells]);
  return (
    <DataSourceProvider source={handle.source}>
      <CanvasHostProvider host={host}>{children}</CanvasHostProvider>
    </DataSourceProvider>
  );
}

/** Where the page shows a canvas' controls: the Display drawer's body for its settings,
 * and the views bar for the tools. */
export interface ControlSlots { settings: HTMLElement | null; tools: HTMLElement | null }

/** Fits the canvas to its data when `showDisplay` asks, once the canvas has drawn the
 * display it was asked for. The panels' Fit to data asks the same way, so the camera the
 * app keeps for the canvas (what Save as a figure keeps) is the fitted one, not the one
 * before the fit. */
function FitWhenAsked({ wbKey, slot, fit }: { wbKey: string; slot: keyof Displays; fit: () => void }) {
  useEffect(() => {
    if (takeFit(wbKey, slot)) fit();
  }, [wbKey, slot, fit]);
  return null;
}

// The canvas' name for a screen reader; the legend inside it names the colors.
function canvasLabel(view: string, encoding: { color_by: string | null; legend_title?: string }): string {
  const by = encoding.legend_title || colorByLabel(encoding.color_by);
  return by ? `${view}, cells colored by ${by}` : view;
}

export function SpatialLens({ display, wbKey, selecting, slots, microns, onFigure }: {
  display: SpatialDisplaySpec; wbKey: string; selecting: boolean; slots: ControlSlots; microns: number | null; onFigure: (() => void) | null;
}) {
  return (
    <div className="lens-canvas" ref={(el) => setViewCanvas(wbKey, 'spatial', el)} role="figure" aria-label={canvasLabel('Tissue', display.encoding)}>
      <SpatialCanvas display={display} sessionId={wbKey} canvasMode={selecting ? 'regions' : null} annotationTarget={null} followDisplayViewport
        controls={(api) => {
          const panels = { ...api, onFit: () => showDisplay(wbKey, { ...display, viewport: null }) };
          return (
            <>
              <FitWhenAsked wbKey={wbKey} slot="spatial" fit={api.onFit} />
              {slots.settings && createPortal(<SpatialSettings api={panels} docked />, slots.settings)}
              {slots.tools && createPortal(<SpatialTools api={panels} wbKey={wbKey} microns={microns} onFigure={onFigure} />, slots.tools)}
            </>
          );
        }} />
    </div>
  );
}

export function EmbeddingLens({ display, wbKey, handle, selecting, slots, onFigure }: {
  display: EmbeddingDisplaySpec; wbKey: string; handle: CheckpointHandle; selecting: boolean; slots: ControlSlots; onFigure: (() => void) | null;
}) {
  return (
    <div className="lens-canvas" ref={(el) => setViewCanvas(wbKey, 'embedding', el)} role="figure" aria-label={canvasLabel('Cell map', display.encoding)}>
      <EmbeddingCanvas display={display} sessionId={wbKey} obsmFields={handle.fields.obsm} obsFields={handle.fields.obs}
        layerNames={handle.fields.layers} canvasMode={selecting ? 'regions' : null} annotationTarget={null} followDisplayViewport
        controls={(api) => {
          const panels = { ...api, onFit: () => showDisplay(wbKey, { ...display, viewport: null }) };
          return (
            <>
              <FitWhenAsked wbKey={wbKey} slot="embedding" fit={api.onFit} />
              {slots.settings && createPortal(<EmbeddingSettings api={panels} docked />, slots.settings)}
              {slots.tools && createPortal(<EmbeddingTools api={panels} onFigure={onFigure} />, slots.tools)}
            </>
          );
        }} />
    </div>
  );
}
