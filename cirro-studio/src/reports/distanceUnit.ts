// What a kept report of distances measures. Reports kept before `microns_per_unit` was took
// the drawn coordinates for microns wherever the store's reader works in them. MERSCOPE's
// cells are drawn among the image's pixels, so those reports called pixels microns.
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import { useEffect, useState } from 'react';
import { micronsPerUnit, storeReader } from '../figures/scaleBar';
import { storeOf } from '../workbench/workbench';

export type DistanceUnit = {
  // What the store's coordinates measure, when it says.
  unit: string | null;
  // The microns in a unit of the drawn coordinates, by which the distances kept were
  // multiplied; absent from a report kept before it was.
  microns_per_unit?: number | null;
};

export interface KeptDistances {
  unit: string | null;
  /** What to multiply the kept distances by. */
  scale: number;
  /** What was wrong with the report as it was kept, null when nothing was. */
  fault: string | null;
}

// Coordinates this close to microns are microns.
const SAME = 0.01;

/** `microns` is what a unit of the drawn coordinates is now known to measure. */
export function keptDistances({ unit, microns_per_unit: kept }: DistanceUnit, microns: number | null): KeptDistances {
  if (!unit || kept !== undefined || (microns && Math.abs(microns - 1) < SAME)) return { unit, scale: 1, fault: null };
  if (!microns) {
    return { unit: null, scale: 1, fault: `An earlier version of the app kept this, and gave its distances in ${unit}. The dataset doesn't say that they are, so they are shown here without a unit.` };
  }
  return {
    unit, scale: microns,
    fault: `An earlier version of the app kept this, and gave distances in the image's pixels as ${unit}. Those here are converted, at ${microns.toPrecision(3)} ${unit} a pixel. To correct what is kept with the data, run it again and remove this one.`,
  };
}

/** The distances of a kept report as its store places the cells; without a unit until that
 * is known. */
export function useKeptDistances(wbKey: string, handle: CheckpointHandle, summary: DistanceUnit): KeptDistances {
  const { unit, microns_per_unit: kept } = summary;
  const unknown = unit !== null && kept === undefined;
  const [microns, setMicrons] = useState<number | null | undefined>(undefined);
  useEffect(() => {
    if (!unknown) return;
    let live = true;
    storeReader(storeOf(wbKey)).then((reader) => live && setMicrons(micronsPerUnit(reader, handle)), () => live && setMicrons(null));
    return () => {
      live = false;
    };
  }, [wbKey, handle, unknown]);
  return unknown && microns === undefined ? { unit: null, scale: 1, fault: null } : keptDistances(summary, microns ?? null);
}
