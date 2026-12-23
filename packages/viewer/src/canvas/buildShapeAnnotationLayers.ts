import { PolygonLayer, PathLayer, ScatterplotLayer, TextLayer } from '@deck.gl/layers';
import { PathStyleExtension } from '@deck.gl/extensions';
import type { PathStyleExtensionProps } from '@deck.gl/extensions';
import type { Layer } from '@deck.gl/core';
import type { Matrix4 } from '@math.gl/core';
import type { ShapeAnnotation, ShapeGeometry } from '../schemas/annotations';
import { shapeOutline, arrowheadTriangle, ROTATE_HANDLE_ID, type ShapeHandle } from '../lib/shapeAnnotations';
import { hexToRgb } from './colorUtils';

type Point = [number, number];

// UI overlays must render on top regardless of the cell scatter's depth trick
// (same OVERLAY_PARAMS used by the lasso selection layers in SpatialCanvas).
const OVERLAY_PARAMS = { depthCompare: 'always' as const, depthWriteEnabled: false };

function dashArray(dash: ShapeAnnotation['stroke']['dash']): [number, number] {
  if (dash === 'dashed') return [4, 3];
  if (dash === 'dotted') return [1, 2];
  return [0, 0];
}

interface ShapeLayerOptions {
  // World->pixel transform when the canvas is in image-pixel space (undefined = world).
  modelMatrix?: Matrix4;
  // Only while the shapes are being edited: with a pickable layer on the canvas, every
  // pointer move draws a picking pass and waits to read it back from the GPU.
  pickable: boolean;
}

// Persisted shape annotations draw in three parts, in this order: fills and strokes,
// arrowheads, text labels. They are built apart because only the arrowheads depend on the
// zoom. All render whenever shapes exist, independent of whether the Annotations tab (and
// its edit interactions) is active.

/** Fill polygons and stroke paths. */
export function buildShapeOutlineLayers(shapes: ShapeAnnotation[], { modelMatrix, pickable }: ShapeLayerOptions): Layer[] {
  const layers: Layer[] = [];

  const filled = shapes.filter((s) => s.fill?.enabled);
  if (filled.length) {
    layers.push(new PolygonLayer<typeof filled[number]>({
      id: 'shape-fill',
      data: filled,
      getPolygon: (d) => shapeOutline(d.geometry),
      getFillColor: (d) => [...hexToRgb(d.fill!.color), Math.round(d.fill!.alpha * 255)],
      filled: true,
      stroked: false,
      pickable,
      parameters: OVERLAY_PARAMS, modelMatrix,
    }));
  }

  // A text label has no stroked outline (it renders via buildShapeTextLayers).
  const stroked = shapes.filter((s) => s.geometry.kind !== 'text');
  if (stroked.length) {
    layers.push(new PathLayer<typeof stroked[number], PathStyleExtensionProps<typeof stroked[number]>>({
      id: 'shape-stroke',
      data: stroked,
      getPath: (d) => (d.geometry.kind === 'line' ? shapeOutline(d.geometry) : [...shapeOutline(d.geometry), shapeOutline(d.geometry)[0]]),
      getColor: (d) => [...hexToRgb(d.stroke.color), 255],
      getWidth: (d) => d.stroke.width,
      getDashArray: (d) => dashArray(d.stroke.dash),
      widthUnits: 'pixels',
      pickable,
      parameters: OVERLAY_PARAMS, modelMatrix,
      extensions: [new PathStyleExtension({ dash: true })],
    }));
  }
  return layers;
}

/** Arrowhead markers. `unitsPerPixel` (world units per screen pixel at the current zoom)
 * converts each arrow's pixel size into the world-space triangle geometry, so the
 * arrowhead stays a constant on-screen size like the stroke width — the triangle is
 * world-space geometry that goes through `modelMatrix`. */
export function buildArrowheadLayers(shapes: ShapeAnnotation[], unitsPerPixel: number, modelMatrix?: Matrix4): Layer[] {
  const arrowheads: { id: string; points: Point[]; color: [number, number, number] }[] = [];
  for (const s of shapes) {
    if (s.geometry.kind !== 'line') continue;
    const [v0, v1] = s.geometry.vertices;
    const size = s.stroke.arrowSize * unitsPerPixel;
    const color = hexToRgb(s.stroke.color);
    if (s.stroke.arrowEnd) arrowheads.push({ id: `${s.id}-end`, points: arrowheadTriangle(v0, v1, size), color });
    if (s.stroke.arrowStart) arrowheads.push({ id: `${s.id}-start`, points: arrowheadTriangle(v1, v0, size), color });
  }
  if (!arrowheads.length) return [];
  return [new PolygonLayer<typeof arrowheads[number]>({
    id: 'shape-arrowheads',
    data: arrowheads,
    getPolygon: (d) => d.points,
    getFillColor: (d) => [...d.color, 255],
    filled: true,
    stroked: false,
    pickable: false,
    parameters: OVERLAY_PARAMS, modelMatrix,
  })];
}

/** Text labels. `radiusScale` (common units per world unit, = 1 without an image)
 * converts the world-space text size into the pixel-space common frame, since `sizeUnits:
 * 'common'` is applied post-projection and bypasses `modelMatrix` (mirrors the
 * point-radius conversion in buildSpotLayer). */
export function buildShapeTextLayers(shapes: ShapeAnnotation[], radiusScale: number, { modelMatrix, pickable }: ShapeLayerOptions): Layer[] {
  const texts = shapes.filter((s) => s.geometry.kind === 'text');
  if (!texts.length) return [];
  return [new TextLayer<typeof texts[number]>({
    id: 'shape-text',
    data: texts,
    getPosition: (d) => (d.geometry.kind === 'text' ? d.geometry.position : [0, 0]),
    getText: (d) => (d.geometry.kind === 'text' ? d.geometry.text : ''),
    getSize: (d) => (d.geometry.kind === 'text' ? d.geometry.fontSize * radiusScale : 16),
    // Stored rotation is radians CW about the anchor (world/screen y is down here);
    // TextLayer getAngle is degrees CCW, hence the negation.
    getAngle: (d) => (d.geometry.kind === 'text' ? -(d.geometry.rotation * 180) / Math.PI : 0),
    getColor: (d) => [...hexToRgb(d.stroke.color), 255],
    // World-space size (fontSize is stored in world units, scaled to the common
    // frame by radiusScale): the label keeps a constant span relative to the image
    // and scales with zoom, unlike the pixel-constant stroke/arrowheads above.
    sizeUnits: 'common',
    getTextAnchor: 'middle',
    getAlignmentBaseline: 'center',
    characterSet: 'auto', // render whatever characters the user typed
    pickable,
    parameters: OVERLAY_PARAMS, modelMatrix,
  })];
}

/** Edit-handle overlay for a shape being edited: a connector arm from its centroid out
 * to the green rotate handle, then the round vertex/radius/rotate handles on top. Shared
 * by the shape-annotation editor (handles from `shapeHandles`) and the geometric
 * cell-selection shapes (from `selectionShapeHandles`), which are edited the same way but
 * live in a different overlay — hence the caller-supplied `idPrefix`. */
export function buildShapeHandleLayer(
  handles: ShapeHandle[],
  centroid: Point,
  { idPrefix, modelMatrix }: { idPrefix: string; modelMatrix?: Matrix4 },
): Layer[] {
  if (!handles.length) return [];
  const layers: Layer[] = [];

  const rotateHandle = handles.find((h) => h.id === ROTATE_HANDLE_ID);
  if (rotateHandle) {
    layers.push(new PathLayer<Point[]>({
      id: `${idPrefix}-rotate-arm`,
      data: [[centroid, rotateHandle.position]],
      getPath: (d) => d,
      getColor: [56, 178, 88, 200],
      getWidth: 1.5,
      widthUnits: 'pixels',
      pickable: false,
      parameters: OVERLAY_PARAMS, modelMatrix,
    }));
  }

  layers.push(new ScatterplotLayer<ShapeHandle>({
    id: `${idPrefix}-handles`,
    data: handles,
    getPosition: (d) => d.position,
    getFillColor: (d) => (d.id === ROTATE_HANDLE_ID ? [56, 178, 88, 255] : [255, 255, 255, 255]),
    getLineColor: [51, 136, 255, 255],
    stroked: true,
    lineWidthUnits: 'pixels',
    getLineWidth: 2,
    getRadius: 5,
    radiusUnits: 'pixels',
    pickable: true,
    parameters: OVERLAY_PARAMS, modelMatrix,
  }));

  return layers;
}

/** Live preview layers for an in-progress drag (creating a shape, or dragging an
 * existing shape's handle) — rendered from local component state, never
 * persisted directly. */
export function buildDragPreviewLayers(geometry: ShapeGeometry, modelMatrix?: Matrix4): Layer[] {
  const outline = shapeOutline(geometry);
  const closed = geometry.kind === 'line' ? outline : [...outline, outline[0]];
  return [
    new PathLayer<Point[]>({
      id: 'shape-drag-preview',
      data: [closed],
      getPath: (d) => d,
      getColor: [51, 136, 255, 220],
      getWidth: 2,
      widthUnits: 'pixels',
      parameters: OVERLAY_PARAMS, modelMatrix,
    }),
  ];
}
