import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import * as arrow from 'apache-arrow';
import type { Layer, OrthographicViewState } from '@deck.gl/core';
import type { Matrix4 } from '@math.gl/core';
// Follow-up: 0.3.2 warns it is renamed to @geoarrow/deck.gl-geoarrow (0.4.x).
// Pinned here because 0.4.x may drift the API and needs re-testing; not migrated.
import { GeoArrowPolygonLayer } from '@geoarrow/deck.gl-layers';
import type { GeoArrowPolygonLayerProps } from '@geoarrow/deck.gl-layers';
import { useDataSource } from '../data/context';
import type { DataSource } from '../data/types';
import { wx, wy, type Affine } from './imageAffine';
import { effectiveZoom } from './viewFit';
import { columnValues } from './useArrowPositions';

// The boundary fetch, once a source is known to provide one. Neither implementation
// closes over `this`, so detaching it from the source is safe.
type FetchShapes = NonNullable<DataSource['getShapesGeoArrow']>;

// Cap features per viewport request so the main-thread earcut triangulation can't
// stall on a pathological bbox. The source returns an EMPTY table when the
// viewport holds more than this — so the shapes overlay stays absent (the points
// remain the view) until the user zooms in far enough that the visible set fits,
// rather than showing a partial subset. A source with no boundary support (a checkpoint
// with no shape index, or a v1 sidecar with no boundary placement) is the same
// no-layer case.
export const POLYGON_LIMIT = 20000;
// Debounce viewport moves before firing a fetch, and pad the fetched bbox past the
// viewport so a small pan stays inside it and needs no other (see boxToHold).
const SETTLE_MS = 180;
const BBOX_PAD = 0.5;
// Zoomed in until the box is this many times the size a fresh one would be, most of its
// polygons are off screen: fetch a smaller one.
const MAX_BOX_EXCESS = 2;

export type Bbox = [number, number, number, number];

// Module-level LRU of fetched GeoArrow tables (geometry only — color is applied at
// render time, so a recolor never refetches). Keyed by session:element:version:bbox.
// Bounded by size, since a table can hold one polygon or POLYGON_LIMIT of them.
const CACHE_MAX_BYTES = 64 * 2 ** 20;
const cache = new Map<string, arrow.Table>();
const tableBytes = (t: arrow.Table) => t.batches.reduce((sum, batch) => sum + batch.data.byteLength, 0);

/** Drops the least recently used tables until the rest fit in `maxBytes`, always keeping
 * the newest: it is the one being drawn. */
export function trimCache(tables: Map<string, arrow.Table>, maxBytes: number): void {
  let total = 0;
  for (const t of tables.values()) total += tableBytes(t);
  for (const [key, t] of tables) {
    if (total <= maxBytes || tables.size === 1) return;
    tables.delete(key);
    total -= tableBytes(t);
  }
}
// In-flight fetches, each holding every caller waiting on that key: a second canvas
// mounting mid-fetch joins the existing request, and must still be bumped when it
// settles or its memo never leaves loading:true.
const pending = new Map<string, Set<() => void>>();
const failed = new Set<string>();

function getTable(key: string, fetchShapes: FetchShapes, element: string, bbox: Bbox, onLoad: () => void): { table: arrow.Table | null; failed: boolean } {
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);  // LRU bump
    return { table: hit, failed: false };
  }
  if (failed.has(key)) {
    // The last fetch of this bbox failed (transient/404 → the cells layer just
    // stays blank). Report the failure once so the caller shows loading:false
    // instead of a stuck "Loading cell boundaries" cue, and clear the mark so a
    // later memo run retries the fetch.
    failed.delete(key);
    return { table: null, failed: true };
  }
  const waiting = pending.get(key);
  if (waiting) {
    waiting.add(onLoad);
  } else {
    const waiters = new Set([onLoad]);
    pending.set(key, waiters);
    fetchShapes(element, bbox, POLYGON_LIMIT)
      .then((t) => {
        pending.delete(key);
        cache.set(key, t);
        trimCache(cache, CACHE_MAX_BYTES);
        for (const notify of waiters) notify();
      })
      // Bump on failure too, so the memo re-runs and drops its loading:true value.
      .catch(() => {
        pending.delete(key);
        failed.add(key);
        for (const notify of waiters) notify();
      });
  }
  return { table: null, failed: false };
}

// Build a per-feature RGBA color Vector (arrow FixedSizeList<Uint8, 4>) by
// gathering from the full per-cell color buffer via each row's cell_index. Chunked
// to match the geometry table's record batches, which is how the GeoArrow layer
// pairs the color attribute to each geometry chunk. cell_index < 0 (no matching
// table row) or out of range → transparent.
function buildFillColors(table: arrow.Table, colors: Uint8Array): arrow.Vector {
  const idxCol = table.getChild('cell_index');
  const cellIndex = idxCol && columnValues(idxCol);
  const nCells = colors.length / 4;
  const listType = new arrow.FixedSizeList(4, new arrow.Field('item', new arrow.Uint8(), false));
  const chunks: arrow.Data<arrow.FixedSizeList<arrow.Uint8>>[] = [];
  let row = 0;
  for (const batch of table.batches) {
    const n = batch.numRows;
    const buf = new Uint8Array(n * 4);
    for (let i = 0; i < n; i++) {
      const ci = cellIndex ? cellIndex[row] : -1;
      if (ci >= 0 && ci < nCells) buf.set(colors.subarray(ci * 4, ci * 4 + 4), i * 4);
      row++;
    }
    const child = arrow.makeData({ type: new arrow.Uint8(), data: buf });
    chunks.push(arrow.makeData({ type: listType, length: n, child }));
  }
  return arrow.makeVector(chunks);
}

function viewportBbox(vs: OrthographicViewState, size: { width: number; height: number }): Bbox {
  const zoom = effectiveZoom(vs);
  const target = vs.target as number[];
  const unitsPerPx = Math.pow(2, -zoom);
  const hw = (size.width / 2) * unitsPerPx;
  const hh = (size.height / 2) * unitsPerPx;
  return [target[0] - hw, target[1] - hh, target[0] + hw, target[1] + hh];
}

/** The box to draw polygons for when the view settles on `view`: `held`, the one already
 * fetched, while it reaches past the view by half the padding or more, so the next pan has
 * polygons to show, and isn't far larger than the view needs; otherwise the view padded by
 * BBOX_PAD. */
export function boxToHold(view: Bbox, held: Bbox | null): Bbox {
  const padX = ((view[2] - view[0]) / 2) * BBOX_PAD;
  const padY = ((view[3] - view[1]) / 2) * BBOX_PAD;
  const padded: Bbox = [view[0] - padX, view[1] - padY, view[2] + padX, view[3] + padY];
  const covers = held && held[0] <= view[0] - padX / 2 && held[1] <= view[1] - padY / 2
    && held[2] >= view[2] + padX / 2 && held[3] >= view[3] + padY / 2;
  return covers && held[2] - held[0] < MAX_BOX_EXCESS * (padded[2] - padded[0]) ? held : padded;
}

// The viewport bbox is in the canvas coordinate space, which is image-pixel space when
// an image is shown (SpatialCanvas). The backend queries SpatialData polygons in world
// coordinates, so convert the pixel bbox to a world-space AABB (all four corners through
// pixel_to_world, since the affine may rotate) before sending it. Identity when there's
// no image (pixelToWorld undefined → the bbox is already world coordinates).
function bboxToWorld(b: Bbox, pixelToWorld?: Affine): Bbox {
  if (!pixelToWorld) return b;
  const [x0, y0, x1, y1] = b;
  const pts: [number, number][] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
    .map(([px, py]) => [wx(pixelToWorld, px, py), wy(pixelToWorld, px, py)]);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

interface Params {
  element: string | null;
  version: number;
  viewState: OrthographicViewState | null;
  size: { width: number; height: number } | null;
  colors: Uint8Array | null;
  opacity: number;
  outline: boolean;   // draw only the boundary stroke (vs. a filled polygon)
  lineWidth: number;  // outline stroke width in screen pixels
  enabled: boolean;  // shapes render mode active AND a polygon element is available
  // World->pixel transform when the canvas is in image-pixel space (undefined = world).
  modelMatrix?: Matrix4;
  // The pixel_to_world affine (present iff modelMatrix is), used to convert the
  // pixel-space viewport bbox back to the world coords the backend query expects.
  pixelToWorld?: Affine;
}

// Fetches the cell polygons intersecting the current viewport (debounced,
// LRU-cached, versioned by data_version) and returns a GeoArrowPolygonLayer
// colored by each cell's mapped color — filled, or as a boundary-only stroke of
// `lineWidth` pixels when `outline`. A module cache + a bump reducer so a settled
// fetch re-renders. Not enabled (points mode) / no
// polygon element → { layer: null }, so the points path is a no-op.
export function usePolygonBbox(
  { element, version, viewState, size, colors, opacity, outline, lineWidth, enabled, modelMatrix, pixelToWorld }: Params,
): { layer: Layer | null; loading: boolean } {
  const source = useDataSource();
  const sourceId = source?.id ?? '';
  const [tick, bump] = useReducer((x: number) => x + 1, 0);
  const [settled, setSettled] = useState<Bbox | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The last successfully built layer, kept on screen while the next viewport's
  // polygons load so the outlines don't blank out mid-pan. Dropped when the
  // geometry identity (session/element/version) changes, since stale geometry
  // from a different dataset must not linger.
  const lastLayer = useRef<Layer | null>(null);
  const lastIdentity = useRef<string>('');
  // Whether the settled box gave polygons to draw. One still loading, failed, or holding
  // more than POLYGON_LIMIT is not worth keeping: a smaller box may draw.
  const settledDrawn = useRef(false);

  const zoom = effectiveZoom(viewState);
  const target = viewState?.target as number[] | undefined;
  const tx = target ? target[0] : 0;
  const ty = target ? target[1] : 0;

  useEffect(() => {
    if (!enabled || !viewState || !size) { setSettled(null); return; }
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const view = viewportBbox(viewState, size);
      setSettled((held) => boxToHold(view, settledDrawn.current ? held : null));
    }, SETTLE_MS);
    return () => { if (timer.current) clearTimeout(timer.current); };
    // viewState/size are read at fire time; the primitive deps drive re-arming. Another
    // element settles again, since the held box may be too large for its polygons.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, element, zoom, tx, ty, size?.width, size?.height]);

  return useMemo(() => {
    const identity = `${sourceId}:${element}:${version}`;
    if (lastIdentity.current !== identity) lastLayer.current = null;  // new dataset/element → drop stale geometry
    const fetchShapes = source?.getShapesGeoArrow;
    if (!enabled || !element || !colors || !fetchShapes) {
      lastLayer.current = null;
      return { layer: null, loading: false };
    }
    // While the next bbox is settling or fetching, keep the previous polygons up.
    if (!settled) return { layer: lastLayer.current, loading: false };
    // Round the (world-space) bbox to integers so sub-unit jitter doesn't churn the key.
    const b = bboxToWorld(settled, pixelToWorld).map(Math.round) as Bbox;
    const key = `${sourceId}:${element}:${version}:${b.join(',')}`;
    const { table, failed: fetchFailed } = getTable(key, fetchShapes, element, b, bump);
    settledDrawn.current = !!table?.numRows;
    if (!table) return { layer: lastLayer.current, loading: !fetchFailed };
    // Over budget (viewport holds > POLYGON_LIMIT cells) → the backend returns a
    // 0-row table. Report no layer (not an empty one) so the caller shows just the
    // points instead of blanking. Clear lastLayer so stale outlines from a
    // denser-but-fitting neighbour bbox don't linger.
    if (table.numRows === 0) { lastLayer.current = null; return { layer: null, loading: false }; }

    // One color Vector drives the fill (filled style) or the boundary stroke
    // (outline style) — the other channel is off, so only the active one shows.
    const cellColors = buildFillColors(table, colors) as GeoArrowPolygonLayerProps['getFillColor'];
    const layer = new GeoArrowPolygonLayer({
      id: `cell-polygons-${element}`,
      data: table,
      filled: !outline,
      stroked: outline,
      getFillColor: cellColors,
      getLineColor: cellColors,
      getLineWidth: lineWidth,
      lineWidthUnits: 'pixels',
      opacity,
      pickable: false,
      _validate: false,
      modelMatrix,
      // The composite instantiates a GeoArrowSolidPolygonLayer for the fill (even in
      // outline style it triangulates the geometry); force its earcut onto the main
      // thread so no CDN worker is fetched, matching the points/shapes path elsewhere.
      _subLayerProps: { fill: { earcutWorkerUrl: null, _validate: false } },
    });
    lastLayer.current = layer;
    lastIdentity.current = identity;
    return { layer, loading: false };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, element, settled, colors, version, source, sourceId, opacity, outline, lineWidth, tick, modelMatrix, pixelToWorld]);
}
