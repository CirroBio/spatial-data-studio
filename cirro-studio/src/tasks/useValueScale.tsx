// What the values a gene test ran on are, asked of the user when the data doesn't say.
import { useState, type ReactElement } from 'react';
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import type { GeneBlocks } from '../analysis/blocks';
import { scaleOf, type RecordedLog, type ValueScale } from '../analysis/scale';
import { recordedLog, whyUnsure } from '../reports/effect';

const CHOICES: { scale: ValueScale; label: string }[] = [
  { scale: 'log', label: 'Natural log' }, { scale: 'log2', label: 'Log2' }, { scale: 'linear', label: 'Not log-transformed' }, { scale: 'difference', label: 'Not sure' },
];

/** How a report says what its values were, and so what it could compare. */
export const SCALE_RECORD: Record<ValueScale, { values: string; about: string }> = {
  log: { values: 'log-transformed', about: '' },
  log2: { values: 'log2-transformed', about: ' The values are log2-transformed, and the fold changes allow for it.' },
  linear: { values: 'not log-transformed', about: ' The values are not log-transformed, so a fold change is the ratio of the two means.' },
  difference: { values: 'scaled, or not known', about: ' The values are scaled, or nobody could say if they are log-transformed, so genes are compared by the difference in mean, which is not a fold change.' },
};

/** `settle` answers what the tested values are, once the test has read them all; `question`
 * is drawn in the task while it waits for the user to say. An answer holds for later tests. */
export function useValueScale(wbKey: string, handle: CheckpointHandle): { settle: (expression: GeneBlocks) => Promise<ValueScale>; question: ReactElement | null } {
  const [asked, setAsked] = useState<{ recorded: RecordedLog | null; answer: (scale: ValueScale) => void } | null>(null);
  const settle = async (expression: GeneBlocks): Promise<ValueScale> => {
    if (expression.cellTotals) return 'log';
    const range = expression.range!;
    const known = scaleOf(range, null) ?? expression.chosenScale;
    if (known) return known;
    const recorded = await recordedLog(wbKey, handle);
    const scale = scaleOf(range, recorded);
    if (scale) return scale;
    expression.chosenScale = await new Promise<ValueScale>((answer) => setAsked({ recorded, answer }));
    setAsked(null);
    return expression.chosenScale;
  };
  const question = asked && (
    <div className="notice notice-info" role="group" aria-label="What the values are">
      <p>Are this dataset's expression values log-transformed? A fold change depends on it. {whyUnsure(asked.recorded)} <span className="muted">scanpy and Seurat take the natural log. If you're not sure, the report gives the difference in mean instead.</span></p>
      <div className="button-row">
        {CHOICES.map(({ scale, label }) => <button key={scale} type="button" className="button button-small" onClick={() => asked.answer(scale)}>{label}</button>)}
      </div>
    </div>
  );
  return { settle, question };
}
