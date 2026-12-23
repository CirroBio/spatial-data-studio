import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import { describe, expect, it, vi } from 'vitest';
import { GroupPicker, membership } from './parts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Columns by name, each read held until the test lets it finish.
const { reads } = vi.hoisted(() => ({ reads: new Map<string, (groups: { categories: string[]; codes: Int32Array }) => void>() }));
vi.mock('./data', () => ({
  readGroups: (_: unknown, column: string) => new Promise((resolve) => {
    reads.set(column, (groups) => resolve({ kind: 'categorical', ...groups }));
  }),
}));
vi.mock('../workbench/workbench', () => ({ applyEdit: vi.fn() }));
vi.mock('../item/displayState', () => ({ updateEncoding: vi.fn(), useDisplays: () => ({ spatial: null }) }));
vi.mock('../item/useColorField', () => ({ useColorKey: () => ({ key: null }) }));
vi.mock('../item/selection', () => ({ useSelection: () => ({ cells: null }) }));
// The column chooser, as a plain select.
vi.mock('@cirrobio/studio-ui', () => ({
  ObsFieldSelect: ({ fields, onChange }: { fields: { name: string }[]; onChange: (c: string) => void }) => createElement(
    'div', null, fields.map((f) => createElement('button', { key: f.name, 'data-column': f.name, onClick: () => onChange(f.name) }, f.name)),
  ),
}));

const handle = {
  fields: { n_obs: 4, obs: [{ name: 'slow', kind: 'categorical' }, { name: 'fast', kind: 'categorical' }] },
} as unknown as CheckpointHandle;

describe('GroupPicker', () => {
  it('lists the groups of the column chosen last, though an earlier one is read later', async () => {
    const at = document.createElement('div');
    const root = createRoot(at);
    act(() => root.render(createElement(GroupPicker, { handle, wbKey: 'k', value: null, onChange: () => undefined, label: 'A', allowRest: false })));
    const choose = (column: string) => act(() => at.querySelector<HTMLButtonElement>(`[data-column=${column}]`)!.click());
    choose('slow');
    choose('fast');
    await act(async () => reads.get('fast')!({ categories: ['tumor', 'stroma'], codes: new Int32Array(4) }));
    await act(async () => reads.get('slow')!({ categories: ['Tcell', 'Bcell'], codes: new Int32Array(4) }));
    expect([...at.querySelectorAll('option')].map((o) => o.textContent).slice(2)).toEqual(['tumor', 'stroma']);
    act(() => root.unmount());
  });
});

describe('membership', () => {
  it('refuses a group its column does not have, rather than testing the cells in none', async () => {
    const asked = membership(handle, { kind: 'category', column: 'fast', category: 'gone' }, { kind: 'rest' }, null);
    reads.get('fast')!({ categories: ['tumor'], codes: Int32Array.of(0, 0, -1, -1) });
    await expect(asked).rejects.toThrow('“fast” no longer has a group “gone”');
  });
});
