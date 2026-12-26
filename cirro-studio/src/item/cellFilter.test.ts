import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import { describe, expect, it, vi } from 'vitest';
import { groupsAmong, groupsMoved } from '../tasks/data';
import { describeFilter, filterMask, filterRecord, setCellFilter, useApplyFilter, useCellFilter, type CellFilter } from './cellFilter';
import { carryDisplays } from './displayState';
import { regionHost, useSelection, type Selection } from './selection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Six cells by core and type; the last has no type.
const COLUMNS: Record<string, { categories: string[]; codes: Int32Array }> = {
  core: { categories: ['A1', 'A2', 'C3'], codes: Int32Array.of(0, 0, 1, 1, 2, 2) },
  type: { categories: ['B', 'T'], codes: Int32Array.of(0, 1, 0, 1, 0, -1) },
};
vi.mock('../tasks/data', async (original) => ({
  ...(await original<typeof import('../tasks/data')>()),
  readGroups: async (_: unknown, column: string) => ({ kind: 'categorical', ...COLUMNS[column] }),
}));

const handle = { fields: { n_obs: 6, obs: [{ name: 'core' }, { name: 'type' }] } } as unknown as CheckpointHandle;
const B_IN_A: CellFilter = [{ column: 'core', categories: ['A1', 'A2'] }, { column: 'type', categories: ['B'] }];

/** What the page and a task see of a dataset's filter and selection. */
function open(key: string) {
  const seen = {} as { state: ReturnType<typeof useCellFilter>; selection: Selection };
  function Probe() {
    useApplyFilter(key, handle, {});
    seen.state = useCellFilter(key);
    seen.selection = useSelection(key);
    return null;
  }
  act(() => createRoot(document.createElement('div')).render(createElement(Probe)));
  return seen;
}

describe('filterMask', () => {
  it('keeps the cells in a chosen group of every column', async () => {
    expect([...(await filterMask(handle, B_IN_A))!]).toEqual([1, 0, 1, 0, 0, 0]);
  });

  it('restricts nothing until a group is chosen', async () => {
    expect(await filterMask(handle, [{ column: 'core', categories: [] }])).toBeNull();
  });

  it('refuses a column or group the data no longer has, rather than keeping every cell', async () => {
    await expect(filterMask(handle, [{ column: 'gone', categories: ['x'] }])).rejects.toThrow('no longer a column “gone”');
    await expect(filterMask(handle, [{ column: 'type', categories: ['NK'] }])).rejects.toThrow('no longer has a group “NK”');
  });
});

describe('a dataset\'s filter', () => {
  it('counts the cells it keeps, and shows them all again once cleared', async () => {
    const seen = open('counted');
    await act(async () => setCellFilter('counted', B_IN_A));
    expect(seen.state.kept?.count).toBe(2);
    await act(async () => setCellFilter('counted', []));
    expect(seen.state.kept).toBeNull();
  });

  it('says why it is not applied', async () => {
    const seen = open('stale');
    await act(async () => setCellFilter('stale', [{ column: 'gone', categories: ['x'] }]));
    expect(seen.state).toMatchObject({ kept: null, problem: expect.stringContaining('gone') });
  });

  it('is not ready while a change to it is worked out, though the cells before it are still shown', async () => {
    const seen = open('changing');
    await act(async () => setCellFilter('changing', B_IN_A));
    const before = seen.state.kept;
    expect(seen.state.ready).toBe(true);
    act(() => setCellFilter('changing', [{ column: 'core', categories: ['C3'] }]));
    expect(seen.state).toMatchObject({ ready: false, kept: before });
    await act(async () => undefined);
    expect(seen.state).toMatchObject({ ready: true, kept: { count: 2 } });
  });

  it('keeps the same cells as a column with no group chosen is added', async () => {
    const seen = open('added');
    await act(async () => setCellFilter('added', [{ column: 'core', categories: ['A1'] }]));
    const before = seen.state.kept;
    await act(async () => setCellFilter('added', [{ column: 'core', categories: ['A1'] }, { column: 'type', categories: [] }]));
    expect(seen.state.ready).toBe(true);
    expect(seen.state.kept).toBe(before);
  });

  it('leaves the cells it hides out of a drawn selection', async () => {
    const seen = open('drawn');
    await act(async () => {
      regionHost('drawn').setRegionCellIndices([0, 1, 2]);
      setCellFilter('drawn', B_IN_A);
    });
    expect(seen.selection.cells).toEqual([0, 2]);
    await act(async () => setCellFilter('drawn', []));
    expect(seen.selection.cells).toEqual([0, 1, 2]);
  });

  it('goes with the look of the page to a version saved from it', () => {
    setCellFilter('parent', B_IN_A);
    carryDisplays('parent')('version');
    expect(open('version').state.filter).toEqual(B_IN_A);
  });
});

describe('groupsAmong', () => {
  it('leaves out the groups with fewer than two cells in the filter, and the cells outside it', () => {
    const { categories, codes } = groupsAmong(COLUMNS.core, Uint8Array.of(0, 1, 1, 1, 1, 1));
    expect(categories).toEqual(['A2', 'C3']);
    expect([...codes]).toEqual([-1, -1, 0, 0, 1, 1]);
  });

  it('leaves them out of a whole dataset too', () => {
    expect(groupsAmong({ codes: Int32Array.of(0, 1, 1, 0, 2), categories: ['a', 'b', 'lone'] }, null))
      .toEqual({ codes: Int32Array.of(0, 1, 1, 0, -1), categories: ['a', 'b'] });
  });
});

describe('groupsMoved', () => {
  const groups = ['T cell', 'Tumor', 'lone'];
  const now = (...counts: number[]) => counts.map((count, i) => ({ label: [...groups, 'new'][i], count }));

  it('is when cells changed group, or a group came or went, and not otherwise', () => {
    expect(groupsMoved(now(300, 200, 1), groups, [300, 200, 1])).toBe(false);
    // Cells moved between groups that are both still there.
    expect(groupsMoved(now(280, 220, 1), groups, [300, 200, 1])).toBe(true);
    expect(groupsMoved(now(300, 200), groups, [300, 200, 1])).toBe(true);
    expect(groupsMoved(now(300, 200, 1, 40), groups, [300, 200, 1])).toBe(true);
  });

  it('is not for a group the test left out as too small', () => {
    expect(groupsMoved(now(300, 200, 1), ['T cell', 'Tumor'], [300, 200])).toBe(false);
    expect(groupsMoved(now(300, 200, 0), ['T cell', 'Tumor'], [300, 200])).toBe(false);
  });
});

describe('describing a filter', () => {
  it('names the first few of many groups, and leaves out columns with none chosen', () => {
    expect(describeFilter([{ column: 'core', categories: ['A1', 'A2', 'A3', 'A4', 'A5'] }, { column: 'type', categories: [] }]))
      .toBe('core: A1, A2, A3 and 2 more');
  });

  it('names every group in a result\'s parameters', () => {
    const record = filterRecord([{ column: 'core', categories: ['A1', 'A2', 'A3', 'A4', 'A5'] }], 'spot');
    expect(record.parameters).toEqual({ filter: 'core: A1, A2, A3, A4, A5' });
    expect(record.about).toBe(' Only spots in the filter were used: core: A1, A2, A3 and 2 more.');
  });

  it('adds nothing to a result made on every cell', () => {
    expect(filterRecord([], 'cell')).toEqual({ title: '', about: '', parameters: {}, summary: {} });
  });
});
