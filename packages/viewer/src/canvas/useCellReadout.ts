import { useCallback, useMemo, useRef, type RefObject } from 'react';
import type { PickingInfo } from '@deck.gl/core';
import type { ScatterPositions } from './useArrowPositions';
import { estimateMeanSpacing, pointWorldRadius } from './buildSpotLayer';

type Point = [number, number];

// The pointer is over a cell inside its drawn radius, or this close to its center when the
// cell is drawn smaller than that.
const POINTER_REACH_PX = 3;

/** Cells bucketed on a square grid one mean spacing wide: about one cell to a bucket, so
 *  finding the cell under the pointer looks in a few buckets rather than at every cell. */
export interface CellGrid {
  x0: number;
  y0: number;
  size: number;
  cols: number;
  rows: number;
  /** Bucket b holds `cells[start[b]] .. cells[start[b + 1] - 1]`. */
  start: Int32Array;
  cells: Int32Array;
  stride: number;
}

export function buildCellGrid(positions: ScatterPositions): CellGrid | null {
  const size = estimateMeanSpacing(positions);
  if (!(size > 0)) return null;
  const { d0min: x0, d0max, d1min: y0, d1max } = positions.bounds;
  const cols = Math.floor((d0max - x0) / size) + 1;
  const rows = Math.floor((d1max - y0) / size) + 1;
  const stride = positions.positions.length / positions.numRows;
  const xy = positions.positions;
  // A cell with no position stays out of the grid (and out of the bounds).
  const bucketOf = (i: number): number => {
    const x = xy[i * stride];
    const y = xy[i * stride + 1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return -1;
    return Math.floor((y - y0) / size) * cols + Math.floor((x - x0) / size);
  };
  const start = new Int32Array(cols * rows + 1);
  for (let i = 0; i < positions.numRows; i++) {
    const b = bucketOf(i);
    if (b >= 0) start[b + 1]++;
  }
  for (let b = 0; b < cols * rows; b++) start[b + 1] += start[b];
  const cells = new Int32Array(start[cols * rows]);
  const next = start.slice(0, cols * rows);
  for (let i = 0; i < positions.numRows; i++) {
    const b = bucketOf(i);
    if (b >= 0) cells[next[b]++] = i;
  }
  return { x0, y0, size, cols, rows, start, cells, stride };
}

/** The cell whose center is nearest (x, y) and no farther than `reach`, or -1. That is the
 *  cell the canvas draws there: overlapping points are merged nearest-center-first
 *  (buildSpotLayer). */
export function cellAt(
  grid: CellGrid, positions: Float32Array, x: number, y: number, reach: number,
  hidden?: ReadonlySet<number> | null,
): number {
  const { x0, y0, size, cols, rows, start, cells, stride } = grid;
  const span = Math.ceil(reach / size);
  const col = Math.floor((x - x0) / size);
  const row = Math.floor((y - y0) / size);
  let best = -1;
  let bestDist = reach * reach;
  for (let r = Math.max(0, row - span); r <= Math.min(rows - 1, row + span); r++) {
    for (let c = Math.max(0, col - span); c <= Math.min(cols - 1, col + span); c++) {
      const b = r * cols + c;
      for (let k = start[b]; k < start[b + 1]; k++) {
        const i = cells[k];
        if (hidden?.has(i)) continue;
        const dx = positions[i * stride] - x;
        const dy = positions[i * stride + 1] - y;
        const dist = dx * dx + dy * dy;
        if (dist <= bestDist) { best = i; bestDist = dist; }
      }
    }
  }
  return best;
}

/** Where the readout goes: the pointer's position in the canvas, whether it sits to the
 *  pointer's left and above it (away from the nearer edges), and the cell's row. */
export interface CellReadoutAt {
  x: number;
  y: number;
  left: boolean;
  above: boolean;
  row: number;
  /** The view it was found in. */
  view: unknown;
}

/** Shows a readout, or none: CellReadout's handle. It keeps the readout itself, so a
 *  pointer moving over cells re-renders the readout and not the canvas around it. */
export type ShowReadout = (at: CellReadoutAt | null) => void;

/**
 * Finds the cell under the pointer and shows it in CellReadout. Off while `enabled` is
 * false: the host didn't ask for it, a drawing tool has the pointer, or the view is 3D,
 * where a screen point has no one cell under it.
 */
export function useCellReadout({ enabled, positions, pointSize, worldPerPixel, view, pointOf, hidden }: {
  enabled: boolean;
  positions: ScatterPositions | null;
  pointSize: number;
  worldPerPixel: number;
  view: unknown;
  pointOf: (info: PickingInfo) => Point | null;
  hidden?: ReadonlySet<number> | null;
}): { show: RefObject<ShowReadout | null>; onHover: ((info: PickingInfo) => void) | undefined } {
  const grid = useMemo(() => (enabled && positions ? buildCellGrid(positions) : null), [enabled, positions]);
  const show = useRef<ShowReadout | null>(null);
  const onHover = useCallback((info: PickingInfo) => {
    // deck.gl reports the pointer leaving the canvas as a hover at (-1, -1), which still
    // unprojects to a point just past the corner.
    const point = info.x >= 0 && info.y >= 0 ? pointOf(info) : null;
    const row = grid && positions && point
      ? cellAt(grid, positions.positions, point[0], point[1],
        Math.max(pointWorldRadius(positions, pointSize), POINTER_REACH_PX * worldPerPixel), hidden)
      : -1;
    if (row < 0 || !info.viewport) { show.current?.(null); return; }
    const { width, height } = info.viewport;
    show.current?.({
      x: info.x,
      y: info.y,
      left: info.x > width / 2,
      above: info.y > height / 2,
      row,
      view,
    });
  }, [grid, positions, pointSize, worldPerPixel, view, pointOf, hidden]);
  return { show, onHover: enabled ? onHover : undefined };
}
