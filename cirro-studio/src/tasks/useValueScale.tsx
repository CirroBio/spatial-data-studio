// What the values a gene test ran on are, asked of the user when the data doesn't say.
import { useState, type ReactElement } from 'react';
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import type { GeneBlocks } from '../analysis/blocks';
import { scaleOfRange, type ValueScale } from '../analysis/scale';
import { saysLogged } from '../reports/effect';

const CHOICES: { scale: ValueScale; label: string }[] = [
  { scale: 'log', label: 'Log-transformed' }, { scale: 'linear', label: 'Not log-transformed' }, { scale: 'difference', label: 'Not sure' },
];

/** How a report says what its values were, and so what it could compare. */
export const SCALE_RECORD: Record<ValueScale, { values: string; about: string }> = {
  log: { values: 'log-transformed', about: '' },
  linear: { values: 'not log-transformed', about: ' The values are not log-transformed, so a fold change is the ratio of the two means.' },
  difference: { values: 'scaled, or not known', about: ' The values are scaled, or nobody could say if they are log-transformed, so genes are compared by the difference in mean, which is not a fold change.' },
};

/** `settle` answers what the tested values are, once the test has read them all; `question`
 * is drawn in the task while it waits for the user to say. An answer holds for later tests. */
export function useValueScale(wbKey: string, handle: CheckpointHandle): { settle: (expression: GeneBlocks) => Promise<ValueScale>; question: ReactElement | null } {
  const [answer, setAnswer] = useState<((scale: ValueScale) => void) | null>(null);
  const settle = async (expression: GeneBlocks): Promise<ValueScale> => {
    if (expression.cellTotals) return 'log';
    const scale = scaleOfRange(expression.range!) ?? expression.chosenScale ?? (await saysLogged(wbKey, handle) ? 'log' : null);
    if (scale) return scale;
    expression.chosenScale = await new Promise<ValueScale>((resolve) => setAnswer(() => resolve));
    setAnswer(null);
    return expression.chosenScale;
  };
  const question = answer && (
    <div className="notice notice-info" role="group" aria-label="What the values are">
      <p>Are this dataset's expression values log-transformed? It doesn't say, and a fold change is worked out differently if they are. <span className="muted">Not sure gives the difference in mean instead.</span></p>
      <div className="button-row">
        {CHOICES.map(({ scale, label }) => <button key={scale} type="button" className="button button-small" onClick={() => answer(scale)}>{label}</button>)}
      </div>
    </div>
  );
  return { settle, question };
}
