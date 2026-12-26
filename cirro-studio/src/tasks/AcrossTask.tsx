// Relationships across distances: which groups keep company at each distance, from a
// cell's immediate surroundings to regions of the tissue. The run is kept with the data and
// opens as its report.
import { useState } from 'react';
import { ACROSS_REACH, ACROSS_RINGS } from '../analysis/defaults';
import { describeError } from '../cirro/session';
import { micronsPerUnit, storeReader } from '../figures/scaleBar';
import type { AcrossSummary } from '../reports/AcrossReport';
import { openReport } from '../reports/parts';
import { keepResult, type KeptTable } from '../reports/store';
import { storeOf } from '../workbench/workbench';
import { inMicrons, readNeighborhoods } from './data';
import { ColumnSelect, JobStatus, SampleSelect } from './parts';
import type { TaskProps } from './TaskPanel';
import { useJob } from './useJob';
import { useSamples, useSpatialTask } from './useSpatialTask';

const MAX_GROUPS = 60;

export default function AcrossTask({ wb, unit, startOn }: TaskProps) {
  const { handle, session, coords } = useSpatialTask(wb);
  const samples = useSamples(wb, coords);
  const [column, setColumn] = useState(startOn);
  const [reach, setReach] = useState(ACROSS_REACH);
  const [problem, setProblem] = useState<string | null>(null);
  const job = useJob();

  const run = async () => {
    setProblem(null);
    try {
      const [{ groups, xy, samples: within }, reader] = await job.prepare('Reading the groups and positions', Promise.all([
        readNeighborhoods(handle, column, coords, samples.column ?? '', 1, MAX_GROUPS), storeReader(storeOf(wb.key)),
      ]));
      const microns = micronsPerUnit(reader, handle);
      const names = groups.categories;
      const n = names.length;
      const r = await job.run('acrossDistances', { codes: groups.codes, nCategories: n, xy: inMicrons(xy, microns), samples: within?.codes, reach, rings: ACROSS_RINGS });
      if (!r) return;
      const sizes = names.map(() => 0);
      for (const c of groups.codes) if (c >= 0) sizes[c] += 1;
      // A row per ordered pair of groups, the first varying slower, and a column per ring.
      const pairs = names.flatMap((from) => names.map((to) => `${from} | ${to}`));
      const byRing = (values: Float64Array): KeptTable => ({
        index: pairs,
        columns: Object.fromEntries(Array.from(r.edges, (_, ring) => [`ring_${ring + 1}`, Float32Array.from(pairs, (_, p) => values[p * ACROSS_RINGS + ring])])),
      });
      const summary: AcrossSummary = {
        column, groups: names, sizes, edges: Array.from(r.edges), unit: microns ? 'µm' : null, microns_per_unit: microns, spacing: r.spacing, compared: r.compared, measured: r.measured, coords, samples: within?.summary,
      };
      const kept = await keepResult(wb.key, handle.tableKey, { table: byRing(r.ratio), z: byRing(r.z) }, {
        kind: 'across',
        title: `${column} across distances`,
        method: `Pairs of ${unit}s in rings of distance, against every permutation of the labels${within ? ` within each ${within.summary.column}` : ''}, in closed form`,
        about: `How often ${unit}s of each two ${column} groups are a given distance apart, against chance.`,
        parameters: { groupby: column, reach, rings: ACROSS_RINGS, ...(within && { library_key: within.summary.column }) },
        summary,
      }, session?.displayName ?? '');
      openReport(kept.id);
    } catch (e) {
      setProblem(describeError(e));
    }
  };

  return (
    <div className="task-body">
      <p className="muted">Which groups keep company close up, and which only share a region: the same question as neighborhood enrichment, asked at every distance.</p>
      <ColumnSelect handle={handle} wbKey={wb.key} value={column} onChange={setColumn} label="Groups" />
      <label className="field">
        <span>Look as far as {reach} times the usual gap between {unit}s</span>
        <input type="range" min={10} max={100} step={5} value={reach} onChange={(e) => setReach(Number(e.target.value))} />
      </label>
      <SampleSelect handle={handle} samples={samples} />
      <JobStatus job={job} label="Counting pairs" />
      {problem && <p className="notice notice-danger">{problem}</p>}
      <button type="button" className="button button-primary" disabled={!column || samples.column === null || job.running} onClick={() => void run()}>Compare distances</button>
    </div>
  );
}
