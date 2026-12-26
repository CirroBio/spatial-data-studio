// Import annotations from the file chosen to what is written, over a dataset of two joined
// sections, 1 and 2, that share their 100 barcodes.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ObsColumn } from '../stack/editor';
import type { Workbench } from '../workbench/workbench';
import ImportTask from './ImportTask';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { written } = vi.hoisted(() => ({ written: new Map<string, unknown>() }));
vi.mock('../workbench/workbench', () => ({
  applyEdit: async (_: string, edit: (e: unknown) => Promise<unknown>) => edit({
    setObs: async (_table: string, name: string, column: unknown) => {
      written.set(name, column);
      return {};
    },
  }),
}));
vi.mock('../item/displayState', () => ({ updateEncoding: () => undefined }));
vi.mock('./useSpatialTask', () => ({ useSpatialTask: (wb: Workbench) => ({ handle: wb.handle, coords: 'obsm:spatial' }) }));

const barcodes = Array.from({ length: 100 }, (_, i) => `BC${i}`);
const LABELS: Record<string, string[]> = {
  '': [...barcodes, ...barcodes], section: Array.from({ length: 200 }, (_, i) => (i < 100 ? '1' : '2')), leiden: Array.from({ length: 200 }, (_, i) => String(i % 4)),
};
const handle = {
  fields: { n_obs: 200, obs: ['section', 'leiden'].map((name) => ({ name, kind: 'categorical' })) }, tableKey: 'table',
  readCellLabels: async (column = '') => LABELS[column],
} as unknown as CheckpointHandle;

let at: HTMLElement;
let root: Root;
beforeEach(async () => {
  written.clear();
  at = document.body.appendChild(document.createElement('div'));
  root = createRoot(at);
  const wb = { key: 'k', handle } as unknown as Workbench;
  await act(async () => root.render(createElement(ImportTask, { wb, name: 'Lung', inset: { left: 0, right: 0 }, unit: 'spot', canvas: 'spatial', startOn: '', figures: [] })));
});
afterEach(() => {
  act(() => root.unmount());
  at.remove();
});

async function load(csv: string) {
  const input = at.querySelector<HTMLInputElement>('input[type=file]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File([csv], 'labels.csv')] });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((done) => setTimeout(done));
  });
}
const field = (label: string) => [...at.querySelectorAll('label.field')].find((l) => l.textContent!.startsWith(label))!.querySelector('select')!;
const choose = (label: string, value: string) => act(async () => {
  const select = field(label);
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
});
const add = () => at.querySelector<HTMLButtonElement>('.button-primary')!;
const groupsOf = (name: string) => {
  const column = written.get(name) as Extract<ObsColumn, { kind: 'categorical' }>;
  return Array.from(column.codes, (c) => column.categories[c] ?? null);
};

const clusters = barcodes.map((b, i) => `${b},c${i % 5}`).join('\n');
const numbered = barcodes.map((b, i) => `${b},${1 + (i % 5)}`).join('\n');

it('adds nothing while a row names a spot of each section', async () => {
  await load(`Barcode,Cluster\n${clusters}`);
  expect(at.textContent).toContain('100 rows each name more than one spot');
  expect(add().disabled).toBe(true);
});

it('asks which section a file is of, though its clusters are numbered as the sections are', async () => {
  await load(`Barcode,Cluster\n${numbered}`);
  await choose('Samples told apart by', 'section');
  expect(field('The file\'s rows are from').value).toBe('');
  expect(add().disabled).toBe(true);
  await choose('The file\'s rows are from', 'one:1');
  await act(async () => add().click());
  const column = written.get('Cluster') as Extract<ObsColumn, { kind: 'numeric' }>;
  expect(Array.from(column.values)).toEqual(LABELS[''].map((_, i) => (i < 100 ? 1 + (i % 5) : NaN)));
});

it('goes by the file\'s own column of sections', async () => {
  await load(`Barcode,slide,Region\n${LABELS[''].map((b, i) => `${b},${LABELS.section[i]},${i < 100 ? 'core' : 'edge'}`).join('\n')}`);
  expect(add().disabled).toBe(true);
  await choose('Samples told apart by', 'section');
  expect(field('The file\'s rows are from').selectedOptions[0].textContent).toBe('slide');
  await act(async () => add().click());
  expect(groupsOf('Region')).toEqual(LABELS[''].map((_, i) => (i < 100 ? 'core' : 'edge')));
});

it('gives a row to every spot it names once told that it is for them', async () => {
  await load('leiden,cell type\n0,T cell\n1,B cell\n2,T cell\n3,Tumor');
  expect(at.textContent).toContain('4 rows each name more than one spot by leiden. If the rows are for every spot named, as with a row per cluster, tick that above.');
  expect(add().disabled).toBe(true);
  await act(async () => [...at.querySelectorAll('label.check')].find((l) => l.textContent!.startsWith('Give a row'))!.querySelector('input')!.click());
  await act(async () => add().click());
  expect(written.get('cell type')).toEqual({ kind: 'text', values: LABELS.leiden.map((l) => ['T cell', 'B cell', 'T cell', 'Tumor'][Number(l)]) });
});
