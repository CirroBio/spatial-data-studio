// The report of relationships across distances: how far each group's cells keep together,
// one group's company at every distance as a heatmap, the pairs that keep closest and
// farthest apart, and every pair.
import { useEffect, useMemo, useState } from 'react';
import { formatCount } from '../app/ui';
import { BarList } from '../charts/BarList';
import { Heatmap } from '../charts/Heatmap';
import { describeError } from '../cirro/session';
import { useDisplays } from '../item/displayState';
import { useColorKey } from '../item/useColorField';
import type { SamplesSummary } from '../tasks/data';
import { ResultTable, type Column } from '../tasks/parts';
import { storeOf } from '../workbench/workbench';
import { useKeptDistances, type DistanceUnit } from './distanceUnit';
import { bandNames, DownloadCsv, FullTable, NO_COLOR, sampleStats, Section, showOnTissue, Stats, withUnit } from './parts';
import type { ReportProps } from './ReportView';
import { matrixOf, readResultTable } from './store';

export type AcrossSummary = DistanceUnit & {
  column: string;
  groups: string[];
  sizes: number[];
  // The upper end of each ring of distance, nearest first.
  edges: number[];
  // The typical distance from a cell to its nearest neighbor.
  spacing: number;
  // The cells compared, and those of them the distances were measured from: a random share
  // of a dataset with many.
  compared: number;
  measured: number;
  coords: string;
  samples?: SamplesSummary;
};

// A z-score beyond this either way is unlikely to be chance (two-sided p < 0.05).
const Z_NOTABLE = 2;
// A group keeps together where its cells have at least this many times the company of their
// own that chance gives; with many cells, far smaller excesses are beyond chance.
const TOGETHER = Math.log2(1.1);
const SHOWN_PAIRS = 10;
const HEAT_CELL = 26;
const HEAT_LABELS_W = 120;
const BARS_W = 560;

/** How many rings, from the nearest out, two groups keep together in without a break. A ring
 * where no pair was expected, as a lattice can leave one, breaks nothing. */
export function ringsTogether(ratio: ArrayLike<number>, z: ArrayLike<number>): number {
  let rings = 0;
  for (let r = 0; r < ratio.length; r++) {
    if (Number.isNaN(ratio[r])) continue;
    if (!(ratio[r] >= TOGETHER && z[r] >= Z_NOTABLE)) break;
    rings = r + 1;
  }
  return rings;
}

/** A log2 ratio in words: "2.3×", "0.03×". */
const fold = (ratio: number) => {
  if (!Number.isFinite(ratio)) return ratio === -Infinity ? 'none' : '—';
  const times = 2 ** ratio;
  return `${times < 0.1 ? times.toPrecision(1) : times.toFixed(1)}×`;
};

type PairRow = { from: string; to: string; near: number; reach: number; beyond: string; peak: number; peakAt: string };

export default function AcrossReport({ result, table, wb, handle, unit, width }: ReportProps) {
  const { column, groups, sizes, edges: keptEdges, spacing, compared, measured, samples } = result.meta.summary as AcrossSummary;
  const { unit: measure, scale, fault } = useKeptDistances(wb.key, handle, result.meta.summary as AcrossSummary);
  const edges = useMemo(() => keptEdges.map((edge) => edge * scale), [keptEdges, scale]);
  const n = groups.length;
  const rings = useMemo(() => bandNames(edges, measure), [edges, measure]);
  const ringColumns = useMemo(() => edges.map((_edge, r) => `ring_${r + 1}`), [edges]);
  const field = `obs:${column}`;
  const displays = useDisplays(wb.key, wb.handle);
  const { key } = useColorKey(field, wb.dataVersions[field] ?? 0, displays.spatial?.encoding.category_colors?.[field]);
  const colors = useMemo(() => {
    const of = new Map(key?.kind === 'categorical' ? key.items.map((i) => [i.label, i.color]) : []);
    return groups.map((g) => of.get(g) ?? NO_COLOR);
  }, [key, groups]);
  const ratio = useMemo(() => matrixOf(table, ringColumns), [table, ringColumns]);
  const [z, setZ] = useState<Float64Array | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    readResultTable(storeOf(wb.key), handle.tableKey, result, 'z').then((t) => live && setZ(matrixOf(t, ringColumns)), (e: unknown) => live && setProblem(describeError(e)));
    return () => {
      live = false;
    };
  }, [wb.key, handle.tableKey, result, ringColumns]);

  const rows = useMemo((): PairRow[] => (z ? groups.flatMap((from, a) => groups.map((to, b) => {
    const at = (a * n + b) * edges.length;
    const own = ratio.subarray(at, at + edges.length);
    const ownZ = z.subarray(at, at + edges.length);
    // The ring where the two are most together, of those beyond chance.
    let peak = -1;
    own.forEach((v, r) => { if (ownZ[r] >= Z_NOTABLE && (peak < 0 || v > own[peak])) peak = r; });
    const together = ringsTogether(own, ownZ);
    return { from, to, near: own[0], reach: together ? edges[together - 1] : 0, beyond: together === edges.length ? 'yes' : 'no', peak: peak < 0 ? NaN : own[peak], peakAt: peak < 0 ? '—' : rings[peak] };
  })) : []), [z, ratio, groups, n, edges, rings]);
  const own = useMemo(() => rows.filter((r) => r.from === r.to).sort((x, y) => y.reach - x.reach), [rows]);
  // Each two groups once, by the nearest ring: which are most, and least, in touch.
  const close = useMemo(() => {
    const once = rows.filter((_, i) => i % n > Math.floor(i / n));
    const beyondChance = (r: PairRow) => Math.abs(z![(groups.indexOf(r.from) * n + groups.indexOf(r.to)) * edges.length]) >= Z_NOTABLE;
    const notable = z ? once.filter(beyondChance) : [];
    return {
      together: notable.filter((r) => r.near > 0).sort((x, y) => y.near - x.near).slice(0, SHOWN_PAIRS),
      apart: notable.filter((r) => r.near < 0).sort((x, y) => x.near - y.near).slice(0, SHOWN_PAIRS),
    };
  }, [rows, z, groups, n, edges]);

  const [chosen, setChosen] = useState<string | null>(null);
  const shown = chosen ?? own[0]?.from ?? groups[0];
  const heat = useMemo(() => {
    const from = groups.indexOf(shown) * n * edges.length;
    // What shuffled labels could as well have given is left blank.
    return z && Array.from(ratio.subarray(from, from + n * edges.length), (v, i) => (Math.abs(z[from + i]) >= Z_NOTABLE ? v : NaN));
  }, [z, ratio, shown, groups, n, edges]);

  const total = sizes.reduce((sum, v) => sum + v, 0);
  const units = `${unit}s`;
  // Together as far as was looked, two groups may be so farther out too.
  const farthest = edges[edges.length - 1];
  const outTo = (reach: number) => `${withUnit(reach, measure)}${reach === farthest ? ' or more' : ''}`;
  const heatW = Math.min(width - 2, HEAT_LABELS_W + edges.length * HEAT_CELL + 10);
  const columnW = Math.min(460, (width - 24) / 2);
  const pairLabel = (r: PairRow) => `${r.from} · ${r.to}`;
  const columns: Column<PairRow>[] = [
    { key: 'from', label: 'Group' }, { key: 'to', label: 'Other group' },
    { key: 'near', label: `Within ${withUnit(edges[0], measure)}, against chance`, format: fold },
    { key: 'reach', label: 'Together out to', format: (v) => (v ? outTo(v) : '—') },
    { key: 'peak', label: 'Most together, against chance', format: fold }, { key: 'peakAt', label: 'At a distance of' },
  ];
  return (
    <div className="report-body">
      {fault && <p className="notice notice-warning">{fault}</p>}
      <Stats stats={[
        { label: 'Groups', value: n, note: `in ${column}` },
        { label: `${unit[0].toUpperCase()}${unit.slice(1)}s`, value: total, note: measured < compared ? `distances measured from ${formatCount(measured)} of them, drawn at random` : undefined },
        { label: 'Distances', value: edges.length, note: `rings out to ${withUnit(farthest, measure)}` },
        { label: 'Typical spacing', value: withUnit(spacing * scale, measure), note: `from a ${unit} to the nearest${measure ? '' : ", in the dataset's own units"}` },
        ...sampleStats(samples, unit).map((s) => ({ ...s, note: `in ${samples!.column}; pairs within each` })),
      ]} />
      {problem && <p className="notice notice-danger">{problem}</p>}
      <Section title="How far each group keeps together"
        note={`The distance out to which a group's ${units} have at least 1.1 times the company of their own that chance would give, without a break. For a group in separate patches this is about their size. A group that is still together at ${withUnit(farthest, measure)} fills a region, or patches, at least that large: look farther to see how large. Pick a group to see its company below.`}
        actions={<button type="button" className="button button-small" onClick={() => showOnTissue(wb.key, field)}>Color the tissue by {column}</button>}>
        <BarList width={Math.min(BARS_W, width - 2)} label={`How far each ${column} group keeps together`} picked={shown} onPick={(bar) => setChosen(bar.label)}
          bars={own.map((r) => ({ label: r.from, value: r.reach, color: colors[groups.indexOf(r.from)], note: r.reach ? outTo(r.reach) : 'no more than chance' }))} />
      </Section>
      <Section title={`Who is how far from ${shown}`}
        note={`Each square is a distance from ${shown}'s ${units}: red where there are more of the row's group than if the labels were shuffled${samples ? ` within each ${samples.column}` : ''}, blue where there are fewer, as a log2 ratio; blank where the difference is within chance. A row that is red only near ${shown} is a group that keeps close to it. One that is red far out shares its region.`}>
        {heat && (
          <div className="task-chart" style={{ width: heatW + 2 }}>
            <Heatmap rows={groups} columns={rings} values={heat} width={heatW} label={`Groups by distance from ${shown}, log2 of observed over expected`} />
          </div>
        )}
      </Section>
      <div className="report-columns">
        {([['Closest company', close.together, 'var(--sds-div-pos)', 'more'], ['Keep their distance', close.apart, 'var(--sds-div-neg)', 'less']] as const).map(([title, list, color, side]) => (
          <Section key={side} title={title} note={`Pairs of groups within ${withUnit(edges[0], measure)} of each other ${side} often than chance.`}>
            {list.length
              ? <BarList width={columnW} label={title} onPick={(bar) => setChosen(list.find((r) => pairLabel(r) === bar.label)!.from)}
                  bars={list.map((r) => ({ label: pairLabel(r), value: Number.isFinite(r.near) ? Math.abs(r.near) : Math.max(...list.map((o) => (Number.isFinite(o.near) ? Math.abs(o.near) : 1))), color, note: fold(r.near) }))} />
              : <p className="muted">No two groups are.</p>}
          </Section>
        ))}
      </div>
      <Section title="All pairs" actions={<DownloadCsv name={`${column} across distances`} rows={rows} columns={[...columns, { key: 'beyond', label: 'Together as far as looked' }]} />}>
        <FullTable count={rows.length}>
          <ResultTable rows={rows} rowKey={(r) => `${r.from}\u0000${r.to}`} columns={columns} />
        </FullTable>
      </Section>
    </div>
  );
}
