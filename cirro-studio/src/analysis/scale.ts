// What a gene's mean in two groups of cells says about the fold between them, which
// depends on what the stored values are.
import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import type { GeneTest } from './rankGenes';

/** `log`: log1p of normalized values (as counts are made before a test), so a fold change
 * is worked out through expm1. `linear`: as measured, so it is the ratio of the means.
 * `difference`: scaled, or not known to be either, so only the means' difference has a
 * meaning. */
export type ValueScale = 'log' | 'linear' | 'difference';

// The log1p of a million: no log-transformed count or intensity is above it.
const MAX_LOG = Math.log1p(1e6);

export interface ValueRange { lowest: number; highest: number }

export const NO_RANGE: ValueRange = { lowest: 0, highest: 0 };

export function widenRange({ lowest, highest }: ValueRange, { data }: Pick<ExpressionMatrix, 'data'>): ValueRange {
  for (let p = 0; p < data.length; p++) {
    if (data[p] < lowest) lowest = data[p];
    else if (data[p] > highest) highest = data[p];
  }
  return { lowest, highest };
}

/** What values in that range must be, or null when they could be log-transformed or not. */
export function scaleOfRange({ lowest, highest }: ValueRange): Exclude<ValueScale, 'log'> | null {
  return lowest < 0 ? 'difference' : highest > MAX_LOG ? 'linear' : null;
}

// Keeps a gene that one side has none of from an infinite fold change, as scanpy does.
const FOLD_EPSILON = 1e-9;

/** The log2 fold change between two means of values on `scale`: NaN when they have none. */
export function log2Fold(meanA: number, meanB: number, scale: ValueScale): number {
  if (scale === 'difference') return NaN;
  const amount = scale === 'log' ? Math.expm1 : (v: number) => v;
  return Math.log2((amount(meanA) + FOLD_EPSILON) / (amount(meanB) + FOLD_EPSILON));
}

/** Tests made as if the values were log-transformed, with the fold changes of their own scale. */
export const onScale = (tests: GeneTest[], scale: ValueScale): GeneTest[] =>
  (scale === 'log' ? tests : tests.map((t) => ({ ...t, logfc: log2Fold(t.meanA, t.meanB, scale) })));
