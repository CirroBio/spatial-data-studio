import {
  useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref,
} from 'react';
import { CanvasHostProvider, type CanvasHost, type ShapeAnnotationHost } from './canvas/canvas-host';
import EmbeddingCanvas from './canvas/EmbeddingCanvas';
import { isolatedCategoriesOf, withIsolatedCategories } from './canvas/isolate';
import { CANVAS_PLACEHOLDER } from './canvas/overlayStyles';
import SpatialCanvas from './canvas/SpatialCanvas';
import { openCheckpoint, type CheckpointHandle } from './data/checkpointSource';
import { DataSourceProvider } from './data/context';
import { reportError } from './lib/errors';
import { formatError } from './lib/format';
import { storeName } from './lib/storeName';
import type { ShapeAnnotation } from './schemas/annotations';
import {
  isEmbeddingDisplay, isSpatialDisplay,
  type DisplayEncoding, type DisplaySpec, type EmbeddingEncoding, type SessionFields, type Viewport,
} from './types';

/** A change to a display. */
export interface DisplayPatch {
  /** Laid over the display's encoding key by key; a key given here replaces that key's
   *  whole value, and the rest are left alone. */
  encoding?: Partial<DisplayEncoding & EmbeddingEncoding>;
  /** Where to put the camera; null fits all the data. Omitted, the camera stays put. */
  viewport?: Viewport | null;
}

export interface CheckpointViewerHandle {
  /** Changes the display on screen without reading the store again. Before the store has
   *  opened, the change is kept and applied when it does. */
  setDisplay(patch: DisplayPatch): void;
}

export interface CheckpointViewerProps {
  /** Address of a `.zarr.zip`, of a `.zarr/` folder when it ends in `/`, or of a saved
   *  version's `layer.json`. */
  url: string;
  /** Which saved display to show. Omitted: the spatial one, or the embedding of a store
   *  that has no other. */
  view?: 'spatial' | 'embedding';
  /** Laid over the saved display when the store opens. Read once: later changes go through
   *  `ref`'s `setDisplay`. */
  initialDisplay?: DisplayPatch;
  /** The store is open; `displays` are the ones saved in it, as saved. */
  onReady?: (opened: { displays: DisplaySpec[]; fields: SessionFields }) => void;
  /** The person using the canvas moved the camera or picked groups in the legend. Called
   *  once they pause, and never for a `setDisplay`. */
  onDisplayChange?: (display: DisplaySpec) => void;
  onError?: (message: string) => void;
  ref?: Ref<CheckpointViewerHandle>;
}

// A pan reports the camera on every frame; the host hears once per gesture.
const DISPLAY_CHANGE_DEBOUNCE_MS = 500;

/** The display to show for `view`: the first of its kind, or with none asked for, the
 *  spatial one where there is one. */
function displayFor(displays: DisplaySpec[], view: CheckpointViewerProps['view']): DisplaySpec | undefined {
  if (view) return displays.find(view === 'embedding' ? isEmbeddingDisplay : isSpatialDisplay);
  return displays.find(isSpatialDisplay) ?? displays[0];
}

const missingView = (view: CheckpointViewerProps['view']) => `This checkpoint has no ${view ?? 'saved'} view to show.`;

const NO_CATEGORIES: string[] = [];
const ignore = () => {};
const READ_ONLY_SHAPES: Omit<ShapeAnnotationHost, 'shapeAnnotations'> = {
  activeShapeTool: null, selectedShapeId: null, draftVertices: [],
  setSelectedShapeId: ignore, addDraftVertex: ignore, clearDraft: ignore,
  upsertShapeAnnotation: ignore, sendShapeUpdate: ignore, commitNewShape: ignore,
};

function withPatch(display: DisplaySpec, { encoding, viewport }: DisplayPatch): DisplaySpec {
  return {
    ...display,
    encoding: { ...display.encoding, ...encoding },
    // Copied, because the canvas moves its camera only for a viewport object it has not
    // applied yet: a host may send the same one again to return to it.
    viewport: viewport === undefined ? display.viewport : viewport && { ...viewport },
  } as DisplaySpec;
}

/** A saved checkpoint, or any SpatialData store the reader opens, as a read-only canvas
 *  that fills its parent. Pan, zoom, hover and the legend work; nothing is written. */
export function CheckpointViewer({ url, ...rest }: CheckpointViewerProps) {
  // Keyed so another address starts over rather than showing the last store's displays.
  return <OpenedCheckpoint key={url} url={url} {...rest} />;
}

function OpenedCheckpoint({
  url, view, initialDisplay, onReady, onDisplayChange, onError, ref,
}: CheckpointViewerProps) {
  const [handle, setHandle] = useState<CheckpointHandle | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [displays, setDisplays] = useState<DisplaySpec[]>([]);
  const [shapeAnnotations, setShapeAnnotations] = useState<ShapeAnnotation[]>([]);

  const display = displayFor(displays, view);

  const latest = useRef({ displays, display, onReady, onDisplayChange, onError });
  latest.current = { displays, display, onReady, onDisplayChange, onError };
  const beforeOpen = useRef<DisplayPatch>(initialDisplay ?? {});

  const replaceDisplay = useCallback((next: DisplaySpec) => {
    const replaced = latest.current.displays.map((d) => (d.id === next.id ? next : d));
    // Ahead of the render, so a second edit in the same tick builds on this one.
    latest.current.displays = replaced;
    latest.current.display = next;
    setDisplays(replaced);
  }, []);

  useImperativeHandle(ref, () => ({
    setDisplay(patch) {
      const current = latest.current.display;
      if (current) {
        replaceDisplay(withPatch(current, patch));
        return;
      }
      beforeOpen.current = {
        ...beforeOpen.current, ...patch,
        encoding: { ...beforeOpen.current.encoding, ...patch.encoding },
      };
    },
  }), [replaceDisplay]);

  useEffect(() => {
    let stale = false;
    openCheckpoint(url).then((opened) => {
      if (stale) return;
      const saved = opened.appState.displays as DisplaySpec[];
      const shown = displayFor(saved, view);
      setHandle(opened);
      // A saved viewport was framed for the size of the window it was saved from, so a
      // canvas of another size opens fitted to the data instead.
      const opening = saved.map((d) => {
        const fitted = { ...d, viewport: null };
        return d === shown ? withPatch(fitted, beforeOpen.current) : fitted;
      });
      setDisplays(opening);
      // Ahead of the render, so `onReady` can already call `setDisplay`.
      latest.current.displays = opening;
      latest.current.display = displayFor(opening, view);
      latest.current.onReady?.({ displays: saved, fields: opened.fields });
      if (!shown) latest.current.onError?.(missingView(view));
      opened.readShapeAnnotations()
        .then((shapes) => { if (!stale) setShapeAnnotations(shapes); })
        .catch((err: unknown) => reportError('Failed to read annotations', err));
    }).catch((err: unknown) => {
      if (stale) return;
      setError(formatError(err));
      latest.current.onError?.(formatError(err));
    });
    return () => { stale = true; };
    // `view` only picks which display the first patch lands on; changing it later
    // switches displays without opening the store again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  const pendingChange = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(pendingChange.current), []);
  const editDisplay = useCallback((next: DisplaySpec) => {
    replaceDisplay(next);
    clearTimeout(pendingChange.current);
    pendingChange.current = setTimeout(() => {
      if (latest.current.display) latest.current.onDisplayChange?.(latest.current.display);
    }, DISPLAY_CHANGE_DEBOUNCE_MS);
  }, [replaceDisplay]);

  const spatialEncoding = display && isSpatialDisplay(display) ? display.encoding : null;
  const isolatedCategories = useMemo(
    () => (spatialEncoding ? isolatedCategoriesOf(spatialEncoding) : NO_CATEGORIES),
    [spatialEncoding],
  );
  const host = useMemo((): CanvasHost => ({
    viewName: storeName(url),
    fields: handle?.fields ?? null,
    dataVersions: {},
    theme: 'dark',
    canEdit: false,
    onDisplayChange: editDisplay,
    currentSpec: (d) => latest.current.displays.find(({ id }) => id === d.id) ?? d,
    isolatedCategories,
    // Only a spatial display has somewhere to keep the groups shown on their own.
    onIsolateCategories: spatialEncoding ? (categories) => {
      const current = latest.current.display;
      if (current && isSpatialDisplay(current)) {
        editDisplay({ ...current, encoding: withIsolatedCategories(current.encoding, categories) });
      }
    } : undefined,
    hiddenCells: null,
    cellReadout: true,
    annotations: { ...READ_ONLY_SHAPES, shapeAnnotations },
  }), [url, handle, editDisplay, isolatedCategories, spatialEncoding, shapeAnnotations]);

  if (error) return <Placeholder role="alert">{error}</Placeholder>;
  if (!handle) return <Placeholder role="status">Loading…</Placeholder>;
  if (!display) return <Placeholder role="alert">{missingView(view)}</Placeholder>;

  const canvas = {
    sessionId: handle.source.id, canvasMode: null, annotationTarget: null, followDisplayViewport: true,
  };
  return (
    <DataSourceProvider source={handle.source}>
      <CanvasHostProvider host={host}>
        {isSpatialDisplay(display) ? (
          <SpatialCanvas key={display.id} display={display} {...canvas} />
        ) : (
          <EmbeddingCanvas key={display.id} display={display} obsmFields={handle.fields.obsm}
            obsFields={handle.fields.obs} layerNames={handle.fields.layers} {...canvas} />
        )}
      </CanvasHostProvider>
    </DataSourceProvider>
  );
}

function Placeholder({ role, children }: { role: 'alert' | 'status'; children: ReactNode }) {
  return (
    <div role={role} style={{ ...CANVAS_PLACEHOLDER, boxSizing: 'border-box', padding: 24, textAlign: 'center' }}>
      <span>{children}</span>
    </div>
  );
}
