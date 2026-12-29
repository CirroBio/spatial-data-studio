import type * as arrow from 'apache-arrow';
import { useArrowField } from '../data/useArrowField';

/** The version of the values at `path`. A gene can't be versioned by itself: the backend
 * bumps the whole matrix (`X:` for `X:<gene>`) or layer (`layers:<name>` for
 * `layers:<name>/<gene>`), so that is folded in, else a compute that rewrote it leaves the
 * canvas on stale colors. */
export function colorFieldVersion(path: string, dataVersions: Record<string, number>): number {
  const whole = path.startsWith('X:') ? 'X:' : /^layers:[^/]*/.exec(path)?.[0];
  return (dataVersions[path] ?? 0) + (whole && whole !== path ? dataVersions[whole] ?? 0 : 0);
}

// Resolves a display's color_by encoding to its fetched Arrow column, shared by the
// spatial and embedding canvases.
export function useColorField(
  colorBy: string | null | undefined,
  dataVersions: Record<string, number>,
): { colorByPath: string; colorTable: arrow.Table | null; colorLoading: boolean; colorError: string | null } {
  // '' when the display has no colouring, which reads as falsy everywhere downstream
  // (no field fetch, no colour source, no legend) instead of crashing on null.
  const colorByPath = colorBy ?? '';
  const colorVersion = colorFieldVersion(colorByPath, dataVersions);
  const { table: colorTable, loading: colorLoading, error: colorError } = useArrowField(colorByPath, colorVersion);
  return { colorByPath, colorTable, colorLoading, colorError };
}
