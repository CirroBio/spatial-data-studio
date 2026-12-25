import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { Popover } from './ui';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.restoreAllMocks());

it.each([
  ['past the left side', -94, 206, '106px'],
  ['past the right side', 353, 653, '-65px'],
  ['inside the window', 100, 400, '0px'],
])('keeps its panel in the window: %s', (_, left, right, moved) => {
  vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(600);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left, right } as DOMRect);
  const at = document.createElement('div');
  const root = createRoot(at);
  act(() => root.render(createElement(Popover, { label: 'Filter', children: () => 'Groups' })));
  act(() => at.querySelector('button')!.click());
  expect(at.querySelector<HTMLElement>('.popover-panel')!.style.translate).toBe(moved);
  act(() => root.unmount());
});
