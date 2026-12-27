// The tasks that write a column of a chosen name say when the dataset already has it.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Workbench } from '../workbench/workbench';
import ClusterTask from './ClusterTask';
import DomainsTask from './DomainsTask';
import NichesTask from './NichesTask';
import QualityTask from './QualityTask';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../app/studio', () => ({ useStudio: () => ({ session: null }) }));
vi.mock('../workbench/workbench', () => ({ applyEdit: async () => undefined, baseOf: () => 'base', storeOf: () => null }));
vi.mock('../item/displayState', async (original) => ({
  ...(await original<typeof import('../item/displayState')>()), useDisplays: () => ({ spatial: null, embedding: null }),
}));
vi.mock('../item/useColorField', () => ({ useColorKey: () => ({ key: null }) }));
vi.mock('./useSpatialTask', async (original) => ({
  ...(await original<typeof import('./useSpatialTask')>()),
  useSamples: () => ({ column: '', choose: () => undefined, separate: null, problem: null }),
}));

const handle = {
  fields: { n_obs: 10, has_x: true, obs: ['cell_type'].map((name) => ({ name, kind: 'categorical' })), obsm: [] }, tableKey: 'table', source: {},
} as unknown as CheckpointHandle;

let at: HTMLElement;
let root: Root;
beforeEach(() => {
  at = document.body.appendChild(document.createElement('div'));
  root = createRoot(at);
});
afterEach(() => {
  act(() => root.unmount());
  at.remove();
});

it.each([
  ['Find clusters', ClusterTask], ['Check quality', QualityTask], ['Find domains', DomainsTask], ['Find niches', NichesTask],
])('%s names the column it would replace', async (action, Task) => {
  const wb = { key: 'k', handle, dataVersions: {}, changes: [] } as unknown as Workbench;
  await act(async () => root.render(createElement(Task, { wb, name: 'Lung', inset: { left: 0, right: 0 }, unit: 'cell', canvas: 'spatial', startOn: 'cell_type', figures: [] })));
  const button = () => at.querySelector('button.button-primary')!.textContent;
  expect(button()).toBe(action);
  const column = [...at.querySelectorAll('label.field')].find((l) => l.textContent === 'Column')!.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(column, ' cell_type ');
    column.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(button()).toBe(`${action}, replacing “cell_type”`);
});
