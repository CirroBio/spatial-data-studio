import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import { expect, it, vi } from 'vitest';
import type { Workbench } from '../workbench/workbench';
import { cellFilterOf } from './cellFilter';
import { FilterControl } from './FilterControl';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../tasks/data', async (original) => ({
  ...(await original<typeof import('../tasks/data')>()),
  readGroups: async () => ({ kind: 'categorical', categories: ['A1', 'A2'], codes: Int32Array.of(0, 0, 1) }),
}));

const handle = { fields: { n_obs: 3, obs: [{ name: 'core', kind: 'categorical' }] } } as unknown as CheckpointHandle;

it('stays open as a column is picked from its menu, to choose the groups', async () => {
  const at = document.body.appendChild(document.createElement('div'));
  const root = createRoot(at);
  const wb = { key: 'k', dataVersions: {} } as unknown as Workbench;
  act(() => root.render(createElement(FilterControl, { wb, handle, unit: 'cell' })));
  act(() => at.querySelector<HTMLButtonElement>('.popover > button')!.click());
  act(() => at.querySelector<HTMLInputElement>('.cell-filter-panel input')!.focus());
  // In a browser React takes the pressed item off the page before the press reaches the
  // document, and the press keeps the path it set out on. Here neither happens by itself.
  const item = at.querySelector('.cell-filter-panel li button')!;
  document.body.addEventListener('mousedown', () => item.remove(), { once: true });
  const path: Node[] = [];
  for (let node: Node | null = item; node; node = node.parentNode) path.push(node);
  const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
  press.composedPath = () => path;
  await act(async () => { item.dispatchEvent(press); });
  const groups = [...at.querySelectorAll<HTMLLabelElement>('.cell-filter-column label.check')];
  expect(groups.map((g) => g.textContent)).toEqual(['A12', 'A21']);
  await act(async () => groups[0].querySelector('input')!.click());
  expect(cellFilterOf('k')).toEqual([{ column: 'core', categories: ['A1'] }]);
  act(() => root.unmount());
});
