import { describe, expect, it } from 'vitest';
import { ringsTogether } from './AcrossReport';
import { bandNames } from './parts';

describe('bandNames', () => {
  it('names each band by its ends', () => {
    expect(bandNames([12.34, 80, 1204.6], 'µm')).toEqual(['0–12 µm', '12–80 µm', '80–1205 µm']);
    expect(bandNames([0.5, 1], null)).toEqual(['0–0.50', '0.50–1.0']);
  });

  it('keeps bands apart that round alike', () => {
    expect(new Set(bandNames([10.01, 10.02, 10.03], 'µm')).size).toBe(3);
  });
});

describe('ringsTogether', () => {
  it('counts rings beyond chance from the nearest out, up to the first that is not', () => {
    expect(ringsTogether([2, 1, 0.5, 1], [9, 5, 1.5, 4])).toBe(2);
    expect(ringsTogether([-1, 1], [-4, 9])).toBe(0);
    expect(ringsTogether([1, 1], [3, NaN])).toBe(1);
    // An excess too small to matter ends it, and a ring with nothing in it doesn't.
    expect(ringsTogether([1, 0.02, 1], [9, 9, 9])).toBe(1);
    expect(ringsTogether([1, NaN, 1, 0], [9, NaN, 9, 0])).toBe(3);
  });
});
