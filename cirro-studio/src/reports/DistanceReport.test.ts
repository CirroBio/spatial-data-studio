import { describe, expect, it } from 'vitest';
import { bandNames } from './DistanceReport';

describe('bandNames', () => {
  it('names each band by its ends', () => {
    expect(bandNames([12.34, 80, 1204.6], 'µm')).toEqual(['0–12 µm', '12–80 µm', '80–1205 µm']);
    expect(bandNames([0.5, 1], null)).toEqual(['0–0.50', '0.50–1.0']);
  });

  it('keeps bands apart that round alike', () => {
    expect(new Set(bandNames([10.01, 10.02, 10.03], 'µm')).size).toBe(3);
  });
});
