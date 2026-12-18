import { describe, expect, it } from 'vitest';
import { isolateOnClick, isolatedCategoriesOf, withIsolatedCategories } from './isolate';
import type { DisplayEncoding } from '../types';

const encoding = (extra: Partial<DisplayEncoding>): DisplayEncoding => ({
  coords: 'obsm:spatial', color_by: 'obs:leiden', image_layer: null, shapes_layer: null,
  point_size: 3, opacity: 0.8, colormap: 'viridis', ...extra,
});

describe('isolateOnClick', () => {
  it('shows a plain-clicked group alone, and every group when it already was', () => {
    expect(isolateOnClick([], '3', false)).toEqual(['3']);
    expect(isolateOnClick(['1', '2'], '3', false)).toEqual(['3']);
    expect(isolateOnClick(['1', '3'], '3', false)).toEqual(['3']);
    expect(isolateOnClick(['3'], '3', false)).toEqual([]);
  });

  it('adds a modifier-clicked group to those shown, or takes it out', () => {
    expect(isolateOnClick([], '3', true)).toEqual(['3']);
    expect(isolateOnClick(['1'], '3', true)).toEqual(['1', '3']);
    expect(isolateOnClick(['1', '3'], '3', true)).toEqual(['1']);
    expect(isolateOnClick(['3'], '3', true)).toEqual([]);
  });
});

describe('isolatedCategoriesOf', () => {
  it('reads the list, and the single group a store saved before 1.14 carries', () => {
    expect(isolatedCategoriesOf(encoding({ isolated_categories: ['1', '2'] }))).toEqual(['1', '2']);
    expect(isolatedCategoriesOf(encoding({ isolated_category: 'Tumor' }))).toEqual(['Tumor']);
    expect(isolatedCategoriesOf(encoding({ isolated_category: null }))).toEqual([]);
    expect(isolatedCategoriesOf(encoding({}))).toEqual([]);
  });

  it('drops the single-group key when the list is written', () => {
    const next = withIsolatedCategories(encoding({ isolated_category: 'Tumor' }), ['1', '2']);
    expect(next).not.toHaveProperty('isolated_category');
    expect(isolatedCategoriesOf(next)).toEqual(['1', '2']);
  });
});
