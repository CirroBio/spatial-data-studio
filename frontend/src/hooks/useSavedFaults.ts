import { useEffect, useState } from 'react';
import { arrowToColorSource, fetchWhenIdle, useDataSource, type DataSource } from '@cirrobio/spatial-viewer';
import { asksMatrix, computeFault, matrixFault, matrixPlotFault, plotFault, type MatrixValues } from '../lib/savedResults';
import { useAppStore } from '../store/sessionStore';
import type { HistEntry, PlotEntry } from '../types';
import { useConditionLevels } from './useConditionLevels';

const GENES_READ = 3;
const GENES_TRIED = 50;

/** What is wrong with a step or a figure that an earlier version made: null when nothing
 * is, or while what tells is being read. */
export function useSavedFaults(): { ofStep: (h: HistEntry) => string | null; ofPlot: (p: PlotEntry) => string | null } {
  const state = useAppStore((s) => s.sessionState?.app_state);
  const levels = useConditionLevels();
  const values = useMatrixValues();
  return {
    ofStep: (h) => state ? computeFault(h, levels) ?? matrixFault(h, state, values) : null,
    ofPlot: (p) => state ? plotFault(p, state, levels) ?? matrixPlotFault(p, state, values) : null,
  };
}

// Shared by the history list, the figures and the step that is open.
const readings = new WeakMap<DataSource, Promise<MatrixValues | null>>();

function useMatrixValues(): MatrixValues | null {
  const source = useDataSource();
  // The backend asked the values of a session when it opened the file. It has none here.
  const wanted = useAppStore((s) => source?.kind === 'checkpoint' && !!s.sessionState?.fields.has_x && asksMatrix(s.sessionState.app_state));
  const [read, setRead] = useState<{ source: unknown; values: MatrixValues | null } | null>(null);
  useEffect(() => {
    if (!source || !wanted) return;
    let stale = false;
    let reading = readings.get(source);
    if (!reading) {
      // Without the values there is nothing to say of them.
      reading = readMatrixValues(source).catch(() => null);
      readings.set(source, reading);
    }
    reading.then((values) => { if (!stale) setRead({ source, values }); });
    return () => { stale = true; };
  }, [source, wanted]);
  return read && wanted && read.source === source ? read.values : null;
}

/** Read from the first few genes that any cell has; null when there are none. */
async function readMatrixValues(source: DataSource): Promise<MatrixValues | null> {
  const values = { whole: true, lowest: Infinity };
  let genes = 0;
  for (const gene of await source.searchVarNames('', GENES_TRIED)) {
    const column = arrowToColorSource(await fetchWhenIdle(() => source.getFieldData(`X:${gene}`)));
    if (column?.kind !== 'numeric') return null;
    if (!column.values.some((v) => v !== 0)) continue;
    for (const v of column.values) {
      if (v < values.lowest) values.lowest = v;
      if (!Number.isInteger(v)) values.whole = false;
    }
    if (++genes === GENES_READ) break;
  }
  return genes ? values : null;
}
