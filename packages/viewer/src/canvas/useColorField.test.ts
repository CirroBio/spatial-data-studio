import { expect, it } from 'vitest';
import { colorFieldVersion } from './useColorField';

it('changes with the matrix or the layer that a gene is read from, and no other', () => {
  const versions = { 'X:': 2, 'layers:counts': 3, 'layers:log': 5, 'obs:leiden': 7 };
  expect(colorFieldVersion('X:EPCAM', versions)).toBe(2);
  expect(colorFieldVersion('layers:counts/EPCAM', versions)).toBe(3);
  expect(colorFieldVersion('layers:log/HLA-A/B', versions)).toBe(5);
  expect(colorFieldVersion('layers:raw/EPCAM', versions)).toBe(0);
  expect(colorFieldVersion('obs:leiden', versions)).toBe(7);
  expect(colorFieldVersion('', versions)).toBe(0);
});
