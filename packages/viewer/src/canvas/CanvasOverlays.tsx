import { useImperativeHandle, useState, type ReactNode, type RefObject } from 'react';
import { VIRIDIS_CSS_GRADIENT } from './colorUtils';
import { isolateOnClick } from './isolate';
import {
  CELL_LEGEND, CELL_READOUT, CHANNEL_LEGEND, DRAW_HINT, LEGEND_ROW, LOADING_CUE, READ_FAILURE, SWATCH, TILE_STATUS,
  TRUNCATE, overlayFrame, themeColor,
} from './overlayStyles';
import type { CellReadoutAt, ShowReadout } from './useCellReadout';
import type { Channel } from './useImageChannels';
import type { ColorLegend, ColorSource } from './useSpotColors';
import type { TileLoadProgress } from './useTileLoadProgress';
import type { SelectionTool } from '../lib/selectionShapes';
import type { OverlayInset } from './canvas-host';

/** The overlays' box: the whole canvas, or the part the host leaves clear of its own
 *  panels (CanvasHost.overlayInset). */
export function OverlayFrame({ inset, children }: { inset?: OverlayInset; children: ReactNode }) {
  return inset ? <div style={overlayFrame(inset)}>{children}</div> : <>{children}</>;
}

/* Recalculation cue — top left. Visible while the cell layer's own data (spatial
   coordinates, per-cell colors, or cell-boundary polygons) for the current view is
   still loading. The image pyramid has its own indicator (ImageTileStatus). */
export function LoadingCue({
  coordsLoading,
  colorLoading,
  boundariesLoading,
}: {
  coordsLoading: boolean;
  colorLoading: boolean;
  boundariesLoading: boolean;
}) {
  if (!(coordsLoading || colorLoading || boundariesLoading)) return null;
  return (
    <div style={LOADING_CUE}>
      {/* SMIL rather than a CSS animation: the library ships no stylesheet, so it
          cannot declare the keyframes a spinner class would need. */}
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
        <path d="M21 12a9 9 0 1 1-6.219-8.56">
          <animateTransform attributeName="transform" type="rotate"
            from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite" />
        </path>
      </svg>
      <span>
        {coordsLoading ? 'Loading cells…' : colorLoading ? 'Loading colors…' : 'Loading cell boundaries…'}
      </span>
    </div>
  );
}

/* What the canvas couldn't read — bottom center, above the image progress. Without it a
   failed read looks like cells that are plain grey, or like no cells at all. */
export function ReadFailure({ message }: { message: string | null }) {
  if (!message) return null;
  return <div role="alert" style={READ_FAILURE}>{message}</div>;
}

/** What to tell the reader when cell positions, or the coloring named `colorName`, couldn't
 *  be read. */
export function readFailureMessage(coordsError: string | null, colorError: string | null, colorName: string): string | null {
  if (coordsError) return `The cells' positions couldn't be read: ${coordsError}`;
  if (colorError) return `“${colorName}” couldn't be read, so the cells aren't colored by it: ${colorError}`;
  return null;
}

/* Image tile-loading progress — bottom center. Shows a progress bar (completed / requested
   tiles) while the image pyramid streams in, so the user knows image data is loading even
   when the canvas looks settled (e.g. idle look-ahead prefetch). Same bar style as the
   session-load overlay; hidden when no loading session is open. */
export function ImageTileStatus({ progress }: { progress: TileLoadProgress }) {
  if (!progress.active) return null;
  return (
    <div style={TILE_STATUS}>
      <span style={{ fontSize: 11, color: themeColor('muted') }}>Loading image…</span>
      <div style={{ width: 192, height: 6, borderRadius: 9999, background: themeColor('border'), overflow: 'hidden' }}>
        <div style={{
          height: '100%',
          background: themeColor('accent'),
          transition: 'width 150ms cubic-bezier(0.4, 0, 0.2, 1)',
          width: `${Math.round(progress.value * 100)}%`,
        }} />
      </div>
    </div>
  );
}

/* Channel legend — bottom left, only while the image and legend are shown. */
export function ChannelLegend({
  show,
  showLegend,
  channels,
  scale = 1,
}: {
  show: boolean;
  showLegend: boolean;
  channels: Channel[];
  scale?: number;
}) {
  if (!(show && showLegend && channels.some((c) => c.visible))) return null;
  return (
    // Scaled as a whole rather than by restating each size: the swatches, the type and
    // the colorbar keep their proportions, and the origin is the corner the panel is
    // anchored to, so growing it moves it inward instead of off the canvas.
    <div style={{ ...CHANNEL_LEGEND, transform: `scale(${scale})`, transformOrigin: 'bottom left' }}>
      {channels.filter((c) => c.visible).map((c) => (
        <div key={c.index} style={LEGEND_ROW}>
          <span style={{ ...SWATCH, background: c.color }} />
          <span style={TRUNCATE}>{c.name}</span>
        </div>
      ))}
    </div>
  );
}

/* Cell-color legend — bottom right. Colorbar for numeric, swatches for categorical. */
// A long category list wraps into balanced columns of at most this many rows, up to
// LEGEND_COLUMNS of them; only a list longer than that scrolls, and then says so. A list
// cut off at the panel's edge with no sign of the rest makes a wrong figure.
const LEGEND_ROWS = 12;
const LEGEND_COLUMNS = 4;
// Wider than this, a category's name is cut short (its full name is its tooltip).
const LEGEND_LABEL_PX = 140;
// The title and notes stay within one column's width however many columns there are.
const LEGEND_MAX_PX = 200;

export function CellColorLegend({
  visible,
  legend,
  title,
  scale = 1,
  isolated = [],
  onIsolate,
}: {
  visible: boolean;
  legend: ColorLegend | null;
  title: string;
  scale?: number;
  isolated?: readonly string[];
  // Given, each category is a button that shows its cells on their own, or with Shift,
  // Ctrl or Cmd held adds them to those shown (CanvasHost.onIsolateCategories).
  onIsolate?: (categories: string[]) => void;
}) {
  // Folded to its title, a long legend gives the tissue under it back.
  const [folded, setFolded] = useState(false);
  if (!(visible && legend)) return null;
  return (
    <div style={{ ...CELL_LEGEND, transform: `scale(${scale})`, transformOrigin: 'bottom right' }}>
      <button
        type="button"
        onClick={() => setFolded((f) => !f)}
        aria-expanded={!folded}
        title={`${title} (click to ${folded ? 'show' : 'hide'} the legend)`}
        style={{
          ...TRUNCATE, display: 'block', maxWidth: LEGEND_MAX_PX, padding: 0, border: 0, background: 'none', cursor: 'pointer',
          font: 'inherit', fontSize: 11, fontWeight: 500, color: themeColor('text'), marginBottom: folded ? 0 : 4,
        }}
      >
        {folded ? '▸' : '▾'} {title}
      </button>
      {folded ? null : legend.kind === 'categorical' ? (
        <CategoryRows items={legend.items} isolated={isolated} onIsolate={onIsolate} />
      ) : legend.kind === 'too-many-categories' ? (
        <div style={{ maxWidth: LEGEND_MAX_PX, fontSize: 11, color: themeColor('muted') }}>
          {legend.count.toLocaleString()} categories — too many to color (limit {legend.limit}).
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, width: 150 }}>
          <div style={{
            height: 10, width: '100%', borderRadius: 2,
            border: `1px solid ${themeColor('border', 0.5)}`, background: VIRIDIS_CSS_GRADIENT,
          }} />
          <div style={{
            display: 'flex', justifyContent: 'space-between',
            fontSize: 10, color: themeColor('muted'), fontVariantNumeric: 'tabular-nums',
          }}>
            {/* An end the values run past says so: every cell beyond it has its color. */}
            <span>{legend.dataMin < legend.min && '≤ '}{legend.min.toLocaleString(undefined, { maximumSignificantDigits: 3 })}</span>
            <span>{legend.dataMax > legend.max && '≥ '}{legend.max.toLocaleString(undefined, { maximumSignificantDigits: 3 })}</span>
          </div>
        </div>
      )}
    </div>
  );
}

function CategoryRows({ items, isolated, onIsolate }: {
  items: { label: string; color: number[] }[];
  isolated: readonly string[];
  onIsolate?: (categories: string[]) => void;
}) {
  const columns = Math.min(LEGEND_COLUMNS, Math.ceil(items.length / LEGEND_ROWS));
  const rows = Math.ceil(items.length / columns);
  const overflows = rows > LEGEND_ROWS;
  return (
    <>
      <div style={{
        display: 'grid', gridAutoFlow: 'column', gridTemplateRows: `repeat(${rows}, auto)`,
        gap: '4px 12px', ...(overflows && { maxHeight: LEGEND_ROWS * 19, overflowY: 'auto' }),
      }}>
        {items.map((it) => {
          const row = (
            <>
              <span style={{ ...SWATCH, background: `rgb(${it.color[0]},${it.color[1]},${it.color[2]})` }} />
              <span style={{ ...TRUNCATE, maxWidth: LEGEND_LABEL_PX }}>{it.label}</span>
            </>
          );
          if (!onIsolate) return <div key={it.label} style={LEGEND_ROW} title={it.label}>{row}</div>;
          const on = isolated.includes(it.label);
          const title = on && isolated.length === 1
            ? `${it.label}: click to show every group again`
            : `Show only ${it.label}; Shift-click to ${on ? 'hide it' : 'add it to those shown'}`;
          return (
            <button key={it.label} type="button" aria-pressed={on}
              onClick={(e) => onIsolate(isolateOnClick(isolated, it.label, e.shiftKey || e.metaKey || e.ctrlKey))}
              title={title}
              style={{
                font: 'inherit', ...LEGEND_ROW, padding: '0 2px', margin: '0 -2px', border: 0, borderRadius: 2, cursor: 'pointer',
                userSelect: 'none',
                textAlign: 'left', background: on ? themeColor('accent', 0.15) : 'none', fontWeight: on ? 600 : undefined,
              }}>
              {row}
            </button>
          );
        })}
      </div>
      {overflows && (
        <div style={{ fontSize: 10, color: themeColor('muted'), marginTop: 4 }}>
          {items.length.toLocaleString()} groups; scroll for the rest
        </div>
      )}
    </>
  );
}

/* The cell under the pointer — beside the pointer. It names what the cell's color stands
   for, its group or its value, so cells can be told apart without telling colors apart. It
   belongs to the view it was found in: once `view` moves it is hidden until the pointer
   moves again, rather than naming a cell that has slid out from under it. */
export function CellReadout({ show, view, title, source, colors }: {
  show: RefObject<ShowReadout | null>;
  view: unknown;
  title: string;
  source: ColorSource | null;
  colors: Uint8Array | null;
}) {
  const [at, setAt] = useState<CellReadoutAt | null>(null);
  useImperativeHandle(show, () => setAt, []);
  if (!at || at.view !== view || !source) return null;
  // Positions and coloring arrive separately (useSpotColors), so the row may be past the
  // end of a coloring that hasn't caught up yet.
  let value: string;
  if (source.kind === 'categorical') {
    if (at.row >= source.codes.length) return null;
    value = source.categories[source.codes[at.row]] ?? 'no value';
  } else {
    if (at.row >= source.values.length) return null;
    const v = source.values[at.row];
    value = Number.isNaN(v) ? 'no value' : v.toLocaleString(undefined, { maximumSignificantDigits: 3 });
  }
  const swatch = colors && colors.length >= (at.row + 1) * 4 ? colors.subarray(at.row * 4, at.row * 4 + 3) : null;
  const gap = 12;
  return (
    <div style={{
      ...CELL_READOUT, left: at.x, top: at.y,
      transform: `translate(${at.left ? `calc(-100% - ${gap}px)` : `${gap}px`}, ${at.above ? `calc(-100% - ${gap}px)` : `${gap}px`})`,
    }}>
      {swatch && <span style={{ ...SWATCH, background: `rgb(${swatch[0]},${swatch[1]},${swatch[2]})` }} />}
      <span style={{ ...TRUNCATE, minWidth: 0 }}>{title}: <strong>{value}</strong></span>
    </div>
  );
}

/* Draw-mode hint — top center. All actions live in the active tab's panel. */
export function DrawHint({
  drawMode,
  canvasMode,
  annotationTarget,
  selectionTool,
  shapePlaced,
  hint,
}: {
  drawMode: boolean;
  canvasMode: 'regions' | 'shapes' | 'subset' | null;
  annotationTarget: { regionSetId: string; category: string; color: string } | null;
  selectionTool: SelectionTool;
  shapePlaced: boolean;
  hint?: (gesture: string) => string;
}) {
  // The shape-annotation editor (canvasMode === 'shapes') shows its own toolbar
  // hints in the AnnotationsPanel; this hint is only for the cell-selection modes.
  if (!drawMode || canvasMode === 'shapes') return null;
  const tone = canvasMode === 'regions' ? 'success' : 'accent';
  // The lasso draws a ring per drag (or a vertex per click), so it alone needs a way back
  // to panning; a geometric tool is one drag, and once its shape is down the gesture that
  // matters is adjusting it.
  const gesture = selectionTool === 'lasso' ? 'drag around cells or click points (hold Space to pan)'
    : shapePlaced ? 'adjust the shape'
    : `drag out ${selectionTool === 'ellipse' ? 'an' : 'a'} ${selectionTool}`;
  return (
    <div style={{ ...DRAW_HINT, borderColor: themeColor(tone, 0.7), color: themeColor(tone) }}>
      {hint ? hint(gesture)
        : canvasMode === 'regions'
        ? annotationTarget
          ? `Annotating ${annotationTarget.regionSetId} / ${annotationTarget.category} — ${gesture}, then Apply on the left`
          : `Annotating — set a region set and category on the left, then ${gesture}`
        : 'Subsetting — draw a region, then Subset to selection on the left'}
    </div>
  );
}
