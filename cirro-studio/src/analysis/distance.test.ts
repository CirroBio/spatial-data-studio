import { describe, expect, it } from 'vitest';
import { distanceBands, distanceToNearest, distanceTrends } from './distance';
import { mulberry32 } from './random';
import { cscFromDense } from './testData';

const random = mulberry32(7);
const scatter = (n: number) => Float32Array.from({ length: 2 * n }, () => random() * 100);

describe('distanceToNearest', () => {
  it('refuses a cell with no position, rather than lose the ones near it', () => {
    expect(() => distanceToNearest(Float32Array.from([0, 0, NaN, 1, 2, 2]), Uint8Array.from([1, 1, 0]), undefined)).toThrow('cell 1 has no finite position');
  });

  it('matches a search of every pair, for scattered and gathered targets', () => {
    const n = 600;
    const xy = scatter(n);
    for (const inTarget of [(i: number) => i % 7 === 0, (i: number) => xy[2 * i] < 20 && xy[2 * i + 1] < 20]) {
      const target = Uint8Array.from({ length: n }, (_, i) => Number(inTarget(i)));
      const found = distanceToNearest(xy, target, undefined);
      for (let i = 0; i < n; i++) {
        let best = Infinity;
        for (let j = 0; j < n; j++) if (target[j]) best = Math.min(best, Math.hypot(xy[2 * i] - xy[2 * j], xy[2 * i + 1] - xy[2 * j + 1]));
        expect(found[i]).toBeCloseTo(target[i] ? 0 : best, 4);
      }
    }
  });

  it('measures many targets at one position', () => {
    const xy = Float32Array.from([...Array.from({ length: 40 }, () => 1), 4, 5]);
    expect(distanceToNearest(xy, Uint8Array.from({ length: 21 }, (_, i) => Number(i < 20)), undefined)[20]).toBe(5);
  });

  it('keeps to each sample, and has none where a sample holds no target', () => {
    const xy = Float32Array.from([0, 0, 3, 0, 1, 0, 2, 0, 9, 9]);
    const d = distanceToNearest(xy, Uint8Array.from([1, 0, 0, 0, 0]), Int32Array.from([0, 0, 1, 0, -1]));
    expect(Array.from(d)).toEqual([0, 3, NaN, 2, NaN]);
  });
});

describe('distanceBands', () => {
  it('splits the followed cells evenly, leaving out the rest', () => {
    const { edges, band, sizes } = distanceBands(Float32Array.from([1, 2, 3, 4, 5, 6, NaN, 100]), Uint8Array.from([1, 1, 1, 1, 1, 1, 1, 0]), 3);
    expect(Array.from(edges)).toEqual([2, 4, 6]);
    expect(Array.from(band)).toEqual([0, 0, 1, 1, 2, 2, -1, -1]);
    expect(Array.from(sizes)).toEqual([2, 2, 2]);
  });

  it('puts cells at one distance in one band', () => {
    const { edges, sizes } = distanceBands(Float32Array.from([1, 1, 1, 1, 5, 6]), new Uint8Array(6).fill(1), 3);
    expect(Array.from(edges)).toEqual([1, 6]);
    expect(Array.from(sizes)).toEqual([4, 2]);
  });
});

describe('distanceTrends', () => {
  /** Spearman's correlation the slow way: Pearson's of the average ranks. */
  function spearman(a: number[], b: number[]) {
    const rank = (v: number[]) => v.map((x) => v.filter((y) => y < x).length + (v.filter((y) => y === x).length + 1) / 2);
    const [x, y] = [rank(a), rank(b)];
    const mean = (a.length + 1) / 2;
    const sum = (f: (i: number) => number) => x.reduce((s, _, i) => s + f(i), 0);
    return sum((i) => (x[i] - mean) * (y[i] - mean)) / Math.sqrt(sum((i) => (x[i] - mean) ** 2) * sum((i) => (y[i] - mean) ** 2));
  }

  it('correlates each gene with distance over the followed cells, zeros and ties included', () => {
    const n = 80;
    const distance = Float32Array.from({ length: n }, () => Math.round(random() * 20));
    const dense = Array.from({ length: n }, (_, i) => [
      distance[i] > 8 ? distance[i] + Math.round(3 * random()) : 0, random() < 0.5 ? 0 : Math.round(4 * random()) - 1, i === 3 ? 1 : 0, 2,
    ]);
    const follow = Uint8Array.from({ length: n }, (_, i) => Number(i % 5 !== 0));
    const { band, sizes } = distanceBands(distance, follow, 4);
    const trends = distanceTrends(cscFromDense(dense), distance, band, sizes, 2);
    // Gene 2 is seen in one cell, and gene 3 never varies.
    expect(trends.map((t) => t.gene).sort()).toEqual(['g0', 'g1']);
    const cells = Array.from({ length: n }, (_, i) => i).filter((i) => follow[i]);
    for (const t of trends) {
      const g = Number(t.gene[1]);
      expect(t.rho).toBeCloseTo(spearman(cells.map((c) => dense[c][g]), cells.map((c) => distance[c])), 10);
      const inFirst = cells.filter((c) => band[c] === 0);
      expect(t.means[0]).toBeCloseTo(inFirst.reduce((s, c) => s + dense[c][g], 0) / inFirst.length, 5);
    }
    expect(trends[0].gene).toBe('g0');
  });
});
