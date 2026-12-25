// An open task, in the tasks drawer, with the reports its earlier runs left.
import { Suspense } from 'react';
import { stepBack, TASK_PARAM } from '../app/route';
import { formatCount } from '../app/ui';
import type { FigureSpec } from '../figures/spec';
import { describeFilter, restricting, setCellFilter, useCellFilter } from '../item/cellFilter';
import { ReportLinks } from '../reports/parts';
import type { KeptResult } from '../reports/store';
import type { Workbench } from '../workbench/workbench';
import { taskRuns, Unavailable, type TaskDef } from './TaskList';

export interface TaskProps {
  wb: Workbench;
  // What the page calls the store or version.
  name: string;
  // How much of the view's edges the drawers cover: a figure frames what is between them.
  inset: { left: number; right: number };
  // What the store's observations are: cells, or capture spots.
  unit: string;
  // The canvas the page shows: the tissue's, or the cell map's.
  canvas: 'spatial' | 'embedding';
  // The column of groups a report's step opened the task on, '' for the task's own choice.
  startOn: string;
  // The figures kept with the store, saved or in the draft.
  figures: FigureSpec[];
}

/** While cells are filtered, whether an analysis keeps to them. */
function FilterNote({ wb, unit, filtered }: { wb: Workbench; unit: string; filtered: boolean }) {
  const { filter, kept, problem } = useCellFilter(wb.key);
  if (!restricting(filter).length) return null;
  if (!filtered) return <p className="notice notice-info">This uses every {unit}, not only the ones in the filter.</p>;
  if (problem) return <p className="notice notice-danger">The filter can't be applied: {problem}</p>;
  return (
    <p className="notice notice-info">
      Only the {kept && `${formatCount(kept.count)} `}{unit}s in the filter ({describeFilter(filter)}).{' '}
      <button type="button" className="link-button" onClick={() => setCellFilter(wb.key, [])}>Use every {unit}</button>
    </p>
  );
}

export default function TaskPanel({ task, wb, name, inset, unit, canvas, startOn, figures, reports }: { task: TaskDef; reports: KeptResult[] } & TaskProps) {
  const Panel = task.panel;
  // A task opened by its URL never passed the list's check that it can run here.
  const { fields } = wb.handle!;
  const hasCells = fields.n_obs > 0;
  return (
    <section className="task-panel" aria-label={task.label}>
      <header className="task-panel-head">
        <h2>{task.label}</h2>
        <button type="button" className="icon-button" aria-label="Close" onClick={() => stepBack({ section: 'item', [TASK_PARAM]: null })}>×</button>
      </header>
      {taskRuns(task, hasCells, fields.has_x) ? (
        <Suspense fallback={<p className="muted">Loading…</p>}>
          {task.report && <FilterNote wb={wb} unit={unit} filtered={task.filtered === true} />}
          <Panel wb={wb} name={name} inset={inset} unit={unit} canvas={canvas} startOn={startOn} figures={figures} />
        </Suspense>
      ) : <Unavailable tasks={[task]} hasCells={hasCells} />}
      {task.report && <ReportLinks title="Earlier runs" reports={reports.filter((r) => r.meta.kind === task.report).reverse()} />}
    </section>
  );
}
