import { describe, expect, it } from 'vitest';
import type { ElementInventory } from '../data/types';
import { SHAPE_ANNOTATIONS_ELEMENT, boundarySets } from './shapeAnnotations';

const inventory = (shapes: [string, string][]): ElementInventory => ({
  tables: [], points: [], labels: [], images: [],
  shapes: shapes.map(([name, geometry]) => ({ name, count: 1, geometry: [geometry], columns: [] })),
});

describe('boundarySets', () => {
  it('puts cells before nuclei, which a canvas would otherwise default to on Xenium', () => {
    const sets = boundarySets(inventory([
      ['nucleus_boundaries', 'Polygon'], ['cell_circles', 'Point'],
      [SHAPE_ANNOTATIONS_ELEMENT, 'Polygon'], ['cell_boundaries', 'Polygon'], ['rois', 'MultiPolygon'],
    ]));
    expect(sets.map((s) => s.name)).toEqual(['cell_boundaries', 'rois', 'nucleus_boundaries']);
  });

  it('still offers nuclei when they are the only outlines', () => {
    expect(boundarySets(inventory([['nucleus_boundaries', 'Polygon']])).map((s) => s.name))
      .toEqual(['nucleus_boundaries']);
  });
});
