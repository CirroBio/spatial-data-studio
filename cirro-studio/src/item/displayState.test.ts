import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { makeTable, Table } from 'apache-arrow';
import { describe, expect, it, vi } from 'vitest';
import type { CheckpointHandle, SpatialDisplaySpec } from '@cirrobio/spatial-viewer';
import { carryDisplays, currentDisplay, setDisplay, settleEmbedding, showDisplay, showEmbedding, takeFit, useDisplays, type Displays } from './displayState';

const TISSUE = {
  type: 'spatial_canvas', title: 'Tissue', viewport: null, encoding: { color_by: null },
} as unknown as SpatialDisplaySpec;

// All that opening a store reads of it here: its display, and no groupings to color by.
const HANDLE = { appState: { displays: [TISSUE] }, fields: { obs: [], obsm: [] }, source: {} } as unknown as CheckpointHandle;

// Opened through its hook, as the page opens it.
async function open(key: string, handle = HANDLE): Promise<SpatialDisplaySpec> {
  const seen: { displays: Displays | null } = { displays: null };
  function Probe() {
    seen.displays = useDisplays(key, handle);
    return null;
  }
  createRoot(document.createElement('div')).render(createElement(Probe));
  await vi.waitFor(() => expect(seen.displays?.spatial).toBeTruthy());
  return seen.displays!.spatial!;
}

describe('showing a figure on the canvas', () => {
  it('fits the canvas again for a figure kept fit to its data, after the camera moved', async () => {
    const key = 'fit-again';
    const tissue = await open(key);
    const figure = currentDisplay(key, tissue);
    expect(figure.viewport).toBeNull();
    setDisplay(key, { ...tissue, viewport: { target: [10, 20], zoom: 3 } });

    showDisplay(key, figure);
    expect(currentDisplay(key, tissue).viewport).toBeNull();
    expect(takeFit(key, 'spatial')).toBe(true);
    expect(takeFit(key, 'spatial')).toBe(false);
  });

  it('keeps the canvas as fit after Fit to data, over the camera a figure brought', async () => {
    const key = 'fit-over-camera';
    const tissue = await open(key);
    showDisplay(key, { ...tissue, viewport: { target: [1, 2], zoom: 4 } });
    expect(takeFit(key, 'spatial')).toBe(false);

    showDisplay(key, { ...tissue, viewport: null });
    expect(currentDisplay(key, tissue).viewport).toBeNull();
    expect(takeFit(key, 'spatial')).toBe(true);
  });

  it('moves the canvas to a figure camera of its own without fitting', async () => {
    const key = 'own-camera';
    const tissue = await open(key);
    const viewport = { target: [1, 2] as [number, number], zoom: 4 };

    showDisplay(key, { ...tissue, viewport });
    expect(currentDisplay(key, tissue).viewport).toEqual(viewport);
    expect(takeFit(key, 'spatial')).toBe(false);
  });
});

describe('the color a store opens with', () => {
  // `counts` are the groups of each column; those in `text` are only known by reading them.
  const colorOf = async (key: string, counts: Record<string, number>, saved: string | null, text: string[] = []) => {
    const read: string[] = [];
    const getFieldData = async (path: string) => {
      const column = path.slice('obs:'.length);
      read.push(column);
      const categories = Array.from({ length: counts[column] }, (_, i) => `group ${i}`);
      const codes = makeTable({ code: Int32Array.from(categories.keys()) });
      codes.schema.metadata.set('kind', 'categorical').set('categories', JSON.stringify(categories));
      return codes as Table;
    };
    const handle = {
      appState: { displays: [{ ...TISSUE, encoding: { color_by: saved } }] },
      fields: { obs: Object.keys(counts).map((name) => ({ name, kind: 'categorical' })), obsm: [] },
      source: { getFieldData },
      countGroups: async (column: string) => (text.includes(column) ? null : counts[column]),
    } as unknown as CheckpointHandle;
    const tissue = await open(key, handle);
    await new Promise((resolve) => setTimeout(resolve));
    return { color: currentDisplay(key, tissue).encoding.color_by, read };
  };

  it('is the first column with a useful number of groups, over one with a single group', async () => {
    expect(await colorOf('one-group', { region: 1, cell_id: 5000, tile: 900, leiden: 12, sample: 3 }, 'obs:region', ['cell_id']))
      .toEqual({ color: 'obs:leiden', read: [] });
  });

  it('is a grouping written as plain text, when no other column has a useful number of groups', async () => {
    expect((await colorOf('text', { region: 1, cell_type: 5 }, 'obs:region', ['cell_type'])).color).toBe('obs:cell_type');
    expect((await colorOf('one-text', { region: 1, leiden: 12 }, 'obs:region', ['region'])).color).toBe('obs:leiden');
  });

  it('is the one saved, when it sorts the cells into groups or holds something else', async () => {
    expect((await colorOf('grouped', { leiden: 12, sample: 3 }, 'obs:sample')).color).toBe('obs:sample');
    expect((await colorOf('identified', { cell_id: 5000, leiden: 12 }, 'obs:cell_id', ['cell_id'])).color).toBe('obs:cell_id');
  });
});

describe('the cell map', () => {
  const withMaps = (...names: string[]) => ({ ...HANDLE, fields: { obs: [], obsm: names.map((name) => ({ name })) } }) as unknown as CheckpointHandle;
  const shown = (key: string) => {
    const seen: Displays[] = [];
    const root = createRoot(document.createElement('div'));
    root.render(createElement(() => {
      seen.push(useDisplays(key, HANDLE));
      return null;
    }));
    return seen;
  };

  it('appears with an embedding made here, and goes with it', async () => {
    const key = 'gains-a-map';
    await open(key);
    const seen = shown(key);
    await vi.waitFor(() => expect(seen.at(-1)?.embedding).toBeNull());
    showEmbedding(key, 'X_umap_leiden');
    await vi.waitFor(() => expect(seen.at(-1)?.embedding?.encoding.obsm_key).toBe('X_umap_leiden'));
    expect(takeFit(key, 'embedding')).toBe(true);
    settleEmbedding(key, withMaps('spatial', 'X_umap_leiden'));
    expect(currentDisplay(key, seen.at(-1)!.embedding!).encoding.obsm_key).toBe('X_umap_leiden');
    settleEmbedding(key, withMaps('spatial'));
    await vi.waitFor(() => expect(seen.at(-1)?.embedding).toBeNull());
  });

  it('goes back to the embedding the store opens on when another is discarded', async () => {
    const key = 'returns-to-its-map';
    await open(key);
    const seen = shown(key);
    showEmbedding(key, 'X_umap_leiden');
    settleEmbedding(key, withMaps('spatial', 'X_umap'));
    await vi.waitFor(() => expect(seen.at(-1)?.embedding?.encoding.obsm_key).toBe('X_umap'));
  });

  it('goes back to the store\'s own axes and dimensions', async () => {
    const key = 'returns-to-its-axes';
    await open(key);
    const seen = shown(key);
    const own = { id: 'own', type: 'embedding_canvas', viewport: null, encoding: { obsm_key: 'X_umap', is_3d: true, x_component: 1, y_component: 2, z_component: 0 } };
    showEmbedding(key, 'X_umap_leiden');
    settleEmbedding(key, { ...withMaps('spatial', 'X_umap'), appState: { displays: [TISSUE, own] } } as unknown as CheckpointHandle);
    await vi.waitFor(() => expect(seen.at(-1)?.embedding?.encoding).toMatchObject(own.encoding));
  });

  it('is what a version saved with it opens on, though the save resets its parent', async () => {
    const key = 'saved-with-a-map';
    await open(key);
    showEmbedding(key, 'X_umap_leiden');
    const giveLook = carryDisplays(key);
    settleEmbedding(key, withMaps('spatial'));
    giveLook('the-version');
    const seen = shown('the-version');
    await vi.waitFor(() => expect(seen.at(-1)?.embedding?.encoding.obsm_key).toBe('X_umap_leiden'));
  });
});
