// What a task that reads cell positions starts from: the opened store, who is signed in
// (kept with its result), the positions the tissue is drawn from, and which cells count as
// neighbors: how many, and within which samples. That choice is one per store, so the
// analyses of the tissue around each cell look at the same tissue.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useStudio } from '../app/studio';
import { describeError } from '../cirro/session';
import { useDisplays } from '../item/displayState';
import { baseOf, storeOf, type Workbench } from '../workbench/workbench';
import { separateRegions } from './data';

export function useSpatialTask(wb: Workbench) {
  const handle = wb.handle!;
  const { session } = useStudio();
  const displays = useDisplays(wb.key, wb.handle);
  return { handle, session, coords: displays.spatial?.encoding.coords ?? 'obsm:spatial' };
}

interface Chosen {
  // The samples' column, '' for one sample; null until one is chosen.
  samples: string | null;
  // Neighbors per cell; null for each analysis's own number.
  neighbors: number | null;
}

const NOTHING_CHOSEN: Chosen = { samples: null, neighbors: null };
// By the store at the bottom of the stack, so a choice outlives saving a version.
const chosenFor = new Map<string, Chosen>();
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

function useChosen(wb: Workbench): [Chosen, (patch: Partial<Chosen>) => void] {
  const store = baseOf(wb.key);
  const chosen = useSyncExternalStore(subscribe, () => chosenFor.get(store) ?? NOTHING_CHOSEN);
  const choose = useCallback((patch: Partial<Chosen>) => {
    chosenFor.set(store, { ...(chosenFor.get(store) ?? NOTHING_CHOSEN), ...patch });
    listeners.forEach((l) => l());
  }, [store]);
  return [chosen, choose];
}

/** The number of neighbors chosen for every analysis of them, null for each one's own. */
export const useChosenNeighbors = (wb: Workbench) => useChosen(wb)[0].neighbors;

export interface SampleChoice {
  // '' for one sample; null until the store has said whether its regions are separate.
  column: string | null;
  choose: (column: string) => void;
  // The column the store's regions made the choice, while it stands.
  separate: string | null;
  problem: string | null;
}

/** The column of samples a neighbor analysis keeps to: the store's regions when they share
 * no space, else none, until another is chosen. */
export function useSamples(wb: Workbench, coords: string): SampleChoice {
  const handle = wb.handle!;
  const [{ samples }, setChosen] = useChosen(wb);
  // A column can be removed, or replaced by values, after it was chosen.
  const chosen = samples && !handle.fields.obs.some((f) => f.name === samples && f.kind === 'categorical') ? null : samples;
  const [found, setFound] = useState<{ column: string; problem: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    separateRegions(storeOf(wb.key), handle, coords).then(
      (column) => live && setFound({ column: column ?? '', problem: null }),
      (e) => live && setFound({ column: '', problem: `Couldn't tell whether this dataset holds separate samples: ${describeError(e)}` }),
    );
    return () => {
      live = false;
    };
  }, [wb.key, handle, coords]);
  const column = chosen ?? found?.column ?? null;
  const choose = useCallback((c: string) => setChosen({ samples: c }), [setChosen]);
  return { column, choose, separate: column && column === found?.column ? column : null, problem: chosen === null ? found?.problem ?? null : null };
}

export interface NeighborChoice {
  count: number;
  // Whether it was chosen, rather than the analysis's own number.
  chosen: boolean;
  choose: (count: number | null) => void;
}

/** How many neighbors of each cell an analysis looks at: `usual` until another number is
 * chosen, which every analysis of neighbors then uses. */
export function useNeighbors(wb: Workbench, usual: number): NeighborChoice {
  const [{ neighbors }, setChosen] = useChosen(wb);
  return { count: neighbors ?? usual, chosen: neighbors !== null, choose: useCallback((count) => setChosen({ neighbors: count }), [setChosen]) };
}
