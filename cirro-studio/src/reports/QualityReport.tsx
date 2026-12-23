// The report of a local quality check: how many cells are unlike their neighbors and in
// what, where they are beside the cells one cutoff for the whole tissue would flag, and
// each measure's numbers.
import { useEffect, useMemo, useState } from 'react';
import type { QualityMetric, QualityMetricResult } from '../analysis/quality';
import { formatCount } from '../app/ui';
import { BarList } from '../charts/BarList';
import { TissueThumb } from '../charts/TissueThumb';
import { describeError } from '../cirro/session';
import type { SamplesSummary } from '../tasks/data';
import { ResultTable, type Column } from '../tasks/parts';
import { storeOf } from '../workbench/workbench';
import { DownloadCsv, percent, sampleStats, Section, showOnTissue, Stats, useTissue } from './parts';
import type { ReportProps } from './ReportView';
import { readResultTable, type KeptTable } from './store';

export type QualitySummary = {
  // The column each cell's verdict was written to, its groups and their cells.
  column: string;
  categories: string[];
  sizes: number[];
  measures: QualityMetric[];
  neighbors: number;
  // The robust z-score a cell is flagged beyond.
  cutoff: number;
  coords: string;
  samples?: SamplesSummary;
};

export const QUALITY_LABELS = {
  passes: 'Passes', counts: 'Low counts', genes: 'Few genes', mito: 'High mitochondrial', several: 'Several',
} as const;

const MEASURE_NAMES: Record<QualityMetric, string> = {
  counts: 'Total counts', genes: 'Genes detected', mito: 'Mitochondrial share',
};

const THUMB_W = 300;
const LOCAL_COLOR = '#0e7ca0';
const OVERALL_COLOR = '#894073';

// Counts and genes are suspect when low; mitochondrial transcripts when high.
const beyond = (metric: QualityMetric, z: number, cutoff: number) => (metric === 'mito' ? z > cutoff : z < -cutoff);

/** What each cell is flagged for against its neighbours (-1 for a cell without any), and
 * the tables the report keeps: `perMeasure`, and `flagged` for every cell flagged against
 * its neighbours or against the whole tissue. */
export function flagCells(measures: QualityMetricResult[], cutoff: number): {
  categories: string[]; codes: Int32Array; perMeasure: KeptTable; flagged: KeptTable;
} {
  const categories: string[] = [
    QUALITY_LABELS.passes, ...measures.map((m) => QUALITY_LABELS[m.metric]), ...(measures.length > 1 ? [QUALITY_LABELS.several] : []),
  ];
  const n = measures[0].values.length;
  const codes = new Int32Array(n).fill(-1);
  const local = measures.map(() => 0);
  const overall = measures.map(() => 0);
  const both = measures.map(() => 0);
  const cells: number[] = [];
  const byNeighbors: number[] = [];
  const byTissue: number[] = [];
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(measures[0].local[i])) continue;
    let code = 0;
    let anywhere = false;
    measures.forEach((m, j) => {
      const here = beyond(m.metric, m.local[i], cutoff);
      const there = beyond(m.metric, m.overall[i], cutoff);
      if (here) {
        code = code === 0 ? j + 1 : categories.length - 1;
        local[j]++;
      }
      if (there) {
        anywhere = true;
        overall[j]++;
      }
      if (here && there) both[j]++;
    });
    codes[i] = code;
    if (code === 0 && !anywhere) continue;
    cells.push(i);
    byNeighbors.push(Number(code !== 0));
    byTissue.push(Number(anywhere));
  }
  const median = (values: Float32Array) => {
    const sorted = values.filter((_, i) => codes[i] >= 0).sort();
    return sorted[sorted.length >> 1];
  };
  return {
    categories, codes,
    perMeasure: {
      index: measures.map((m) => m.metric),
      columns: {
        median: Float64Array.from(measures, (m) => median(m.values)),
        flagged_local: Float64Array.from(local), flagged_overall: Float64Array.from(overall), flagged_both: Float64Array.from(both),
      },
    },
    flagged: { index: cells.map(String), columns: { local: Float64Array.from(byNeighbors), overall: Float64Array.from(byTissue) } },
  };
}

type MeasureRow = { measure: string; median: string; local: number; overall: number; both: number };

export default function QualityReport({ result, table, wb, handle, unit, width }: ReportProps) {
  const { column, categories, sizes, measures, neighbors, cutoff, coords, samples } = result.meta.summary as QualitySummary;
  const tissue = useTissue(wb, coords);
  const total = sizes.reduce((a, b) => a + b, 0);
  const hasColumn = handle.fields.obs.some((f) => f.name === column);
  const flagged = total - sizes[0];
  const share = (count: number) => percent(count / Math.max(total, 1));

  const [marks, setMarks] = useState<{ local: Set<number>; overall: Set<number> } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    readResultTable(storeOf(wb.key), handle.tableKey, result, 'cells').then(({ index, columns }) => {
      const where = (name: string) => new Set(index.filter((_, i) => Number(columns[name][i]) === 1).map(Number));
      if (live) setMarks({ local: where('local'), overall: where('overall') });
    }).catch((e: unknown) => live && setProblem(describeError(e)));
    return () => {
      live = false;
    };
  }, [wb.key, handle.tableKey, result]);

  const rows = useMemo((): MeasureRow[] => {
    const column = (name: string) => table.columns[name] as ArrayLike<number>;
    return measures.map((metric, i) => ({
      measure: MEASURE_NAMES[metric],
      median: metric === 'mito' ? percent(column('median')[i]) : formatCount(column('median')[i]),
      local: column('flagged_local')[i], overall: column('flagged_overall')[i], both: column('flagged_both')[i],
    }));
  }, [table, measures]);
  const columns: Column<MeasureRow>[] = [
    { key: 'measure', label: 'Measure' }, { key: 'median', label: `Median ${unit}` },
    { key: 'local', label: 'Flagged against neighbors', format: formatCount },
    { key: 'overall', label: 'Against the whole tissue', format: formatCount },
    { key: 'both', label: 'Both', format: formatCount },
  ];
  const maps = marks && [
    { label: `Unlike their neighbors (${formatCount(marks.local.size)})`, cells: marks.local, color: LOCAL_COLOR },
    { label: `Past one cutoff for the whole tissue (${formatCount(marks.overall.size)})`, cells: marks.overall, color: OVERALL_COLOR },
  ];
  return (
    <div className="report-body">
      <Stats stats={[
        { label: `${unit[0].toUpperCase()}${unit.slice(1)}s checked`, value: total },
        { label: 'Flagged', value: flagged, note: `${share(flagged)} of them` },
        { label: 'Neighbors', value: neighbors, note: `each ${unit}'s nearest, which it is compared with` },
        { label: 'Cutoff', value: `z ${cutoff}`, note: 'robust z-score, from the median' },
        ...sampleStats(samples, unit),
      ]} />
      {!measures.includes('counts') && (
        <p className="notice notice-info">
          The expression values are not raw counts, so {unit}s were judged by the genes detected alone.
        </p>
      )}
      {measures.includes('counts') && !measures.includes('mito') && (
        <p className="notice notice-info">No mitochondrial genes (named MT-…) are in this dataset, so their share isn't checked.</p>
      )}
      <Section title={`What the ${unit}s were flagged for`}
        note={`A ${unit} is flagged for counts or genes far below its neighbors' median, or a mitochondrial share far above it. The rest pass. ${hasColumn ? `The flags are in “${column}”; no` : `The column “${column}”, which held the flags, is no longer in the data. No`} ${unit}s were removed. Flags that gather in one cell type are usually that type, not bad quality: a small cell has fewer counts than large neighbors.`}
        actions={<button type="button" className="button button-small" disabled={!hasColumn} onClick={() => showOnTissue(wb.key, `obs:${column}`)}>Color the tissue by {column}</button>}>
        <BarList width={Math.min(560, width - 2)} label={`${unit}s flagged, by reason`}
          bars={categories.map((c, i) => ({ label: c, value: sizes[i], note: `${formatCount(sizes[i])} · ${share(sizes[i])}` })).slice(1)} />
      </Section>
      <Section title="Where they are"
        note={`Beside them, the ${unit}s that the same cutoff would flag if it compared each with the whole tissue. Where those fill a region, either the tissue there is naturally low in counts or the whole region was measured badly (a fold, a dry or detached patch). This check can't tell which, because every ${unit} there is like its neighbors: look at the image. Flagged ${unit}s that line up can mark a scratch or the edge of a fold.`}>
        {problem && <p className="notice notice-danger">{problem}</p>}
        {tissue && maps && (
          <div className="report-row">
            {maps.map((m) => (
              <figure key={m.label} className="group-card-thumb">
                <TissueThumb tissue={tissue} paint={{ kind: 'group', member: (c) => m.cells.has(c), color: m.color }} width={Math.min(THUMB_W, width / 2 - 20)} label={m.label} />
                <figcaption className="muted">{m.label}</figcaption>
              </figure>
            ))}
          </div>
        )}
      </Section>
      <Section title="Each measure" actions={<DownloadCsv name="quality measures" rows={rows} columns={columns} />}>
        <ResultTable rows={rows} rowKey={(r) => r.measure} columns={columns} />
      </Section>
    </div>
  );
}
