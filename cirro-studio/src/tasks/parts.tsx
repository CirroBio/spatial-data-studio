// Pieces the task panels share: a job's progress, choosing a column or a group of cells,
// writing a column into the draft, and a sortable result table.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import { ObsFieldSelect } from '@cirrobio/studio-ui';
import { GroupChecklist, MAX_LISTED_GROUPS } from '../app/GroupChecklist';
import { formatCount, Popover } from '../app/ui';
import { describeError } from '../cirro/session';
import { allGroups, groupMask, listGroups, useCellFilter } from '../item/cellFilter';
import { updateEncoding, useDisplays } from '../item/displayState';
import { useSelection } from '../item/selection';
import { useColorKey } from '../item/useColorField';
import type { ObsColumn } from '../stack/editor';
import { applyEdit } from '../workbench/workbench';
import { countGroups, readGroups } from './data';
import type { Job } from './useJob';
import type { NeighborChoice, SampleChoice } from './useSpatialTask';

export function JobStatus({ job, label }: { job: Job; label: string }) {
  if (job.error) return <p className="notice notice-danger">{job.error}</p>;
  if (!job.running) return null;
  return (
    <div className="job-status" role="status">
      <span>{job.message || label}…</span>
      <progress max={1} value={job.progress} aria-label={label} />
      <button type="button" className="link-button" onClick={job.cancel}>Cancel</button>
    </div>
  );
}

/** The column the tissue is colored by, when a groups chooser can start on it: a
 * categorical column with at least two groups and no more than the tissue colors. A
 * store can open colored by a column of one value (SpatialData's `region`, which only
 * links cells to their outlines), and that groups nothing. Null until that is known. */
function useColoredGroups(wbKey: string, handle: CheckpointHandle): string | null {
  const colorBy = useDisplays(wbKey, handle).spatial?.encoding.color_by;
  const { key } = useColorKey(colorBy?.startsWith('obs:') ? colorBy : null, 0);
  return key?.kind === 'categorical' && key.items.length > 1 ? key.field.slice('obs:'.length) : null;
}

/** A column of groups, starting on the one the tissue is colored by until another is chosen. */
export function ColumnSelect({ handle, wbKey, value, onChange, label }: {
  handle: CheckpointHandle; wbKey: string; value: string; onChange: (v: string) => void; label: string;
}) {
  const colored = useColoredGroups(wbKey, handle);
  useEffect(() => {
    if (!value && colored) onChange(colored);
  }, [value, colored, onChange]);
  return (
    <label className="field studio-ui">
      <span>{label}</span>
      <ObsFieldSelect fields={handle.fields.obs.filter((f) => f.kind === 'categorical')} value={value} onChange={onChange} placeholder="Choose…" />
    </label>
  );
}

const MIN_NEIGHBORS = 3;
const MAX_NEIGHBORS = 50;

export function ResolutionField({ value, onChange, finds }: { value: number; onChange: (v: number) => void; finds: string }) {
  return (
    <label className="field">
      <span>Resolution: {value.toFixed(1)} <span className="muted">(higher gives more, smaller {finds})</span></span>
      <input type="range" min={0.1} max={3} step={0.1} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

/** How many neighbors of each cell the analyses of them look at. */
export function NeighborCount({ neighbors, unit }: { neighbors: NeighborChoice; unit: string }) {
  const { count, chosen, choose } = neighbors;
  return (
    <div className="field">
      <label className="field">
        <span>Neighbors per {unit}: {count}</span>
        <input type="range" min={MIN_NEIGHBORS} max={MAX_NEIGHBORS} value={count} onChange={(e) => choose(Number(e.target.value))} />
      </label>
      {chosen && (
        <p className="muted">
          Every analysis that shares this setting uses this number.{' '}
          <button type="button" className="link-button" onClick={() => choose(null)}>Back to each one's own</button>
        </p>
      )}
    </div>
  );
}

/** The column of samples an analysis of neighbors keeps to, or none for one sample. */
export function SampleSelect({ handle, samples }: { handle: CheckpointHandle; samples: SampleChoice }) {
  const { column, choose, separate, problem } = samples;
  return (
    <div className="field studio-ui">
      <span>Samples</span>
      <div className="clearable">
        <ObsFieldSelect fields={handle.fields.obs.filter((f) => f.kind === 'categorical')} value={column ?? ''} onChange={choose} placeholder="All one sample" />
        {/* The picker has no empty choice. */}
        {column && <button type="button" className="icon-button" title="Treat it all as one sample" aria-label="Treat it all as one sample" onClick={() => choose('')}>×</button>}
      </div>
      <p className="muted">
        {separate ? <>This dataset's samples share no coordinates, so neighbors are found within each “{separate}”.</>
          : column ? <>Neighbors are found within each “{column}”.</>
          : <>If this holds several samples, choose the column that names them. Otherwise differences between samples can look like spatial patterns, even when the samples don't touch.</>}
      </p>
      {problem && <p className="notice notice-danger">{problem}</p>}
    </div>
  );
}

/** Write a column into the draft and color the tissue by it. */
export async function writeObsColumn(wbKey: string, handle: CheckpointHandle, name: string, column: ObsColumn, note?: string): Promise<void> {
  await applyEdit(wbKey, async (e) => ({ ...(await e.setObs(handle.tableKey, name, column)), note }));
  updateEncoding(wbKey, 'spatial', { color_by: `obs:${name}` });
}

/** A group of cells: any of the chosen categories of a column, every cell not in the other
 * group, or the cells selected on the tissue. A result kept before several categories could
 * be chosen has its one as `category`; read them with `categoriesOf`. */
export type GroupSpec =
  | { kind: 'category'; column: string; categories: string[] }
  | { kind: 'category'; column: string; category: string }
  | { kind: 'rest' }
  | { kind: 'selection' };

const categoriesOf = (g: Extract<GroupSpec, { kind: 'category' }>): string[] => ('categories' in g ? g.categories : [g.category]);

export const groupLabel = (g: GroupSpec) => (g.kind === 'category' ? listGroups(categoriesOf(g)) : g.kind === 'rest' ? 'the rest' : 'the selected cells');

/** Every category of a group by name and its column, for a result's parameters. */
export const groupInFull = (g: GroupSpec) => (g.kind === 'category' ? `${allGroups(categoriesOf(g))} (${g.column})` : groupLabel(g));

/** Membership for compareGroups: 1 for group A, 2 for group B, 0 for neither. A cell in
 * both is in A. With `among`, a cell it doesn't mark is in neither. */
export async function membership(
  handle: CheckpointHandle, a: GroupSpec, b: GroupSpec, selected: number[] | null, among: Uint8Array | null = null,
): Promise<Uint8Array> {
  const n = handle.fields.n_obs;
  const inGroup = async (g: GroupSpec): Promise<Uint8Array | null> => {
    if (g.kind === 'rest') return null;
    if (g.kind === 'category') return groupMask(handle, g.column, categoriesOf(g));
    const mask = new Uint8Array(n);
    for (const c of selected ?? []) mask[c] = 1;
    return mask;
  };
  const [aMask, bMask] = await Promise.all([inGroup(a), inGroup(b)]);
  // B as "the rest" is every cell outside A; it needs A to be a mask to be outside of.
  const bIsRest = !bMask && aMask !== null;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (among && !among[i]) continue;
    if (aMask?.[i]) out[i] = 1;
    else if (bIsRest || bMask?.[i]) out[i] = 2;
  }
  return out;
}

export function GroupPicker({ handle, wbKey, value, onChange, label, allowRest, filtered = false }: {
  handle: CheckpointHandle; wbKey: string; value: GroupSpec | null; onChange: (g: GroupSpec | null) => void; label: string; allowRest: boolean;
  // Whether the analysis uses only the cells in the filter, so the groups are counted in it.
  filtered?: boolean;
}) {
  const selection = useSelection(wbKey);
  const { kept } = useCellFilter(wbKey);
  const [column, setColumn] = useState(value?.kind === 'category' ? value.column : '');
  const [groups, setGroups] = useState<{ codes: Int32Array; categories: string[] } | null>(null);
  // How many groups the chosen column has, when that is too many to list.
  const [tooMany, setTooMany] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const columns = handle.fields.obs.filter((f) => f.kind === 'categorical');
  // The column chosen last: a slower read of one chosen before it is not its groups.
  const wanted = useRef(column);
  const chooseColumn = async (c: string) => {
    wanted.current = c;
    setColumn(c);
    setGroups(null);
    setTooMany(null);
    setProblem(null);
    // A group of the old column is not one of the new column's.
    if (value?.kind === 'category') onChange(null);
    if (!c) return;
    try {
      const read = await readGroups(handle, c);
      if (wanted.current !== c) return;
      if (read.categories.length > MAX_LISTED_GROUPS) setTooMany(read.categories.length);
      else setGroups(read);
    } catch (e) {
      if (wanted.current === c) setProblem(describeError(e));
    }
  };
  // Start on the grouping the tissue is colored by, until something is chosen.
  const colored = useColoredGroups(wbKey, handle);
  useEffect(() => {
    if (colored && !column && !value) void chooseColumn(colored);
  }, [colored]);
  const among = filtered ? kept?.mask : null;
  const listed = useMemo(() => groups && countGroups(groups, among), [groups, among]);
  const chosen = value?.kind === 'category' ? categoriesOf(value) : [];
  const selectedCells = `Selected cells (${formatCount(selection.cells?.length ?? 0)})`;
  const says = !value ? 'Choose…' : value.kind === 'selection' ? selectedCells : value.kind === 'rest' ? 'All other cells' : groupLabel(value);
  return (
    <fieldset className="group-picker">
      <legend>{label}</legend>
      <div className="group-picker-row">
        <label className="studio-ui">
          <span className="visually-hidden">{label}: column</span>
          <ObsFieldSelect fields={columns} value={column} onChange={(c) => void chooseColumn(c)}
            placeholder={`Cells selected on the tissue${allowRest ? ', or the rest' : ''}`} />
        </label>
        <Popover align="right" label={<><span className="visually-hidden">{label}: group</span><span className="group-picker-says">{says}</span> ▾</>}>
          {(close) => {
            const pick = (kind: 'selection' | 'rest') => {
              // The column picker has no empty choice: picking the selected cells is what
              // clears it.
              if (kind === 'selection') void chooseColumn('');
              onChange({ kind });
              close();
            };
            return (
              <div className="menu">
                <button type="button" className="menu-item" aria-pressed={value?.kind === 'selection'} onClick={() => pick('selection')}>{selectedCells}</button>
                {allowRest && <button type="button" className="menu-item" aria-pressed={value?.kind === 'rest'} onClick={() => pick('rest')}>All other cells</button>}
                {listed && (
                  <GroupChecklist groups={listed} chosen={chosen} label={column}
                    onChange={(categories) => onChange(categories.length ? { kind: 'category', column, categories } : null)} />
                )}
              </div>
            );
          }}
        </Popover>
      </div>
      {tooMany !== null && <p className="muted">“{column}” has {formatCount(tooMany)} groups, too many to compare.</p>}
      {problem && <p className="notice notice-danger">{problem}</p>}
    </fieldset>
  );
}

export interface Column<R> {
  key: keyof R & string;
  label: string;
  format?: (v: number) => string;
}

// A p-value below what a double holds underflows to 0; it is that small, not certain.
const formatP = (v: number) => (v === 0 ? '< 1e-300' : v < 1e-3 ? v.toExponential(1) : v.toPrecision(2));
export const FORMATS = {
  p: formatP,
  num: (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toPrecision(3)),
  pct: (v: number) => `${(100 * v).toFixed(0)}%`,
};

/** The rows as a sortable table; clicking a row picks it (to color by that gene). */
export function ResultTable<R extends object>({ rows, columns, rowKey, onPick, picked, limit = 200 }: {
  rows: R[]; columns: Column<R>[]; rowKey: (r: R) => string; onPick?: (r: R) => void; picked?: string | null; limit?: number;
}) {
  const [sort, setSort] = useState<{ key: string; desc: boolean } | null>(null);
  const sorted = useMemo(() => {
    if (!sort) return rows;
    const dir = sort.desc ? -1 : 1;
    return [...rows].sort((a, b) => {
      const x = (a as Record<string, unknown>)[sort.key];
      const y = (b as Record<string, unknown>)[sort.key];
      // A missing value (NaN: not tested) goes last whichever way the column sorts.
      const missing = Number(Number.isNaN(x)) - Number(Number.isNaN(y));
      if (missing) return missing;
      // Numeric-aware, so group labels 0, 1, 2… sort before 10.
      return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })) * dir;
    });
  }, [rows, sort]);
  return (
    <div className="result-scroll">
      <table className="result-table">
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} aria-sort={sort?.key === c.key ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
                <button type="button" className="link-button" onClick={() => setSort((s) => ({ key: c.key, desc: s?.key === c.key ? !s.desc : true }))}>{c.label}</button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.slice(0, limit).map((r) => (
            <tr key={rowKey(r)} aria-selected={picked === rowKey(r)} onClick={() => onPick?.(r)}>
              {columns.map((c) => {
                const v = (r as Record<string, unknown>)[c.key];
                return <td key={c.key}>{typeof v === 'number' && c.format ? c.format(v) : String(v)}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > limit && <p className="muted result-more">Showing {limit} of {formatCount(rows.length)}; sort to see others.</p>}
    </div>
  );
}
