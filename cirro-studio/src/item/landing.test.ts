import { describe, expect, it } from 'vitest';
import { itemKey, type CatalogItem } from '../data/model';
import { landingFor } from './landing';

const at = (path: string) => ({ key: itemKey('d', path), datasetId: 'd', path, label: path, size: 1 });
const store: CatalogItem = { kind: 'store', ...at('sub/section.sdata.zarr.zip'), isFolder: false, checkpoint: true };
const run: CatalogItem = { kind: 'run', ...at('xenium'), runType: 'xenium', runLabel: '10x Xenium', metricsPath: null };
const image: CatalogItem = { kind: 'image', ...at('he.ome.tif'), viewable: true };
const version: CatalogItem = {
  kind: 'version', ...at('layer.json'), parent: 'p', base: 'p', depth: 1, title: 'v', message: '', createdAt: '', createdBy: '', changes: [],
};

describe('landingFor', () => {
  it('opens the only item, wherever it is in the dataset', () => {
    expect(landingFor([store], 'Lung')).toEqual({ kind: 'item', path: 'sub/section.sdata.zarr.zip' });
    expect(landingFor([version], 'Lung')).toEqual({ kind: 'item', path: 'layer.json' });
  });

  it('opens the stage of the first of several, searched for the dataset', () => {
    expect(landingFor([store, run], 'Lung')).toEqual({ kind: 'stage', stage: 'spatial', query: 'Lung' });
    expect(landingFor([run, image], 'Lung')).toEqual({ kind: 'stage', stage: 'runs', query: 'Lung' });
  });

  it('lands nowhere in a dataset with nothing to open', () => {
    expect(landingFor([], 'Lung')).toEqual({ kind: 'none' });
  });
});
