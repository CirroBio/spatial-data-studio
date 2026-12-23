// Keeping what a clustering found, of expression alone or of place as well: each cell's
// group as a column of the draft, and the run as its report.
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import type { ClusterResult } from '../analysis/ops';
import type { ClustersSummary } from '../reports/ClustersReport';
import { openReport } from '../reports/parts';
import { keepResult, type ResultMeta } from '../reports/store';
import { writeObsColumn } from './parts';

type ClustersMeta = Pick<ResultMeta, 'title' | 'method' | 'about' | 'parameters'> & { kind: 'clusters' | 'domains' };

/** `clusters` names the groups in label order; `more` is what the summary says of this kind
 * of run. */
export async function keepClusters(key: string, handle: CheckpointHandle, result: ClusterResult, clusters: string[], note: string,
  more: Pick<ClustersSummary, 'column' | 'resolution' | 'genes_total' | 'pca_key' | 'umap_key' | 'domains'>, meta: ClustersMeta, createdBy: string) {
  await writeObsColumn(key, handle, more.column, { kind: 'categorical', categories: clusters, codes: result.labels }, note);
  const sizes = new Int32Array(clusters.length);
  for (const l of result.labels) if (l >= 0) sizes[l] += 1;
  const summary: ClustersSummary = {
    ...more, clusters, sizes: Array.from(sizes), cells: sizes.reduce((sum, n) => sum + n, 0),
    genes_used: result.genes.length, n_comps: result.nComps, normalized: result.normalized,
  };
  const kept = await keepResult(key, handle.tableKey, {
    table: { index: clusters, columns: { size: sizes } },
    pca: { index: Array.from(result.varianceRatio, (_, i) => `PC${i + 1}`), columns: { variance_ratio: result.varianceRatio } },
  }, { ...meta, summary }, createdBy);
  openReport(kept.id);
}
