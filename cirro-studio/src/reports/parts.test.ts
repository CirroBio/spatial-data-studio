import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { makeTable } from 'apache-arrow';
import { worldToPixelAffine, type Affine, type CheckpointHandle } from '@cirrobio/spatial-viewer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlipOrthographicView } from '../../../packages/viewer/src/canvas/FlipOrthographicView';
import { whereHigh } from '../analysis/patterns';
import { asSeen, tissueOf } from '../charts/TissueThumb';
import { updateEncoding } from '../item/displayState';
import type { Workbench } from '../workbench/workbench';
import { GroupCard, useTissue } from './parts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COLOR = '#ff0000';

// A bar of cells up y with an arm along x a fifth of the way up it, so that no turn or
// mirror puts the arm's end, the group marked, where another does.
const cells: [number, number][] = [];
for (let y = 0; y <= 60; y += 1) for (let x = 0; x <= 10; x += 1) cells.push([1000 + x, 500 + y]);
for (let y = 8; y <= 18; y += 1) for (let x = 11; x <= 80; x += 1) cells.push([1000 + x, 500 + y]);
const marked = (cell: number) => cells[cell][0] > 1070;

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

/** Where the tissue view puts the end of the arm within the section. */
function onTheTissueView(invertX: boolean, invertY: boolean, worldToImage: Affine | null): Extent {
  const viewport = new FlipOrthographicView({ id: 'main', flipX: invertX, flipY: invertY })
    .makeViewport({ width: 400, height: 400, viewState: { target: [0, 0, 0], zoom: 0 } as never })!;
  const [a, b, c, d, e, f] = worldToImage ?? [1, 0, 0, 0, 1, 0];
  const at = cells.map(([x, y]) => viewport.project([a * x + b * y + c, d * x + e * y + f]) as [number, number]);
  return extentWithin(at.filter((_, i) => marked(i)), at);
}

/** An opened store holding the cells, whose display names an image when `alignment` gives one. */
function opened(key: string, alignment: Affine | null): Workbench {
  const encoding = { color_by: null, image_layer: alignment ? 'image' : null };
  const handle = {
    appState: { displays: [{ type: 'spatial_canvas', viewport: null, encoding }] },
    fields: { obs: [], obsm: [] },
    source: {
      getFieldData: async () => makeTable({ d0: Float32Array.from(cells, ([x]) => x), d1: Float32Array.from(cells, ([, y]) => y) }),
      getImageInfo: async () => ({ pixel_to_world: alignment, is_rgb: true }),
    },
  } as unknown as CheckpointHandle;
  return { key, handle } as unknown as Workbench;
}

/** A report's card of the end of the arm, reading its tissue as every report does. */
function Card({ wb }: { wb: Workbench }) {
  const tissue = useTissue(wb, 'obsm:spatial');
  return createElement(GroupCard, {
    label: 'End', color: COLOR, size: 1, share: '1%', unit: 'cell', tissue, paint: { kind: 'group', member: marked, color: COLOR }, detail: null, children: null,
  });
}

/** Where a report's map paints the end of the arm within the section, from its pixels, once
 * the open store's axes are inverted. */
async function onTheReport(wb: Workbench, invertX: boolean, invertY: boolean): Promise<Extent> {
  let image: ImageData | null = null;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ putImageData: (i: ImageData) => { image = i; } } as never);
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Card, { wb })));
  await vi.waitFor(() => act(async () => expect(image).not.toBeNull()));
  act(() => updateEncoding(wb.key, 'spatial', { invert_x: invertX, invert_y: invertY }));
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

describe('a report map', () => {
  for (const [frame, alignment] of [['no image', null], ['an image turned from the cells', TURNED]] as const) {
    for (const [invertX, invertY] of [[false, false], [true, false], [false, true], [true, true]]) {
      it(`is the same way round as the tissue view: ${frame}, invert x ${invertX}, invert y ${invertY}`, async () => {
        const wb = opened(`${frame} ${invertX} ${invertY}`, alignment);
        const view = onTheTissueView(invertX, invertY, alignment && worldToPixelAffine(alignment));
        const map = await onTheReport(wb, invertX, invertY);
        for (const side of ['left', 'right', 'top', 'bottom'] as const) expect(Math.abs(map[side] - view[side]), side).toBeLessThan(0.1);
      });
    }
  }

  it('is described the way it is drawn', () => {
    const high = Float32Array.from(cells, (_, i) => (marked(i) ? 1 : 0));
    const words = (invert_x: boolean, invert_y: boolean) => whereHigh(high, asSeen(tissueOf(Float32Array.from(cells.flat())), { invert_x, invert_y }, null));
    expect(words(false, false)).toBe('highest toward the bottom right');
    expect(words(true, false)).toBe('highest toward the bottom left');
    expect(words(false, true)).toBe('highest toward the top right');
  });
});
