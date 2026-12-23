import { describe, expect, it } from 'vitest';
import { cellQuality, localZ, overallZ } from './quality';
import { cscFromDense } from './testData';

describe('localZ', () => {
  // Cell 0's neighbours hold 1, 2, 3, 4, 10: median 3, deviations 2, 1, 0, 1, 7 with median 1.
  const neighbors = Int32Array.from([1, 2, 3, 4, 5]);
  const all = (row: Int32Array, n: number) => Int32Array.from({ length: n * 5 }, (_, i) => (i < 5 ? row[i] : -1));

  it('scores a cell against its neighbours, itself left out', () => {
    const z = localZ([9, 1, 2, 3, 4, 10], all(neighbors, 6), 5);
    expect(z[0]).toBeCloseTo(0.6744897501960817 * 6, 5);
    expect(z[1]).toBeNaN();
  });

  it('is 0 where the neighbours do not vary', () => {
    expect(localZ([9, 2, 2, 2, 2, 10], all(neighbors, 6), 5)[0]).toBe(0);
  });
});

describe('overallZ', () => {
  it('uses the judged cells alone, and the mean of the middle two of an even number', () => {
    // 1, 2, 4, 9: median 3, deviations 2, 1, 1, 6 with median 1.5.
    const z = overallZ([1, 2, 4, 9, 1000], (i) => i < 4);
    expect(z[3]).toBeCloseTo((0.6744897501960817 * 6) / 1.5, 5);
    expect(z[4]).toBeNaN();
  });
});

describe('cellQuality', () => {
  const ring = (n: number, k: number) => Int32Array.from({ length: n * k }, (_, e) => (Math.floor(e / k) + 1 + (e % k)) % n);

  it('measures total counts, genes detected and the mitochondrial share', () => {
    const m = cscFromDense([[3, 0, 1], [2, 2, 0], [0, 5, 5], [1, 1, 2]], ['A', 'B', 'MT-CO1']);
    const found = cellQuality(m, ring(4, 2), 2);
    expect(found.map((r) => r.metric)).toEqual(['counts', 'genes', 'mito']);
    expect(Array.from(found[0].values)).toEqual([4, 4, 10, 4]);
    expect(Array.from(found[1].values)).toEqual([2, 2, 2, 3]);
    expect(Array.from(found[2].values)).toEqual([0.25, 0, 0.5, 0.5]);
  });

  it('judges values that are not counts by the genes detected alone', () => {
    const m = cscFromDense([[0.5, 0], [1.5, 2.5], [0.1, 0]], ['A', 'mt-Co1']);
    expect(cellQuality(m, ring(3, 2), 2).map((r) => r.metric)).toEqual(['genes']);
  });
});
