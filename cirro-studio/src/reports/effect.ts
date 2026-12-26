// How a gene test's report and figure put the size of a difference: as a log2 fold change,
// or where the values have none (scaled data) as the difference in mean. A result kept
// before the app told the two apart is shown with what its means say, and says so.
import { useEffect, useMemo, useState } from 'react';
import { arrowToColorSource, type CheckpointHandle } from '@cirrobio/spatial-viewer';
import { largestCount } from '../analysis/matrix';
import type { GeneTest } from '../analysis/rankGenes';
import { NO_RANGE, onScale, scaleOfRange, widenRange, type ValueRange, type ValueScale } from '../analysis/scale';
import { childNames } from '../figures/spec';
import { storeOf } from '../workbench/workbench';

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

/** `values` is the range of the dataset's values, where it is known, to add to the means'. */
export function effectOf(kept: GeneTest[], { cutoffs, scale }: Pick<GeneTestSummary, 'cutoffs' | 'scale'>, values = NO_RANGE): Effect {
  let range = values;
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

/** The effect of a kept gene test. One kept before its scale was is also held against its
 * dataset's values, which can say what its means don't. */
export function useEffectSize(wbKey: string, handle: CheckpointHandle, kept: GeneTest[], summary: Pick<GeneTestSummary, 'cutoffs' | 'scale'>): Effect {
  const { scale, cutoffs: { padj, logfc } } = summary;
  const [values, setValues] = useState<{ range: ValueRange; doubt: string | null } | null>(null);
  useEffect(() => {
    if (scale || !kept.length) return;
    let live = true;
    const read = async () => {
      // The most expressed gene has the largest values, some above 1 if they are counts.
      const { gene } = kept.reduce((most, t) => (t.meanA > most.meanA ? t : most));
      const source = arrowToColorSource(await handle.source.getFieldData(`X:${gene}`));
      if (source?.kind !== 'numeric') return null;
      const data = source.values;
      // Counts were log-normalized before the test.
      if ((largestCount({ data }) ?? 0) > 1) return null;
      return { range: widenRange(NO_RANGE, { data }), doubt: await saysLogged(wbKey, handle) ? null : UNSURE };
    };
    // Without the values there is nothing to say of them.
    read().then((v) => live && setValues(v), () => undefined);
    return () => {
      live = false;
    };
  }, [wbKey, handle, kept, scale]);
  return useMemo(() => {
    const effect = effectOf(kept, { cutoffs: { padj, logfc }, scale }, values?.range);
    return scale || effect.fault || !values?.doubt ? effect : { ...effect, fault: values.doubt };
  }, [kept, padj, logfc, scale, values]);
}
