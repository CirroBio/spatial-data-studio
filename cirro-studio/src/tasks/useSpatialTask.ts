// What a task that reads cell positions starts from: the opened store, who is signed in
// (kept with its result), the positions the tissue is drawn from, and the samples its
// neighbors keep to.
import { useEffect, useState } from 'react';
import { useStudio } from '../app/studio';
import { describeError } from '../cirro/session';
import { useDisplays } from '../item/displayState';
import { storeOf, type Workbench } from '../workbench/workbench';
import { separateRegions } from './data';

export function useSpatialTask(wb: Workbench) {
  const handle = wb.handle!;
  const { session } = useStudio();
  const displays = useDisplays(wb.key, wb.handle);
  return { handle, session, coords: displays.spatial?.encoding.coords ?? 'obsm:spatial' };
}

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
  const [chosen, choose] = useState<string | null>(null);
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
  return { column, choose, separate: column && column === found?.column ? column : null, problem: chosen === null ? found?.problem ?? null : null };
}
