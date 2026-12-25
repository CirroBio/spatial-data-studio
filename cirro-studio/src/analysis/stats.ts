import { erfc } from '../vendor/stats/special';

/** Upper tail of the standard normal, P(Z > z). */
export function normalSf(z: number): number {
  return 0.5 * erfc(z / Math.SQRT2);
}

/** Two-sided p-value of a z-score. */
export function twoSidedP(z: number): number {
  return erfc(Math.abs(z) / Math.SQRT2);
}

/** Benjamini–Hochberg adjusted p-values, as statsmodels' `multipletests(method='fdr_bh')`. */
export function benjaminiHochberg(pvals: ArrayLike<number>): Float64Array {
  const m = pvals.length;
  const order = Array.from({ length: m }, (_, i) => i).sort((a, b) => pvals[a] - pvals[b]);
  const adjusted = new Float64Array(m);
  let running = 1;
  for (let rank = m; rank >= 1; rank--) {
    const i = order[rank - 1];
    running = Math.min(running, (pvals[i] * m) / rank);
    adjusted[i] = running;
  }
  return adjusted;
}

/** numpy's `round`: halves go to the even neighbour. */
export function roundHalfEven(x: number): number {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}
