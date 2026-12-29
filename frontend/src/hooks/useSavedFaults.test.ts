// @vitest-environment happy-dom
// What a few genes of a session say of a normalization its history lists.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { tableFromArrays } from 'apache-arrow';
import { DataSourceProvider, type DataSource } from '@cirrobio/spatial-viewer';
import { expect, it } from 'vitest';
import { useAppStore } from '../store/sessionStore';
import type { HistEntry, SessionState } from '../types';
import { useSavedFaults } from './useSavedFaults';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What is said of a completed log1p over a matrix with the genes `matrix`, and how many of
 * them were read. */
async function said(matrix: number[][], kind: DataSource['kind'] = 'checkpoint'): Promise<[string | null, number]> {
  const log: HistEntry = {
    id: 'c1', namespace: 'sc.pp', function: 'log1p', status: 'completed', library_versions: {}, params: {}, started_at: null, finished_at: null,
  };
  useAppStore.setState({
    sessionState: { fields: { has_x: true }, data_versions: {}, app_state: { compute_history: [log], plots: [] } } as unknown as SessionState,
  });
  let read = 0;
  const source = {
    kind,
    searchVarNames: async () => matrix.map((_, gene) => String(gene)),
    getFieldData: async (path: string) => {
      read++;
      return tableFromArrays({ value: Float32Array.from(matrix[Number(path.slice('X:'.length))]) });
    },
  } as unknown as DataSource;
  let fault: string | null = null;
  const Notice = () => {
    fault = useSavedFaults().ofStep(log);
    return null;
  };
  const root = createRoot(document.createElement('div'));
  const twice = [createElement(Notice, { key: 1 }), createElement(Notice, { key: 2 })];
  await act(async () => root.render(createElement(DataSourceProvider, { source, children: twice })));
  act(() => root.unmount());
  return [fault, read];
}

it('tells counts from values that were transformed, by the first genes that any cell has', async () => {
  const counts = [[0, 0, 0], [1, 0, 3], [0, 2, 0], [5, 1, 0], [4, 4, 4]];
  expect(await said(counts)).toEqual([expect.stringMatching(/may have done nothing/), 4]);
  expect(await said(counts.map((gene) => gene.map(Math.log1p)))).toEqual([null, 4]);
  expect(await said([[0, 0, 0]])).toEqual([null, 1]);
  // A session's own backend has asked its values already.
  expect(await said(counts, 'live')).toEqual([null, 0]);
});
