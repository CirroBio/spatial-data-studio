// The report of distance to a region or cell type: how far the other cells are, which
// groups are near it and which far, and the genes that rise and fall going away.
import { useEffect, useMemo, useState } from 'react';
import { formatCount } from '../app/ui';
import { BarList } from '../charts/BarList';
import { Heatmap } from '../charts/Heatmap';
import { StackedBars } from '../charts/StackedBars';
import { TissueThumb } from '../charts/TissueThumb';
import { describeError } from '../cirro/session';
import { useDisplays } from '../item/displayState';
import { useColorKey } from '../item/useColorField';
import { readObs, type SamplesSummary } from '../tasks/data';
import { ResultTable, type Column, type GroupSpec } from '../tasks/parts';
import { storeOf } from '../workbench/workbench';
import { DownloadCsv, FullTable, GENE_SET_SIZE, NO_COLOR, pct, sampleStats, ScoreGenes, Section, showOnTissue, Stats, usePickedGene, useTissue } from './parts';
import type { ReportProps } from './ReportView';
import { matrixOf, readResultTable, type DataFrame } from './store';

export type DistanceSummary = {
  // The cells measured from, and those followed away from them, by name and number.
  from: string;
  from_group: GroupSpec;
  from_size: number;
  follow: string;
  follow_group: GroupSpec;
  followed: number;
  // Cells to follow in a sample that holds none to measure from, or in no sample.
  no_distance: number;
  // Half of the cells followed are within it.
  median: number;
  distance_column: string;
  // What the store's coordinates measure, when it says.
  unit: string | null;
  // The column whose groups were counted in each band.
  group_column: string | null;
  coords: string;
  samples?: SamplesSummary;
};

type GeneRow = { gene: string; rho: number; fraction: number; near: number; far: number };

// A correlation weaker than this either way is left out of the strongest genes.
const RHO_NOTABLE = 0.1;
const SHOWN_BARS = 12;
const SHOWN_HEAT = 15;
const HEAT_LABELS_W = 120;
const HEAT_CELL = 26;
const MAX_BARS_W = 900;
const THUMB_W = 240;
const RISE_COLOR = 'var(--sds-div-pos)';
const FALL_COLOR = 'var(--sds-div-neg)';

const round = (v: number) => (v >= 100 ? v.toFixed(0) : v.toPrecision(2));
const fmtRho = (v: number) => v.toFixed(2);

/** Each band of distance by its ends, nearest first: "0–35 µm". */
export function bandNames(edges: ArrayLike<number>, unit: string | null): string[] {
  const names = Array.from(edges, (edge, b) => `${b === 0 ? '0' : round(edges[b - 1])}–${round(edge)}${unit ? ` ${unit}` : ''}`);
  // Bands too narrow to tell apart once rounded are numbered instead.
  return new Set(names).size === names.length ? names : names.map((name, b) => `${b + 1}: ${name}`);
}

export default function DistanceReport({ result, table, wb, handle, unit, width }: ReportProps) {
  const { from, from_size: fromSize, follow, followed, distance_column: distanceColumn, median, no_distance: noDistance, from_group: fromGroup, unit: measure, group_column: groupColumn, coords, samples } = result.meta.summary as DistanceSummary;
  const bands = table.index;
  const bandColumns = useMemo(() => bands.map((_, b) => `band_${b + 1}`), [bands]);
  const displays = useDisplays(wb.key, wb.handle);
  const tissue = useTissue(wb, coords);
  const [problem, setProblem] = useState<string | null>(null);
  const [groups, setGroups] = useState<DataFrame | null>(null);
  const [genes, setGenes] = useState<DataFrame | null>(null);
  const hasGroups = groupColumn !== null;
  const hasGenes = handle.fields.has_x;
  useEffect(() => {
    let live = true;
    const read = (name: string, set: (t: DataFrame) => void) =>
      readResultTable(storeOf(wb.key), handle.tableKey, result, name).then((t) => live && set(t), (e: unknown) => live && setProblem(describeError(e)));
    if (hasGroups) void read('groups', setGroups);
    if (hasGenes) void read('genes', setGenes);
    return () => {
      live = false;
    };
  }, [wb.key, handle.tableKey, result, hasGroups, hasGenes]);

  const distanceField = `obs:${distanceColumn}`;
  const version = wb.dataVersions[distanceField] ?? 0;
  const [distances, setDistances] = useState<Float32Array | 'missing' | null>(null);
  useEffect(() => {
    let live = true;
    // Without the column (removed since) the report draws no map of the distance.
    readObs(handle, distanceColumn).then((obs) => live && setDistances(obs.kind === 'numeric' ? obs.values : 'missing'), () => live && setDistances('missing'));
    return () => {
      live = false;
    };
  }, [handle, distanceColumn, version]);

  const known = distances === 'missing' ? null : distances;
  const groupField = groupColumn && `obs:${groupColumn}`;
  const { key } = useColorKey(groupField, wb.dataVersions[groupField ?? ''] ?? 0, displays.spatial?.encoding.category_colors?.[groupField ?? '']);
  const mix = useMemo(() => {
    if (!groups) return null;
    const perGroup = matrixOf(groups, bandColumns);
    // The groups of the cells followed; StackedBars takes a row per band.
    const present = groups.index.map((_, g) => g).filter((g) => bands.some((_, b) => perGroup[g * bands.length + b] > 0));
    const counts = Float64Array.from({ length: bands.length * present.length }, (_, i) => perGroup[present[i % present.length] * bands.length + Math.floor(i / present.length)]);
    const color = new Map(key?.kind === 'categorical' ? key.items.map((i) => [i.label, i.color]) : []);
    const medians = groups.columns.median_distance as ArrayLike<number>;
    return {
      names: present.map((g) => groups.index[g]), colors: present.map((g) => color.get(groups.index[g]) ?? NO_COLOR), counts,
      medians: present.map((g) => ({ label: groups.index[g], value: medians[g], color: color.get(groups.index[g]) ?? NO_COLOR })).sort((a, b) => a.value - b.value),
    };
  }, [groups, bandColumns, bands, key]);

  const means = useMemo(() => genes && matrixOf(genes, bandColumns), [genes, bandColumns]);
  const rows = useMemo((): GeneRow[] => {
    if (!genes || !means) return [];
    const { spearman, fraction } = genes.columns as Record<string, ArrayLike<number>>;
    return genes.index.map((gene, g) => ({
      gene, rho: spearman[g], fraction: fraction[g], near: means[g * bands.length], far: means[(g + 1) * bands.length - 1],
    }));
  }, [genes, means, bands]);
  // `rows` come strongest rise first.
  const rising = useMemo(() => rows.filter((r) => r.rho >= RHO_NOTABLE), [rows]);
  const falling = useMemo(() => rows.filter((r) => r.rho <= -RHO_NOTABLE).reverse(), [rows]);
  const heat = useMemo(() => {
    if (!means) return null;
    const shown = [...falling.slice(0, SHOWN_HEAT), ...rising.slice(0, SHOWN_HEAT).reverse()];
    const at = new Map(rows.map((r, g) => [r.gene, g]));
    const values = shown.flatMap((r) => {
      const g = at.get(r.gene)!;
      const own = Array.from(means.subarray(g * bands.length, (g + 1) * bands.length));
      const mean = own.reduce((a, v) => a + v, 0) / own.length;
      const sd = Math.sqrt(own.reduce((a, v) => a + (v - mean) ** 2, 0) / own.length);
      return own.map((v) => (sd > 0 ? (v - mean) / sd : 0));
    });
    return { genes: shown.map((r) => r.gene), values };
  }, [means, rising, falling, rows, bands]);
  const [picked, setPicked] = useState<string | null>(null);
  const values = usePickedGene(wb, picked);

  const units = `${unit}s`;
  const withUnit = (v: number) => `${round(v)}${measure ? ` ${measure}` : ''}`;
  const heatW = Math.min(width - 2, HEAT_LABELS_W + bands.length * HEAT_CELL + 10);
  const barsW = Math.min(width - 2, MAX_BARS_W);
  const columns: Column<GeneRow>[] = [
    { key: 'gene', label: 'Gene' }, { key: 'rho', label: 'Correlation with distance', format: fmtRho },
    { key: 'fraction', label: `${units} that express it`, format: pct },
    { key: 'near', label: 'Mean, nearest band', format: (v) => v.toFixed(2) }, { key: 'far', label: 'Mean, farthest band', format: (v) => v.toFixed(2) },
  ];
  return (
    <div className="report-body">
      <Stats stats={[
        { label: 'Measured from', value: from, note: `${formatCount(fromSize)} ${units}${fromGroup.kind === 'category' ? `, in ${fromGroup.column}` : ''}` },
        { label: 'Followed', value: followed, note: `${units}, of ${follow}${noDistance ? `; ${formatCount(noDistance)} more are in no sample with ${from}` : ''}` },
        { label: 'Half are within', value: withUnit(median), note: measure ? undefined : "in the dataset's own units" },
        ...(genes ? [
          { label: 'Genes that rise', value: rising.length, note: `correlation of ${RHO_NOTABLE} or more` },
          { label: 'Genes that fall', value: falling.length, note: `−${RHO_NOTABLE} or less` },
        ] : []),
        ...sampleStats(samples, unit).map((s) => ({ ...s, note: `in ${samples!.column}; distances within each` })),
      ]} />
      {problem && <p className="notice notice-danger">{problem}</p>}
      <Section title={`How far each ${unit} is`} actions={(
        <button type="button" className="button button-small" disabled={!known} onClick={() => showOnTissue(wb.key, distanceField)}>Color the tissue by distance</button>
      )}
        note={`The distance from each ${unit}'s center to the nearest of ${from}, kept as “${distanceColumn}”.${distances === 'missing' ? ' That column is no longer in the data.' : noDistance ? ' Those with none are gray.' : ''}`}>
        {tissue && (
          <div className="report-row">
            {known && (
              <figure className="group-card-thumb">
                <TissueThumb tissue={tissue} paint={{ kind: 'values', values: known }} width={THUMB_W} label={`Distance to ${from}`} />
                <figcaption className="muted">Distance to {from}, near to far</figcaption>
              </figure>
            )}
            {values && picked && (
              <figure className="group-card-thumb">
                <TissueThumb tissue={tissue} paint={{ kind: 'values', values }} width={THUMB_W} label={`${picked}, log1p`} />
                <figcaption className="muted">{picked}, log1p · <button type="button" className="link-button" onClick={() => showOnTissue(wb.key, `X:${picked}`)}>Show on the tissue</button></figcaption>
              </figure>
            )}
          </div>
        )}
      </Section>
      {mix && groupColumn && (
        <Section title="Who is near and who is far"
          note={`The ${units} followed, in ${bands.length} bands of distance, nearest first, that hold about as many ${units} each unless many are at the same distance; each bar is split by ${groupColumn}. Beneath, half of each group's ${units} are within the distance shown.`}>
          <div className="task-chart" style={{ maxWidth: MAX_BARS_W + 2 }}>
            <StackedBars rows={bands} segments={mix.names} colors={mix.colors} counts={mix.counts} overall="Overall" unit={unit} width={barsW} label={`${groupColumn} by distance from ${from}`} />
          </div>
          <BarList width={Math.min(560, width - 2)} label={`Median distance of each ${groupColumn} group`}
            bars={mix.medians.map((m) => ({ ...m, note: withUnit(m.value) }))} />
        </Section>
      )}
      {genes && (
        <Section title="Genes that change with distance"
          note={`Spearman's correlation of each gene's expression with distance, over the ${units} followed. A gene can fall away only because the ${units} that express it do: to see a change within a cell type, follow that type alone. No p-values are given: neighboring ${units} are alike, so they would call almost every gene significant.`}>
          {rising.length + falling.length === 0 && <p className="muted">No gene's correlation reaches {RHO_NOTABLE} either way.</p>}
          <div className="report-columns">
            {([['Fall going away', falling, FALL_COLOR, 'near'], ['Rise going away', rising, RISE_COLOR, 'far']] as const).map(([title, list, color, side]) => list.length > 0 && (
              <div key={side} className="report-section">
                <h4>{title}</h4>
                <BarList width={Math.min(460, (width - 24) / 2)} label={title} picked={picked} onPick={(bar) => setPicked(bar.label)}
                  bars={list.slice(0, SHOWN_BARS).map((r) => ({ label: r.gene, value: Math.abs(r.rho), color, note: fmtRho(r.rho) }))} />
                <ScoreGenes wb={wb} handle={handle} genes={list.slice(0, GENE_SET_SIZE).map((r) => r.gene)} name={`${side === 'near' ? 'near' : 'far_from'}_${from}`}
                  note={`score of the ${Math.min(list.length, GENE_SET_SIZE)} genes that ${side === 'near' ? 'fall' : 'rise'} most going away from ${from}`}
                  label={`Score the top ${Math.min(list.length, GENE_SET_SIZE)} as a gene set`} />
              </div>
            ))}
          </div>
          {heat && heat.genes.length > 0 && (
            <>
              <p className="muted report-note">Each gene's mean in each band, nearest first, in standard deviations from its average over the bands.</p>
              <div className="task-chart" style={{ width: heatW + 2 }}>
                <Heatmap rows={heat.genes} columns={bands} values={heat.values} width={heatW} label={`Expression by distance from ${from}`} />
              </div>
            </>
          )}
        </Section>
      )}
      {genes && (
        <Section title="Every gene" actions={<DownloadCsv name={`distance to ${from} genes`} rows={rows} columns={columns} />}>
          <FullTable count={rows.length}>
            <ResultTable rows={rows} rowKey={(r) => r.gene} onPick={(r) => setPicked(r.gene)} picked={picked} columns={columns} />
          </FullTable>
        </Section>
      )}
    </div>
  );
}
