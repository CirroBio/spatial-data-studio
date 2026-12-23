// Neighborhood enrichment: how often cells of each group sit next to cells of each other
// group, against shuffled labels (squidpy's nhood_enrichment, its mean and spread over
// every shuffle rather than a thousand). The run is kept with the data and opens as its
// report.
import { useState } from 'react';
import { PREFERENCE_SHUFFLES, SPATIAL_NEIGHBOURS } from '../analysis/defaults';
import { formatCount } from '../app/ui';
import { describeError } from '../cirro/session';
import type { NeighborhoodsSummary } from '../reports/NeighborhoodsReport';
import { openReport } from '../reports/parts';
import { keepResult, storableNames, type KeptTable } from '../reports/store';
import { readNeighborhoods } from './data';
import { ColumnSelect, JobStatus, NeighborCount, SampleSelect } from './parts';
import type { TaskProps } from './TaskPanel';
import { useJob } from './useJob';
import { useNeighbors, useSamples, useSpatialTask } from './useSpatialTask';

const MAX_GROUPS = 60;

export default function NeighborhoodsTask({ wb, unit, startOn }: TaskProps) {
  const { handle, session, coords } = useSpatialTask(wb);
  const samples = useSamples(wb, coords);
  const neighbors = useNeighbors(wb, SPATIAL_NEIGHBOURS);
  const [column, setColumn] = useState(startOn);
  const [direction, setDirection] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const job = useJob();

  const run = async () => {
    setProblem(null);
    try {
      const { groups: obs, xy, samples: within } = await job.prepare(
        'Reading the groups and positions', readNeighborhoods(handle, column, coords, samples.column ?? '', neighbors.count),
      );
      const n = obs.categories.length;
      if (n > MAX_GROUPS) throw new Error(`“${column}” has ${n} groups; this compares at most ${MAX_GROUPS}.`);
      const args = { codes: obs.codes, nCategories: n, xy, samples: within?.codes, k: neighbors.count };
      const r = await job.run('neighborhoodEnrichment', args);
      if (!r) return;
      const preference = direction ? await job.run('neighborPreference', args) : null;
      if (direction && !preference) return;
      const sizes = obs.categories.map(() => 0);
      for (const c of obs.codes) if (c >= 0) sizes[c] += 1;
      // Square, the groups on both axes and named alike, so Python reads a labelled matrix
      // and the saved heatmap keeps the rows' order for its columns.
      const names = storableNames(obs.categories);
      const square = (m: Float64Array): KeptTable => ({
        index: names,
        columns: Object.fromEntries(names.map((name, j) => [name, Float64Array.from(names, (_, i) => m[i * n + j])])),
      });
      const summary: NeighborhoodsSummary = {
        column, groups: obs.categories, sizes, neighbors: neighbors.count, coords, samples: within?.summary,
        ...(preference && { shuffles: PREFERENCE_SHUFFLES }),
      };
      const kept = await keepResult(wb.key, handle.tableKey, {
        table: square(r.z), count: square(r.counts),
        ...(preference && { direction: square(preference.z), touching: square(preference.touching), each: square(preference.each) }),
      }, {
        kind: 'neighborhoods',
        title: `Neighborhood enrichment of ${column}`,
        method: `Neighbor-pair counts against every permutation of the labels${within ? ` within each ${within.summary.column}` : ''}, in closed form, as squidpy's nhood_enrichment${preference ? `; each direction against ${formatCount(PREFERENCE_SHUFFLES)} random ones, as its normalization='conditional' (COZI)` : ''}`,
        about: `How often ${unit}s of each ${column} group have ${unit}s of each other group among their ${neighbors.count} nearest, against chance.`,
        parameters: { cluster_key: column, neighbors: neighbors.count, ...(within && { library_key: within.summary.column }), ...(preference && { n_perms: PREFERENCE_SHUFFLES }) },
        summary,
      }, session?.displayName ?? '');
      openReport(kept.id);
    } catch (e) {
      setProblem(describeError(e));
    }
  };

  return (
    <div className="task-body">
      <p className="muted">Which groups sit next to each other on the tissue, and which keep apart.</p>
      <ColumnSelect handle={handle} wbKey={wb.key} value={column} onChange={setColumn} label="Groups" />
      <NeighborCount neighbors={neighbors} unit={unit} />
      <SampleSelect handle={handle} samples={samples} unit={unit} />
      <label className="check"><input type="checkbox" checked={direction} onChange={(e) => setDirection(e.target.checked)} /> Also score each direction (slower)</label>
      <JobStatus job={job} label="Counting neighbors" />
      {problem && <p className="notice notice-danger">{problem}</p>}
      <button type="button" className="button button-primary" disabled={!column || samples.column === null || job.running} onClick={() => void run()}>Measure enrichment</button>
    </div>
  );
}
