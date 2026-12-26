// The report of a marker-gene run: how many groups and how many of them have markers,
// every group's top markers in one dot plot, then a card per group (its size, where its
// cells are, what marks it, and its markers as a gene set to score), and the full table.
import { useEffect, useMemo, useState } from 'react';
import type { GeneTest } from '../analysis/rankGenes';
import { formatCount, plural } from '../app/ui';
import { DotPlot } from '../charts/DotPlot';
import type { Paint, Tissue } from '../charts/TissueThumb';
import { allGroups, describeFilter, filterMask, type CellFilter } from '../item/cellFilter';
import { useDisplays } from '../item/displayState';
import { useColorKey } from '../item/useColorField';
import { countGroups, groupsMoved, MIN_GROUP, readGroups } from '../tasks/data';
import { FORMATS, ResultTable, type Column } from '../tasks/parts';
import type { Workbench } from '../workbench/workbench';
import { cellsNotIndependent, DownloadCsv, FullTable, GENE_SET_SIZE, GroupCard, NO_COLOR, pct, ScoreGenes, Section, showOnTissue, Stats, usePickedGene, useTissue } from './parts';
import { useEffectSize, type Effect, type GeneTestSummary } from './effect';
import type { ReportProps } from './ReportView';
import { geneTestsOf } from './store';

export type MarkersSummary = GeneTestSummary & {
  groups: string[];
  sizes: number[];
  // The filter the tested cells were in.
  filter?: CellFilter;
};

const SHOWN_MARKERS = 5;
// More columns than this and the dot plot stops being read at a glance.
const MAX_DOT_GENES = 80;
const tableColumns = ({ label, detects }: Effect): Column<GeneTest>[] => [
  { key: 'gene', label: 'Gene' }, { key: 'score', label: 'Score', format: FORMATS.num },
  { key: 'logfc', label, format: FORMATS.num }, { key: 'padj', label: 'Adj. p', format: FORMATS.p },
  { key: 'fracA', label: detects ? 'In group' : 'Above zero in group', format: FORMATS.pct },
  { key: 'fracB', label: detects ? 'Others' : 'Above zero in others', format: FORMATS.pct },
];

function MarkersCard({ wb, handle, column, within, label, size, total, color, tests, significant, effect, tissue, member, unit }: {
  wb: Workbench; handle: ReportProps['handle']; column: string; within: string; label: string; size: number; total: number; color: string;
  tests: GeneTest[]; significant: GeneTest[]; effect: Effect; tissue: Tissue | null; member: ((c: number) => boolean) | null;
  unit: string;
}) {
  const [gene, setGene] = useState<string | null>(null);
  const picked = usePickedGene(wb, gene);
  const paint = useMemo((): Paint | null => (picked ? { kind: 'values', values: picked.values } : member ? { kind: 'group', member, color } : null), [picked, member, color]);
  // Ranks and means can disagree: a gene can rank high in a group while its mean there is
  // lower. Short of markers, the nearest are the genes that are at least higher here.
  const nearest = significant.length ? significant : tests.filter((t) => t.logfc > 0);
  const top = nearest[0];
  const set = significant.slice(0, GENE_SET_SIZE).map((t) => t.gene);
  const shown = nearest.slice(0, SHOWN_MARKERS);
  return (
    <GroupCard label={label} color={color} size={size} share={`${((100 * size) / Math.max(total, 1)).toFixed(1)}%`} unit={unit}
      tissue={tissue} paint={paint} thumbLabel={picked ? `${gene} on the tissue` : undefined} caption={picked?.caption}
      detail={(
        <table className="marker-mini">
          <thead><tr><th>Gene</th><th>{effect.label}</th><th>{effect.detects ? 'Here · others' : 'Above zero: here · others'}</th></tr></thead>
          <tbody>
            {shown.map((t) => (
              <tr key={t.gene} aria-selected={gene === t.gene}>
                <td><button type="button" className="link-button" onClick={() => setGene(gene === t.gene ? null : t.gene)}>{t.gene}</button></td>
                <td>{FORMATS.num(t.logfc)}</td>
                <td>
                  <span className="frac-bars" title={`${effect.detects ? 'In' : 'Above zero in'} ${pct(t.fracA)} of this group's ${unit}s and ${pct(t.fracB)} of the others`}>
                    <span style={{ width: `${100 * t.fracA}%`, background: color }} />
                    <span style={{ width: `${100 * t.fracB}%` }} />
                  </span>
                  {pct(t.fracA)} · {pct(t.fracB)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}>
      <p className="group-card-text">
        {significant.length
          ? <>{plural(significant.length, ['gene is', 'genes are'])} higher here. The strongest, <strong>{top.gene}</strong>, is {effect.detects ? '' : 'above zero '}in {pct(top.fracA)} of its {unit}s and {pct(top.fracB)} of the others.</>
          : <>No gene stands out here at these cutoffs{top ? <>; the closest is <strong>{top.gene}</strong> ({effect.label === 'Difference' ? 'difference' : effect.label} {FORMATS.num(top.logfc)})</> : null}.</>}
      </p>
      <div className="group-card-actions">
        {set.length > 0 && (
          <ScoreGenes wb={wb} handle={handle} genes={set} name={`${column}_${label}_markers`}
            note={`score of the top ${set.length} markers of ${column} ${label}${within}`} label={`Score its top ${set.length} markers`} />
        )}
        {gene && <button type="button" className="link-button" onClick={() => showOnTissue(wb.key, `X:${gene}`)}>Show {gene} on the tissue</button>}
      </div>
    </GroupCard>
  );
}

export default function MarkersReport({ result, table, wb, handle, unit, width }: ReportProps) {
  const { groups, sizes, genes_tested: genesTested, cutoffs, filter } = result.meta.summary as unknown as MarkersSummary;
  const column = String(result.meta.parameters.groupby);
  const field = `obs:${column}`;
  const displays = useDisplays(wb.key, wb.handle);
  const tissue = useTissue(wb, displays.spatial?.encoding.coords ?? 'obsm:spatial');
  const { key } = useColorKey(field, wb.dataVersions[field] ?? 0, displays.spatial?.encoding.category_colors?.[field]);
  const colorOf = (label: string) => (key?.kind === 'categorical' ? key.items.find((i) => i.label === label)?.color : undefined) ?? NO_COLOR;

  // The column as it is now, for where each group's cells are, and the filter's cells.
  const version = wb.dataVersions[field] ?? 0;
  const [codes, setCodes] = useState<{ codes: Int32Array; categories: string[]; among: Uint8Array | null } | null>(null);
  const [stale, setStale] = useState(false);
  useEffect(() => {
    let live = true;
    Promise.all([readGroups(handle, column), filterMask(handle, filter ?? [])]).then(([read, among]) => {
      if (!live) return;
      setCodes({ ...read, among });
      setStale(groupsMoved(countGroups(read, among), groups, sizes));
    }, () => live && setStale(true));
    return () => {
      live = false;
    };
  }, [handle, column, groups, sizes, version, filter]);

  const kept = useMemo(() => geneTestsOf(table, table.columns.gene as string[]), [table]);
  const effect = useEffectSize(wb.key, handle, kept, result.meta.summary as unknown as MarkersSummary);
  const { tests } = effect;
  const columns = useMemo(() => tableColumns(effect), [effect]);
  // The table shows a group at a time; its file holds every group's, one after another.
  const csvColumns = useMemo((): Column<GeneTest & { group: string }>[] => [{ key: 'group', label: 'Group' }, ...columns], [columns]);
  const byGroup = useMemo(() => {
    const of = groups.map(() => [] as GeneTest[]);
    const at = new Map(groups.map((g, i) => [g, i]));
    (table.columns.group as string[]).forEach((g, r) => of[at.get(g)!].push(tests[r]));
    return of;
  }, [table, tests, groups]);
  const significant = useMemo(
    () => byGroup.map((tests) => tests.filter((t) => t.padj < cutoffs.padj && t.logfc >= effect.cutoff)),
    [byGroup, cutoffs.padj, effect.cutoff],
  );
  const distinct = new Set(significant.flatMap((s) => s.map((t) => t.gene)));
  const tooSmall = groups.filter((_, i) => sizes[i] > 0 && sizes[i] < MIN_GROUP);
  const total = sizes.reduce((a, b) => a + b, 0);

  // Each group's top markers, two or three apiece, without repeats.
  const dots = useMemo(() => {
    const per = groups.length > 12 ? 2 : 3;
    const genes: string[] = [];
    for (const s of significant) {
      let taken = 0;
      for (const t of s) {
        if (taken === per || genes.length === MAX_DOT_GENES) break;
        if (!genes.includes(t.gene)) {
          genes.push(t.gene);
          taken += 1;
        }
      }
    }
    const lookup = byGroup.map((tests) => new Map(tests.map((t) => [t.gene, t])));
    const fraction = new Float32Array(groups.length * genes.length);
    const mean = new Float32Array(groups.length * genes.length);
    groups.forEach((_, i) => genes.forEach((g, j) => {
      const t = lookup[i].get(g);
      fraction[i * genes.length + j] = t?.fracA ?? 0;
      mean[i * genes.length + j] = t?.meanA ?? 0;
    }));
    return { genes, fraction, mean };
  }, [groups, significant, byGroup]);

  const [focus, setFocus] = useState(0);
  const groupRows = byGroup[focus] ?? [];
  const allRows = useMemo(() => byGroup.flatMap((tests, i) => tests.map((t) => ({ group: groups[i], ...t }))), [byGroup, groups]);
  const at = codes ? new Map(codes.categories.map((c, i) => [c, i])) : null;

  return (
    <div className="report-body">
      {effect.fault && <p className="notice notice-warning">{effect.fault}</p>}
      {tooSmall.length > 0 && (
        <p className="notice notice-warning">
          An earlier version of the app kept this, and tested groups of one {unit}: {allGroups(tooSmall)}. Any gene seen only in that {unit} passes as a marker,
          so take none from {tooSmall.length === 1 ? 'it' : 'them'}. Run it again to leave {tooSmall.length === 1 ? 'it' : 'them'} out.
        </p>
      )}
      <Stats stats={[
        { label: 'Groups', value: groups.length, note: `in ${column}` },
        { label: `${unit[0].toUpperCase()}${unit.slice(1)}s`, value: total },
        { label: 'Genes tested', value: genesTested },
        { label: 'Marker genes', value: distinct.size, note: effect.passes },
        { label: 'Groups with markers', value: `${significant.filter((s) => s.length).length} of ${groups.length}` },
      ]} />
      <Section title="Markers at a glance"
        note={`Each group's strongest markers. A dot's size is the share of the group's ${unit}s ${effect.detects ? 'that express the gene' : 'above zero for the gene'}; its color, the group's mean expression of it, from the gene's lowest group to its highest. ${cellsNotIndependent(unit)}`}
        actions={(
          <>
            {/* The full table is far below the group cards, so its download is offered up here too. */}
            <DownloadCsv name={`markers ${column}`} rows={allRows} columns={csvColumns} />
            <button type="button" className="button button-small" onClick={() => showOnTissue(wb.key, field)}>Color the tissue by {column}</button>
          </>
        )}>
        {dots.genes.length
          ? <DotPlot data={{ groups: groups.map((g) => ({ label: g, color: colorOf(g) })), genes: dots.genes, fraction: dots.fraction, mean: dots.mean }}
              width={width - 2} onPickGene={(g) => showOnTissue(wb.key, `X:${g}`)} />
          : <p className="muted">No group has a gene that passes the cutoffs.</p>}
      </Section>
      <Section title="The groups"
        note={stale ? `${filter ? `${column} or the filter's columns have` : `${column} has`} changed since this ran; the maps show it as it is now, where they can.` : `Pick a gene to see it on the thumbnail. A group's gene set is its top ${GENE_SET_SIZE} markers; scoring one adds a column you can color the tissue by.`}>
        <div className="group-cards">
          {groups.map((g, i) => {
            const code = at?.get(g);
            const member = codes && code !== undefined ? (c: number) => codes.codes[c] === code && (!codes.among || codes.among[c] === 1) : null;
            return (
              <MarkersCard key={g} wb={wb} handle={handle} column={column} within={filter ? ` (${describeFilter(filter)})` : ''} label={g} size={sizes[i]} total={total} color={colorOf(g)}
                tests={byGroup[i]} significant={significant[i]} effect={effect} tissue={tissue} member={member} unit={unit} />
            );
          })}
        </div>
      </Section>
      <Section title="All results" actions={<DownloadCsv name={`markers ${column}`} rows={allRows} columns={csvColumns} />}>
        <FullTable count={table.index.length}>
          <label className="field field-inline">
            <span>Group</span>
            <select className="select" value={focus} onChange={(e) => setFocus(Number(e.target.value))}>
              {groups.map((g, i) => <option key={g} value={i}>{g} ({formatCount(byGroup[i].length)})</option>)}
            </select>
          </label>
          <ResultTable rows={groupRows} rowKey={(t) => t.gene} onPick={(t) => showOnTissue(wb.key, `X:${t.gene}`)} columns={columns} />
        </FullTable>
      </Section>
    </div>
  );
}
