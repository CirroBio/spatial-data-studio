// Compare two groups of cells: a Wilcoxon rank-sum test on every gene, as scanpy's
// rank_genes_groups does. Either group can be cells drawn around on the tissue, and only
// cells in the filter are in either. The run is kept with the data and opens as its report.
import { useState } from 'react';
import { useStudio } from '../app/studio';
import { plural } from '../app/ui';
import { SIGNIFICANCE } from '../charts/Volcano';
import { onScale } from '../analysis/scale';
import { describeError } from '../cirro/session';
import { filterMask, filterRecord, useCellFilter } from '../item/cellFilter';
import { useArmedSelection, useSelection } from '../item/selection';
import type { CompareSummary } from '../reports/CompareReport';
import { openReport } from '../reports/parts';
import { geneTestColumns, keepResult, type KeptTable } from '../reports/store';
import { readExpression } from './data';
import { GroupPicker, groupInFull, groupLabel, JobStatus, membership, type GroupSpec } from './parts';
import type { TaskProps } from './TaskPanel';
import { useJob } from './useJob';
import { SCALE_RECORD, useValueScale } from './useValueScale';

export default function CompareTask({ wb, unit }: TaskProps) {
  const handle = wb.handle!;
  const { session } = useStudio();
  const selection = useSelection(wb.key);
  const { filter } = useCellFilter(wb.key);
  const [a, setA] = useState<GroupSpec | null>(null);
  const [b, setB] = useState<GroupSpec | null>({ kind: 'rest' });
  // Drawing is on while either group is the cells selected on the tissue, and while the
  // first group is not chosen yet, since drawing around cells is one way to choose it.
  useArmedSelection(wb.key, !a || a.kind === 'selection' || b?.kind === 'selection');
  const [problem, setProblem] = useState<string | null>(null);
  const job = useJob();
  const { settle, question } = useValueScale(wb.key, handle);

  const run = async () => {
    if (!a || !b) return;
    setProblem(null);
    try {
      const readInputs = async () => {
        const among = await filterMask(handle, filter);
        const members = await membership(handle, a, b, selection.cells, among);
        // A cell in both groups is in the first one asked for, so asked the other way round
        // it changes sides.
        const swapped = await membership(handle, b, a, selection.cells, among);
        let inA = 0;
        let inB = 0;
        let inBoth = 0;
        members.forEach((m, cell) => {
          if (m === 1) inA++; else if (m === 2) inB++;
          if (m === 1 && swapped[cell] === 1) inBoth++;
        });
        const overlap = inBoth ? ` ${plural(inBoth, [`${unit} is`, `${unit}s are`])} in both groups and counted only in the first.` : '';
        if (inA < 2 || inB < 2) throw new Error(`Each group needs at least two ${unit}s: ${groupLabel(a)} has ${inA}, ${groupLabel(b)} has ${inB}.${overlap}`);
        return { members, inA, inB, overlap, expression: await readExpression(wb.key, handle, job.prepareProgress) };
      };
      const { members, inA, inB, overlap, expression } = await job.prepare('Reading the expression matrix', readInputs());
      const tests = await job.testGenes('compareGroups', expression, { membership: members });
      if (!tests) return;
      const scale = await settle(expression);
      const rows = onScale(tests, scale);
      const filtered = filterRecord(filter, unit);
      const summary: CompareSummary = {
        a: { label: groupLabel(a), size: inA, group: a },
        b: { label: groupLabel(b), size: inB, group: b },
        genes_tested: expression.genes.length,
        cutoffs: { padj: SIGNIFICANCE.padj, logfc: SIGNIFICANCE.logfc },
        scale,
        ...filtered.summary,
      };
      // Cells drawn around on the tissue are kept with the result, so its report can show
      // where they were once the selection has moved on.
      const drawn: Record<string, KeptTable> = {};
      if (a.kind === 'selection' || b.kind === 'selection') {
        const cells: number[] = [];
        members.forEach((m, c) => { if ((m === 1 && a.kind === 'selection') || (m === 2 && b.kind === 'selection')) cells.push(c); });
        drawn.cells = { index: cells.map(String), columns: { side: Float64Array.from(cells, (c) => members[c]) } };
      }
      const kept = await keepResult(wb.key, handle.tableKey, {
        table: { index: rows.map((g) => g.gene), columns: geneTestColumns(rows) },
        ...drawn,
      }, {
        kind: 'compare',
        title: `${summary.a.label} vs ${summary.b.label}${filtered.title}`,
        method: 'Wilcoxon rank-sum test, tie-corrected, Benjamini–Hochberg adjusted',
        about: `Every gene compared between ${summary.a.label} (${inA} ${unit}s) and ${summary.b.label} (${inB}).${overlap}${SCALE_RECORD[scale].about}${filtered.about}`,
        parameters: { group_a: groupInFull(a), group_b: groupInFull(b), values: SCALE_RECORD[scale].values, ...filtered.parameters },
        summary,
      }, session?.displayName ?? '');
      openReport(kept.id);
    } catch (e) {
      setProblem(describeError(e));
    }
  };

  return (
    <div className="task-body">
      <GroupPicker handle={handle} wbKey={wb.key} value={a} onChange={setA} label="Group" allowRest={false} filtered />
      <GroupPicker handle={handle} wbKey={wb.key} value={b} onChange={setB} label="Against" allowRest filtered />
      {(a?.kind === 'selection' || b?.kind === 'selection') && !selection.cells?.length && (
        <p className="muted">Click around {unit}s on the tissue to select them, or pick groups from a column.</p>
      )}
      <JobStatus job={job} label="Testing every gene" />
      {question}
      {problem && <p className="notice notice-danger">{problem}</p>}
      <button type="button" className="button button-primary" disabled={!a || !b || job.running || question !== null} onClick={() => void run()}>Compare</button>
    </div>
  );
}
