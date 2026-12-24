import { useMemo } from 'react';
import { arrowToColorSource, buildColorLegend, rgbToHex, useArrowField } from '@cirrobio/spatial-viewer';
import { countGroups } from '../tasks/data';

export type ColorKey =
  | { kind: 'categorical'; field: string; items: { label: string; color: string; count: number }[] }
  | { kind: 'too-many-categories'; field: string; count: number; limit: number }
  // `min`..`max` is the range the colors span, `dataMin`..`dataMax` the values'.
  | { kind: 'numeric'; field: string; min: number; max: number; dataMin: number; dataMax: number };

/** The legend a canvas draws for `field` (the same palette, overrides, category cap and
 * numeric range), with how many cells each category holds. A numeric field with no
 * values has none. `among` counts only the cells it marks. */
export function useColorKey(
  field: string | null, version: number, overrides?: Record<string, string>, limits?: [number, number], among?: Uint8Array | null,
): { key: ColorKey | null; loading: boolean; error: string | null } {
  const { table, loading, error } = useArrowField(field, version);
  const key = useMemo((): ColorKey | null => {
    const source = arrowToColorSource(table);
    if (!source || !field) return null;
    const legend = buildColorLegend(source, overrides, limits);
    if (legend?.kind !== 'categorical') return legend && { ...legend, field };
    // Only narrows the type: a categorical legend comes only from categorical codes.
    const counts = source.kind === 'categorical' ? countGroups(source, among) : [];
    return {
      kind: 'categorical', field,
      items: legend.items.map((item, i) => ({ label: item.label, color: rgbToHex(item.color), count: counts[i].count })),
    };
  }, [table, field, overrides, limits, among]);
  // The read starts in an effect, so a first render has neither a table nor a request yet.
  return { key, loading: loading || (field !== null && !table && !error), error };
}
