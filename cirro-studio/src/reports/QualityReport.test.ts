import { describe, expect, it } from 'vitest';
import type { QualityMetricResult } from '../analysis/quality';
import { flagCells } from './QualityReport';

describe('flagCells', () => {
  const measure = (metric: QualityMetricResult['metric'], local: number[], overall: number[]): QualityMetricResult =>
    ({ metric, values: Float32Array.from(local, (_, i) => i), local: Float32Array.from(local), overall: Float32Array.from(overall) });
  // Low counts; low counts and high mito; high mito; low against the tissue alone; high counts; no neighbours.
  const counts = measure('counts', [-4, -5, 0, -1, 9, NaN], [-4, 0, 0, -6, 9, NaN]);
  const mito = measure('mito', [0, 4, 3.5, -8, 0, NaN], [0, 0, 5, 0, 0, NaN]);

  it('names what each cell is flagged for, low counts and high mitochondrial share', () => {
    const { categories, codes } = flagCells([counts, mito], 3);
    expect(categories).toEqual(['Passes', 'Low counts', 'High mitochondrial', 'Several']);
    expect(Array.from(codes)).toEqual([1, 3, 2, 0, 0, -1]);
  });

  it('counts each measure against the neighbours, the tissue and both, and lists the cells either flags', () => {
    const { perMeasure, flagged } = flagCells([counts, mito], 3);
    expect(perMeasure.index).toEqual(['counts', 'mito']);
    expect(Object.fromEntries(Object.entries(perMeasure.columns).map(([k, v]) => [k, Array.from(v as Float64Array)]))).toEqual({
      median: [2, 2], flagged_local: [2, 2], flagged_overall: [2, 1], flagged_both: [1, 1],
    });
    expect(flagged.index).toEqual(['0', '1', '2', '3']);
    expect(Array.from(flagged.columns.local as Float64Array)).toEqual([1, 1, 1, 0]);
    expect(Array.from(flagged.columns.overall as Float64Array)).toEqual([1, 0, 1, 1]);
  });
});
