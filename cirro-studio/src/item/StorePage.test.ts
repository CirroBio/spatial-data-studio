// Going from one kept report or figure straight to another of a different kind, each over a
// table that has none of the other's columns.
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LENS_PARAM, navigate } from '../app/route';
import type { FigureSpec } from '../figures/spec';
import type { DataFrame, KeptResult } from '../reports/store';
import { StorePage } from './StorePage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { WB, STUDIO } = vi.hoisted(() => ({
  WB: {
    key: 'k', status: 'ready', levels: [], changes: [], dataVersions: {}, revision: 0,
    handle: { tableKey: 'table', fields: { n_obs: 2, obs: [], obsm: [], layers: [], has_x: true }, appState: {}, source: { getFieldData: async () => null } },
  },
  STUDIO: { collection: {}, library: {}, catalog: { byId: new Map() }, session: null },
}));
vi.mock('../workbench/workbench', () => ({ useWorkbench: () => WB, storeOf: () => null, retryOpen: () => undefined }));
vi.mock('../app/studio', () => ({ useStudio: () => STUDIO }));
vi.mock('./displayState', async (original) => ({
  ...(await original<typeof import('./displayState')>()), useDisplays: () => ({ spatial: null, embedding: null }), settleEmbedding: () => undefined,
}));
vi.mock('./LensCanvas', () => ({ DatasetCanvases: ({ children }: { children: ReactNode }) => children, EmbeddingLens: () => null, SpatialLens: () => null }));
vi.mock('./ViewFrame', () => ({
  BAR_ROOM: 0, useDrawers: () => ({ inset: { left: 0, right: 0 }, show: () => undefined }), ViewFrame: ({ main }: { main: ReactNode }) => main,
}));
vi.mock('./Facts', () => ({ Facts: () => null, kinOf: () => ({ from: [], into: [] }) }));
vi.mock('./DraftBar', () => ({ DraftBar: () => null }));
vi.mock('../figures/scaleBar', () => ({ storeReader: async () => null, micronsPerUnit: () => null }));
vi.mock('../lib/useSize', () => ({ useSize: () => ({ width: 600, height: 400 }) }));

const TABLES: Record<string, DataFrame> = vi.hoisted(() => {
  const numbers = (names: string[]) => Object.fromEntries(names.map((n) => [n, Float64Array.of(1, 0.5)]));
  return {
    enrichment: { index: ['T cell', 'Tumor'], columns: numbers(['T cell', 'Tumor']) },
    genes: { index: ['EPCAM', 'ACTA2'], columns: numbers(['score', 'logfoldchange', 'pval', 'pval_adj', 'mean_group', 'mean_reference', 'fraction_group', 'fraction_reference']) },
  };
});
vi.mock('../figures/spec', async (original) => ({
  ...(await original<typeof import('../figures/spec')>()),
  readFigures: async () => ({ unreadable: [], kept: FIGURES }),
}));
vi.mock('../reports/store', async (original) => ({
  ...(await original<typeof import('../reports/store')>()),
  readResults: async () => ({ unreadable: [], kept: RESULTS }),
  readDataFrame: async (_: unknown, _table: string, result: string) => TABLES[result],
  readResultTable: async (_: unknown, _table: string, { id }: KeptResult) => TABLES[id],
}));
// Each reads the columns of its own kind's table, as the reports do.
vi.mock('../reports/NeighborhoodsReport', () => ({ default: ({ table }: { table: DataFrame }) => createElement('p', null, `T cell enrichment ${table.columns['T cell'][0]}`) }));
vi.mock('../reports/CompareReport', () => ({ default: ({ table }: { table: DataFrame }) => createElement('p', null, `EPCAM fold change ${table.columns.logfoldchange[0]}`) }));

const RESULTS = [['enrichment', 'neighborhoods'], ['genes', 'compare']].map(([id, kind]) => ({
  id, path: [id], meta: { kind, title: id, about: '', method: '', parameters: {}, summary: {}, created_at: '2026-01-01T00:00:00Z', created_by: '' },
}));
const FIGURES = [
  { type: 'heatmap', result: 'enrichment' }, { type: 'volcano', result: 'genes', labels: 2, padj: 2, logfc: 0, scale: 'log' },
].map((chart) => ({ id: chart.type, title: chart.type, caption: '', width_mm: 100, view: { kind: 'chart', chart } })) as unknown as FigureSpec[];

let at: HTMLElement;
let root: Root;
beforeEach(async () => {
  at = document.body.appendChild(document.createElement('div'));
  root = createRoot(at);
  const item = { datasetId: 'd', path: 'lung.zarr.zip', kind: 'store', label: 'Lung' } as never;
  await act(async () => root.render(createElement(StorePage, { item, entity: null })));
});
afterEach(() => {
  act(() => root.unmount());
  act(() => navigate({ [LENS_PARAM]: null }));
  at.remove();
});
const open = (lens: string) => act(async () => {
  navigate({ [LENS_PARAM]: lens });
  await new Promise((done) => setTimeout(done, 20));
});

it('opens a report straight from one of another kind', async () => {
  await open('report:enrichment');
  expect(at.textContent).toContain('T cell enrichment 1');
  await open('report:genes');
  expect(at.textContent).toContain('EPCAM fold change 1');
  // A kind that has been opened before is drawn at once, not after it has loaded.
  await open('report:enrichment');
  expect(at.textContent).toContain('T cell enrichment 1');
});

it('opens a figure straight from one of another kind', async () => {
  await open('figure:heatmap');
  expect(at.querySelector('svg')!.textContent).toContain('Tumor');
  await open('figure:volcano');
  expect(at.querySelector('svg')!.textContent).toContain('EPCAM');
  await open('figure:heatmap');
  expect(at.querySelector('svg')!.textContent).toContain('Tumor');
});
