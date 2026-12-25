import { PointCloudLayer } from '@deck.gl/layers';
import { LayerExtension } from '@deck.gl/core';
import type { Layer, BinaryAttribute } from '@deck.gl/core';
import type { Matrix4 } from '@math.gl/core';
import type { ScatterPositions } from './useArrowPositions';
import { MarkerScatterplotLayer, type PointMarker } from './markerScatterplot';

interface SpotStyle {
  pointSize: number;
  opacity: number;
  is3d?: boolean;
  marker?: PointMarker;  // 2D glyph shape; defaults to circle (ignored in 3D)
  // World->pixel transform when the canvas is in image-pixel space (see SpatialCanvas);
  // undefined = world space (identity). Positions stay in world coords; deck applies this.
  modelMatrix?: Matrix4;
  // Multiplier turning the world-unit point radius into the layer's common frame. In
  // pixel space that's px-per-world-unit; 1 in world space. (2D only; 3D size is in px.)
  radiusScale?: number;
}

// Mean inter-point spacing sqrt(area / n) — the characteristic cell diameter,
// used both to scale the point radius and (in useCanvasViewState) to decide when a
// cell is big enough on screen to fetch its polygon outline.
//
// 0 when there is no table to measure: a 0-row table leaves `useArrowPositions` bounds at
// +/-Infinity, whose extents multiply to an infinite area and an infinite spacing — and
// `shapesFetchZoomThreshold(Infinity)` is -Infinity, so the boundary fetch fired at every
// zoom level for a table with nothing in it. Callers already read 0 as "no spacing known".
export function estimateMeanSpacing(positions: ScatterPositions): number {
  const b = positions.bounds;
  const area = (b.d0max - b.d0min) * (b.d1max - b.d1min);
  if (!positions.numRows || !Number.isFinite(area)) return 0;
  return Math.sqrt(Math.max(1, area) / positions.numRows);
}

// World-space radius for a given point_size, scaled to the mean inter-point
// spacing so a size looks the same across datasets.
export function pointWorldRadius(positions: ScatterPositions, pointSize: number): number {
  return (pointSize / 8) * estimateMeanSpacing(positions);
}

// Overlap-merge for the 2D scatter: one injected fragment line writes gl_FragDepth
// from the fragment's distance to its glyph center, so with the depth test on the
// nearest centroid wins each overlapping pixel. Drawn in two passes sharing the
// depth buffer so each pixel composites exactly once, independent of instance draw
// order — same-color overlaps keep a single point's color+alpha instead of stacking
// translucent layers (which darkens overlaps at opacity < 1), and touching cells of
// one color read as a gap-free region (the nearest centroid fills every covered pixel).
//   1. depth pre-pass — opacity 0 (fragments write depth but contribute no color,
//      since the glyph has no alpha discard), depthWrite on, compare 'less'.
//   2. color pass — depthWrite off, compare 'less-equal', so only the nearest
//      glyph's fragment survives.
// unitPosition is the quad-local coordinate in [-1, 1]; length(...) is the radial
// distance from center (clamped for square/hexagon corners past 1), a monotonic
// depth proxy independent of absolute world coordinates. The [0, ~0.49] scale keeps
// every fragment below the cleared depth value (1.0) and below the image layers
// (drawn first with depth writes off), so the depth is purely intra-scatter.
const MERGE_DEPTH_SCALE = 0.49;

// A point of alpha 0 (a hidden cell, or one with no value) is put outside the clip space, so
// it isn't drawn: painted transparent, it would still write its depth and cut the visible
// points it overlaps. The test is on the point's own color, since the depth pre-pass draws
// every point at opacity 0.
const dropHidden = (colorAttribute: string) => `if (${colorAttribute}.a == 0.0) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);`;

class OverlapDepthExtension extends LayerExtension {
  static extensionName = 'OverlapDepthExtension';
  getShaders() {
    return {
      inject: {
        'vs:#main-end': dropHidden('instanceFillColors'),
        'fs:#main-end': `gl_FragDepth = clamp(length(unitPosition), 0.0, 1.0) * ${MERGE_DEPTH_SCALE.toFixed(2)};`,
      },
    };
  }
}

const overlapDepth = new OverlapDepthExtension();

class HiddenPointsExtension extends LayerExtension {
  static extensionName = 'HiddenPointsExtension';
  getShaders() {
    return { inject: { 'vs:#main-end': dropHidden('instanceColors') } };
  }
}

const hiddenPoints = new HiddenPointsExtension();

interface SpotData { length: number; attributes: Record<string, BinaryAttribute> }
const spotDataByColors = new WeakMap<Uint8Array, { positions: ScatterPositions; data: SpotData }>();

// The 2D layers' data, the same object for the same buffers: deck.gl uploads every
// attribute again when `data` changes identity, so a new object for each point size would
// send every cell's position and color to the GPU at each step of the slider.
function spotData(positions: ScatterPositions, colors: Uint8Array): SpotData {
  const known = spotDataByColors.get(colors);
  if (known?.positions === positions) return known.data;
  const data = {
    length: positions.numRows,
    attributes: {
      getPosition: { value: positions.positions, size: 2 },
      // A Uint8 buffer; ScatterplotLayer's instanceFillColors is a 'unorm8' attribute, so it
      // is normalized to 0..1 automatically.
      getFillColor: { value: colors, size: 4 },
    },
  };
  spotDataByColors.set(colors, { positions, data });
  return data;
}

// The points layer shared by the live spatial + embedding canvases and the
// read-only snapshot viewer. A two-pass MarkerScatterplotLayer in 2D (radius scaled
// to the mean inter-point spacing so a given point_size looks the same across
// datasets; overlaps merged rather than blended, see above) or a single
// PointCloudLayer in 3D (real depth already resolves overlaps). Distinct ids per
// class: reusing one id across a Scatterplot/PointCloud swap makes deck.gl push the
// old layer's attributes onto the new class.
export function buildSpotLayer(
  positions: ScatterPositions,
  colors: Uint8Array,
  { pointSize, opacity, is3d, marker = 'circle', modelMatrix, radiusScale = 1 }: SpotStyle,
): Layer[] {
  if (is3d) {
    // The z column is optional at the source: useArrowPositions produces a stride-2 buffer
    // whenever `d${zIndex}` doesn't resolve, so `is3d` alone does not promise three
    // components — a stale `?view=` link can ask for 3D against a 2-component obsm array,
    // and nothing between the URL and here clamps it. Declaring size 3 over that buffer
    // reads past its end. Take the stride from the buffer instead; at stride 2 the GPU
    // supplies z = 0 and the cloud renders flat, which is what the data says.
    const stride = positions.numRows ? positions.positions.length / positions.numRows : 3;
    return [new PointCloudLayer({
      id: 'points-3d',
      data: {
        length: positions.numRows,
        attributes: {
          getPosition: { value: positions.positions, size: stride },
          getColor: { value: colors, size: 4, normalized: true },
        },
      },
      pointSize: Math.max(1, pointSize),
      opacity,
      modelMatrix,
      extensions: [hiddenPoints],
      updateTriggers: { getColor: colors, getPosition: positions.positions },
    })];
  }

  const worldRadius = pointWorldRadius(positions, pointSize) * radiusScale;
  // Id carries the marker so a glyph change remounts with the reshaped shader
  // (the shape is baked in at build time; see MarkerScatterplotLayer).
  const shared = {
    markerShape: marker,
    data: spotData(positions, colors),
    getRadius: worldRadius,
    radiusUnits: 'common' as const,
    radiusMinPixels: 0.5,
    pickable: false,
    modelMatrix,
    extensions: [overlapDepth],
    updateTriggers: { getFillColor: colors, getPosition: positions.positions, getRadius: worldRadius },
  };
  return [
    new MarkerScatterplotLayer({
      ...shared,
      id: `points-2d-${marker}-depth`,
      opacity: 0,  // depth pre-pass: writes the nearest-glyph depth, no color
      parameters: { depthWriteEnabled: true, depthCompare: 'less' },
    }),
    new MarkerScatterplotLayer({
      ...shared,
      id: `points-2d-${marker}`,
      opacity,  // color pass: only the fragment matching the pre-pass depth survives
      parameters: { depthWriteEnabled: false, depthCompare: 'less-equal' },
    }),
  ];
}
