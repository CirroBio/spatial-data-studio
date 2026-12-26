import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import { describe, expect, it } from 'vitest';
import { micronsPerUnit, scaleBar } from './scaleBar';

describe('scaleBar', () => {
  it('picks a round length near a fifth of the width', () => {
    expect(scaleBar(7258)).toEqual({ fraction: 1000 / 7258, label: '1 mm' });
    expect(scaleBar(900)).toEqual({ fraction: 100 / 900, label: '100 µm' });
    expect(scaleBar(260)).toEqual({ fraction: 50 / 260, label: '50 µm' });
  });
});

describe('micronsPerUnit', () => {
  const placed = (worldPerSpatialUnit: number | null) => ({ worldPerSpatialUnit }) as CheckpointHandle;

  it('is the size of a pixel where microns are drawn among the pixels', () => {
    // 590 µm of tissue, saved with MERSCOPE's 0.108 µm pixels: 5463 units wide.
    const microns = micronsPerUnit('merscope', placed(1 / 0.108))!;
    expect(5463 * microns).toBeCloseTo(590, 0);
    const bar = scaleBar(5463 * microns);
    expect(bar.label).toBe('100 µm');
    expect(bar.fraction * 590).toBeCloseTo(100, 1);
    // Xenium's cells as circles are placed among its 0.2125 µm pixels.
    expect(micronsPerUnit('xenium', placed(1 / 0.2125))).toBeCloseTo(0.2125, 9);
  });

  it('is one where microns are drawn as they are', () => {
    expect(micronsPerUnit('xenium', placed(1))).toBe(1);
  });

  it("is unknown when the store doesn't say", () => {
    expect(micronsPerUnit('visium', placed(1))).toBeNull();
    expect(micronsPerUnit(null, placed(1))).toBeNull();
    expect(micronsPerUnit('merscope', placed(null))).toBeNull();
  });
});
