import { expect, it } from 'vitest';
import type { CatalogItem } from '../data/model';
import { stageOfItem } from './library';

it('lists each kind of item in its stage', () => {
  const stage = (kind: CatalogItem['kind']) => stageOfItem({ kind } as CatalogItem);
  expect([stage('store'), stage('version'), stage('run'), stage('image')]).toEqual(['spatial', 'spatial', 'runs', 'images']);
});
