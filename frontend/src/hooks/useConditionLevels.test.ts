// @vitest-environment happy-dom
// The notice of an earlier version's pseudobulk run, over a condition kept as text in a saved
// checkpoint, whose viewer lists the levels in row order. That version compared with the
// first by name.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Schema, Table, tableFromArrays } from 'apache-arrow';
import { DataSourceProvider, type DataSource } from '@cirrobio/spatial-viewer';
import { expect, it } from 'vitest';
import { computeFault } from '../lib/savedResults';
import { useAppStore } from '../store/sessionStore';
import type { HistEntry, SessionState } from '../types';
import { useConditionLevels } from './useConditionLevels';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What is said of a run of `params` over cells whose conditions appear in the order `seen`. */
async function said(seen: string[], params: Record<string, string>): Promise<string | null> {
  const run: HistEntry = {
    id: 'c1', namespace: 'custom', function: 'pseudobulk_deseq2', status: 'completed', library_versions: {},
    params: { condition_key: 'condition', ...params }, started_at: null, finished_at: null,
  };
  useAppStore.setState({ sessionState: { app_state: { compute_history: [run] } } as unknown as SessionState });
  const codes = tableFromArrays({ code: Int32Array.from(seen, (_, i) => i) });
  const metadata = new Map([['kind', 'categorical'], ['categories', JSON.stringify(seen)], ['row_order', 'true']]);
  const source = { getFieldData: async () => new Table(new Schema(codes.schema.fields, metadata), codes.batches) } as unknown as DataSource;
  let fault: string | null = null;
  const Notice = () => {
    fault = computeFault(run, useConditionLevels());
    return null;
  };
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(DataSourceProvider, { source, children: createElement(Notice) })));
  act(() => root.unmount());
  return fault;
}

it('goes by the names of a text condition, whichever comes first among the cells', async () => {
  for (const flip of [false, true]) {
    const seen = (...levels: string[]) => (flip ? levels.reverse() : levels);
    expect(await said(seen('control', 'case'), { tested_level: 'case', ref_level: 'control' })).toMatch(/are reversed/);
    expect(await said(seen('treated', 'control'), { tested_level: 'treated', ref_level: 'control' })).toBeNull();
    expect(await said(seen('case', 'Control'), { tested_level: 'case', ref_level: 'Control' })).toBeNull();
    expect(await said(seen('WT', 'KO'), {})).toBeNull();
  }
});
