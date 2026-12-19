import { describe, expect, it } from 'vitest';
import { buildColumn, countMatches, inferKind, matchRows } from './importTable';

describe('inferKind', () => {
  it('reads numbers, with missing values among them, as numeric', () => {
    expect(inferKind(['1', '2.5', '', 'NA', '-3e2', 'nan'])).toBe('numeric');
  });

  it('reads repeated text as groups and text that does not repeat as text', () => {
    expect(inferKind(['T cell', 'B cell', 'T cell', 'T cell', ''])).toBe('categorical');
    expect(inferKind(['near the margin', 'necrotic', 'fold in the section'])).toBe('text');
  });

  it('reads a column of nothing but missing values as groups, which is nothing to color', () => {
    expect(inferKind(['', 'NA'])).toBe('categorical');
  });
});

describe('matchRows', () => {
  it('finds each cell its row, and counts rows that name no cell and repeated keys', () => {
    const m = matchRows(['c1', 'c2', 'c3', 'c4'], [' c3', 'c1', 'zz', 'c1', '']);
    expect([...m.rowOfCell]).toEqual([1, -1, 0, -1]);
    expect(m.matched).toBe(2);
    expect(m.unmatchedRows).toBe(1);
    expect(m.duplicates).toEqual(['c1']);
  });

  it('counts the keys that name a cell', () => {
    expect(countMatches(new Set(['a', 'b']), ['a', 'b ', 'c'])).toBe(2);
  });
});

describe('buildColumn', () => {
  const rowOfCell = Int32Array.from([2, 0, -1, 1]);

  it('places numbers by cell, NaN where a cell has no row or no value, in float32 when nothing is lost', () => {
    const col = buildColumn(['1.5', '', '7'], rowOfCell, 'numeric');
    expect(col.kind).toBe('numeric');
    if (col.kind !== 'numeric') return;
    expect(col.values).toBeInstanceOf(Float32Array);
    expect([...col.values]).toEqual([7, 1.5, NaN, NaN]);
  });

  it('keeps float64 when float32 would round a value', () => {
    const col = buildColumn(['123456789', '0.1', '2'], rowOfCell, 'numeric');
    if (col.kind !== 'numeric') throw new Error('not numeric');
    expect(col.values).toBeInstanceOf(Float64Array);
    expect(col.values[0]).toBe(2);
    expect(col.values[1]).toBe(123456789);
  });

  it('makes groups in natural order, a missing value in none', () => {
    const col = buildColumn(['10', 'NA', '2'], rowOfCell, 'categorical');
    expect(col).toEqual({ kind: 'categorical', categories: ['2', '10'], codes: Int32Array.from([0, 1, -1, -1]) });
  });

  it('keeps text as text, a missing value as empty', () => {
    const col = buildColumn([' left edge ', 'NA', 'fold'], rowOfCell, 'text');
    expect(col).toEqual({ kind: 'text', values: ['fold', 'left edge', '', ''] });
  });
});
