// Annotate the cells from a table made elsewhere: a CSV or TSV with a row per cell, matched
// to the store's cells by a key column, each other column added to the draft as numbers,
// groups or text. The store's own table of cells downloads from here too, as the names to
// match against.
import { downloadBlob } from '@cirrobio/spatial-viewer';
import { useEffect, useMemo, useRef, useState } from 'react';
import { formatCount } from '../app/ui';
import { describeError } from '../cirro/session';
import { importedFrom } from '../item/changes';
import { updateEncoding } from '../item/displayState';
import { csvFileName, parseDelimited, type DelimitedTable } from '../reports/csv';
import { applyEdit } from '../workbench/workbench';
import { freeName, readCoords, readObs } from './data';
import {
  allNumeric, buildColumn, cellTableCsv, coordinateHeaders, countMatches, inferKind, isBlank, isMissing, keyLabel, matchRows, MAX_GROUPS, sampleColumn, withinSample, type ImportKind,
} from './importTable';
import type { TaskProps } from './TaskPanel';
import { useSpatialTask } from './useSpatialTask';

const KIND_LABELS: Record<ImportKind, string> = { numeric: 'Numbers', categorical: 'Groups', text: 'Text' };

// The store side of the match: the cells' names (the obs index), or an obs column.
const INDEX = '';

interface ColumnChoice { include: boolean; name: string; kind: ImportKind; numeric: boolean }

// The samples of the file's rows, as the select's value: one sample for them all, or a
// column of the file's by its place.
const ONE_SAMPLE = 'one:';
const FILE_COLUMN = 'column:';

interface LoadedFile { name: string; table: DelimitedTable }

// A `/` would make a group of the name in the store, a `\` a folder on Windows.
const storeName = (header: string, i: number) => header.replace(/[/\\]/g, '_').trim() || `column_${i + 1}`;

export default function ImportTask({ wb, name, unit }: TaskProps) {
  const { handle, coords } = useSpatialTask(wb);
  const [file, setFile] = useState<LoadedFile | null>(null);
  const [cellKey, setCellKey] = useState(INDEX);
  const [fileKey, setFileKey] = useState(0);
  const [labels, setLabels] = useState<string[] | null>(null);
  // Where names repeat from sample to sample: the store's column of samples, what each cell
  // has in it, and which sample the file's rows are from.
  const [sampleKey, setSampleKey] = useState('');
  const [samples, setSamples] = useState<string[] | null>(null);
  const [rowsFrom, setRowsFrom] = useState('');
  // Whether a row that names several cells is meant for them all.
  const [forEvery, setForEvery] = useState(false);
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

  useEffect(() => {
    if (!file || !sampleKey) return;
    let live = true;
    setSamples(null);
    cellLabels(sampleKey).then((l) => { if (live) setSamples(l); }, (e) => { if (live) setProblem(describeError(e)); });
    return () => { live = false; };
  }, [sampleKey, file]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const column = file && labels && samples ? sampleColumn(labels, samples, file.table.columns, fileKey) : -1;
    setRowsFrom(column < 0 ? '' : `${FILE_COLUMN}${column}`);
  }, [file, labels, samples, fileKey]);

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
      setSampleKey('');
      setForEvery(false);
      // A column the store has already, or the positions of the store's own table, is
      // added only when asked for: a downloaded table comes back with every one of them. So
      // is a column with nothing in it.
      const kept = new Set([...handle.fields.obs.map((f) => f.name), ...coordinateHeaders(coords)]);
      setChoices(table.header.map((h, i) => ({
        include: i !== best.file && !kept.has(storeName(h, i)) && !isBlank(table.columns[i]), name: storeName(h, i), kind: inferKind(table.columns[i]), numeric: allNumeric(table.columns[i]),
      })));
      setFile({ name: picked.name, table });
    } catch (e) {
      setFile(null);
      setProblem(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  const sampleNames = useMemo(() => [...new Set(samples)].filter((s) => !isMissing(s)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })), [samples]);
  const match = useMemo(() => {
    if (!file || !labels) return null;
    const keys = file.table.columns[fileKey];
    if (!sampleKey) return matchRows(labels, keys);
    if (!samples || !rowsFrom) return null;
    const from = rowsFrom.startsWith(ONE_SAMPLE) ? rowsFrom.slice(ONE_SAMPLE.length) : file.table.columns[Number(rowsFrom.slice(FILE_COLUMN.length))];
    return matchRows(withinSample(labels, samples), withinSample(keys, from));
  }, [file, labels, fileKey, sampleKey, samples, rowsFrom]);
  const ambiguous = match !== null && (match.spreadRows > 0 || match.duplicates.length > 0);
  const chosen = choices.map((c, i) => ({ ...c, i })).filter((c) => c.include && c.i !== fileKey);
  const names = chosen.map((c) => c.name.trim());
  const repeated = names.find((n, i) => names.indexOf(n) !== i);
  const taken = new Set(handle.fields.obs.map((f) => f.name));
  // The likelier of the two comes first: a cell's own name is not the name of a group.
  const ifSamples = 'If names repeat from sample to sample, choose the column that tells the samples apart.';
  const ifEvery = `If a row is for every ${unit} it names, as in a table with a row per cluster, tick that.`;
  const blocker = !match ? null
    : match.matched === 0 ? `No row of the file names a ${unit} in this store.`
      : match.duplicates.length ? `${formatCount(match.duplicates.length)} key${match.duplicates.length === 1 ? '' : 's'} appear on more than one row (${match.duplicates.slice(0, 3).map(keyLabel).join(', ')}${match.duplicates.length > 3 ? '…' : ''}), so the ${unit} can't be given one value.${sampleKey ? '' : ' If they are of different samples, choose the column that tells them apart.'}`
        : match.spreadRows && !forEvery ? `${match.spreadRows === 1 ? '1 row names' : `${formatCount(match.spreadRows)} rows each name`} more than one ${unit}${cellKey === INDEX ? '' : ` by ${cellKey}`}${sampleKey ? `, even with ${sampleKey}` : ''}. ${cellKey === INDEX ? `${ifSamples} ${ifEvery}` : `${ifEvery} ${ifSamples}`}`
        : names.some((n) => !n) ? 'Every column added needs a name.'
          : repeated ? `Two columns would be named “${repeated}”.`
            : null;

  const downloadTable = async () => {
    setProblem(null);
    setDone(null);
    setBusy(`Reading the ${unit} table`);
    try {
      const obsNames = handle.fields.obs.map((f) => f.name);
      const [ids, xy, obs] = await Promise.all([
        handle.readCellLabels(), readCoords(handle, coords), Promise.all(obsNames.map((n) => readObs(handle, n))),
      ]);
      const [xHeader, yHeader] = coordinateHeaders(coords);
      const csv = cellTableCsv(ids, freeName(`${unit}_name`, obsNames), [
        { header: xHeader, values: { kind: 'numeric', values: xy.filter((_, i) => i % 2 === 0) } },
        { header: yHeader, values: { kind: 'numeric', values: xy.filter((_, i) => i % 2 === 1) } },
        ...obsNames.map((header, j) => ({ header, values: obs[j] })),
      ]);
      const fileName = csvFileName(`${name} ${unit}s`);
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), fileName);
      setDone(`Downloaded ${fileName}. Add columns to it and load it here.`);
    } catch (e) {
      setProblem(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  const update = (i: number, patch: Partial<ColumnChoice>) => setChoices((cs) => cs.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  const apply = async () => {
    if (!file || !match) return;
    setProblem(null);
    setBusy('Adding the columns');
    try {
      const note = importedFrom(file.name);
      await applyEdit(wb.key, async (e) => {
        const added = [];
        for (const c of chosen) {
          const column = buildColumn(file.table.columns[c.i], match.rowOfCell, c.kind);
          added.push({ ...(await e.setObs(handle.tableKey, c.name.trim(), column)), note });
        }
        return added;
      });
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
      <p className="muted">
        <button type="button" className="link-button" disabled={busy !== null} onClick={() => void downloadTable()}>Download the {unit} table</button>
        {' '}for the names to match against: a row per {unit}, with its position and the annotations it has.
      </p>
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
            <select className="select" value={fileKey} onChange={(e) => { setFileKey(Number(e.target.value)); setForEvery(false); }}>
              {file.table.header.map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}</option>)}
            </select>
          </label>
          <label className="field">
            <span>Matched to</span>
            <select className="select" value={cellKey} onChange={(e) => { setCellKey(e.target.value); setForEvery(false); }}>
              <option value={INDEX}>The {unit} names (obs index)</option>
              {handle.fields.obs.map((f) => <option key={f.name} value={f.name}>{f.name}</option>)}
            </select>
          </label>
          {(ambiguous || sampleKey) && (
            <label className="field">
              <span>Samples told apart by</span>
              <select className="select" value={sampleKey} onChange={(e) => { setSampleKey(e.target.value); setForEvery(false); }}>
                <option value="">Nothing: the name is enough</option>
                {handle.fields.obs.map((f) => <option key={f.name} value={f.name}>{f.name}</option>)}
              </select>
            </label>
          )}
          {sampleKey && samples && (
            <label className="field">
              <span>The file's rows are from</span>
              <select className="select" value={rowsFrom} onChange={(e) => setRowsFrom(e.target.value)}>
                <option value="" disabled>Choose…</option>
                {sampleNames.length <= MAX_GROUPS && (
                  <optgroup label="One sample">
                    {sampleNames.map((s) => <option key={s} value={`${ONE_SAMPLE}${s}`}>{s}</option>)}
                  </optgroup>
                )}
                <optgroup label="The sample in the file's column">
                  {file.table.header.map((h, i) => i === fileKey ? null : <option key={i} value={`${FILE_COLUMN}${i}`}>{h || `Column ${i + 1}`}</option>)}
                </optgroup>
              </select>
            </label>
          )}
          {match !== null && match.spreadRows > 0 && (
            <label className="check">
              <input type="checkbox" checked={forEvery} onChange={(e) => setForEvery(e.target.checked)} />
              Give a row's values to every {unit} it names
            </label>
          )}
          <p className="answer-small" aria-live="polite">
            {!match ? (samples && !rowsFrom ? "Choose the sample the file's rows are from." : 'Matching…') : <>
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
                {taken.has(c.name.trim()) && (
                  <span className="muted field-actions">{c.include ? 'Replaces the annotation of that name' : 'Already here; tick to replace it'}</span>
                )}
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
