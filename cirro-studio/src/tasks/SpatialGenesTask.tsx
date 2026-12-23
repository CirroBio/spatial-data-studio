// Spatially variable genes: Moran's I of every gene over each cell's nearest neighbors
// on the tissue (squidpy's spatial_autocorr), and the strongest of them grouped into
// patterns by how alike their maps are. The run is kept with the data and opens as its
// report.
import { useState } from 'react';
import { MORAN_MIN_CELLS, SPATIAL_NEIGHBOURS } from '../analysis/defaults';
import { geneIndex } from '../analysis/matrix';
import { PATTERN_GRID, PATTERN_MIN_CORRELATION, PATTERN_MIN_GENES, spatialPatterns } from '../analysis/patterns';
import { tissueOf } from '../charts/TissueThumb';
import { SIGNIFICANCE } from '../charts/Volcano';
import { describeError } from '../cirro/session';
import type { MoranSummary } from '../reports/MoranReport';
import { openReport } from '../reports/parts';
import { GENE_TEST_COLUMN, keepResult, type KeptTable } from '../reports/store';
import { readCoords, readExpression, readGenes, readSamples } from './data';
import { JobStatus, NeighborCount, SampleSelect } from './parts';
import type { TaskProps } from './TaskPanel';
import { useJob } from './useJob';
import { useNeighbors, useSamples, useSpatialTask } from './useSpatialTask';

// How many of the strongest spatially variable genes are grouped into patterns.
const PATTERN_GENES = 60;

export default function SpatialGenesTask({ wb, unit }: TaskProps) {
  const { handle, session, coords } = useSpatialTask(wb);
  const samples = useSamples(wb, coords);
  const neighbors = useNeighbors(wb, SPATIAL_NEIGHBOURS);
  const [problem, setProblem] = useState<string | null>(null);
  const job = useJob();

  const run = async () => {
    setProblem(null);
    try {
      const [expression, xy, within] = await job.prepare('Reading the expression matrix', Promise.all([
        readExpression(wb.key, handle, job.prepareProgress), readCoords(handle, coords),
        samples.column ? readSamples(handle, samples.column, neighbors.count) : undefined,
      ]));
      const rows = await job.testGenes('moransI', expression, { xy, samples: within?.codes, k: neighbors.count });
      if (!rows) return;
      // `rows` come highest I first.
      const strongest = rows.filter((r) => r.padj < SIGNIFICANCE.padj && r.I > 0).slice(0, PATTERN_GENES);
      const genes = strongest.map((r) => r.gene);
      const matrix = await job.work(({ onProgress }) => {
        onProgress?.(0, 'Reading the strongest genes');
        return readGenes(wb.key, handle, genes);
      });
      if (!matrix) return;
      const labels = spatialPatterns(matrix, geneIndex(matrix, genes), tissueOf(xy));
      const summary: MoranSummary = {
        coordinates: coords,
        neighbors: neighbors.count,
        min_cells: MORAN_MIN_CELLS,
        genes_tested: rows.length,
        cutoff: { padj: SIGNIFICANCE.padj },
        patterns: {
          count: labels.reduce((n, p) => Math.max(n, p + 1), 0),
          genes: strongest.length,
          grid: PATTERN_GRID,
          min_correlation: PATTERN_MIN_CORRELATION,
          min_genes: PATTERN_MIN_GENES,
        },
        samples: within?.summary,
      };
      // Each grouped gene's pattern, -1 for none.
      const patterns: Record<string, KeptTable> = strongest.length
        ? { patterns: { index: strongest.map((r) => r.gene), columns: { pattern: labels } } }
        : {};
      const kept = await keepResult(wb.key, handle.tableKey, {
        table: {
          index: rows.map((r) => r.gene),
          columns: {
            I: Float64Array.from(rows, (r) => r.I),
            z: Float64Array.from(rows, (r) => r.z),
            [GENE_TEST_COLUMN.pval]: Float64Array.from(rows, (r) => r.pval),
            [GENE_TEST_COLUMN.padj]: Float64Array.from(rows, (r) => r.padj),
          },
        },
        ...patterns,
      }, {
        kind: 'moran',
        title: 'Spatially variable genes',
        method: `Moran's I over each ${unit}'s ${neighbors.count} nearest neighbors${within ? ` within each ${within.summary.column}, against that sample's mean` : ''}, Benjamini–Hochberg adjusted; patterns by average-linkage clustering of binned maps`,
        about: `How much each gene's expression in a ${unit} resembles its neighbors', and the strongest such genes grouped by how alike their maps are.`,
        parameters: { coordinates: coords, neighbors: neighbors.count, min_cells: MORAN_MIN_CELLS, ...(within && { library_key: within.summary.column }) },
        summary,
      }, session?.displayName ?? '');
      openReport(kept.id);
    } catch (e) {
      setProblem(describeError(e));
    }
  };

  return (
    <div className="task-body">
      <p className="muted">Genes whose expression follows a pattern on the tissue (Moran's I), grouped by how alike their maps are.</p>
      <NeighborCount neighbors={neighbors} unit={unit} />
      <SampleSelect handle={handle} samples={samples} unit={unit} />
      <JobStatus job={job} label="Measuring every gene" />
      {problem && <p className="notice notice-danger">{problem}</p>}
      <button type="button" className="button button-primary" disabled={samples.column === null || job.running} onClick={() => void run()}>Find spatially variable genes</button>
    </div>
  );
}
