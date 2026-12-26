// The filter from the control to what is tested, drawn and kept: each panel is run whole,
// over a dataset of columns held here, with the matrix and the worker left out.
import { act, createElement, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CanvasHost, CheckpointHandle } from '@cirrobio/spatial-viewer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Composition } from '../item/Composition';
import { setCellFilter, useApplyFilter, type CellFilter } from '../item/cellFilter';
import { DatasetCanvases } from '../item/LensCanvas';
import type { Workbench } from '../workbench/workbench';
import CompareTask from './CompareTask';
import DistanceTask from './DistanceTask';
import FigureTask from './FigureTask';
import MarkersTask from './MarkersTask';
import type { TaskProps } from './TaskPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Ten cells: B cells of cores A1, A2 and B1, one lone B cell of C1, and three T cells.
const COLUMNS: Record<string, { categories: string[]; codes: Int32Array }> = {
  core: { categories: ['A1', 'A2', 'B1', 'C1'], codes: Int32Array.of(0, 0, 1, 1, 2, 2, 3, 0, 2, 3) },
  type: { categories: ['B', 'T'], codes: Int32Array.of(0, 0, 0, 0, 0, 0, 0, 1, 1, 1) },
  slide: { categories: ['S1', 'S2', 'lone'], codes: Int32Array.of(0, 0, 0, 0, 1, 1, 1, 1, 1, 2) },
};
const B_CELLS: CellFilter = [{ column: 'type', categories: ['B'] }];
const GONE: CellFilter = [{ column: 'gone', categories: ['x'] }];

const { tested, results, figures, host } = vi.hoisted(() => ({
  tested: [] as { op: string; args: Record<string, ArrayLike<number>> }[],
  results: [] as { title: string; about: string; parameters: Record<string, unknown>; summary: Record<string, unknown> }[],
  figures: [] as { caption: string; view: { filter?: unknown } }[],
  host: { current: null as unknown },
}));
vi.mock('./data', async (original) => ({
  ...(await original<typeof import('./data')>()),
  readGroups: async (_: unknown, column: string) => ({ kind: 'categorical', ...COLUMNS[column] }),
  readExpression: async () => ({ genes: ['G'], cellTotals: new Float64Array(10) }),
  readCoords: async () => new Float32Array(20),
}));
vi.mock('./useJob', () => ({
  useJob: () => ({
    running: false, error: null, prepare: (_: string, work: Promise<unknown>) => work, prepareProgress: () => undefined,
    testGenes: async (op: string, _: unknown, args: Record<string, ArrayLike<number>>) => {
      tested.push({ op, args });
      return op === 'markersForAll' ? Array.from({ length: args.nGroups as unknown as number }, () => []) : [];
    },
    run: async (op: string, args: Record<string, ArrayLike<number>>) => {
      tested.push({ op, args });
      return Float32Array.from({ length: 10 }, (_, i) => i);
    },
  }),
}));
vi.mock('../reports/store', async (original) => ({
  ...(await original<typeof import('../reports/store')>()),
  keepResult: async (_key: string, _table: string, _tables: unknown, meta: (typeof results)[number]) => {
    results.push(meta);
    return { id: 'r' };
  },
}));
vi.mock('../reports/parts', async (original) => ({ ...(await original<typeof import('../reports/parts')>()), openReport: () => undefined }));
vi.mock('../figures/spec', async (original) => ({
  ...(await original<typeof import('../figures/spec')>()),
  keepFigure: async (_key: string, _table: string, figure: (typeof figures)[number]) => {
    figures.push(figure);
    return { id: 'f', width_mm: 0, title: '', ...figure };
  },
}));
vi.mock('../figures/scaleBar', () => ({ storeReader: async () => null, micronsPerUnit: () => 1 }));
vi.mock('../app/studio', () => ({ useStudio: () => ({ session: null }) }));
vi.mock('../workbench/workbench', () => ({ applyEdit: async () => undefined, baseOf: () => 'base', storeOf: () => null }));
const DISPLAYS = { spatial: { encoding: { color_by: null, coords: 'obsm:spatial' } }, embedding: null };
vi.mock('../item/displayState', async (original) => ({
  ...(await original<typeof import('../item/displayState')>()),
  updateEncoding: () => undefined, useDisplays: () => DISPLAYS, currentDisplay: (_: string, d: unknown) => d, useFreshDisplay: () => null,
}));
vi.mock('./useSpatialTask', () => ({
  useSpatialTask: (wb: Workbench) => ({ handle: wb.handle, session: null, coords: 'obsm:spatial' }),
  useSamples: () => ({ column: '', choose: () => undefined, separate: null, problem: null }),
}));
// How the color column's cells are counted, which is what Composition draws.
vi.mock('../item/useColorField', async () => {
  const { countGroups } = await import('./data');
  return {
    useColorKey: (field: string | null, _v: number, _o: unknown, _l: unknown, among?: Uint8Array | null) => ({
      loading: false, error: null,
      key: field === 'obs:type' ? { kind: 'categorical', field, items: countGroups(COLUMNS.type, among).map((g) => ({ ...g, color: '#000' })) } : null,
    }),
  };
});
vi.mock('../lib/useSize', () => ({ useSize: () => ({ width: 600, height: 400 }) }));
vi.mock('@cirrobio/spatial-viewer', async (original) => ({
  ...(await original<typeof import('@cirrobio/spatial-viewer')>()),
  CanvasHostProvider: ({ host: given }: { host: unknown }) => {
    host.current = given;
    return null;
  },
}));
vi.mock('@cirrobio/studio-ui', async (original) => ({
  ...(await original<typeof import('@cirrobio/studio-ui')>()),
  ObsFieldSelect: ({ fields, onChange }: { fields: { name: string }[]; onChange: (c: string) => void }) => createElement(
    'div', null, fields.map((f) => createElement('button', { key: f.name, 'data-column': f.name, onClick: () => onChange(f.name) }, f.name)),
  ),
}));

const handle = {
  fields: { n_obs: 10, has_x: false, obs: Object.keys(COLUMNS).map((name) => ({ name, kind: 'categorical' })) }, tableKey: 'table', source: { id: 's' },
} as unknown as CheckpointHandle;
const wb = { key: 'k', handle, dataVersions: {}, changes: [] } as unknown as Workbench;
const props: TaskProps = { wb, name: 'Lung', inset: { left: 0, right: 0 }, unit: 'cell', canvas: 'spatial', startOn: 'core', figures: [] };

let at: HTMLElement;
let root: Root;
beforeEach(() => {
  for (const list of [tested, results, figures]) list.length = 0;
  at = document.body.appendChild(document.createElement('div'));
  root = createRoot(at);
});
afterEach(() => {
  act(() => root.unmount());
  act(() => setCellFilter('k', []));
  at.remove();
});

async function open<P extends object>(Panel: ComponentType<P>, panelProps: P, filter: CellFilter) {
  function Page() {
    useApplyFilter('k', handle, {});
    return createElement(Panel, panelProps);
  }
  await act(async () => root.render(createElement(Page)));
  await act(async () => setCellFilter('k', filter));
}
const press = (text: string) => act(async () => [...at.querySelectorAll('button')].find((b) => b.textContent === text)!.click());

/** Ticks groups of the column of cores in the picker of that place in the panel. */
async function choose(picker: number, groups: string[]) {
  const field = at.querySelectorAll('.group-picker')[picker];
  await act(async () => field.querySelector<HTMLButtonElement>('[data-column=core]')!.click());
  await act(async () => field.querySelector<HTMLButtonElement>('.popover > button')!.click());
  for (const group of groups) {
    const item = [...field.querySelectorAll('label.check')].find((l) => l.querySelector('.checklist-label')!.textContent === group)!;
    await act(async () => item.querySelector('input')!.click());
  }
}

it('compares only the cells in the filter, and says so in what it keeps', async () => {
  await open(CompareTask, props, B_CELLS);
  await choose(0, ['A1', 'A2']);
  await choose(1, ['B1']);
  await press('Compare');
  expect(Array.from(tested[0].args.membership)).toEqual([1, 1, 1, 1, 2, 2, 0, 0, 0, 0]);
  expect(results[0]).toMatchObject({
    title: 'A1, A2 vs B1 (type: B)', parameters: { group_a: 'A1, A2 (core)', group_b: 'B1 (core)', filter: 'type: B' },
    summary: { filter: B_CELLS, a: { size: 4 }, b: { size: 2 } },
  });
});

it('says which cells a comparison had in both groups', async () => {
  await open(CompareTask, props, []);
  await choose(0, ['A1']);
  await choose(1, ['A1', 'A2']);
  await press('Compare');
  expect(Array.from(tested[0].args.membership)).toEqual([1, 1, 2, 2, 0, 0, 0, 1, 0, 0]);
  expect(results[0].about).toContain('3 cells are in both groups and counted only in the first.');
});

it('finds markers among the cells in the filter, without a group of one cell', async () => {
  await open(MarkersTask, props, B_CELLS);
  await press('Find marker genes');
  expect(Array.from(tested[0].args.codes)).toEqual([0, 0, 1, 1, 2, 2, -1, -1, -1, -1]);
  expect(results[0].summary).toMatchObject({ groups: ['A1', 'A2', 'B1'], sizes: [2, 2, 2], filter: B_CELLS });
  expect(results[0].about).toContain('Left out, with one cell each in the filter: C1.');
});

it('leaves a group of one cell out of a test of every cell', async () => {
  await open(MarkersTask, { ...props, startOn: 'slide' }, []);
  await press('Find marker genes');
  expect(Array.from(tested[0].args.codes)).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 1, -1]);
  expect(results[0].summary).toMatchObject({ groups: ['S1', 'S2'], sizes: [4, 5] });
  expect(results[0].about).toContain('Left out, with one cell each: lone.');
});

it('refuses to test under a filter it can\'t apply', async () => {
  await open(MarkersTask, props, GONE);
  await press('Find marker genes');
  expect(tested).toEqual([]);
  expect(at.textContent).toContain('no longer a column “gone”');
});

it('measures distance from every cell of the groups, by name, whatever the filter', async () => {
  await open(DistanceTask, props, B_CELLS);
  await choose(0, ['A1', 'A2']);
  await press('Measure distance');
  expect(Array.from(tested[0].args.target)).toEqual([1, 1, 1, 1, 0, 0, 0, 1, 0, 0]);
  expect(results[0].about).toContain('the nearest of A1, A2 (core)');
  expect(results[0].parameters).toMatchObject({ from: 'A1, A2 (core)', follow: 'the rest' });
});

it('keeps a figure with the filter its cells were drawn under', async () => {
  await open(FigureTask, props, B_CELLS);
  await press('Keep with the data');
  expect(figures[0].view.filter).toEqual(B_CELLS);
  expect(figures[0].caption).toContain('Only type: B.');
});

it('keeps a figure without a filter that was not applied', async () => {
  await open(FigureTask, props, GONE);
  await press('Keep with the data');
  expect(figures[0].view).not.toHaveProperty('filter');
  expect(figures[0].caption).not.toContain('Only');
});

it('counts the cells in the filter in Composition, and none when it can\'t be applied', async () => {
  const composition = { field: 'obs:type', across: null, wb, unit: 'cell' };
  await open(Composition, composition, [{ column: 'core', categories: ['A1'] }]);
  expect([...at.querySelectorAll('.chart-value')].map((v) => v.textContent)).toEqual(['2 · 66.7%', '1 · 33.3%']);
  await act(async () => setCellFilter('k', GONE));
  expect(at.querySelector('.chart-value')).toBeNull();
  expect(at.textContent).toContain('The filter can\'t be applied');
});

it('hides the cells outside the filter on the canvases', async () => {
  const canvases = { wbKey: 'k', handle, dataVersions: {}, selecting: false, inset: {}, children: null } as unknown as Parameters<typeof DatasetCanvases>[0];
  await open(DatasetCanvases, canvases, B_CELLS);
  expect([...(host.current as CanvasHost).hiddenCells!]).toEqual([7, 8, 9]);
});
