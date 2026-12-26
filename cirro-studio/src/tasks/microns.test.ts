// The distances of a dataset drawn among its image's pixels, 0.108 µm each: what is measured,
// and what is kept of it.
import { act, createElement, useEffect, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Workbench } from '../workbench/workbench';
import AcrossTask from './AcrossTask';
import DistanceTask from './DistanceTask';
import type { TaskProps } from './TaskPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Four cells 10 µm apart in a row, the first a tumor cell.
const MICRONS = [0, 0, 10, 0, 20, 0, 30, 0];
const PIXELS = Float32Array.from(MICRONS, (v) => v / 0.108);
const GROUPS = { kind: 'categorical', categories: ['Tumor', 'Stroma'], codes: Int32Array.of(0, 1, 1, 1) };

const { measured, kept } = vi.hoisted(() => ({
  measured: [] as Record<string, ArrayLike<number>>[],
  kept: [] as { tables: Record<string, { columns: Record<string, ArrayLike<number>> }>; summary: Record<string, unknown> }[],
}));
vi.mock('./data', async (original) => ({
  ...(await original<typeof import('./data')>()),
  readGroups: async () => GROUPS, readCoords: async () => PIXELS, readNeighborhoods: async () => ({ groups: GROUPS, xy: PIXELS }),
}));
vi.mock('./useJob', () => ({
  useJob: () => ({
    running: false, error: null, prepare: (_: string, work: Promise<unknown>) => work,
    run: async (op: string, args: Record<string, ArrayLike<number>>) => {
      measured.push(args);
      if (op === 'distanceToNearest') return Float32Array.from({ length: 4 }, (_, i) => args.xy[2 * i] - args.xy[0]);
      const spacing = args.xy[2] - args.xy[0];
      return { edges: Float64Array.from({ length: args.rings as unknown as number }, (_, i) => (i + 1) * spacing), ratio: [], z: [], spacing, compared: 4, measured: 4 };
    },
  }),
}));
vi.mock('../reports/store', async (original) => ({
  ...(await original<typeof import('../reports/store')>()),
  keepResult: async (_key: string, _table: string, tables: never, { summary }: { summary: Record<string, unknown> }) => {
    kept.push({ tables, summary });
    return { id: 'r' };
  },
}));
vi.mock('../reports/parts', async (original) => ({ ...(await original<typeof import('../reports/parts')>()), openReport: () => undefined }));
vi.mock('../figures/scaleBar', async (original) => ({ ...(await original<typeof import('../figures/scaleBar')>()), storeReader: async () => 'merscope' }));
vi.mock('../workbench/workbench', () => ({ applyEdit: async () => undefined, storeOf: () => null }));
vi.mock('./useSpatialTask', () => ({
  useSpatialTask: (wb: Workbench) => ({ handle: wb.handle, session: null, coords: 'obsm:spatial' }),
  useSamples: () => ({ column: '', choose: () => undefined, separate: null, problem: null }),
}));
vi.mock('./parts', async (original) => ({
  ...(await original<typeof import('./parts')>()),
  GroupPicker: ({ label, onChange }: { label: string; onChange: (g: unknown) => void }) => {
    useEffect(() => { if (label === 'Distance from') onChange({ kind: 'category', column: 'type', categories: ['Tumor'] }); }, []);
    return null;
  },
}));

const handle = {
  fields: { n_obs: 4, has_x: false, obsm: [], obs: [{ name: 'type', kind: 'categorical' }] }, tableKey: 'table', appState: {}, worldPerSpatialUnit: 1 / 0.108,
} as unknown as CheckpointHandle;
const props: TaskProps = {
  wb: { key: 'k', handle } as unknown as Workbench, name: 'Lung', inset: { left: 0, right: 0 }, unit: 'cell', canvas: 'spatial', startOn: 'type', figures: [],
};

let at: HTMLElement;
let root: Root;
beforeEach(() => {
  measured.length = 0;
  kept.length = 0;
  at = document.body.appendChild(document.createElement('div'));
  root = createRoot(at);
});
afterEach(() => {
  act(() => root.unmount());
  at.remove();
});

async function run(Task: ComponentType<TaskProps>) {
  await act(async () => root.render(createElement(Task, props)));
  await act(async () => at.querySelector<HTMLButtonElement>('.button-primary')!.click());
  Array.from(measured[0].xy).forEach((v, i) => expect(v).toBeCloseTo(MICRONS[i], 4));
  return kept[0];
}

it('measures the distance to a group in microns', async () => {
  const { tables, summary } = await run(DistanceTask);
  expect(summary).toMatchObject({ unit: 'µm', followed: 3 });
  expect(summary.microns_per_unit).toBeCloseTo(0.108, 6);
  expect(summary.median).toBeCloseTo(20, 4);
  expect(Math.max(...Array.from(tables.table.columns.upper))).toBeCloseTo(30, 4);
});

it('compares groups across distances in microns', async () => {
  const { summary } = await run(AcrossTask);
  expect(summary).toMatchObject({ unit: 'µm' });
  expect(summary.microns_per_unit).toBeCloseTo(0.108, 6);
  expect(summary.spacing).toBeCloseTo(10, 4);
});
