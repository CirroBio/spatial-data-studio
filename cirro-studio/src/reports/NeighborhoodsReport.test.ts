import { describe, expect, it } from 'vitest';
import { oneSidedPairs } from './NeighborhoodsReport';

describe('oneSidedPairs', () => {
  // Group 0 has more of group 1 beside it than the other way round.
  const z = Float64Array.from([0, 9, 1, 0]);
  const each = Float64Array.from([3, 4, 1.5, 3]);

  it('lists the direction beyond chance and beyond the other', () => {
    expect(oneSidedPairs(2, { z, each }, Float64Array.from([300, 100, 100, 300]))).toEqual([{ a: 0, b: 1, gap: 8 }]);
  });

  it('needs 20 cells each way with the other beside them', () => {
    // 100 / 4 is 25 cells, 28.5 / 1.5 is 19, and 76 / 4 is 19.
    expect(oneSidedPairs(2, { z, each }, Float64Array.from([300, 100, 28.5, 300]))).toEqual([]);
    expect(oneSidedPairs(2, { z, each }, Float64Array.from([300, 76, 100, 300]))).toEqual([]);
    expect(oneSidedPairs(2, { z, each: Float64Array.from([3, 4, 0, 3]) }, Float64Array.from([300, 100, 0, 300]))).toEqual([]);
  });
});
