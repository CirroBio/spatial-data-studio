import { describe, expect, it } from 'vitest';
import { countPointsInRings, indicesInRings, pointInRing } from './pointInPolygon';

type Ring = [number, number][];

let seed = 1;
function random(): number {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
}

function points(n: number, stride: 2 | 3): Float32Array {
  return Float32Array.from({ length: n * stride }, () => random() * 100);
}

// A hand-drawn loop; a large wobble makes it cross itself.
function loop(vertices: number, wobble: number): Ring {
  return Array.from({ length: vertices }, (_, i) => {
    const a = (i / vertices) * 2 * Math.PI;
    const r = 30 + (random() - 0.5) * wobble;
    return [50 + r * Math.cos(a), 50 + r * Math.sin(a)];
  });
}

// Every point against every edge.
function byScan(coords: Float32Array, n: number, rings: Ring[]): number[] {
  const stride = coords.length / n;
  return Array.from({ length: n }, (_, i) => i)
    .filter((i) => rings.some((r) => r.length >= 3 && pointInRing(coords[i * stride], coords[i * stride + 1], r)));
}

describe('indicesInRings', () => {
  const n = 5000;
  it.each<[string, Ring[]]>([
    ['a triangle', [[[10, 10], [90, 20], [40, 80]]]],
    ['a drawn loop', [loop(400, 4)]],
    ['a loop that crosses itself', [loop(300, 50)]],
    ['a loop past the slab limit', [loop(6000, 10)]],
    ['overlapping loops', [loop(200, 5), [[0, 0], [60, 0], [60, 60], [0, 60]]]],
    ['a flat ring', [[[10, 50], [90, 50], [40, 50]]]],
    ['a ring closed on its first vertex', [[[10, 10], [90, 10], [90, 90], [10, 10]]]],
  ])('picks the points a full scan picks, for %s', (_, rings) => {
    for (const stride of [2, 3] as const) {
      const coords = points(n, stride);
      const expected = byScan(coords, n, rings);
      expect(indicesInRings(coords, n, rings)).toEqual(expected);
      expect(countPointsInRings(coords, n, rings)).toBe(expected.length);
    }
  });

  it('agrees with a full scan for points level with vertices and on edges', () => {
    const ring: Ring = [[2, 2], [8, 2], [8, 5], [5, 5], [5, 8], [2, 8]];
    const lattice = new Float32Array(Array.from({ length: 121 }, (_, i) => [i % 11, Math.floor(i / 11)]).flat());
    expect(indicesInRings(lattice, 121, [ring])).toEqual(byScan(lattice, 121, [ring]));
  });

  it('leaves out cells with no position, and rings with no inside', () => {
    const square: Ring = [[0, 0], [10, 0], [10, 10], [0, 10]];
    expect(indicesInRings(new Float32Array([NaN, NaN, 5, NaN, NaN, 5, 5, 5]), 4, [square])).toEqual([3]);
    expect(indicesInRings(new Float32Array([5, 5]), 1, [[[0, 0], [10, 10]]])).toEqual([]);
  });
});
