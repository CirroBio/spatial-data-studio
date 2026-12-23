// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { makeTable } from 'apache-arrow';
import { expect, it, vi } from 'vitest';
import { DataSourceProvider } from './context';
import type { DataSource } from './types';
import { useArrowField } from './useArrowField';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('does not keep the last field under the name of one that failed to load', async () => {
  const table = makeTable({ value: Float32Array.of(1, 2) });
  const source = {
    id: 'store',
    getFieldData: vi.fn(async (path: string) => {
      if (path === 'X/BAD') throw new Error('chunk missing');
      return table;
    }),
  } as unknown as DataSource;
  let field!: ReturnType<typeof useArrowField>;
  function Probe({ path }: { path: string }) {
    field = useArrowField(path, 1);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  const show = (path: string) => act(async () => root.render(
    createElement(DataSourceProvider, { source, children: createElement(Probe, { path }) })));
  await show('X/GOOD');
  expect(field.table).toBe(table);
  await show('X/BAD');
  expect(field).toEqual({ table: null, loading: false, error: 'chunk missing' });
  act(() => root.unmount());
});
