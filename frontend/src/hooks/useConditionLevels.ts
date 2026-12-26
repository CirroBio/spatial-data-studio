import { useEffect, useMemo, useState } from 'react';
import { arrowToColorSource, useDataSource } from '@cirrobio/spatial-viewer';
import { conditionColumns, type ConditionLevels } from '../lib/savedResults';
import { useAppStore } from '../store/sessionStore';

/** The groups of every condition an earlier version's pseudobulk run compared, in order,
 * read as the canvas reads a color so a saved checkpoint has them too. */
export function useConditionLevels(): ConditionLevels {
  const source = useDataSource();
  const appState = useAppStore((s) => s.sessionState?.app_state);
  const columns = JSON.stringify(appState ? conditionColumns(appState) : []);
  const [read, setRead] = useState<{ source: unknown; levels: ConditionLevels } | null>(null);
  useEffect(() => {
    const names = JSON.parse(columns) as string[];
    if (!source || !names.length) return;
    let stale = false;
    Promise.all(names.map(async (name): Promise<[string, string[] | null]> => {
      // A column that has since been removed fails to read, and has no order to go by.
      const color = await source.getFieldData(`obs:${name}`).then(arrowToColorSource, () => null);
      return [name, color?.kind === 'categorical' ? color.categories : null];
    })).then((entries) => { if (!stale) setRead({ source, levels: new Map(entries) }); });
    return () => { stale = true; };
  }, [source, columns]);
  return useMemo(() => (read?.source === source && read ? read.levels : new Map()), [read, source]);
}
