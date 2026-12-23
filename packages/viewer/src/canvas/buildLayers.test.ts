import { describe, expect, it } from 'vitest';
import { defaultFill, defaultStroke, type ShapeAnnotation } from '../schemas/annotations';
import { buildShapeOutlineLayers, buildShapeTextLayers } from './buildShapeAnnotationLayers';
import { buildSpotLayer } from './buildSpotLayer';
import type { ScatterPositions } from './useArrowPositions';

const cells = (): ScatterPositions => ({
  positions: new Float32Array([0, 0, 10, 10]), numRows: 2, bounds: { d0min: 0, d0max: 10, d1min: 0, d1max: 10 },
});

describe('buildSpotLayer', () => {
  const dataOf = (positions: ScatterPositions, colors: Uint8Array, pointSize: number, opacity = 1) =>
    buildSpotLayer(positions, colors, { pointSize, opacity }).map((l) => l.props.data);

  // deck.gl uploads every attribute again when `data` is a new object.
  it('keeps its data object while the cells and their colors are the same', () => {
    const positions = cells();
    const colors = new Uint8Array(8);
    const [first] = dataOf(positions, colors, 4);
    for (const layerData of [...dataOf(positions, colors, 9), ...dataOf(positions, colors, 4, 0.3)]) {
      expect(layerData).toBe(first);
    }
  });

  it('makes a new one for new colors or new positions', () => {
    const positions = cells();
    const colors = new Uint8Array(8);
    const [first] = dataOf(positions, colors, 4);
    expect(dataOf(positions, new Uint8Array(8), 4)[0]).not.toBe(first);
    expect(dataOf(cells(), colors, 4)[0]).not.toBe(first);
  });
});

describe('shape annotation layers', () => {
  const shapes: ShapeAnnotation[] = [
    { id: 'area', geometry: { kind: 'polygon', vertices: [[0, 0], [5, 0], [5, 5]] }, stroke: defaultStroke(), fill: defaultFill() },
    { id: 'label', geometry: { kind: 'text', position: [1, 1], text: 'Tumor', fontSize: 12, rotation: 0 }, stroke: defaultStroke() },
  ];

  it.each([true, false])('are pickable only when asked: %s', (pickable) => {
    const layers = [...buildShapeOutlineLayers(shapes, { pickable }), ...buildShapeTextLayers(shapes, 1, { pickable })];
    expect(layers.map((l) => [l.id, l.props.pickable])).toEqual([
      ['shape-fill', pickable], ['shape-stroke', pickable], ['shape-text', pickable],
    ]);
  });
});
