// Find clusters: scanpy's default path (log-normalize counts, variable genes, PCA, a kNN
// graph, Leiden), run in the browser. The labels go into the draft as a group column, and
// the run is kept with the data and opens as its report.
import { useState } from 'react';
import { useStudio } from '../app/studio';
import { formatBytes } from '../app/ui';
import { describeError } from '../cirro/session';
import { showEmbedding, useDisplays } from '../item/displayState';
import { applyEdit } from '../workbench/workbench';
import { keepClusters } from './clusters';
import { freeName, keepGraph, readForGraph } from './data';
import { JobStatus, ResolutionField } from './parts';
import type { TaskProps } from './TaskPanel';
import { useJob } from './useJob';

export default function ClusterTask({ wb, unit }: TaskProps) {
  const handle = wb.handle!;
  const { session } = useStudio();
  const taken = handle.fields.obs.map((f) => f.name);
  const [resolution, setResolution] = useState(1);
  const [name, setName] = useState(() => freeName('leiden', taken));
  const [keepPca, setKeepPca] = useState(false);
  // On to begin with where there is no cell map yet.
  const [keepUmap, setKeepUmap] = useState(useDisplays(wb.key, wb.handle).embedding === null);
  const [problem, setProblem] = useState<string | null>(null);
  const job = useJob();
  // 50 components of float32 at most; a small panel gets fewer.
  const pcaBytes = handle.fields.n_obs * 50 * 4;

  const run = async () => {
    setProblem(null);
    try {
      const from = await job.prepare('Reading the expression matrix', readForGraph(wb.key, handle, job.prepareProgress));
      const result = await job.run('cluster', { ...from, resolution, umap: keepUmap });
      if (!result) return;
      keepGraph(wb.key, result);
      const column = name.trim();
      const pcaKey = keepPca ? `X_pca_${column}` : null;
      if (pcaKey) {
        await applyEdit(wb.key, async (e) => ({ ...(await e.setObsm(handle.tableKey, pcaKey, result.pca, result.nComps)), note: 'PCA behind the clusters' }));
      }
      const { umap } = result;
      const umapKey = umap && `X_umap_${column}`;
      if (umapKey) {
        await applyEdit(wb.key, async (e) => ({ ...(await e.setObsm(handle.tableKey, umapKey, umap, umap.length / handle.fields.n_obs)), note: 'UMAP of the clusters' }));
        showEmbedding(wb.key, umapKey);
      }
      await keepClusters(
        wb.key, handle, result, Array.from({ length: result.nClusters }, (_, i) => String(i)),
        `Leiden, resolution ${resolution}${result.normalized ? ', counts log-normalized first' : ''}`,
        { column, resolution, genes_total: handle.fields.var_names_count, pca_key: pcaKey, umap_key: umapKey },
        {
          kind: 'clusters',
          title: `Clusters in ${column}`,
          method: `${result.normalized ? 'Counts log-normalized, then PCA' : 'PCA'}, a nearest-neighbor graph and Leiden, as scanpy does by default`,
          about: `Every ${unit} grouped with the ${unit}s whose expression is most like its own, as the column “${column}”.`,
          parameters: { resolution, key_added: column },
        },
        session?.displayName ?? '',
      );
    } catch (e) {
      setProblem(describeError(e));
    }
  };

  return (
    <div className="task-body">
      <p className="muted">Groups {unit}s with similar expression (Leiden, as scanpy does it). The report says how.</p>
      <ResolutionField value={resolution} onChange={setResolution} finds="clusters" />
      <label className="field"><span>Column</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label className="check"><input type="checkbox" checked={keepUmap} onChange={(e) => setKeepUmap(e.target.checked)} /> Make a cell map of them (UMAP)</label>
      <label className="check"><input type="checkbox" checked={keepPca} onChange={(e) => setKeepPca(e.target.checked)} /> Keep the PCA too (up to {formatBytes(pcaBytes)})</label>
      <JobStatus job={job} label="Clustering" />
      {problem && <p className="notice notice-danger">{problem}</p>}
      <button type="button" className="button button-primary" disabled={job.running || !name.trim()} onClick={() => void run()}>
        {taken.includes(name.trim()) ? `Find clusters, replacing “${name.trim()}”` : 'Find clusters'}
      </button>
    </div>
  );
}
