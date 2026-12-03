import { describe, expect, it } from 'vitest';
import { buildCellGrid, cellAt } from './useCellReadout';
import type { ScatterPositions } from './useArrowPositions';

function scatter(points: [number, number][]): ScatterPositions {
  const finite = points.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  return {
    positions: new Float32Array(points.flat()),
    numRows: points.length,
    bounds: {
      d0min: Math.min(...finite.map((p) => p[0])), d0max: Math.max(...finite.map((p) => p[0])),
      d1min: Math.min(...finite.map((p) => p[1])), d1max: Math.max(...finite.map((p) => p[1])),
    },
  };
}

// A 10 x 10 lattice one unit apart: row i sits at (i % 10, floor(i / 10)).
const lattice = scatter(Array.from({ length: 100 }, (_, i) => [i % 10, Math.floor(i / 10)]));

// The nearest cell within `reach`, found by looking at every cell.
function nearestByScan(s: ScatterPositions, x: number, y: number, reach: number): number {
  let best = -1;
  let bestDist = reach * reach;
  for (let i = 0; i < s.numRows; i++) {
    const dist = (s.positions[i * 2] - x) ** 2 + (s.positions[i * 2 + 1] - y) ** 2;
    if (dist <= bestDist) { best = i; bestDist = dist; }
  }
  return best;
}

describe('cellAt', () => {
  const grid = buildCellGrid(lattice)!;

  it('finds the cell under the point', () => {
    expect(cellAt(grid, lattice.positions, 3.1, 4.2, 0.5)).toBe(43);
  });

  it('finds nothing farther than the reach', () => {
    expect(cellAt(grid, lattice.positions, 3.5, 4.5, 0.5)).toBe(-1);
    expect(cellAt(grid, lattice.positions, -2, -2, 0.5)).toBe(-1);
  });

  it('looks past the neighbouring buckets when the reach is wide', () => {
    expect(cellAt(grid, lattice.positions, -3, 0, 3.5)).toBe(0);
  });

  it('agrees with a scan of every cell', () => {
    const cloud = scatter(Array.from({ length: 500 }, (_, i) => [Math.sin(i * 12.9898) * 50, Math.cos(i * 78.233) * 20]));
    const cloudGrid = buildCellGrid(cloud)!;
    for (let k = 0; k < 200; k++) {
      const x = Math.sin(k * 3.7) * 55;
      const y = Math.cos(k * 1.3) * 25;
      expect(cellAt(cloudGrid, cloud.positions, x, y, 2)).toBe(nearestByScan(cloud, x, y, 2));
    }
  });

  it('passes over hidden cells', () => {
    expect(cellAt(grid, lattice.positions, 3.1, 4.2, 1, new Set([43]))).toBe(53);
  });

  it('leaves out cells with no position', () => {
    const gappy = scatter([[0, 0], [NaN, NaN], [1, 1]]);
    const gappyGrid = buildCellGrid(gappy)!;
    expect(gappyGrid.cells.length).toBe(2);
    expect(cellAt(gappyGrid, gappy.positions, 0.9, 0.9, 1)).toBe(2);
  });
});

describe('buildCellGrid', () => {
  it('has no grid for an empty table', () => {
    expect(buildCellGrid(scatter([]))).toBeNull();
  });
});
