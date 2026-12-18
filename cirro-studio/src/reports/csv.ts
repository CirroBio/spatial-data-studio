// Delimited text (RFC 4180): a report's tables written as CSV for pandas, R or a
// spreadsheet, and a table of cells read back in to annotate them.
import type { Column } from '../tasks/parts';

/** A number as it is held (a missing one left empty); text quoted when it holds a comma,
 * a quote or a line break, with its quotes doubled. */
function csvField(v: unknown): string {
  if (typeof v === 'number') return Number.isNaN(v) ? '' : String(v);
  const text = String(v);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Every row, in the order given, under the columns' labels: the values as they are, not
 * as the table formats them. */
export function toCsv<R extends object>(rows: R[], columns: Column<R>[]): string {
  const line = (cells: unknown[]) => `${cells.map(csvField).join(',')}\r\n`;
  return line(columns.map((c) => c.label)) + rows.map((r) => line(columns.map((c) => r[c.key]))).join('');
}

/** A file name for a table called `name`: letters and digits, lowercase, joined by dashes. */
export const csvFileName = (name: string) =>
  `${name.trim().replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'table'}.csv`;

export interface DelimitedTable {
  header: string[];
  // One array per header name, each with a value for every row.
  columns: string[][];
}

/** A CSV or tab-separated file as columns. The delimiter is a tab when the first line
 * holds one, a comma otherwise. Quoted fields may hold the delimiter, doubled quotes and
 * line breaks; a byte-order mark and blank lines are skipped, and a row shorter than the
 * header is padded with empty values. */
export function parseDelimited(text: string): DelimitedTable {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const firstLine = body.slice(0, body.search(/\r?\n|$/));
  const delimiter = firstLine.includes('\t') ? '\t' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let at = 0;
  const endRow = () => {
    row.push(field);
    field = '';
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  };
  while (at < body.length) {
    const ch = body[at];
    if (quoted) {
      if (ch === '"') {
        if (body[at + 1] === '"') { field += '"'; at += 2; continue; }
        quoted = false;
      } else {
        field += ch;
      }
      at += 1;
    } else if (ch === '"' && field === '') {
      quoted = true;
      at += 1;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
      at += 1;
    } else if (ch === '\n' || ch === '\r') {
      endRow();
      at += ch === '\r' && body[at + 1] === '\n' ? 2 : 1;
    } else {
      field += ch;
      at += 1;
    }
  }
  if (quoted) throw new Error('The file ends inside a quoted value.');
  if (field !== '' || row.length) endRow();
  if (!rows.length) throw new Error('The file is empty.');
  const header = rows[0].map((h) => h.trim());
  const columns = header.map(() => new Array<string>(rows.length - 1));
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    if (cells.length > header.length) throw new Error(`Row ${r + 1} has ${cells.length} values; the header names ${header.length} columns.`);
    for (let c = 0; c < header.length; c++) columns[c][r - 1] = cells[c] ?? '';
  }
  return { header, columns };
}
