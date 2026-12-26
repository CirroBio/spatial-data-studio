// Marker genes: each group of a column against all the other cells (Wilcoxon, as scanpy's
// rank_genes_groups), every group in one pass over the matrix, among the
// cells in the filter. The run is kept with the data and opens as its report.
import { useState } from 'react';
import { useStudio } from '../app/studio';
import { SIGNIFICANCE } from '../charts/Volcano';
import { onScale } from '../analysis/scale';
import { describeError } from '../cirro/session';
import { allGroups, filterMask, filterRecord, useCellFilter } from '../item/cellFilter';
import type { MarkersSummary } from '../reports/MarkersReport';
import { openReport } from '../reports/parts';
import { geneTestColumns, keepResult } from '../reports/store';
import { countGroups, groupsAmong, readExpression, readGroups } from './data';
import { ColumnSelect, JobStatus } from './parts';
import type { TaskProps } from './TaskPanel';
import { useJob } from './useJob';
import { SCALE_RECORD, useValueScale } from './useValueScale';

// More groups than this is a column of identifiers, not of groups.
const MAX_GROUPS = 200;

export default function MarkersTask({ wb, unit, startOn }: TaskProps) {
  const handle = wb.handle!;
  const { session } = useStudio();
  const { filter } = useCellFilter(wb.key);
  const [column, setColumn] = useState(startOn);
  const [problem, setProblem] = useState<string | null>(null);
  const job = useJob();
  const { settle, question } = useValueScale(wb.key, handle);

  const run = async () => {
    setProblem(null);
    try {
      const readInputs = async () => {
        const [read, among] = await Promise.all([readGroups(handle, column), filterMask(handle, filter)]);
        const groups = among ? groupsAmong(read, among) : read;
        const n = groups.categories.length;
        if (n > MAX_GROUPS) throw new Error(`“${column}” has ${n} groups; that looks like an identifier column.`);
        if (n < 2) throw new Error(`“${column}” has ${n ? 'only one group' : 'no groups'}${among ? ` of two or more ${unit}s in the filter` : ''}, so there is nothing to set it apart from. Choose a column that divides the ${unit}s.`);
        const single = among ? countGroups(read, among).filter((g) => g.count === 1).map((g) => g.label) : [];
        const leftOut = single.length ? ` Left out, with one ${unit} each in the filter: ${allGroups(single)}.` : '';
        return { obs: groups, leftOut, expression: await readExpression(wb.key, handle, job.prepareProgress) };
      };
      const { obs, leftOut, expression } = await job.prepare('Reading the expression matrix', readInputs());
      const tests = await job.testGenes('markersForAll', expression, { codes: obs.codes, nGroups: obs.categories.length });
      if (!tests) return;
      const scale = await settle(expression);
      const sizes = countGroups(obs).map((g) => g.count);
      // Long format, one row per group and gene: the shape scanpy's rank_genes_groups_df gives.
      const rows = tests.flatMap((ts, g) => onScale(ts, scale).map((t) => ({ group: obs.categories[g], t })));
      const filtered = filterRecord(filter, unit);
      const summary: MarkersSummary = { groups: obs.categories, sizes, genes_tested: expression.genes.length, cutoffs: { padj: SIGNIFICANCE.padj, logfc: SIGNIFICANCE.logfc }, scale, ...filtered.summary };
      const kept = await keepResult(wb.key, handle.tableKey, {
        table: {
          index: rows.map((r) => `${r.group}:${r.t.gene}`),
          columns: { group: rows.map((r) => r.group), gene: rows.map((r) => r.t.gene), ...geneTestColumns(rows.map((r) => r.t)) },
        },
      }, {
        kind: 'markers',
        title: `Marker genes of ${column}${filtered.title}`,
        method: 'Wilcoxon rank-sum test, tie-corrected, Benjamini–Hochberg adjusted',
        about: `Each ${column} group against every other ${unit}.${SCALE_RECORD[scale].about}${filtered.about}${leftOut}`,
        parameters: { groupby: column, reference: 'rest', values: SCALE_RECORD[scale].values, ...filtered.parameters },
        summary,
      }, session?.displayName ?? '');
      openReport(kept.id);
    } catch (e) {
      setProblem(describeError(e));
    }
  };

  return (
    <div className="task-body">
      <p className="muted">The genes that set each group apart from the other {unit}s.</p>
      <ColumnSelect handle={handle} wbKey={wb.key} value={column} onChange={setColumn} label="Groups" />
      <JobStatus job={job} label="Testing every gene in every group" />
      {question}
      {problem && <p className="notice notice-danger">{problem}</p>}
      <button type="button" className="button button-primary" disabled={!column || job.running || question !== null} onClick={() => void run()}>Find marker genes</button>
    </div>
  );
}
