import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { standaloneSvg } from '../figures/export';
import { SIGNIFICANCE, Volcano, type VolcanoPoint } from './Volcano';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WIDTH = 540;
const LOG2FC = { label: 'log2FC', title: 'log2 fold change' };
const point = (gene: string, logfc: number, fracA = 0.5, fracB = 0.5): VolcanoPoint => ({ gene, logfc, padj: 0.01, score: logfc, fracA, fracB });
// 180 genes that both groups have, with fold changes from -2 to 2, and 20 that one of them lacks.
const shared = Array.from({ length: 180 }, (_, i) => point(`S${i}`, -2 + (4 * i) / 179));
const oneSided = Array.from({ length: 20 }, (_, i) => (i % 2 ? point(`A${i}`, 28, 0.1, 0) : point(`B${i}`, -28, 0, 0.1)));

let at: HTMLElement;
let root: Root;
beforeEach(() => {
  at = document.body.appendChild(document.createElement('div'));
  root = createRoot(at);
});
afterEach(() => {
  act(() => root.unmount());
  at.remove();
});

function draw(points: VolcanoPoint[], cutoffs = SIGNIFICANCE, axis = LOG2FC, width = WIDTH) {
  act(() => root.render(createElement(Volcano, { points, cutoffs, axis, width, height: 400 })));
  const of = (gene: string) => [...at.querySelectorAll('title')].find((t) => t.textContent!.startsWith(`${gene}:`))!.parentElement!;
  // A point is a circle, or a triangle moved to its place.
  const x = (gene: string) => Number(of(gene).getAttribute('cx') ?? /translate\(([-\d.]+)/.exec(of(gene).getAttribute('transform')!)![1]);
  return { of, x };
}
const isBeyond = (mark: Element) => mark.tagName === 'path';

it('spreads the genes both groups have over the plot, however many one group lacks', () => {
  const { x } = draw([...shared, ...oneSided]);
  // From end to end of the genes with a fold change of -2 to 2.
  expect(x('S179') - x('S0')).toBeGreaterThan(WIDTH / 2);
});

it('draws a gene past the axis at its end, marked, and says so', () => {
  const { of, x } = draw([...shared, ...oneSided]);
  expect(isBeyond(of('A1'))).toBe(true);
  expect(isBeyond(of('B0'))).toBe(true);
  expect(isBeyond(of('S179'))).toBe(false);
  expect(x('A1')).toBeGreaterThanOrEqual(x('S179'));
  expect(x('B0')).toBeLessThanOrEqual(x('S0'));
  expect(of('A1').textContent).toContain('log2FC 28.00');
  draw(shared);
  expect(at.textContent).not.toContain('beyond the axis');
});

it('counts the triangles under the axis, since those of one p-value lie on each other', () => {
  draw([...shared, ...oneSided]);
  expect(at.textContent).toContain('20 triangles: beyond the axis');
  // As the file of a saved figure has it.
  expect(standaloneSvg(at.querySelector('svg')!)).toContain('20 triangles: beyond the axis');
  draw([...shared, oneSided[0]]);
  expect(at.textContent).toContain('1 triangle: beyond the axis');
});

it('keeps the line about the triangles whole in a narrow figure', () => {
  // The line for 511 triangles is 146 px wide in the chart's font.
  const HALF = 73;
  const line = () => Number([...at.querySelectorAll('.chart-title')].find((t) => t.textContent!.includes('beyond the axis'))!.getAttribute('x'));
  const many = Array.from({ length: 511 }, (_, i) => point(`A${i}`, 28, 0.1, 0));
  for (const width of [150, 180, 198]) {
    draw([...shared, ...many], SIGNIFICANCE, LOG2FC, width);
    expect(line() + HALF).toBeLessThanOrEqual(width);
    expect(line() - HALF).toBeGreaterThanOrEqual(0);
  }
  // With room for it, under the axis title.
  draw([...shared, ...many]);
  expect(line()).toBe(Number([...at.querySelectorAll('.chart-title')].find((t) => t.textContent === 'log2 fold change')!.getAttribute('x')));
});

it('places every gene the axis has room for at its own value', () => {
  // The axis is widened to a round number, past the bulk of the genes.
  const { of, x } = draw([...Array.from({ length: 199 }, (_, i) => point(`S${i}`, i % 2 ? 3.4 : -3.4)), point('Far', 4.7)]);
  expect(isBeyond(of('Far'))).toBe(false);
  expect((x('Far') - x('S0')) / (x('S1') - x('S0'))).toBeCloseTo((4.7 + 3.4) / 6.8, 2);
});

it('spans every gene when none is in both groups', () => {
  const { x } = draw(oneSided);
  expect(x('A1') - x('B0')).toBeGreaterThan(WIDTH / 2);
});

it('counts every gene toward the axis for a difference in mean', () => {
  const lacking = Array.from({ length: 100 }, (_, i) => point(`D${i}`, 2.5, 0.4, 0));
  const { of } = draw([...shared.map((p) => ({ ...p, logfc: p.logfc / 4 })), ...lacking], { ...SIGNIFICANCE, logfc: 0 }, { label: 'Difference', title: 'difference in mean' });
  expect(isBeyond(of('D0'))).toBe(false);
});

it('draws an outlying difference in mean past the axis too', () => {
  const { of } = draw([...Array.from({ length: 200 }, (_, i) => point(`S${i}`, (i - 100) / 1000)), point('Far', 9)], { ...SIGNIFICANCE, logfc: 0 }, { label: 'Difference', title: 'difference in mean' });
  expect(isBeyond(of('Far'))).toBe(true);
  expect(at.textContent).toContain('1 triangle: beyond the axis');
});
