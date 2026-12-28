// Local quality check: each cell's counts, genes detected and mitochondrial share against
// its nearest neighbors' (SpotSweeper's local outliers), so tissue that is low in counts
// everywhere is not mistaken for bad cells. What each cell was flagged for goes into the
// draft as a group column; the run is kept with the data and opens as its report.
import { useState } from 'react';
import { QUALITY_CUTOFF, QUALITY_NEIGHBOURS } from '../analysis/defaults';
import { describeError } from '../cirro/session';
import { updateEncoding, useDisplays } from '../item/displayState';
import { openReport } from '../reports/parts';
import { flagCells, QUALITY_LABELS, type QualitySummary } from '../reports/QualityReport';
import { keepResult } from '../reports/store';
import { freeName, readCoords, readMatrix, readSamples, runLabel } from './data';
import { JobStatus, SampleSelect, writeObsColumn } from './parts';
import type { TaskProps } from './TaskPanel';
import { useJob } from './useJob';
import { useSamples, useSpatialTask } from './useSpatialTask';

// The cells that pass fade behind the flagged ones.
const PASSES_COLOR = '#c3cad4';

export default function QualityTask({ wb, unit }: TaskProps) {
  const { handle, session, coords } = useSpatialTask(wb);
  const displays = useDisplays(wb.key, wb.handle);
  const samples = useSamples(wb, coords);
  const taken = handle.fields.obs.map((f) => f.name);
  const [neighbors, setNeighbors] = useState(QUALITY_NEIGHBOURS);
  const [cutoff, setCutoff] = useState(QUALITY_CUTOFF);
  const [name, setName] = useState(() => freeName('quality', taken));
  const [problem, setProblem] = useState<string | null>(null);
  const job = useJob();

  const run = async () => {
    setProblem(null);
    try {
      const [matrix, xy, within] = await job.prepare('Reading the expression matrix', Promise.all([
        readMatrix(wb.key, handle, job.prepareProgress), readCoords(handle, coords),
        samples.column ? readSamples(handle, samples.column, neighbors) : undefined,
      ]));
      const measures = await job.run('cellQuality', { matrix, xy, samples: within?.codes, k: neighbors });
      if (!measures) return;
      const { categories, codes, flagged, perMeasure } = flagCells(measures, cutoff);
      const target = name.trim();
      await writeObsColumn(wb.key, handle, target, { kind: 'categorical', categories, codes }, `quality against ${neighbors} neighbors`);
      const field = `obs:${target}`;
      updateEncoding(wb.key, 'spatial', {
        category_colors: { ...displays.spatial?.encoding.category_colors, [field]: { [QUALITY_LABELS.passes]: PASSES_COLOR } },
      });
      const sizes = categories.map(() => 0);
      for (const c of codes) if (c >= 0) sizes[c] += 1;
      const summary: QualitySummary = {
        column: target, categories, sizes, measures: measures.map((m) => m.metric), neighbors, cutoff, coords, samples: within?.summary,
      };
      const kept = await keepResult(wb.key, handle.tableKey, { table: perMeasure, cells: flagged }, {
        kind: 'quality',
        title: 'Local quality check',
        method: `Robust z-score of each ${unit} against its ${neighbors} nearest neighbors${within ? ` within each ${within.summary.column}` : ''}, as SpotSweeper's local outliers`,
        about: `Each ${unit}'s own measures compared with those of the ${unit}s around it; what each was flagged for is in “${target}”.`,
        parameters: { n_neighbors: neighbors, cutoff, key_added: target, ...(within && { library_key: within.summary.column }) },
        summary,
      }, session?.displayName ?? '');
      openReport(kept.id);
    } catch (e) {
      setProblem(describeError(e));
    }
  };

  return (
    <div className="task-body">
      <p className="muted">
        Flags {unit}s with far fewer counts or genes, or a far higher mitochondrial share, than the {unit}s around them. A whole
        region that is low in counts passes, whether that is the tissue or a bad patch. No {unit}s are removed.
      </p>
      <label className="field">
        <span>Neighbors to compare with: {neighbors}</span>
        <input type="range" min={10} max={80} value={neighbors} onChange={(e) => setNeighbors(Number(e.target.value))} />
      </label>
      <label className="field">
        <span>Flag beyond a z-score of {cutoff}</span>
        <input type="range" min={2} max={6} step={0.5} value={cutoff} onChange={(e) => setCutoff(Number(e.target.value))} />
      </label>
      <SampleSelect handle={handle} samples={samples} />
      <label className="field"><span>Column</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <JobStatus job={job} label="Comparing each cell with its neighbors" />
      {problem && <p className="notice notice-danger">{problem}</p>}
      <button type="button" className="button button-primary" disabled={samples.column === null || !name.trim() || job.running} onClick={() => void run()}>{runLabel('Check quality', name, taken)}</button>
    </div>
  );
}
