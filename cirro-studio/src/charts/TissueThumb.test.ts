import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { worldToPixelAffine, type Affine } from '@cirrobio/spatial-viewer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlipOrthographicView } from '../../../packages/viewer/src/canvas/FlipOrthographicView';
import { whereHigh } from '../analysis/patterns';
import { asSeen, TissueThumb, tissueOf, type Tissue } from './TissueThumb';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COLOR = '#ff0000';
const THUMB_W = 100;

// An L of cells, one arm up y and a longer one along x: where the ends of its two arms are
// tells every turn and mirror of it apart.
const cells: [number, number][] = [];
for (let y = 0; y <= 60; y += 1) for (let x = 0; x <= 10; x += 1) cells.push([1000 + x, 500 + y]);
for (let y = 0; y <= 10; y += 1) for (let x = 11; x <= 80; x += 1) cells.push([1000 + x, 500 + y]);
const ENDS = { 'along x': (cell: number) => cells[cell][0] > 1070, 'up y': (cell: number) => cells[cell][1] > 550 };
type End = (cell: number) => boolean;
const section = tissueOf(Float32Array.from(cells.flat()));

// An image scanned a quarter turn round and mirrored from the cells' frame, at 0.5 units
// a pixel: only its alignment says which way up the tissue view is.
const TURNED: Affine = [0, 0.5, 900, 0.5, 0, 400];

type Extent = { left: number; right: number; top: number; bottom: number };

/** What holds the points, as shares of what holds all of them: 0 left and top, 1 right and bottom. */
function extentWithin(points: [number, number][], all: [number, number][]): Extent {
  const range = (ps: [number, number][], i: 0 | 1) => [Math.min(...ps.map((p) => p[i])), Math.max(...ps.map((p) => p[i]))];
  const share = (i: 0 | 1) => {
    const [lo, hi] = range(all, i);
    return range(points, i).map((v) => (v - lo) / (hi - lo));
  };
  const [left, right] = share(0);
  const [top, bottom] = share(1);
  return { left, right, top, bottom };
}

/** Where the tissue view puts the end of an arm within the section. */
function onTheTissueView(end: End, invertX: boolean, invertY: boolean, worldToImage: Affine | null): Extent {
  const viewport = new FlipOrthographicView({ id: 'main', flipX: invertX, flipY: invertY })
    .makeViewport({ width: 400, height: 400, viewState: { target: [0, 0, 0], zoom: 0 } as never })!;
  const [a, b, c, d, e, f] = worldToImage ?? [1, 0, 0, 0, 1, 0];
  const at = cells.map(([x, y]) => viewport.project([a * x + b * y + c, d * x + e * y + f]) as [number, number]);
  return extentWithin(at.filter((_, i) => end(i)), at);
}

/** Where the thumbnail paints the end of an arm within the section, from its pixels. */
function onTheThumbnail(end: End, tissue: Tissue): Extent {
  let image: ImageData | null = null;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ putImageData: (i: ImageData) => { image = i; } } as never);
  const root = createRoot(document.createElement('div'));
  act(() => root.render(createElement(TissueThumb, { tissue, paint: { kind: 'group', member: end, color: COLOR }, width: THUMB_W, label: 'Where it is' })));
  act(() => root.unmount());
  const { data, width } = image!;
  const drawn: [number, number][] = [];
  const red: [number, number][] = [];
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    const at: [number, number] = [(i / 4) % width, Math.floor(i / 4 / width)];
    drawn.push(at);
    if (data[i] === 255 && data[i + 1] === 0) red.push(at);
  }
  return extentWithin(red, drawn);
}

afterEach(() => vi.restoreAllMocks());

describe('a tissue thumbnail', () => {
  for (const [frame, worldToImage] of [['no image', null], ['an image turned from the cells', worldToPixelAffine(TURNED)]] as const) {
    for (const [invertX, invertY] of [[false, false], [true, false], [false, true], [true, true]]) {
      it(`is the same way round as the tissue view: ${frame}, invert x ${invertX}, invert y ${invertY}`, () => {
        const seen = asSeen(section, { invert_x: invertX, invert_y: invertY }, worldToImage);
        for (const [arm, end] of Object.entries(ENDS)) {
          const view = onTheTissueView(end, invertX, invertY, worldToImage);
          const thumb = onTheThumbnail(end, seen);
          for (const side of ['left', 'right', 'top', 'bottom'] as const) expect(Math.abs(thumb[side] - view[side]), `${arm}, ${side}`).toBeLessThan(0.1);
        }
      });
    }
  }

  it('is described the way it is drawn', () => {
    const high = Float32Array.from(cells, (_, i) => (ENDS['along x'](i) ? 1 : 0));
    const words = (invert_x: boolean, invert_y: boolean) => whereHigh(high, asSeen(section, { invert_x, invert_y }, null));
    expect(words(false, false)).toBe('highest toward the bottom right');
    expect(words(true, false)).toBe('highest toward the bottom left');
    expect(words(false, true)).toBe('highest toward the top right');
  });
});
