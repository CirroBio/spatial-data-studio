// The report of a comparison between two groups: their sizes and how many genes differ,
// the volcano beside where each group is on the tissue, then each side's strongest genes
// (each side's set to score), and the full table.
import { useEffect, useMemo, useState } from 'react';
import type { GeneTest } from '../analysis/rankGenes';
import { useStudio } from '../app/studio';
import { formatCount } from '../app/ui';
import { BarList } from '../charts/BarList';
import { TissueThumb, type Paint } from '../charts/TissueThumb';
import { SIGNIFICANCE, Volcano } from '../charts/Volcano';
import { SIZE_PRESETS } from '../figures/layout';
import { keepFigure } from '../figures/spec';
import { describeFilter, filterMask, type CellFilter } from '../item/cellFilter';
import { useDisplays } from '../item/displayState';
import { FORMATS, membership, ResultTable, type Column, type GroupSpec } from '../tasks/parts';
import { storeOf } from '../workbench/workbench';
import { cellsNotIndependent, DownloadCsv, FullTable, GENE_SET_SIZE, pct, ScoreGenes, Section, showOnTissue, Stats, usePickedGene, useSaveFigure, useTissue } from './parts';
import { useEffectSize, type GeneTestSummary } from './effect';
import type { ReportProps } from './ReportView';
import { geneTestsOf, readResultTable } from './store';

export type CompareSide = { label: string; size: number; group: GroupSpec };
export type CompareSummary = GeneTestSummary & {
  a: CompareSide;
  b: CompareSide;
  // The filter both sides' cells were in.
  filter?: CellFilter;
};

// Cirro's teal and plum, for the two sides.
const SIDE_COLORS = ['#0e7ca0', '#894073'];
const SHOWN = 12;
const THUMB_W = 150;


export default function CompareReport({ result, table, wb, handle, unit, width }: ReportProps) {
  const { a, b, genes_tested: genesTested, cutoffs, scale, filter } = result.meta.summary as CompareSummary;
  const { session } = useStudio();
  const displays = useDisplays(wb.key, wb.handle);
  const tissue = useTissue(wb, displays.spatial?.encoding.coords ?? 'obsm:spatial');
  const kept = useMemo(() => geneTestsOf(table), [table]);
  const effect = useEffectSize(wb.key, handle, kept, result.meta.summary as CompareSummary);
  const { tests } = effect;
  const higher = useMemo(() => {
    const passing = tests.filter((t) => t.padj < cutoffs.padj && Math.abs(t.logfc) >= effect.cutoff);
    return [
      passing.filter((t) => t.logfc > 0).sort((x, y) => y.score - x.score),
      passing.filter((t) => t.logfc < 0).sort((x, y) => x.score - y.score),
    ];
  }, [tests, cutoffs.padj, effect.cutoff]);
  const [picked, setPicked] = useState<string | null>(null);
  const pickedGene = usePickedGene(wb, picked);

  // Which side each cell was on: 1 for the first, 2 for the second. A side drawn on the
  // tissue was kept with the result; a side from a column is read as the column is now.
  const [sides, setSides] = useState<Uint8Array | null>(null);
  const [stale, setStale] = useState(false);
  const columns = useMemo(() => [...new Set([
    ...[a, b].flatMap(({ group }) => (group.kind === 'category' ? [group.column] : [])), ...(filter ?? []).map((f) => f.column),
  ])], [a, b, filter]);
  const versions = columns.map((column) => wb.dataVersions[`obs:${column}`] ?? 0).join();
  useEffect(() => {
    let live = true;
    const mark = async () => {
      const selected = a.group.kind === 'selection' || b.group.kind === 'selection'
        ? await readResultTable(storeOf(wb.key), handle.tableKey, result, 'cells') : null;
      return membership(handle, a.group, b.group, selected && selected.index.map(Number), await filterMask(handle, filter ?? []));
    };
    // Without them the report draws no maps of the two sides.
    mark().then((m) => {
      if (!live) return;
      setSides(m);
      const on = (side: number) => m.reduce((n, s) => n + Number(s === side), 0);
      setStale(on(1) !== a.size || on(2) !== b.size);
    }, () => {
      if (!live) return;
      setSides(null);
      setStale(true);
    });
    return () => {
      live = false;
    };
  }, [wb.key, handle, result, a, b, filter, versions]);

  const { state: figure, problem, run: saveFigure } = useSaveFigure(async () => {
    await keepFigure(wb.key, handle.tableKey, {
      title: result.meta.title,
      caption: `Genes compared between ${a.label} (${formatCount(a.size)} ${unit}s) and ${b.label} (${formatCount(b.size)})${filter ? `, ${describeFilter(filter)}` : ''}: Wilcoxon rank-sum, Benjamini–Hochberg adjusted. Dashed lines: adjusted p = ${cutoffs.padj}${effect.cutoff ? ` and |${effect.title}| = ${effect.cutoff}` : ''}.`,
      created_by: session?.displayName ?? '',
      view: { kind: 'chart', chart: { type: 'volcano', result: [...result.path, 'table'].join('/'), labels: SIGNIFICANCE.labels, ...cutoffs, scale } },
      width_mm: SIZE_PRESETS.single.widthMm,
    });
  });

  const tableColumns: Column<GeneTest>[] = [
    { key: 'gene', label: 'Gene' }, { key: 'logfc', label: effect.label, format: FORMATS.num },
    { key: 'padj', label: 'Adj. p', format: FORMATS.p }, { key: 'fracA', label: effect.detects ? a.label : `Above zero, ${a.label}`, format: FORMATS.pct },
    { key: 'fracB', label: effect.detects ? b.label : `Above zero, ${b.label}`, format: FORMATS.pct },
  ];
  const volcanoW = Math.min(640, width - THUMB_W - 40);
  const hasVolcano = volcanoW > 200;
  const thumbs: { label: string; paint: Paint | null }[] = [
    { label: `Where ${a.label} is`, paint: sides ? { kind: 'group', member: (c) => sides[c] === 1, color: SIDE_COLORS[0] } : null },
    { label: `Where ${b.label} is`, paint: sides ? { kind: 'group', member: (c) => sides[c] === 2, color: SIDE_COLORS[1] } : null },
    ...(pickedGene ? [{ label: pickedGene.caption, paint: { kind: 'values' as const, values: pickedGene.values } }] : []),
  ];
  return (
    <div className="report-body">
      {effect.fault && <p className="notice notice-warning">{effect.fault}</p>}
      <Stats stats={[
        { label: a.label, value: a.size, note: `${unit}s` },
        { label: b.label, value: b.size, note: `${unit}s` },
        { label: 'Genes tested', value: genesTested },
        { label: `Higher in ${a.label}`, value: higher[0].length, note: effect.passes },
        { label: `Higher in ${b.label}`, value: higher[1].length },
      ]} />
      <Section title="Every gene"
        note={`${hasVolcano ? `Right of zero, higher in ${a.label}; left, higher in ${b.label}. Higher up, more certain. Pick a gene to map it. ` : ''}${cellsNotIndependent(unit)}`}
        actions={hasVolcano && (
          <button type="button" className="button button-small" disabled={figure !== null} onClick={() => void saveFigure()}>
            {figure === 'saved' ? 'Saved as a figure' : 'Save the volcano as a figure'}
          </button>
        )}>
        {stale && (
          <p className="notice notice-warning">
            {columns.join(' or ') || 'The data'} has changed since this ran: the genes and sizes are of the groups as they were, and the maps show them as they are now, where they can.
          </p>
        )}
        {problem && <p className="notice notice-danger">{problem}</p>}
        <div className="report-row">
          {hasVolcano ? (
            <div className="task-chart" style={{ width: volcanoW }}>
              <Volcano points={tests} cutoffs={{ ...cutoffs, logfc: effect.cutoff, labels: SIGNIFICANCE.labels }} axis={effect} width={volcanoW - 2} height={Math.round(volcanoW * 0.7)}
                onPick={setPicked} picked={picked} />
            </div>
          ) : <p className="notice">The volcano needs more room: close Tasks or widen the window.</p>}
          {tissue && (
            <div className="report-thumbs">
              {thumbs.map((t) => t.paint && (
                <figure key={t.label} className="group-card-thumb">
                  <TissueThumb tissue={tissue} paint={t.paint} width={THUMB_W} label={t.label} />
                  <figcaption className="muted">{t.label}</figcaption>
                </figure>
              ))}
              {picked && <button type="button" className="link-button" onClick={() => showOnTissue(wb.key, `X:${picked}`)}>Show {picked} on the tissue</button>}
            </div>
          )}
        </div>
      </Section>
      <div className="report-columns">
        {([a, b] as const).map((side, i) => {
          const genes = higher[i];
          const set = genes.slice(0, GENE_SET_SIZE).map((t) => t.gene);
          return (
            <Section key={side.label + i} title={`Higher in ${side.label}`}
              note={genes.length ? `${formatCount(genes.length)} genes, strongest first: ${effect.title}, and the share of each side's ${unit}s ${effect.detects ? 'that express it' : 'above zero'}.` : 'No gene passes the cutoffs.'}>
              {genes.length > 0 && (
                <BarList width={Math.min(460, (width - 24) / 2)} label={`Genes higher in ${side.label}`} picked={picked}
                  onPick={(bar) => setPicked(bar.label)}
                  bars={genes.slice(0, SHOWN).map((t) => ({
                    label: t.gene, value: Math.abs(t.logfc), color: SIDE_COLORS[i],
                    note: `${FORMATS.num(Math.abs(t.logfc))} · ${pct(i === 0 ? t.fracA : t.fracB)} vs ${pct(i === 0 ? t.fracB : t.fracA)}`,
                  }))} />
              )}
              {set.length > 0 && (
                <ScoreGenes wb={wb} handle={handle} genes={set} name={`${side.label}_higher`}
                  note={`score of the top ${set.length} genes higher in ${side.label} than ${i === 0 ? b.label : a.label}${filter ? ` (${describeFilter(filter)})` : ''}`}
                  label={`Score the top ${set.length} as a gene set`} />
              )}
            </Section>
          );
        })}
      </div>
      <Section title="All results" actions={<DownloadCsv name={`compare ${a.label} vs ${b.label}`} rows={tests} columns={tableColumns} />}>
        <FullTable count={tests.length}>
          <ResultTable rows={tests} rowKey={(t) => t.gene} onPick={(t) => setPicked(t.gene)} picked={picked} columns={tableColumns} />
        </FullTable>
      </Section>
    </div>
  );
}
