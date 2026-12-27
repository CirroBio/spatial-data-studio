// Reports reopened after cells moved between the groups they compared, or in a narrower
// window, in a dataset of columns held here.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Workbench } from '../workbench/workbench';
import CompareReport from './CompareReport';
import MarkersReport from './MarkersReport';
import type { ReportProps } from './ReportView';
import type { DataFrame, KeptResult } from './store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COLUMN = vi.hoisted(() => ({ categories: ['Stroma', 'Tumor'], codes: Int32Array.of(0, 0, 0, 1, 1, 1) }));
vi.mock('../tasks/data', async (original) => ({
  ...(await original<typeof import('../tasks/data')>()),
  readGroups: async () => ({ kind: 'categorical', ...COLUMN }),
}));
vi.mock('../item/cellFilter', async (original) => ({
  ...(await original<typeof import('../item/cellFilter')>()),
  groupMask: async (_: unknown, _column: string, categories: string[]) => Uint8Array.from(COLUMN.codes, (c) => Number(categories.includes(COLUMN.categories[c]))),
}));
vi.mock('../app/studio', () => ({ useStudio: () => ({ session: null }) }));
vi.mock('../item/displayState', async (original) => ({ ...(await original<typeof import('../item/displayState')>()), useDisplays: () => ({ spatial: null }) }));
vi.mock('../item/useColorField', () => ({ useColorKey: () => ({ key: null }) }));
vi.mock('./parts', async (original) => ({ ...(await original<typeof import('./parts')>()), useTissue: () => null, usePickedGene: () => null }));

const TESTS = { score: 1, logfoldchange: 2, pval: 0.01, pval_adj: 0.01, mean_group: 2, mean_reference: 1, fraction_group: 1, fraction_reference: 1 };
/** The same test in each of `rows` rows. */
const numbers = (rows: number) => Object.fromEntries(Object.entries(TESTS).map(([k, v]) => [k, new Float64Array(rows).fill(v)]));
const cutoffs = { padj: 0.05, logfc: 1 };
const markers = {
  table: { index: ['Stroma:G', 'Tumor:G'], columns: { group: ['Stroma', 'Tumor'], gene: ['G', 'G'], ...numbers(2) } },
  summary: { groups: ['Stroma', 'Tumor'], sizes: [3, 3], genes_tested: 1, cutoffs, scale: 'log' },
};
const side = (label: string) => ({ label, size: 3, group: { kind: 'category', column: 'type', categories: [label] } });
const compare = {
  table: { index: ['G'], columns: numbers(1) },
  summary: { a: side('Tumor'), b: { label: 'all other cells', size: 3, group: { kind: 'rest' } }, genes_tested: 1, cutoffs, scale: 'log' },
};

let at: HTMLElement;
let root: Root;
beforeEach(() => {
  at = document.body.appendChild(document.createElement('div'));
  root = createRoot(at);
});
afterEach(() => {
  act(() => root.unmount());
  at.remove();
  COLUMN.codes = Int32Array.of(0, 0, 0, 1, 1, 1);
});

async function read(Report: typeof CompareReport, { table, summary }: { table: unknown; summary: Record<string, unknown> }, width = 600) {
  const handle = { fields: { n_obs: 6, obs: [], has_x: true }, tableKey: 'table', source: {} } as unknown as CheckpointHandle;
  const props: ReportProps = {
    result: { id: 'r', path: ['r'], meta: { title: '', parameters: { groupby: 'type' }, summary } } as unknown as KeptResult,
    table: table as DataFrame, wb: { key: 'k', handle, dataVersions: {}, changes: [] } as unknown as Workbench, handle, unit: 'cell', width,
  };
  await act(async () => root.render(createElement(Report, props)));
  return at.textContent!;
}

it.each([['marker genes', MarkersReport, markers], ['a comparison', CompareReport, compare]])('says of %s that cells moved between its groups since', async (_name, Report, kept) => {
  expect(await read(Report, kept)).not.toContain('changed since this ran');
  act(() => root.unmount());
  root = createRoot(at);
  // One cell of the stroma is now called tumor; both groups are still there.
  COLUMN.codes = Int32Array.of(0, 0, 1, 1, 1, 1);
  expect(await read(Report, kept)).toContain('type has changed since this ran');
});

it('says which groups of an earlier version\'s report had one cell', async () => {
  COLUMN.codes = Int32Array.of(0, 1, 1, 1, 1, 1);
  const text = await read(MarkersReport, { ...markers, summary: { ...markers.summary, sizes: [1, 5] } });
  expect(text).toMatch(/tested groups of one cell: Stroma\./);
  expect(text).not.toContain('changed since this ran');
});

it('says why a comparison has no volcano where there is no room for one, and offers nothing of it', async () => {
  const volcano = () => at.querySelector('[aria-label="Volcano plot"]');
  const NEEDS_ROOM = 'The volcano needs more room';
  const wide = await read(CompareReport, compare, 391);
  expect(volcano()).not.toBeNull();
  expect(wide).toContain('Pick a gene to map it');
  expect(wide).toContain('Save the volcano as a figure');
  expect(wide).not.toContain(NEEDS_ROOM);
  const narrow = await read(CompareReport, compare, 390);
  expect(volcano()).toBeNull();
  expect(narrow).toContain(NEEDS_ROOM);
  expect(narrow).not.toContain('Right of zero');
  expect(narrow).not.toContain('Pick a gene to map it');
  expect(narrow).not.toContain('Save the volcano as a figure');
  // What the p-values leave out holds for the lists and the table too.
  expect(narrow).toContain('counts each cell as independent');
});
