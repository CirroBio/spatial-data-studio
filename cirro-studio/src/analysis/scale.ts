// What a gene's mean in two groups of cells says about the fold between them, which
// depends on what the stored values are.
import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import type { GeneTest } from './rankGenes';

/** `log`: the natural log of 1 plus a normalized value (as counts are made before a test), so
 * a fold change is worked out through expm1. `log2`: the same to base 2. `linear`: as measured, so it is the ratio of the means.
 * `difference`: scaled, or not known to be either, so only the means' difference has a
 * meaning. */
export type ValueScale = Logged | 'linear' | 'difference';
export type Logged = 'log' | 'log2';
/** The log a dataset records: `other` is to a base the fold changes here don't allow for. */
export type RecordedLog = Logged | 'other';

// The log of a million: no log-transformed count or intensity is above it.
const MAX_LOG: Record<Logged, number> = { log: Math.log1p(1e6), log2: Math.log2(1 + 1e6) };

export interface ValueRange { lowest: number; highest: number }

export const NO_RANGE: ValueRange = { lowest: 0, highest: 0 };

export function widenRange({ lowest, highest }: ValueRange, { data }: Pick<ExpressionMatrix, 'data'>): ValueRange {
  for (let p = 0; p < data.length; p++) {
    if (data[p] < lowest) lowest = data[p];
    else if (data[p] > highest) highest = data[p];
  }
  return { lowest, highest };
}

/** What values in that range must be, given the log their dataset records, if it does; null
 * when they could be more than one. */
export function scaleOf({ lowest, highest }: ValueRange, recorded: RecordedLog | null): ValueScale | null {
  if (lowest < 0) return 'difference';
  if (highest > MAX_LOG.log2) return 'linear';
  return recorded && recorded !== 'other' && highest <= MAX_LOG[recorded] ? recorded : null;
}

// Keeps a gene that one side has none of from an infinite fold change, as scanpy does.
const FOLD_EPSILON = 1e-9;

const AMOUNT: Record<Exclude<ValueScale, 'difference'>, (v: number) => number> = {
  log: Math.expm1, log2: (v) => Math.expm1(v * Math.LN2), linear: (v) => v,
};

/** The log2 fold change between two means of values on `scale`: NaN when they have none. */
export function log2Fold(meanA: number, meanB: number, scale: ValueScale): number {
  if (scale === 'difference') return NaN;
  const amount = AMOUNT[scale];
  return Math.log2((amount(meanA) + FOLD_EPSILON) / (amount(meanB) + FOLD_EPSILON));
}

/** Tests made as if the values were natural logs, with the fold changes of their own scale. */
export const onScale = (tests: GeneTest[], scale: ValueScale): GeneTest[] =>
  (scale === 'log' ? tests : tests.map((t) => ({ ...t, logfc: log2Fold(t.meanA, t.meanB, scale) })));
