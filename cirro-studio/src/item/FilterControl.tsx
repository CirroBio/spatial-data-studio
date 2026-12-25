// The cell filter on the views bar: how many cells it keeps, and a panel to choose the
// columns and the groups of each.
import { useEffect, useState } from 'react';
import { ObsFieldSelect } from '@cirrobio/studio-ui';
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import { GroupChecklist, MAX_LISTED_GROUPS } from '../app/GroupChecklist';
import { formatCount, Popover } from '../app/ui';
import { describeError } from '../cirro/session';
import { countGroups, readGroups } from '../tasks/data';
import type { Workbench } from '../workbench/workbench';
import { describeFilter, restricting, setCellFilter, useCellFilter } from './cellFilter';

function FilterColumn({ handle, version, column, chosen, onChange, onRemove }: {
  handle: CheckpointHandle; version: number; column: string; chosen: string[]; onChange: (categories: string[]) => void; onRemove: () => void;
}) {
  const [groups, setGroups] = useState<{ label: string; count: number }[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    readGroups(handle, column).then((g) => {
      if (!live) return;
      const tooMany = g.categories.length > MAX_LISTED_GROUPS;
      setProblem(tooMany ? `It has ${formatCount(g.categories.length)} groups, too many to choose from.` : null);
      setGroups(tooMany ? null : countGroups(g));
    }, (e: unknown) => live && setProblem(describeError(e)));
    return () => {
      live = false;
    };
  }, [handle, column, version]);
  return (
    <section className="cell-filter-column">
      <header>
        <h3>{column}</h3>
        <button type="button" className="icon-button" title={`Stop filtering by ${column}`} aria-label={`Stop filtering by ${column}`} onClick={onRemove}>×</button>
      </header>
      {problem ? <p className="notice notice-danger">{problem}</p>
        : groups ? <GroupChecklist groups={groups} chosen={chosen} onChange={onChange} label={column} />
        : <p className="muted">Reading…</p>}
    </section>
  );
}

export function FilterControl({ wb, handle, unit }: { wb: Workbench; handle: CheckpointHandle; unit: string }) {
  const { filter, kept, problem } = useCellFilter(wb.key);
  const total = handle.fields.n_obs;
  const on = restricting(filter).length > 0;
  const setColumn = (column: string, categories: string[]) =>
    setCellFilter(wb.key, filter.map((c) => (c.column === column ? { column, categories } : c)));
  const unused = handle.fields.obs.filter((f) => f.kind === 'categorical' && !filter.some((c) => c.column === f.name));
  const label = problem ? 'Filter: not applied' : kept ? `${formatCount(kept.count)} of ${formatCount(total)} ${unit}s` : `Filter ${unit}s`;
  return (
    <div className={on ? 'cell-filter cell-filter-on' : 'cell-filter'} title={on ? describeFilter(filter) : undefined}>
      <Popover align="right" label={<>{kept && !problem && <span className="visually-hidden">Filter: </span>}{label} ▾</>}>
        {() => (
          <div className="cell-filter-panel">
            <p className="muted">Show only the {unit}s in the groups you choose. A {unit} has to be in a chosen group of every column.</p>
            <div className="studio-ui">
              <ObsFieldSelect fields={unused} value="" placeholder={filter.length ? 'Add another column…' : 'Choose a column…'}
                onChange={(column) => setCellFilter(wb.key, [...filter, { column, categories: [] }])} />
            </div>
            {problem && <p className="notice notice-danger">The filter isn't applied: {problem}</p>}
            {filter.length > 0 && (
              <div className="cell-filter-columns">
                {/* The column added last first, beside the picker it came from. */}
                {[...filter].reverse().map((c) => (
                  <FilterColumn key={c.column} handle={handle} version={wb.dataVersions[`obs:${c.column}`] ?? 0} column={c.column} chosen={c.categories}
                    onChange={(categories) => setColumn(c.column, categories)}
                    onRemove={() => setCellFilter(wb.key, filter.filter((o) => o.column !== c.column))} />
                ))}
              </div>
            )}
            <p className="muted">Marker genes, Compare groups and Composition use only these {unit}s. The other analyses use every {unit}.</p>
          </div>
        )}
      </Popover>
      {on && (
        <button type="button" className="icon-button" title={`Show every ${unit}`} aria-label={`Show every ${unit}`} onClick={() => setCellFilter(wb.key, [])}>×</button>
      )}
    </div>
  );
}
