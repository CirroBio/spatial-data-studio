import { describe, expect, it } from 'vitest';
import { acrossDistances, FIRST_RING, type AcrossDistances } from './across';
import { mulberry32 } from './random';

/** Every order of `items`. */
function orders<T>(items: T[]): T[][] {
  return items.length < 2 ? [items] : items.flatMap((item, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

/** Pairs of cells by group and ring, counted one by one. */
function pairsOf(codes: ArrayLike<number>, nCategories: number, xy: Float32Array, samples: ArrayLike<number>, { edges }: AcrossDistances): number[] {
  const counts = new Array<number>(nCategories * nCategories * edges.length).fill(0);
  for (let i = 0; i < codes.length; i++) {
    for (let j = 0; j < codes.length; j++) {
      if (i === j || codes[i] < 0 || codes[j] < 0 || samples[i] < 0 || samples[i] !== samples[j]) continue;
      const d = Math.hypot(xy[2 * i] - xy[2 * j], xy[2 * i + 1] - xy[2 * j + 1]);
      const ring = edges.findIndex((e) => d <= e);
      if (ring >= 0) counts[(codes[i] * nCategories + codes[j]) * edges.length + ring]++;
    }
  }
  return counts;
}

describe('acrossDistances', () => {
  it('compares the pairs in each ring with every shuffle of the labels in each sample', () => {
    const random = mulberry32(4);
    const xy = Float32Array.from({ length: 20 }, () => random());
    const samples = Int32Array.from([0, 0, 0, 0, 0, 1, 1, 1, 1, -1]);
    const codes = Int32Array.from([0, 0, 1, 1, 0, 1, 0, 1, -1, 1]);
    const found = acrossDistances(codes, 2, xy, samples, { reach: 6, rings: 3 });
    expect(found.edges[0]).toBeCloseTo(FIRST_RING * found.spacing, 6);
    expect(found.edges[2]).toBeCloseTo(6 * found.spacing, 6);
    expect([found.compared, found.measured]).toEqual([8, 8]);
    const observed = pairsOf(codes, 2, xy, samples, found);
    const shuffles = orders([0, 1, 2, 3, 4]).flatMap((one) => orders([5, 6, 7]).map((two) => {
      const labels = codes.slice();
      [...one, ...two].forEach((from, to) => { labels[to] = codes[from]; });
      return pairsOf(labels, 2, xy, samples, found);
    }));
    expect(observed.some((v) => v > 0)).toBe(true);
    observed.forEach((v, c) => {
      const mean = shuffles.reduce((sum, s) => sum + s[c], 0) / shuffles.length;
      const sd = Math.sqrt(shuffles.reduce((sum, s) => sum + (s[c] - mean) ** 2, 0) / shuffles.length);
      if (mean === 0) expect(found.ratio[c]).toBeNaN();
      else if (v === 0) expect(found.ratio[c]).toBe(-Infinity);
      else expect(found.ratio[c]).toBeCloseTo(Math.log2(v / mean), 8);
      if (sd < 1e-9) expect(found.z[c]).toBeNaN();
      else expect(found.z[c]).toBeCloseTo((v - mean) / sd, 6);
    });
  });

  // Patches of one group in a background of another.
  const n = 4000;
  const random = mulberry32(9);
  const xy = Float32Array.from({ length: 2 * n }, () => 100 * random());
  const inPatch = (i: number) => Math.hypot((xy[2 * i] % 50) - 25, (xy[2 * i + 1] % 50) - 25) < 8;
  const codes = Int32Array.from({ length: n }, (_, i) => Number(inPatch(i)));

  it('sees a group keep together out to the size of its patches', () => {
    const { ratio, z, edges } = acrossDistances(codes, 2, xy, undefined, { reach: 40, rings: 8 });
    const own = Array.from(ratio.slice(3 * 8));
    expect(own[0]).toBeGreaterThan(2);
    expect(z[3 * 8]).toBeGreaterThan(10);
    // Beyond a patch's width of 16 and short of the next, 34 away, the group is missing.
    const between = edges.findIndex((e) => e > 22);
    expect(own[between]).toBeLessThan(0);
  });

  it('measures from a share of the cells when there are too many pairs, to the same effect', () => {
    const all = acrossDistances(codes, 2, xy, undefined, { reach: 20, rings: 5 });
    const some = acrossDistances(codes, 2, xy, undefined, { reach: 20, rings: 5, maxPairs: 200_000 });
    expect(all.measured).toBe(n);
    expect(some.measured).toBeLessThan(n / 2);
    // The far rings, of tens of thousands of pairs.
    for (let c = 0; c < 4; c++) for (const r of [3, 4]) expect(Math.abs(some.ratio[c * 5 + r] - all.ratio[c * 5 + r])).toBeLessThan(0.3);
  });

  it('gives z-scores of mean 0 and spread 1 for labels that are random, measured from a share of the cells', () => {
    const cells = 300;
    const zs: number[] = [];
    for (let seed = 0; seed < 400; seed++) {
      const draw = mulberry32(1000 + seed);
      const labels = Int32Array.from({ length: cells }, () => Math.floor(3 * draw()));
      const { z } = acrossDistances(labels, 3, xy.slice(0, 2 * cells), undefined, { reach: 6, rings: 2, maxPairs: 3000, seed });
      zs.push(z[1], z[1 * 3 * 2 + 1], z[2 * 3 * 2 + 0]);
    }
    const mean = zs.reduce((a, v) => a + v, 0) / zs.length;
    const sd = Math.sqrt(zs.reduce((a, v) => a + (v - mean) ** 2, 0) / zs.length);
    expect(Math.abs(mean)).toBeLessThan(0.1);
    expect(sd).toBeGreaterThan(0.92);
    expect(sd).toBeLessThan(1.08);
  });

  it('refuses cells all at one position', () => {
    expect(() => acrossDistances(new Int32Array(5), 1, new Float32Array(10), undefined, { reach: 10, rings: 3 })).toThrow('different positions');
  });
});
