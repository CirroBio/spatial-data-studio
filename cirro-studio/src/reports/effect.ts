// How a gene test's report and figure put the size of a difference: as a log2 fold change,
// or where the values have none (scaled data) as the difference in mean. A result kept
// before the app told the two apart is shown with what its means say, and says so.
import { useEffect, useMemo, useState } from 'react';
import { arrowToColorSource, type CheckpointHandle } from '@cirrobio/spatial-viewer';
import { largestCount } from '../analysis/matrix';
import type { GeneTest } from '../analysis/rankGenes';
import { NO_RANGE, onScale, scaleOfRange, type ValueScale } from '../analysis/scale';
import { childNames } from '../figures/spec';
import { storeOf, type Workbench } from '../workbench/workbench';

/** A gene test's part of its result's summary. */
export type GeneTestSummary = {
  genes_tested: number;
  cutoffs: { padj: number; logfc: number };
  // Missing from a result kept by v1.21.0 or earlier, which took any values as log-transformed.
  scale?: ValueScale;
};

export interface Effect {
  // `logfc` holds what `label` names.
  tests: GeneTest[];
  label: string;
  title: string;
  // The least a gene called higher is higher by, and how the report says so.
  cutoff: number;
  passes: string;
  // Whether a value above zero means that a cell has the gene.
  detects: boolean;
  // What was wrong with the result as it was kept.
  fault: string | null;
}

export function effectOf(kept: GeneTest[], { cutoffs, scale }: Pick<GeneTestSummary, 'cutoffs' | 'scale'>): Effect {
  let range = NO_RANGE;
  for (const { meanA, meanB } of kept) range = { lowest: Math.min(range.lowest, meanA, meanB), highest: Math.max(range.highest, meanA, meanB) };
  const known = scale ?? scaleOfRange(range) ?? 'log';
  if (known === 'difference') {
    return {
      tests: kept.map((t) => ({ ...t, logfc: t.meanA - t.meanB })), label: 'Difference', title: 'difference in mean', cutoff: 0,
      passes: `adj. p < ${cutoffs.padj}, higher mean`, detects: range.lowest >= 0,
      fault: scale ? null : 'An earlier version of the app kept this, and could give no fold changes for these values, which are scaled: some are below zero. It may have said that no gene passed. Shown here is the difference in mean instead. To correct what is kept with the data, run it again and remove this one.',
    };
  }
  return {
    tests: scale ? kept : onScale(kept, known), label: 'log2FC', title: 'log2 fold change', cutoff: cutoffs.logfc,
    passes: `adj. p < ${cutoffs.padj}, log2FC ≥ ${cutoffs.logfc}`, detects: true,
    fault: scale || known === 'log' ? null : 'An earlier version of the app kept this, and took these values as log-transformed, which they are not, so the fold changes it gave are far too large. Those here are worked out again from the means. To correct what is kept with the data, run it again and remove this one.',
  };
}

/** Whether the table's own record says that its values were log-transformed (scanpy's `log1p` keeps one). */
export const saysLogged = async (wbKey: string, handle: CheckpointHandle) =>
  (await childNames(storeOf(wbKey), `tables/${handle.tableKey}/uns`)).includes('log1p');

const UNSURE = 'An earlier version of the app kept this, and took this dataset\'s values as log-transformed. The dataset doesn\'t say whether they are. If they are not, the fold changes are too large: run it again to be asked.';

/** The effect of a kept gene test, with a fault only its dataset's values could show. */
export function useEffectSize(wb: Workbench, handle: CheckpointHandle, kept: GeneTest[], summary: Pick<GeneTestSummary, 'cutoffs' | 'scale'>): Effect {
  const effect = useMemo(() => effectOf(kept, summary), [kept, summary]);
  const unsure = !summary.scale && !effect.fault;
  const [doubt, setDoubt] = useState<string | null>(null);
  useEffect(() => {
    if (!unsure || !kept.length) return;
    let live = true;
    const check = async () => {
      if (await saysLogged(wb.key, handle)) return null;
      // Counts were log-normalized before the test. The most expressed gene has some above 1.
      const { gene } = kept.reduce((most, t) => (t.meanA > most.meanA ? t : most));
      const values = arrowToColorSource(await handle.source.getFieldData(`X:${gene}`));
      return values?.kind === 'numeric' && (largestCount({ data: values.values }) ?? 0) > 1 ? null : UNSURE;
    };
    // Without the values there is nothing to say of them.
    check().then((d) => live && setDoubt(d), () => undefined);
    return () => {
      live = false;
    };
  }, [wb.key, handle, kept, unsure]);
  return useMemo(() => (doubt && unsure ? { ...effect, fault: doubt } : effect), [effect, doubt, unsure]);
}
