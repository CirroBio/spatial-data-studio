import { tableFromArrays } from 'apache-arrow';
import { describe, expect, it } from 'vitest';
import { boxToHold, trimCache, type Bbox } from './usePolygonBbox';

const around = (x: number, y: number, size: number): Bbox => [x - size / 2, y - size / 2, x + size / 2, y + size / 2];

describe('boxToHold', () => {
  const held = boxToHold(around(0, 0, 100), null);

  it('pads the view when nothing is held', () => {
    expect(held).toEqual([-75, -75, 75, 75]);
  });

  it('keeps the held box while the view stays well inside it', () => {
    expect(boxToHold(around(12, -12, 100), held)).toBe(held);
    expect(boxToHold(around(0, 0, 80), held)).toBe(held);
  });

  it('takes a new box once the view nears its edge', () => {
    expect(boxToHold(around(20, 0, 100), held)).toEqual([-55, -75, 95, 75]);
    expect(boxToHold(around(30, 0, 100), held)).toEqual([-45, -75, 105, 75]);
    expect(boxToHold(around(0, 0, 200), held)).toEqual([-150, -150, 150, 150]);
  });

  it('takes a smaller box after a large zoom in', () => {
    expect(boxToHold(around(0, 0, 40), held)).toEqual([-30, -30, 30, 30]);
  });
});

describe('trimCache', () => {
  const cacheOf = (...keys: string[]) => new Map(keys.map((k) => [k, tableFromArrays({ xy: new Float64Array(1000) })]));

  it('drops the least recently used tables until the rest fit', () => {
    const cache = cacheOf('a', 'b', 'c');
    trimCache(cache, 17_000);
    expect([...cache.keys()]).toEqual(['b', 'c']);
  });

  it('keeps the newest table however large it is', () => {
    const cache = cacheOf('a', 'b');
    trimCache(cache, 1);
    expect([...cache.keys()]).toEqual(['b']);
  });
});
