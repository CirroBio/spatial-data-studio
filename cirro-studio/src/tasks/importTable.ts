// A table of cells from elsewhere (a CSV or TSV with a row per cell) joined onto the
// store's cells by a key column, and each of its other columns turned into an obs column:
// numbers, groups (a categorical) or free text.
import { toCsv } from '../reports/csv';
import type { ObsColumn } from '../stack/editor';
import type { ObsValues } from './data';

export type ImportKind = ObsColumn['kind'];

// What pandas reads as missing by default, less the spellings no export tool writes.
const MISSING = new Set(['', 'na', 'nan', 'n/a', 'null', 'none', '<na>']);
export const isMissing = (v: string) => MISSING.has(v.trim().toLowerCase());

const parseNumber = (v: string) => (isMissing(v) ? NaN : Number(v.trim()));

// A text column becomes groups when its values repeat this much, as anndata turns a
// string column into a categorical when it has fewer levels than rows; a column of
// identifiers or free notes stays text.
const MAX_GROUP_SHARE = 0.5;
// Past this many levels a legend and a color per group stop meaning anything.
export const MAX_GROUPS = 1000;

/** The kind a column reads as: numbers when every present value is one, groups when its
 * values repeat, text otherwise. */
export function inferKind(values: readonly string[]): ImportKind {
  let present = 0;
  let numeric = true;
  const levels = new Set<string>();
  for (const v of values) {
    if (isMissing(v)) continue;
    present += 1;
    if (numeric && Number.isNaN(Number(v.trim()))) numeric = false;
    if (levels.size <= MAX_GROUPS) levels.add(v.trim());
  }
  if (present && numeric) return 'numeric';
  return levels.size <= MAX_GROUPS && levels.size <= Math.max(1, present * MAX_GROUP_SHARE) ? 'categorical' : 'text';
}

/** Whether the column holds no value at all. */
export const isBlank = (values: readonly string[]) => values.every(isMissing);

/** Whether every present value is a number, so the column can be imported as numbers. */
export const allNumeric = (values: readonly string[]) => values.every((v) => isMissing(v) || !Number.isNaN(Number(v.trim())));

export interface RowMatch {
  // For each cell, the file row that describes it, or -1.
  rowOfCell: Int32Array;
  // Cells with a row in the file.
  matched: number;
  // File rows that name more than one cell, as names repeat where samples were joined.
  spreadRows: number;
  // File rows that name no cell in the store.
  unmatchedRows: number;
  // Keys that more than one file row holds; a cell can only take one row's values.
  duplicates: string[];
}

/** How many of `fileKeys` name a cell, to rank candidate key columns. */
export function countMatches(cellLabels: ReadonlySet<string>, fileKeys: readonly string[]): number {
  let n = 0;
  for (const k of fileKeys) if (cellLabels.has(k.trim())) n += 1;
  return n;
}

// Between a name and its sample in one key; no exported table holds it.
const KEY_SEPARATOR = '\u0000';

/** Names that hold only within their sample, a sample for each or one for all; a name or a
 * sample that is missing names nothing. */
export const withinSample = (names: readonly string[], samples: readonly string[] | string): string[] => names.map((name, i) => {
  const sample = typeof samples === 'string' ? samples : samples[i];
  return isMissing(name) || isMissing(sample) ? '' : `${name.trim()}${KEY_SEPARATOR}${sample.trim()}`;
});

/** A key as the user knows it. */
export const keyLabel = (key: string) => key.replace(KEY_SEPARATOR, ' in ');

/** Each cell's row in the file, by the cell's label and the file's key column. */
export function matchRows(cellLabels: readonly string[], fileKeys: readonly string[]): RowMatch {
  const rowOf = new Map<string, number>();
  const duplicates = new Set<string>();
  fileKeys.forEach((raw, row) => {
    const key = raw.trim();
    if (isMissing(key)) return;
    if (rowOf.has(key)) duplicates.add(key);
    else rowOf.set(key, row);
  });
  const rowOfCell = new Int32Array(cellLabels.length).fill(-1);
  let matched = 0;
  const used = new Set<number>();
  const spread = new Set<number>();
  cellLabels.forEach((label, cell) => {
    const row = rowOf.get(label);
    if (row === undefined) return;
    rowOfCell[cell] = row;
    if (used.has(row)) spread.add(row);
    used.add(row);
    matched += 1;
  });
  return { rowOfCell, matched, spreadRows: spread.size, unmatchedRows: rowOf.size - used.size, duplicates: [...duplicates] };
}

/** The file's column that says which sample each row is of, or -1 where that is for the user
 * to say. The values alone don't settle it: clusters are numbered as samples can be. So the
 * names must repeat in the file, and this one column must put every row on one cell. */
export function sampleColumn(cellLabels: readonly string[], samples: readonly string[], columns: readonly string[][], keyColumn: number): number {
  const keys = columns[keyColumn];
  if (!matchRows(cellLabels, keys).duplicates.length) return -1;
  const known = new Set(samples);
  const cells = withinSample(cellLabels, samples);
  const found = columns.flatMap((values, i) => {
    if (i === keyColumn || countMatches(known, values) < values.length) return [];
    const { duplicates, spreadRows, unmatchedRows } = matchRows(cells, withinSample(keys, values));
    return duplicates.length || spreadRows || unmatchedRows ? [] : [i];
  });
  return found.length === 1 ? found[0] : -1;
}

/** A file column as an obs column of `kind`, a value per cell; a cell with no row, or a
 * missing value, is NaN, no group, or empty text. */
export function buildColumn(values: readonly string[], rowOfCell: Int32Array, kind: ImportKind): ObsColumn {
  const n = rowOfCell.length;
  const at = (cell: number) => (rowOfCell[cell] < 0 ? '' : values[rowOfCell[cell]]);
  if (kind === 'numeric') {
    const numbers = Float64Array.from({ length: n }, (_, cell) => parseNumber(at(cell)));
    // float32 halves what a version saves, so it is used whenever no value loses digits.
    const narrow = Float32Array.from(numbers);
    return { kind: 'numeric', values: narrow.every((v, i) => Object.is(v, numbers[i]) || (Number.isNaN(v) && Number.isNaN(numbers[i]))) ? narrow : numbers };
  }
  if (kind === 'text') {
    return { kind: 'text', values: Array.from({ length: n }, (_, cell) => (isMissing(at(cell)) ? '' : at(cell).trim())) };
  }
  const codeOf = new Map<string, number>();
  const codes = new Int32Array(n);
  for (let cell = 0; cell < n; cell++) {
    const v = at(cell);
    if (isMissing(v)) { codes[cell] = -1; continue; }
    const level = v.trim();
    let code = codeOf.get(level);
    if (code === undefined) { code = codeOf.size; codeOf.set(level, code); }
    codes[cell] = code;
  }
  // Levels in natural order, so the legend lists them that way; codes renumbered to match.
  const levels = [...codeOf.keys()];
  const sorted = [...levels].sort(naturalCompare);
  const sortedAt = new Map(sorted.map((l, i) => [l, i]));
  const remap = Int32Array.from(levels, (l) => sortedAt.get(l)!);
  for (let cell = 0; cell < n; cell++) if (codes[cell] >= 0) codes[cell] = remap[codes[cell]];
  return { kind: 'categorical', categories: sorted, codes };
}

// "2" before "10", so numbered groups (cluster labels) list in order.
const naturalCompare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

/** The column headers a cell table gives the positions in coordinate field `coords`
 * (`obsm:spatial` -> `spatial_x`, `spatial_y`). */
export function coordinateHeaders(coords: string): [string, string] {
  const key = coords.slice(coords.indexOf(':') + 1).replace(/[^A-Za-z0-9_.-]+/g, '_');
  return [`${key}_x`, `${key}_y`];
}

/** The shortest decimal that reads back as the same float32, so a value written out and
 * imported again is the value it was, not a float64 expansion of it. */
export function float32Text(v: number): string {
  if (Number.isNaN(v)) return '';
  if (Number.isInteger(v)) return String(v);
  for (let digits = 1; digits < 9; digits++) {
    const text = v.toPrecision(digits);
    if (Math.fround(Number(text)) === v) return String(Number(text));
  }
  return String(Number(v.toPrecision(9)));
}

export interface CellTableColumn { header: string; values: ObsValues }

/** The store's cells as CSV, a row per cell: its name under `idHeader`, then each column,
 * a missing value left empty. What Import annotations reads back unchanged. */
export function cellTableCsv(ids: readonly string[], idHeader: string, columns: readonly CellTableColumn[]): string {
  const text = columns.map(({ values }) => (values.kind === 'numeric'
    ? (cell: number) => float32Text(values.values[cell])
    : (cell: number) => (values.codes[cell] < 0 ? '' : values.categories[values.codes[cell]])));
  const rows = ids.map((id, cell) => {
    const row: Record<string, string> = { [idHeader]: id };
    columns.forEach((c, j) => { row[c.header] = text[j](cell); });
    return row;
  });
  return toCsv(rows, [idHeader, ...columns.map((c) => c.header)].map((h) => ({ key: h, label: h })));
}
