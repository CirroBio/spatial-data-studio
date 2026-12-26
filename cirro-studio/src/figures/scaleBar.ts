// A scale bar for spatial figures. Drawn only when the store says what its coordinates
// measure: a wrong scale bar is worse than none.
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import type { AsyncReadable } from '@zarrita/storage';

// spatialdata-io readers that keep the cells' own positions (`obsm/spatial`) in microns:
// Xenium's x_centroid and y_centroid, MERSCOPE's center_x and center_y. Where they are
// drawn may be in the image's pixels, which `worldPerSpatialUnit` tells.
const MICRON_READERS = new Set(['xenium', 'merscope']);

/** The spatialdata-io reader that wrote the store (`xenium`, `visium`, ...): recorded by
 * spatialdata-io in the root's attributes, or by Spatial Data Studio's workflow as the
 * first step of the store's history. Null when neither says. */
export async function storeReader(store: Required<AsyncReadable>): Promise<string | null> {
  const bytes = await store.get('/zarr.json');
  if (!bytes) return null;
  const attrs = (JSON.parse(new TextDecoder().decode(bytes)).attributes ?? {}) as {
    spatialdata_io_reader?: string;
    app_state?: { compute_history?: { namespace?: string; function?: string }[] };
  };
  const first = attrs.app_state?.compute_history?.[0];
  return attrs.spatialdata_io_reader ?? (first?.namespace === 'io' ? first.function ?? null : null);
}

/** How many microns one unit of the store's drawn coordinates is, from the reader that wrote
 * it and where it placed the cells. Null when the two don't say. */
export function micronsPerUnit(reader: string | null, handle: CheckpointHandle): number | null {
  return reader && MICRON_READERS.has(reader) && handle.worldPerSpatialUnit ? 1 / handle.worldPerSpatialUnit : null;
}

export interface ScaleBar {
  /** Length of the bar as a fraction of the image's width. */
  fraction: number;
  label: string;
}

/** A round length (1, 2 or 5 × 10^n µm) near a fifth of the visible width. */
export function scaleBar(microns: number): ScaleBar {
  const target = microns / 5;
  const magnitude = 10 ** Math.floor(Math.log10(target));
  const step = [5, 2, 1].find((s) => s * magnitude <= target) ?? 1;
  const length = step * magnitude;
  const label = length >= 1000 ? `${length / 1000} mm` : `${length} µm`;
  return { fraction: length / microns, label };
}
