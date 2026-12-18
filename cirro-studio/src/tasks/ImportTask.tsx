// Annotate the cells from a table made elsewhere: a CSV or TSV with a row per cell, matched
// to the store's cells by a key column, each other column added to the draft as numbers,
// groups or text.
import { useEffect, useRef, useState } from 'react';
import { formatCount } from '../app/ui';
import { describeError } from '../cirro/session';
import { importedFrom } from '../item/changes';
import { updateEncoding } from '../item/displayState';
import { parseDelimited, type DelimitedTable } from '../reports/csv';
import { applyEdit } from '../workbench/workbench';
import { allNumeric, buildColumn, countMatches, inferKind, matchRows, type ImportKind } from './importTable';
import type { TaskProps } from './TaskPanel';

const KIND_LABELS: Record<ImportKind, string> = { numeric: 'Numbers', categorical: 'Groups', text: 'Text' };

// The store side of the match: the cells' names (the obs index), or an obs column.
const INDEX = '';

interface ColumnChoice { include: boolean; name: string; kind: ImportKind; numeric: boolean }

interface LoadedFile { name: string; table: DelimitedTable }

// A `/` would make a group of the name in the store, a `\` a folder on Windows.
const storeName = (header: string, i: number) => header.replace(/[/\\]/g, '_').trim() || `column_${i + 1}`;

export default function ImportTask({ wb, unit }: TaskProps) {
  const handle = wb.handle!;
  const [file, setFile] = useState<LoadedFile | null>(null);
  const [cellKey, setCellKey] = useState(INDEX);
  const [fileKey, setFileKey] = useState(0);
  const [labels, setLabels] = useState<string[] | null>(null);
  const [choices, setChoices] = useState<ColumnChoice[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // Labels already read, by store column, so trying candidates and switching back is free.
  const read = useRef(new Map<string, Promise<string[]>>());
  const cellLabels = (column: string) => {
    let pending = read.current.get(column);
    if (!pending) {
      pending = handle.readCellLabels(column === INDEX ? undefined : column);
      read.current.set(column, pending);
      pending.catch(() => read.current.delete(column));
    }
    return pending;
  };

  // Read for the file loaded, not when the panel opens: a read that failed is tried again
  // with the next file.
  useEffect(() => {
    if (!file) return;
    let live = true;
    setLabels(null);
    cellLabels(cellKey).then((l) => { if (live) setLabels(l); }, (e) => { if (live) setProblem(describeError(e)); });
    return () => { live = false; };
  }, [cellKey, file]); // eslint-disable-line react-hooks/exhaustive-deps

  const load = async (picked: File) => {
    setProblem(null);
    setDone(null);
    setBusy('Reading the file');
    try {
      const table = parseDelimited(await picked.text());
      if (table.header.length < 2) throw new Error('The file needs a column naming each cell and at least one column to add.');
      if (!table.columns[0].length) throw new Error('The file has a header but no rows.');
      // The pairing of a store column and a file column that names the most cells: the
      // cells' names first, then each annotation, stopping at one that names nearly all.
      let best = { cell: INDEX, file: 0, matches: -1 };
      for (const cell of [INDEX, ...handle.fields.obs.map((f) => f.name)]) {
        const known = new Set(await cellLabels(cell));
        table.columns.forEach((values, i) => {
          const matches = countMatches(known, values);
          if (matches > best.matches) best = { cell, file: i, matches };
        });
        if (best.matches >= 0.9 * table.columns[0].length) break;
      }
      setCellKey(best.cell);
      setFileKey(best.file);
      setChoices(table.header.map((h, i) => ({
        include: i !== best.file, name: storeName(h, i), kind: inferKind(table.columns[i]), numeric: allNumeric(table.columns[i]),
      })));
      setFile({ name: picked.name, table });
    } catch (e) {
      setFile(null);
      setProblem(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  const match = file && labels ? matchRows(labels, file.table.columns[fileKey]) : null;
  const chosen = choices.map((c, i) => ({ ...c, i })).filter((c) => c.include && c.i !== fileKey);
  const names = chosen.map((c) => c.name.trim());
  const repeated = names.find((n, i) => names.indexOf(n) !== i);
  const taken = new Set(handle.fields.obs.map((f) => f.name));
  const blocker = !match ? null
    : match.matched === 0 ? `No row of the file names a ${unit} in this store.`
      : match.duplicates.length ? `${formatCount(match.duplicates.length)} key${match.duplicates.length === 1 ? '' : 's'} appear on more than one row (${match.duplicates.slice(0, 3).join(', ')}${match.duplicates.length > 3 ? '…' : ''}), so the ${unit} can't be given one value.`
        : names.some((n) => !n) ? 'Every column added needs a name.'
          : repeated ? `Two columns would be named “${repeated}”.`
            : null;

  const update = (i: number, patch: Partial<ColumnChoice>) => setChoices((cs) => cs.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  const apply = async () => {
    if (!file || !match) return;
    setProblem(null);
    setBusy('Adding the columns');
    try {
      const note = importedFrom(file.name);
      for (const c of chosen) {
        const column = buildColumn(file.table.columns[c.i], match.rowOfCell, c.kind);
        await applyEdit(wb.key, async (e) => ({ ...(await e.setObs(handle.tableKey, c.name.trim(), column)), note }));
      }
      // Text has a level per cell, which is no coloring; color by the first column that has some.
      const shown = chosen.find((c) => c.kind !== 'text');
      if (shown) updateEncoding(wb.key, 'spatial', { color_by: `obs:${shown.name.trim()}` });
      setDone(`Added ${chosen.length} column${chosen.length === 1 ? '' : 's'} from ${file.name}. Save a version to keep ${chosen.length === 1 ? 'it' : 'them'}.`);
      setFile(null);
    } catch (e) {
      setProblem(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="task-body">
      <p className="muted">Add annotations made elsewhere from a CSV or tab-separated file with a row per {unit}: one column naming the {unit}, and any others holding numbers, groups or text.</p>
      <label className="field">
        <span>File</span>
        <input type="file" accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain" disabled={busy !== null}
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void load(f); }} />
      </label>
      {file && <p className="muted">{file.name}: {formatCount(file.table.columns[0].length)} rows, {file.table.header.length} columns</p>}
      {done && <p className="notice">{done}</p>}
      {file && (
        <>
          <label className="field">
            <span>The column naming each {unit}</span>
            <select className="select" value={fileKey} onChange={(e) => setFileKey(Number(e.target.value))}>
              {file.table.header.map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}</option>)}
            </select>
          </label>
          <label className="field">
            <span>Matched to</span>
            <select className="select" value={cellKey} onChange={(e) => setCellKey(e.target.value)}>
              <option value={INDEX}>The {unit} names (obs index)</option>
              {handle.fields.obs.map((f) => <option key={f.name} value={f.name}>{f.name}</option>)}
            </select>
          </label>
          <p className="answer-small" aria-live="polite">
            {!match ? 'Matching…' : <>
              {formatCount(match.matched)} of {formatCount(handle.fields.n_obs)} {unit}s matched
              {match.unmatchedRows > 0 && `; ${formatCount(match.unmatchedRows)} ${match.unmatchedRows === 1 ? 'row names' : 'rows name'} no ${unit} here`}
            </>}
          </p>
          {match && match.matched > 0 && match.matched < handle.fields.n_obs && (
            <p className="muted">{unit[0].toUpperCase() + unit.slice(1)}s the file doesn't name get no value: blank, or in no group.</p>
          )}
          <p className="task-heading">Columns to add</p>
          <ul className="field-list">
            {choices.map((c, i) => i === fileKey ? null : (
              <li key={i} className="field-row import-row">
                <label className="check">
                  <input type="checkbox" checked={c.include} onChange={(e) => update(i, { include: e.target.checked })} aria-label={`Add ${file.table.header[i]}`} />
                  <input className="input" value={c.name} disabled={!c.include} aria-label={`Name for ${file.table.header[i]}`}
                    onChange={(e) => update(i, { name: e.target.value })} />
                </label>
                <select className="select" value={c.kind} disabled={!c.include} aria-label={`${file.table.header[i]} holds`}
                  onChange={(e) => update(i, { kind: e.target.value as ImportKind })}>
                  {(Object.keys(KIND_LABELS) as ImportKind[]).map((k) => (
                    <option key={k} value={k} disabled={k === 'numeric' && !c.numeric}>{KIND_LABELS[k]}</option>
                  ))}
                </select>
                {c.include && taken.has(c.name.trim()) && <span className="muted field-actions">Replaces the annotation of that name</span>}
              </li>
            ))}
          </ul>
          {blocker && <p className="notice notice-warning">{blocker}</p>}
        </>
      )}
      {problem && <p className="notice notice-danger">{problem}</p>}
      {busy && <p className="muted" role="status">{busy}…</p>}
      {file && (
        <button type="button" className="button button-primary" disabled={busy !== null || !match || !!blocker || !chosen.length} onClick={() => void apply()}>
          Add {chosen.length} column{chosen.length === 1 ? '' : 's'}
        </button>
      )}
    </div>
  );
}
