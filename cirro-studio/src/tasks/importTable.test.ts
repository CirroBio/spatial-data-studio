import { describe, expect, it } from 'vitest';
import { parseDelimited } from '../reports/csv';
import { buildColumn, cellTableCsv, coordinateHeaders, countMatches, float32Text, inferKind, matchRows, sampleColumn, withinSample } from './importTable';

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

  // The same barcodes are printed on every Visium capture area, and joining sections keeps them.
  describe('in a store of two sections that share their barcodes', () => {
    const barcodes = Array.from({ length: 3000 }, (_, i) => `BC${String(i).padStart(4, '0')}-1`);
    const cells = [...barcodes, ...barcodes];
    const sections = cells.map((_, i) => (i < 3000 ? 'S1' : 'S2'));
    const label = barcodes.map((_, i) => (i < 900 ? 'Tumor' : 'Stroma'));

    it('counts the rows that name a spot of each', () => {
      expect(matchRows(cells, barcodes)).toMatchObject({ matched: 6000, spreadRows: 3000, duplicates: [] });
      expect(matchRows(barcodes, barcodes).spreadRows).toBe(0);
    });

    it('labels only the section the file is of', () => {
      const m = matchRows(withinSample(cells, sections), withinSample(barcodes, 'S1'));
      expect(m).toMatchObject({ matched: 3000, spreadRows: 0, unmatchedRows: 0 });
      const col = buildColumn(label, m.rowOfCell, 'categorical');
      if (col.kind !== 'categorical') throw new Error('not groups');
      const tumor = col.categories.indexOf('Tumor');
      expect(col.codes.slice(0, 3000).filter((c) => c === tumor)).toHaveLength(900);
      expect(col.codes.slice(3000).every((c) => c === -1)).toBe(true);
    });

    it('takes a file of both sections by its own column of them', () => {
      const m = matchRows(withinSample(cells, sections), withinSample(cells, sections.map((s) => ` ${s}`)));
      expect(m).toMatchObject({ matched: 6000, spreadRows: 0, duplicates: [] });
      expect([m.rowOfCell[0], m.rowOfCell[3000]]).toEqual([0, 3000]);
    });

    it('matches nothing by a missing sample', () => {
      expect(matchRows(withinSample(['c1'], ['']), withinSample(['c1'], 'NA')).matched).toBe(0);
    });
  });

  describe('the file\'s own column of samples', () => {
    // Sections 1 and 2 share 100 barcodes.
    const barcodes = Array.from({ length: 100 }, (_, i) => `BC${i}`);
    const cells = [...barcodes, ...barcodes];
    const sections = cells.map((_, i) => (i < 100 ? '1' : '2'));

    it('is not a column of clusters that are numbered as the samples are', () => {
      const clusters = (n: number) => barcodes.map((_, i) => String(1 + (i % n)));
      expect(sampleColumn(cells, sections, [barcodes, clusters(5)], 0)).toBe(-1);
      // Even when each is the number of a sample: every row then names a cell, of the wrong one.
      expect(sampleColumn(cells, sections, [barcodes, clusters(2)], 0)).toBe(-1);
      expect(sampleColumn(cells, sections, [cells, cells.map((_, i) => String(1 + (i % 5)))], 0)).toBe(-1);
    });

    it('is the one that puts every row on a cell of its own', () => {
      const clusters = cells.map((_, i) => String(1 + (i % 2)));
      expect(sampleColumn(cells, sections, [cells, clusters, sections], 0)).toBe(2);
      // A row it says no sample of, or an unknown one, would be left out without a word.
      const but = (value: string) => sections.map((s, i) => (i === 150 ? value : s));
      for (const value of ['', 'NA', '3']) expect(sampleColumn(cells, sections, [cells, but(value)], 0)).toBe(-1);
      // Two that do are for the user to choose from.
      expect(sampleColumn(cells, sections, [cells, sections, sections], 0)).toBe(-1);
    });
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

describe('cellTableCsv', () => {
  it('writes a table Import annotations reads back unchanged', () => {
    const scores = Float32Array.from([0.1, NaN, 2.5]);
    const csv = cellTableCsv(['a-1', 'b,2', 'c-3'], 'spot_id', [
      { header: 'cluster', values: { kind: 'categorical', codes: Int32Array.from([1, -1, 0]), categories: ['0', '1'] } },
      { header: 'score', values: { kind: 'numeric', values: scores } },
    ]);
    expect(csv).toBe('spot_id,cluster,score\r\na-1,1,0.1\r\n"b,2",,\r\nc-3,0,2.5\r\n');
    const table = parseDelimited(csv);
    const match = matchRows(['c-3', 'a-1', 'b,2'], table.columns[0]);
    expect(match.matched).toBe(3);
    const score = buildColumn(table.columns[2], match.rowOfCell, inferKind(table.columns[2]));
    // "0.1" reads as the float64 0.1, which a float32 can't hold, so the import keeps
    // float64; as float32 it is the value that was written out.
    if (score.kind !== 'numeric') throw new Error('score should import as numbers');
    expect(Float32Array.from(score.values)).toEqual(Float32Array.from([scores[2], scores[0], NaN]));
    const cluster = buildColumn(table.columns[1], match.rowOfCell, 'categorical');
    expect(cluster).toEqual({ kind: 'categorical', categories: ['0', '1'], codes: Int32Array.from([0, 1, -1]) });
  });
});

describe('float32Text', () => {
  it('gives the shortest text that reads back as the same float32', () => {
    for (const v of [0.1, 1 / 3, 1234.5678, -2.5e-8, 3.4e38]) {
      const f = Math.fround(v);
      const text = float32Text(f);
      expect(Math.fround(Number(text))).toBe(f);
      expect(text.length).toBeLessThanOrEqual(String(f).length);
    }
    expect(float32Text(Math.fround(0.1))).toBe('0.1');
    expect(float32Text(7)).toBe('7');
    expect(float32Text(NaN)).toBe('');
  });
});

describe('coordinateHeaders', () => {
  it('names the x and y after the coordinate field', () => {
    expect(coordinateHeaders('obsm:spatial')).toEqual(['spatial_x', 'spatial_y']);
  });
});
