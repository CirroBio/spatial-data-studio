// A kept result opened as its report, across the view: the header that says what was
// run, then the report its kind draws from the kept tables.
import { lazy, Suspense, useEffect, useRef, useState, type LazyExoticComponent, type ReactElement } from 'react';
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import { LENS_PARAM, navigate } from '../app/route';
import { describeError } from '../cirro/session';
import { useSize } from '../lib/useSize';
import { TASKS, taskRuns } from '../tasks/TaskList';
import { useAnalysisRunning } from '../tasks/useJob';
import { storeOf, type Workbench } from '../workbench/workbench';
import { nextSteps, type NextStep } from './nextSteps';
import { ReportHeader, Section } from './parts';
import { readResultTable, removeResult, type DataFrame, type KeptResult, type ReportKind } from './store';

export interface ReportProps {
  result: KeptResult;
  // The result's main table.
  table: DataFrame;
  wb: Workbench;
  handle: CheckpointHandle;
  // What the store's observations are: cells, or capture spots.
  unit: string;
  width: number;
}

// Each kind's report, loaded when one is opened. A kind missing here was kept by a newer
// version of the app.
const REPORTS: Partial<Record<ReportKind, LazyExoticComponent<(p: ReportProps) => ReactElement>>> = {
  markers: lazy(() => import('./MarkersReport')),
  compare: lazy(() => import('./CompareReport')),
  moran: lazy(() => import('./MoranReport')),
  neighborhoods: lazy(() => import('./NeighborhoodsReport')),
  niches: lazy(() => import('./NichesReport')),
  clusters: lazy(() => import('./ClustersReport')),
  domains: lazy(() => import('./ClustersReport')),
  composition: lazy(() => import('./CompositionReport')),
  across: lazy(() => import('./AcrossReport')),
  quality: lazy(() => import('./QualityReport')),
  distance: lazy(() => import('./DistanceReport')),
};

export function ReportView({ result, wb, unit, onStep }: { result: KeptResult; wb: Workbench; unit: string; onStep: (step: NextStep) => void }) {
  const handle = wb.handle!;
  const [table, setTable] = useState<DataFrame | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const { width } = useSize(ref);
  // A kept result never changes, so its table is read once per result: the result list is
  // read again after every draft edit, and re-reading would remount the report and lose
  // what the reader had picked in it.
  const resultRef = useRef(result);
  resultRef.current = result;
  useEffect(() => {
    let live = true;
    setTable(null);
    setProblem(null);
    readResultTable(storeOf(wb.key), handle.tableKey, resultRef.current).then((t) => live && setTable(t), (e: unknown) => live && setProblem(describeError(e)));
    return () => {
      live = false;
    };
  }, [wb.key, handle.tableKey, result.id]);
  const unsaved = wb.changes.some((c) => c.op === 'set-uns' && c.table === handle.tableKey && c.path.join('/') === result.path.join('/'));
  const remove = async () => {
    try {
      await removeResult(wb.key, handle.tableKey, result);
      navigate({ [LENS_PARAM]: null }, { replace: true });
    } catch (e) {
      setProblem(describeError(e));
    }
  };
  const Report = REPORTS[result.meta.kind];
  // A step opens its task in place of the one at work, which would stop its analysis.
  const running = useAnalysisRunning();
  const waits = (step: NextStep) => running && 'task' in step.open;
  // Only what can run here, on groups the store still has.
  const steps = nextSteps(result.meta).filter((step) => {
    const { open } = step;
    const has = (column: string) => handle.fields.obs.some((f) => f.name === column && f.kind === 'categorical');
    if (!has(step.column)) return false;
    return 'across' in open ? !open.across || has(open.across) : taskRuns(TASKS.find((t) => t.id === open.task)!, true, handle.fields.has_x);
  });
  return (
    <div className="report" ref={ref}>
      <ReportHeader result={result} unsaved={unsaved} onRemove={() => void remove()}>
        {/* The likeliest step on, without scrolling to the report's end for it. */}
        {steps.length > 0 && <button type="button" className="button button-primary" disabled={waits(steps[0])} onClick={() => onStep(steps[0])}>{steps[0].label}</button>}
      </ReportHeader>
      {problem && <p className="notice notice-danger">{problem}</p>}
      {!Report && <p className="muted">This version of the app doesn't draw this kind of report; its tables are in the data.</p>}
      {Report && !table && !problem && <p className="muted">Reading the result…</p>}
      {Report && table && width > 0 && (
        <Suspense fallback={<p className="muted">Loading…</p>}>
          <Report result={result} table={table} wb={wb} handle={handle} unit={unit} width={width} />
          {steps.length > 0 && (
            <Section title="Next">
              {steps.map((step) => (
                <div key={step.label} className="report-next">
                  <button type="button" className="button" disabled={waits(step)} onClick={() => onStep(step)}>{step.label}</button>
                  <span className="muted">{step.about}</span>
                </div>
              ))}
            </Section>
          )}
        </Suspense>
      )}
    </div>
  );
}
