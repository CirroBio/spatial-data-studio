// The left-hand drawer of a spatial dataset: its tasks, grouped by the question they answer
// (those that make something write into the unsaved draft), then the reports and figures
// kept here.
import { lazy, useState, type LazyExoticComponent, type ReactElement } from 'react';
import { NICHE_NEIGHBOURS, SPATIAL_NEIGHBOURS } from '../analysis/defaults';
import { appKey } from '../app/appInfo';
import { navigate, TASK_PARAM } from '../app/route';
import type { FigureSpec } from '../figures/spec';
import { ReportLinks } from '../reports/parts';
import type { KeptResult, ReportKind } from '../reports/store';
import type { Workbench } from '../workbench/workbench';
import type { TaskProps } from './TaskPanel';
import { useChosenNeighbors } from './useSpatialTask';

const GROUPS = [
  { id: 'annotate', label: 'Annotate' },
  { id: 'quality', label: 'Check quality' },
  { id: 'types', label: 'Cell types' },
  { id: 'organization', label: 'Tissue organization' },
  { id: 'near', label: 'Who is near whom' },
  { id: 'genes', label: 'Spatial genes' },
] as const;

interface Listed {
  id: string;
  label: string;
  about: string;
  // Needs cells to work on, or an expression matrix as well.
  needs: 'cells' | 'genes';
}

export interface TaskDef extends Listed {
  // None for a task opened from elsewhere than the list.
  group: (typeof GROUPS)[number]['id'] | null;
  // Loaded when the task is opened, so the list itself stays light.
  panel: LazyExoticComponent<(p: TaskProps) => ReactElement>;
  // The report a run keeps, for an analysis.
  report?: ReportKind;
  // Uses only the cells in the filter; other analyses use every cell.
  filtered?: true;
  // How many neighbors of each cell it looks at, unless another number is chosen for all.
  neighbors?: number;
}

export const TASKS: TaskDef[] = [
  { id: 'label', group: 'annotate', label: 'Label cells', about: 'Draw around cells and name them', needs: 'cells', panel: lazy(() => import('./LabelTask')) },
  { id: 'import', group: 'annotate', label: 'Import annotations', about: 'Add columns from a CSV or TSV', needs: 'cells', panel: lazy(() => import('./ImportTask')) },
  { id: 'annotations', group: 'annotate', label: 'Cell annotations', about: 'Every grouping and value the cells carry', needs: 'cells', panel: lazy(() => import('./AnnotationsTask')) },
  { id: 'score', group: 'annotate', label: 'Score a gene set', about: 'One value per cell for a list of genes', needs: 'genes', panel: lazy(() => import('./ScoreTask')) },
  { id: 'quality', group: 'quality', label: 'Local quality check', about: 'Cells unlike the cells around them', needs: 'genes', panel: lazy(() => import('./QualityTask')), report: 'quality' },
  { id: 'cluster', group: 'types', label: 'Find clusters', about: 'Group cells by expression, and map them', needs: 'genes', panel: lazy(() => import('./ClusterTask')), report: 'clusters' },
  { id: 'markers', group: 'types', label: 'Marker genes', about: 'What sets each group apart', needs: 'genes', panel: lazy(() => import('./MarkersTask')), report: 'markers', filtered: true },
  { id: 'compare', group: 'types', label: 'Compare groups', about: 'The genes that differ between two groups', needs: 'genes', panel: lazy(() => import('./CompareTask')), report: 'compare', filtered: true },
  { id: 'domains', group: 'organization', label: 'Spatial domains', about: 'Areas alike in expression and close together', needs: 'genes', panel: lazy(() => import('./DomainsTask')), report: 'domains', neighbors: SPATIAL_NEIGHBOURS },
  { id: 'niches', group: 'organization', label: 'Cellular niches', about: 'The same mix of groups around each cell', needs: 'cells', panel: lazy(() => import('./NichesTask')), report: 'niches', neighbors: NICHE_NEIGHBOURS },
  { id: 'neighborhoods', group: 'near', label: 'Neighborhood enrichment', about: 'Which groups sit side by side', needs: 'cells', panel: lazy(() => import('./NeighborhoodsTask')), report: 'neighborhoods', neighbors: SPATIAL_NEIGHBOURS },
  { id: 'across', group: 'near', label: 'Relationships across distances', about: 'Who keeps company close up, and who farther out', needs: 'cells', panel: lazy(() => import('./AcrossTask')), report: 'across' },
  { id: 'distance', group: 'near', label: 'Distance to a region or cell type', about: 'How cells and genes change going away from it', needs: 'cells', panel: lazy(() => import('./DistanceTask')), report: 'distance' },
  { id: 'spatial-genes', group: 'genes', label: 'Spatially variable genes', about: 'Genes with a spatial pattern', needs: 'genes', panel: lazy(() => import('./SpatialGenesTask')), report: 'moran', neighbors: SPATIAL_NEIGHBOURS },
  { id: 'figure', group: null, label: 'Save as a figure', about: 'This view, kept with the data it shows', needs: 'cells', panel: lazy(() => import('./FigureTask')) },
];

// A view rather than a task: it opens as its tab does, and is listed after its group's tasks.
const COMPOSITION: Listed = { id: 'composition', label: 'Composition', about: 'The cells of each group, across regions', needs: 'cells' };

function TaskRow({ task, neighbors, onOpen }: { task: Listed; neighbors?: number; onOpen: () => void }) {
  return (
    <button type="button" className="task-row" onClick={onOpen}>
      <span className="task-label">{task.label}</span>
      <span className="task-about">{task.about}{neighbors !== undefined && ` · ${neighbors} neighbors`}</span>
    </button>
  );
}

const CLOSED_KEY = appKey('task-groups-closed');

function closedGroups(): string[] {
  try {
    return JSON.parse(localStorage.getItem(CLOSED_KEY) ?? '[]') as string[];
  } catch {
    // Storage refused or unreadable: every group starts open.
    return [];
  }
}

function rememberClosed(closed: string[]) {
  try {
    localStorage.setItem(CLOSED_KEY, JSON.stringify(closed));
  } catch {
    // Not remembered; the groups still fold.
  }
}

export const taskRuns = (t: Listed, hasCells: boolean, hasGenes: boolean) => hasCells && (t.needs === 'cells' || hasGenes);

/** What can't run on this store, in one line rather than a row each. */
export function Unavailable({ tasks, hasCells }: { tasks: Listed[]; hasCells: boolean }) {
  if (!tasks.length) return null;
  const why = !hasCells
    ? 'With no cells in this store, these can\'t run'
    : 'These need the expression matrix, which this store was saved without (a copy saved with its counts can run them)';
  return <p className="task-unavailable">{why}: {tasks.map((t) => t.label.toLowerCase()).join(', ')}.</p>;
}

export function TaskList({ wb, hasCells, hasGenes, reports, figures, onLens }: {
  wb: Workbench; hasCells: boolean; hasGenes: boolean; reports: KeptResult[]; figures: FigureSpec[]; onLens: (id: string) => void;
}) {
  const [closed, setClosed] = useState(closedGroups);
  const chosen = useChosenNeighbors(wb);
  const fold = (id: string, open: boolean) => {
    if (open !== closed.includes(id)) return;
    const next = open ? closed.filter((c) => c !== id) : [...closed, id];
    setClosed(next);
    rememberClosed(next);
  };
  const runs = (t: Listed) => taskRuns(t, hasCells, hasGenes);
  return (
    <div className="task-list">
      {GROUPS.map(({ id, label }) => {
        const tasks = TASKS.filter((t) => t.group === id && runs(t));
        const composition = id === 'organization' && runs(COMPOSITION);
        if (!tasks.length && !composition) return null;
        return (
          <details key={id} className="task-group" open={!closed.includes(id)} onToggle={(e) => fold(id, e.currentTarget.open)}>
            <summary className="task-heading">{label}</summary>
            {tasks.map((t) => <TaskRow key={t.id} task={t} neighbors={t.neighbors && (chosen ?? t.neighbors)} onOpen={() => navigate({ section: 'task', [TASK_PARAM]: t.id })} />)}
            {composition && <TaskRow task={COMPOSITION} onOpen={() => onLens(COMPOSITION.id)} />}
          </details>
        );
      })}
      <Unavailable tasks={TASKS.filter((t) => t.group && !runs(t))} hasCells={hasCells} />
      <ReportLinks title="Reports kept here" reports={[...reports].reverse()} />
      {figures.length > 0 && (
        <>
          <p className="task-heading">Figures saved here</p>
          {figures.map((f) => (
            <button key={f.id} type="button" className="figure-link" onClick={() => onLens(`figure:${f.id}`)}>
              <span className="dot" style={{ color: 'var(--sds-stage-figure)' }} /> {f.title}
            </button>
          ))}
        </>
      )}
    </div>
  );
}
