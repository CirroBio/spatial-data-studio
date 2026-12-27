// Spatial domains: Leiden over two graphs at once, the cells most alike in expression and
// the cells nearest on the tissue, as SpatialLeiden (Müller-Bötticher et al. 2025). The
// domain of each cell goes into the draft as a group column; the run is kept with the data
// and opens as its report.
import { useState } from 'react';
import { DOMAIN_WEIGHT, SPATIAL_NEIGHBOURS } from '../analysis/defaults';
import { describeError } from '../cirro/session';
import { keepClusters } from './clusters';
import { freeName, keepGraph, readCoords, readForGraph, readSamples, runLabel } from './data';
import { JobStatus, NeighborCount, ResolutionField, SampleSelect } from './parts';
import type { TaskProps } from './TaskPanel';
import { useJob } from './useJob';
import { useNeighbors, useSamples, useSpatialTask } from './useSpatialTask';

export default function DomainsTask({ wb, unit }: TaskProps) {
  const { handle, session, coords } = useSpatialTask(wb);
  const samples = useSamples(wb, coords);
  const choice = useNeighbors(wb, SPATIAL_NEIGHBOURS);
  const neighbors = choice.count;
  const taken = handle.fields.obs.map((f) => f.name);
  const [resolution, setResolution] = useState(1);
  const [weight, setWeight] = useState(DOMAIN_WEIGHT);
  const [name, setName] = useState(() => freeName('domain', taken));
  const [problem, setProblem] = useState<string | null>(null);
  const job = useJob();

  const run = async () => {
    setProblem(null);
    try {
      const [xy, within, from] = await job.prepare('Reading the expression matrix', Promise.all([
        readCoords(handle, coords), samples.column ? readSamples(handle, samples.column, neighbors) : undefined,
        readForGraph(wb.key, handle, job.prepareProgress),
      ]));
      const result = await job.run('domains', { ...from, xy, samples: within?.codes, neighbors, resolution, spatialWeight: weight });
      if (!result) return;
      keepGraph(wb.key, result);
      const column = name.trim();
      await keepClusters(
        wb.key, handle, result, Array.from({ length: result.nClusters }, (_, i) => `D${i + 1}`),
        `spatial domains, resolution ${resolution}, location weight ${weight}`,
        {
          column, resolution, genes_total: handle.fields.var_names_count, pca_key: null, umap_key: null,
          domains: { neighbors, weight, coords, samples: within?.summary },
        },
        {
          kind: 'domains',
          title: 'Spatial domains',
          method: `${result.normalized ? 'Counts log-normalized, then ' : ''}Leiden over two graphs, of expression and of location, as SpatialLeiden does${within ? `; neighbors within each ${within.summary.column}` : ''}`,
          about: `Every ${unit} grouped with ${unit}s that are both alike in expression and near it on the tissue, as the column “${column}”.`,
          parameters: { resolution, spatial_weight: weight, n_neighbors: neighbors, key_added: column, ...(within && { library_key: within.summary.column }) },
        },
        session?.displayName ?? '',
      );
    } catch (e) {
      setProblem(describeError(e));
    }
  };

  return (
    <div className="task-body">
      <p className="muted">Divides the tissue into regions by expression and location together, without needing cell types first.</p>
      <label className="field">
        <span>Weight of location: {weight.toFixed(1)} <span className="muted">(at 1, as much as expression)</span></span>
        <input type="range" min={0.1} max={5} step={0.1} value={weight} onChange={(e) => setWeight(Number(e.target.value))} />
      </label>
      <ResolutionField value={resolution} onChange={setResolution} finds="domains" />
      <NeighborCount neighbors={choice} unit={unit} />
      <SampleSelect handle={handle} samples={samples} />
      <label className="field"><span>Column</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <JobStatus job={job} label="Finding domains" />
      {problem && <p className="notice notice-danger">{problem}</p>}
      <button type="button" className="button button-primary" disabled={samples.column === null || !name.trim() || job.running} onClick={() => void run()}>{runLabel('Find domains', name, taken)}</button>
    </div>
  );
}
