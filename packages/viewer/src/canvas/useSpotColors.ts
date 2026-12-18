import { useCallback, useMemo } from 'react';
import * as arrow from 'apache-arrow';
import type { ScatterPositions } from './useArrowPositions';
import { buildCategoricalPalette, buildNumericColormap, defaultColorLimits, hexToRgb } from './colorUtils';

// Above this many distinct levels a categorical coloring is meaningless (the
// palette only has 15 colors) and rendering one legend row per level can hang or
// crash the browser — e.g. an object-dtype obs column of per-cell IDs/barcodes,
// which the backend serves as a categorical. Past the cap we skip the coloring.
const MAX_CATEGORICAL_LEVELS = 100;

// Normalized coloring input, decoupled from the transport (Arrow over HTTP). Build
// it from an Arrow table with arrowToColorSource.
export type ColorSource =
  | { kind: 'categorical'; codes: Int32Array; categories: string[] }
  | { kind: 'numeric'; values: Float32Array };

export type ColorLegend =
  | { kind: 'categorical'; items: { label: string; color: [number, number, number] }[] }
  | { kind: 'too-many-categories'; count: number; limit: number }
  // `min`..`max` is the range the colors span (values beyond it take the end color);
  // `dataMin`..`dataMax` is the range of the values themselves.
  | { kind: 'numeric'; min: number; max: number; dataMin: number; dataMax: number };

// Adapt a color-by Arrow field (schema metadata 'kind'/'categories' + a 'code' or
// 'value' column) into a ColorSource.
export function arrowToColorSource(table: arrow.Table | null): ColorSource | null {
  if (!table) return null;
  const meta = table.schema.metadata;
  const n = table.numRows;
  if (meta?.get('kind') === 'categorical') {
    const codeCol = table.getChild('code');
    const catJson = meta.get('categories');
    if (!codeCol || !catJson) return null;
    const categories = JSON.parse(catJson) as string[];
    const codes = new Int32Array(n);
    for (let i = 0; i < n; i++) codes[i] = codeCol.get(i) as number;
    return { kind: 'categorical', codes, categories };
  }
  const valueCol = table.getChild('value');
  if (!valueCol) return null;
  const values = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = valueCol.get(i);
    values[i] = v == null ? NaN : Number(v);
  }
  return { kind: 'numeric', values };
}

interface Params {
  colorSource: ColorSource | null;
  positions: ScatterPositions | null;
  opacity: number;
  // Categories shown on their own; empty shows every one.
  isolatedCategories: readonly string[];
  // Rows to draw fully transparent (the serverless viewer's hide-cells mask). Unlike
  // the cells of a category not shown on its own, which dim to a visible 30, these vanish.
  hiddenCells?: ReadonlySet<number> | null;
  // Per-category `#rrggbb` overrides for the current categorical field; a level
  // absent here falls back to the default palette. Undefined for numeric fields.
  categoryColors?: Record<string, string>;
  // The range a numeric field's colors span; absent, `defaultColorLimits`.
  colorLimits?: [number, number];
}

// Resolve each category's effective RGB: a user override if present, else the
// default palette color. Shared by the color buffer and the legend so both agree.
function resolveCategoryColors(
  categories: string[],
  overrides: Record<string, string> | undefined,
): [number, number, number][] {
  const palette = buildCategoricalPalette(categories);
  return categories.map((cat) => {
    const override = overrides?.[cat];
    return override ? hexToRgb(override) : palette.get(cat) ?? [128, 128, 128];
  });
}

export function useSpotColors(
  { colorSource, positions, opacity, isolatedCategories, categoryColors, colorLimits, hiddenCells }: Params,
): { colors: Uint8Array | null; colorLegend: ColorLegend | null } {
  // Computed first: a numeric coloring draws over the range its legend states.
  const colorLegend = useMemo(
    () => colorSource && buildColorLegend(colorSource, categoryColors, colorLimits),
    [colorSource, categoryColors, colorLimits],
  );
  const rangeMin = colorLegend?.kind === 'numeric' ? colorLegend.min : 0;
  const rangeMax = colorLegend?.kind === 'numeric' ? colorLegend.max : 0;

  // Build color array — dims the points of every category not shown on its own
  const colors = useMemo((): Uint8Array | null => {
    if (!positions) return null;
    const n = positions.numRows;
    const result = new Uint8Array(n * 4);
    const alpha = Math.round(opacity * 255);
    const alphaAt = (i: number) => (hiddenCells?.has(i) ? 0 : alpha);

    // Rows the coloring actually covers. Positions and color arrive as two independent
    // fetches (see SpatialCanvas/EmbeddingCanvas), so between the commit that lands one
    // and the commit that lands the other the color table can be shorter or longer than
    // the position table — a recompute or a subset changes the row count under both.
    const sourceRows = colorSource
      ? (colorSource.kind === 'categorical' ? colorSource.codes.length : colorSource.values.length)
      : n;

    if (!colorSource || sourceRows !== n) {
      // `color_by: null` is a reachable display state — no categorical obs column to
      // pick at session start, or a save that dropped X — and the figure renderer draws
      // those cells grey. Both canvases gate the whole points layer on this buffer, so
      // returning null for a missing coloring would blank a checkpoint that exports fine.
      //
      // A row-count disagreement takes the same path rather than coloring past the end of
      // the shorter array: the numeric loop would read `undefined`, which Uint8Array stores
      // as 0 and which fails the `=== 0` hidden test, painting those rows opaque black over
      // the plot. Grey for the frame or two until the trailing fetch lands is the honest
      // rendering of "positions known, coloring not yet".
      for (let i = 0; i < n; i++) {
        result[i * 4] = 128;
        result[i * 4 + 1] = 128;
        result[i * 4 + 2] = 128;
        result[i * 4 + 3] = alphaAt(i);
      }
      return result;
    }

    if (colorSource.kind === 'categorical') {
      const { codes, categories } = colorSource;
      if (categories.length > MAX_CATEGORICAL_LEVELS) {
        // Failsafe: don't attempt the per-level coloring. Fill a neutral uniform
        // color so the points still render and the layout stays visible.
        for (let i = 0; i < n; i++) {
          result[i * 4] = 128;
          result[i * 4 + 1] = 128;
          result[i * 4 + 2] = 128;
          result[i * 4 + 3] = alphaAt(i);
        }
        return result;
      }
      const resolved = resolveCategoryColors(categories, categoryColors);
      const isolated = new Set(isolatedCategories);
      const dimmedCode = categories.map((cat) => isolated.size > 0 && !isolated.has(cat));

      for (let i = 0; i < n; i++) {
        const code = codes[i];
        const [r, g, b] = resolved[code] ?? [128, 128, 128];
        const dimmed = dimmedCode[code] ?? isolated.size > 0;
        result[i * 4] = r;
        result[i * 4 + 1] = g;
        result[i * 4 + 2] = b;
        result[i * 4 + 3] = hiddenCells?.has(i) ? 0 : dimmed ? 30 : alpha;
      }
    } else {
      const rgba = buildNumericColormap(colorSource.values, [rangeMin, rangeMax]);
      for (let i = 0; i < n; i++) {
        result[i * 4] = rgba[i * 4];
        result[i * 4 + 1] = rgba[i * 4 + 1];
        result[i * 4 + 2] = rgba[i * 4 + 2];
        result[i * 4 + 3] = rgba[i * 4 + 3] === 0 ? 0 : alphaAt(i);
      }
    }
    return result;
  }, [colorSource, positions, opacity, isolatedCategories, categoryColors, hiddenCells, rangeMin, rangeMax]);

  return { colors, colorLegend };
}

/** A numeric coloring's range, for the control that adjusts it: `custom` when the
 * display sets it rather than taking the default. */
export type ColorRange = Extract<ColorLegend, { kind: 'numeric' }> & { custom: boolean };

/** The numeric color range a canvas's control panel shows, and its setter: a range
 * becomes the field's `color_limits` entry, null drops the entry (the default range).
 * Null range unless the field is numeric. */
export function useColorRangeControl(
  colorLimits: Record<string, [number, number]> | undefined,
  colorByPath: string,
  colorLegend: ColorLegend | null,
  updateEncoding: (patch: { color_limits: Record<string, [number, number]> }) => void,
): { colorRange: ColorRange | null; setColorLimits: (limits: [number, number] | null) => void } {
  const colorRange = useMemo(
    () => (colorLegend?.kind === 'numeric' ? { ...colorLegend, custom: !!colorLimits?.[colorByPath] } : null),
    [colorLegend, colorLimits, colorByPath],
  );
  const setColorLimits = useCallback((limits: [number, number] | null) => {
    const { [colorByPath]: _drop, ...rest } = colorLimits ?? {};
    updateEncoding({ color_limits: limits ? { ...rest, [colorByPath]: limits } : rest });
  }, [colorLimits, colorByPath, updateEncoding]);
  return { colorRange, setColorLimits };
}

// Legend for a cell coloring: category swatches (categorical) or a colorbar with the
// range its colors span (numeric). Mirrors the palette/ramp useSpotColors draws with,
// cap and range included, so a legend drawn outside the canvas keys exactly what the
// canvas shows. Null for a numeric field with no values.
export function buildColorLegend(
  colorSource: ColorSource,
  categoryColors: Record<string, string> | undefined,
  colorLimits?: [number, number],
): ColorLegend | null {
  if (colorSource.kind === 'categorical') {
    const { categories } = colorSource;
    if (categories.length > MAX_CATEGORICAL_LEVELS) {
      return { kind: 'too-many-categories' as const, count: categories.length, limit: MAX_CATEGORICAL_LEVELS };
    }
    const resolved = resolveCategoryColors(categories, categoryColors);
    return {
      kind: 'categorical' as const,
      items: categories.map((c, i) => ({ label: c, color: resolved[i] })),
    };
  }
  let dataMin = Infinity;
  let dataMax = -Infinity;
  for (const v of colorSource.values) {
    if (!Number.isNaN(v)) {
      if (v < dataMin) dataMin = v;
      if (v > dataMax) dataMax = v;
    }
  }
  if (!Number.isFinite(dataMin)) return null;
  // Non-null: the field has a finite value, so it has a default range.
  const [min, max] = colorLimits ?? defaultColorLimits(colorSource.values)!;
  return { kind: 'numeric' as const, min, max, dataMin, dataMax };
}
