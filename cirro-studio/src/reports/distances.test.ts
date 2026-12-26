import { describe, expect, it } from 'vitest';
import { ringsTogether } from './AcrossReport';
import { keptDistances } from './distanceUnit';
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

describe('keptDistances', () => {
  it('converts pixels an earlier version called microns, and says so', () => {
    const old = keptDistances({ unit: 'µm' }, 0.108);
    expect(old).toMatchObject({ unit: 'µm', scale: 0.108 });
    expect(old.fault).toMatch(/0\.108 µm a pixel/);
  });

  it('drops a unit the store does not bear out', () => {
    expect(keptDistances({ unit: 'µm' }, null)).toMatchObject({ unit: null, scale: 1, fault: expect.stringMatching(/without a unit/) });
  });

  it('leaves alone what was right', () => {
    const right = { scale: 1, fault: null };
    expect(keptDistances({ unit: 'µm' }, 1)).toEqual({ unit: 'µm', ...right });
    expect(keptDistances({ unit: 'µm', microns_per_unit: 0.108 }, 0.108)).toEqual({ unit: 'µm', ...right });
    expect(keptDistances({ unit: null }, null)).toEqual({ unit: null, ...right });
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
