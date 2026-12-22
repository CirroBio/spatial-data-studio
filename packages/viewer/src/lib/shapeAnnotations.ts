// Geometry helpers for the shape-annotation editor: building a shape's initial
// geometry from a drag/click interaction, computing its edit-handle positions,
// applying a handle drag back into geometry, and turning any shape kind into a
// flat outline for rendering (mirrors the polygon-approximation approach the
// backend uses for its `sdata.shapes["annotations"]` geometry column).
import type { ShapeGeometry, ShapeKind } from '../schemas/annotations';
import type { ElementInventory } from '../data/types';

type Point = [number, number];

// The shapes element drawn annotations are persisted into. Mirrors
// backend/app/sessions/shape_annotations.py ELEMENT. Every annotation is stored as a
// Polygon (ShapesModel takes no other geometry), so it satisfies every "is this
// polygonal?" test in the app; anything enumerating cell-boundary sets has to exclude
// it by name or a user's own arrows and boxes get drawn as if they were cell outlines.
export const SHAPE_ANNOTATIONS_ELEMENT = 'annotations';

/** The shape sets a canvas can draw as cell boundaries: the polygonal ones, less the
 * annotations element. Nuclei come last, since a canvas defaults to the first set.
 * Mirrors `transport/geometry.py:draws_nuclei`. */
export function boundarySets(inventory: ElementInventory): ElementInventory['shapes'] {
  const drawsNuclei = (name: string) => Number(/nucle/i.test(name));
  return inventory.shapes
    .filter((s) => s.name !== SHAPE_ANNOTATIONS_ELEMENT
      && s.geometry.some((g) => g === 'Polygon' || g === 'MultiPolygon'))
    .sort((a, b) => drawsNuclei(a.name) - drawsNuclei(b.name));
}

const ELLIPSE_SEGMENTS = 64;

// Id of the synthetic rotate handle (distinct from the numeric vertex-handle ids
// and the ellipse's center/radius handles).
export const ROTATE_HANDLE_ID = 'rotate';
// How far past the shape's edge the rotate handle floats, as a fraction of the
// shape's radius — proportional so it stays a consistent visual distance at any zoom.
const ROTATE_HANDLE_GAP = 0.3;
// A text label's rotate handle floats this many font-heights above the anchor.
// fontSize is in world units, so this offset is world-space too and tracks the
// glyph at any zoom.
const TEXT_ROTATE_HANDLE_GAP = 1.2;
// Mean glyph advance as a fraction of the font height, for sizing a text label's
// outline box. deck's TextLayer measures the real font atlas; nothing here can, so
// this is the usual sans-serif approximation — the box is an interaction affordance,
// never the rendered glyphs.
const GLYPH_ADVANCE_RATIO = 0.6;

// ---- creation --------------------------------------------------------------

/** Build a shape's geometry from a drag's down-point and current point. Not used
 * for 'polygon' (built one click at a time, see polygonFromClicks) or 'text'
 * (placed by a single click, see textGeometryAt). */
export function geometryFromDrag(tool: Exclude<ShapeKind, 'polygon' | 'text'>, p0: Point, p1: Point): ShapeGeometry {
  if (tool === 'line') {
    return { kind: 'line', vertices: [p0, p1] };
  }
  if (tool === 'ellipse') {
    // Corner-to-corner, the same reading of the drag as the box below: p0/p1 are
    // opposite corners of the bounding box and the ellipse is inscribed in it, so one
    // gesture yields an ellipse and a box of identical extent. Anchoring the centre at
    // the down-point instead grew the ellipse behind the cursor to twice the box's
    // size — and since the live preview renders whatever this returns
    // (buildDragPreviewLayers -> shapeOutline), that oversized shape is what the user
    // was already watching, so the committed shape was consistent but the gesture wasn't.
    return {
      kind: 'ellipse',
      center: [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2],
      radiusX: Math.abs(p1[0] - p0[0]) / 2,
      radiusY: Math.abs(p1[1] - p0[1]) / 2,
      rotation: 0,
    };
  }
  // box: p0/p1 are opposite corners of an axis-aligned rectangle
  const [x0, y0] = p0;
  const [x1, y1] = p1;
  return { kind: 'box', vertices: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] };
}

/** Close the click-collected draft into a polygon. Needs at least 3 vertices; the
 * ring is closed implicitly (last vertex connects back to the first). */
export function polygonFromClicks(vertices: Point[]): ShapeGeometry | null {
  return vertices.length >= 3 ? { kind: 'polygon', vertices } : null;
}

// ---- rendering outline ------------------------------------------------------

function ellipseToPolygon(
  center: Point, radiusX: number, radiusY: number, rotation: number, segments = ELLIPSE_SEGMENTS
): Point[] {
  const cosR = Math.cos(rotation), sinR = Math.sin(rotation);
  const pts: Point[] = [];
  for (let i = 0; i < segments; i++) {
    const t = (2 * Math.PI * i) / segments;
    const x = radiusX * Math.cos(t), y = radiusY * Math.sin(t);
    pts.push([x * cosR - y * sinR + center[0], x * sinR + y * cosR + center[1]]);
  }
  return pts;
}

/** Flat point list for rendering: 2 points (open path) for a line, a closed ring
 * for box/polygon, a polygon approximation for an ellipse, or the glyph box for text. */
export function shapeOutline(geometry: ShapeGeometry): Point[] {
  if (geometry.kind === 'ellipse') {
    return ellipseToPolygon(geometry.center, geometry.radiusX, geometry.radiusY, geometry.rotation);
  }
  if (geometry.kind === 'text') {
    // Text draws through its own TextLayer, but every consumer of an outline treats it
    // as a ring and closes it — a single point closed into [p, p] is a zero-length path
    // that renders nothing while a label's handle is being dragged. The glyph box is the
    // well-formed answer: fontSize is the world-space glyph height and the label is
    // anchored at its middle/center, so the box is centred on the anchor and rotates
    // with it.
    const { position, fontSize, rotation, text } = geometry;
    const halfH = fontSize / 2;
    const halfW = (Math.max(text.length, 1) * fontSize * GLYPH_ADVANCE_RATIO) / 2;
    const corners: Point[] = [[-halfW, -halfH], [halfW, -halfH], [halfW, halfH], [-halfW, halfH]];
    return corners.map(([dx, dy]) => rotatePoint([position[0] + dx, position[1] + dy], position, rotation));
  }
  return geometry.vertices as Point[];
}

// ---- centroid / rotation -----------------------------------------------------

function centroidOf(points: Point[]): Point {
  let sx = 0, sy = 0;
  for (const [x, y] of points) { sx += x; sy += y; }
  return [sx / points.length, sy / points.length];
}

/** Translate a whole shape by (dx, dy) in world units — moves every vertex, an
 * ellipse's center, or a text label's anchor while leaving size/rotation intact. */
export function translateGeometry(geometry: ShapeGeometry, dx: number, dy: number): ShapeGeometry {
  const shift = (p: Point): Point => [p[0] + dx, p[1] + dy];
  if (geometry.kind === 'ellipse') return { ...geometry, center: shift(geometry.center) };
  if (geometry.kind === 'text') return { ...geometry, position: shift(geometry.position) };
  const moved = (geometry.vertices as Point[]).map(shift);
  if (geometry.kind === 'line') return { ...geometry, vertices: moved as [Point, Point] };
  if (geometry.kind === 'box') return { ...geometry, vertices: moved as [Point, Point, Point, Point] };
  return { ...geometry, vertices: moved }; // polygon: free-form ring
}

/** Rotation pivot: an ellipse's center, a text label's anchor, or a
 * polygon/line's vertex centroid. */
export function shapeCentroid(geometry: ShapeGeometry): Point {
  if (geometry.kind === 'ellipse') return geometry.center;
  if (geometry.kind === 'text') return geometry.position;
  return centroidOf(geometry.vertices as Point[]);
}

/** `p` rotated by `angle` radians about `pivot`. Shared with the geometric
 * selection shapes (lib/selectionShapes), which are centre-parametrized the same way
 * an ellipse annotation is. */
export function rotatePoint(p: Point, pivot: Point, angle: number): Point {
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const dx = p[0] - pivot[0], dy = p[1] - pivot[1];
  return [pivot[0] + dx * cos - dy * sin, pivot[1] + dx * sin + dy * cos];
}

/** Rotate-handle position for a shape described by a centre and two half-extents —
 * an ellipse annotation, or any geometric selection shape (lib/selectionShapes). It
 * floats off the shape's own +Y axis, proportionally to its size. */
export function centeredRotateHandle(center: Point, radiusX: number, radiusY: number, rotation: number): Point {
  const offset = radiusY + ROTATE_HANDLE_GAP * Math.max(radiusX, radiusY);
  return rotatePoint([center[0], center[1] + offset], center, rotation);
}

/** World position of the rotate handle. It floats off the shape along an axis
 * that co-rotates with the geometry (an ellipse's own +Y axis; a polygon's edge
 * normal; a text label's own +Y, offset by font-height) so dragging it maps
 * cleanly to an angle about the centroid. All offsets are world-space. */
function rotateHandlePosition(geometry: ShapeGeometry): Point {
  if (geometry.kind === 'text') {
    const { position, fontSize, rotation } = geometry;
    const offset = fontSize * TEXT_ROTATE_HANDLE_GAP;
    return rotatePoint([position[0], position[1] + offset], position, rotation);
  }
  if (geometry.kind === 'ellipse') {
    const { center, radiusX, radiusY, rotation } = geometry;
    return centeredRotateHandle(center, radiusX, radiusY, rotation);
  }
  const verts = geometry.vertices as Point[];
  const c = centroidOf(verts);
  const [x0, y0] = verts[0], [x1, y1] = verts[1];
  const elen = Math.hypot(x1 - x0, y1 - y0) || 1;
  const perp: Point = [-(y1 - y0) / elen, (x1 - x0) / elen]; // unit normal to the first edge
  const spans = verts.map((v) => (v[0] - c[0]) * perp[0] + (v[1] - c[1]) * perp[1]);
  const maxSpan = Math.max(...spans), minSpan = Math.min(...spans);
  // Extend past whichever side reaches farther so the handle always sits outside.
  const dir: Point = -minSpan > maxSpan ? [-perp[0], -perp[1]] : perp;
  const extent = Math.max(maxSpan, -minSpan);
  const halfSpan = Math.max(...verts.map((v) => Math.hypot(v[0] - c[0], v[1] - c[1])));
  const offset = extent + ROTATE_HANDLE_GAP * halfSpan;
  return [c[0] + dir[0] * offset, c[1] + dir[1] * offset];
}

// ---- edit handles ------------------------------------------------------------

export interface ShapeHandle {
  id: string;
  position: Point;
}

/** Handle positions for the selected shape's edit overlay. Vertex handles for
 * line/box/polygon (one per vertex, id = vertex index); center + two
 * axis-radius handles for an ellipse. Line/box/polygon/ellipse also get a
 * rotate handle (id = ROTATE_HANDLE_ID) floating off the edge — dragging it
 * spins the whole shape about its centroid (ellipse via its `rotation` field,
 * polygons/lines by rotating their vertices). A text label gets a move handle at
 * its anchor (id 'center') plus a rotate handle. */
export function shapeHandles(geometry: ShapeGeometry): ShapeHandle[] {
  if (geometry.kind === 'text') {
    return [
      { id: 'center', position: geometry.position },
      { id: ROTATE_HANDLE_ID, position: rotateHandlePosition(geometry) },
    ];
  }
  const base: ShapeHandle[] = geometry.kind === 'ellipse'
    ? [
        { id: 'center', position: geometry.center },
        { id: 'radiusX', position: rotatePoint([geometry.center[0] + geometry.radiusX, geometry.center[1]], geometry.center, geometry.rotation) },
        { id: 'radiusY', position: rotatePoint([geometry.center[0], geometry.center[1] + geometry.radiusY], geometry.center, geometry.rotation) },
      ]
    // A vertex handle's position is the stored vertex itself, not a copy: every consumer
    // (the handle overlay's layers, the drag hit test) only reads it, and every edit path
    // here rebuilds the vertex array through `map`, so no handle can write into geometry.
    : geometry.vertices.map((v, i) => ({ id: String(i), position: v as Point }));
  return [...base, { id: ROTATE_HANDLE_ID, position: rotateHandlePosition(geometry) }];
}

/** Apply a handle drag (identified by `shapeHandles`' handle id) to `newPos`,
 * returning updated geometry. */
export function applyHandleDrag(geometry: ShapeGeometry, handleId: string, newPos: Point): ShapeGeometry {
  if (geometry.kind === 'text') {
    if (handleId === ROTATE_HANDLE_ID) {
      const pivot = geometry.position;
      const handle = rotateHandlePosition(geometry); // magnitude irrelevant; direction encodes the current angle
      const delta = Math.atan2(newPos[1] - pivot[1], newPos[0] - pivot[0])
        - Math.atan2(handle[1] - pivot[1], handle[0] - pivot[0]);
      return { ...geometry, rotation: geometry.rotation + delta };
    }
    if (handleId !== 'center') throw new Error(`unknown text handle '${handleId}'`);
    return { ...geometry, position: newPos };
  }
  if (handleId === ROTATE_HANDLE_ID) {
    const pivot = shapeCentroid(geometry);
    const handle = rotateHandlePosition(geometry);
    const delta = Math.atan2(newPos[1] - pivot[1], newPos[0] - pivot[0])
      - Math.atan2(handle[1] - pivot[1], handle[0] - pivot[0]);
    if (geometry.kind === 'ellipse') {
      return { ...geometry, rotation: geometry.rotation + delta };
    }
    const rotated = (geometry.vertices as Point[]).map((v) => rotatePoint(v, pivot, delta));
    if (geometry.kind === 'line') return { ...geometry, vertices: rotated as [Point, Point] };
    if (geometry.kind === 'box') return { ...geometry, vertices: rotated as [Point, Point, Point, Point] };
    return { ...geometry, vertices: rotated }; // polygon
  }
  if (geometry.kind === 'ellipse') {
    if (handleId === 'center') return { ...geometry, center: newPos };
    if (handleId !== 'radiusX' && handleId !== 'radiusY') {
      throw new Error(`unknown ellipse handle '${handleId}'`);
    }
    // Project the drag into the ellipse's own (unrotated) frame so a radius
    // handle tracks along its rotated axis rather than the world X/Y axis.
    const local = rotatePoint(newPos, geometry.center, -geometry.rotation);
    if (handleId === 'radiusX') {
      return { ...geometry, radiusX: Math.abs(local[0] - geometry.center[0]) };
    }
    return { ...geometry, radiusY: Math.abs(local[1] - geometry.center[1]) };
  }
  // Vertex handles are keyed by vertex index. Every id reaching here comes from
  // `shapeHandles`, so anything else is a wiring bug. It throws rather than falling
  // through as a drag that changes nothing, which the user could only read as a dead
  // handle.
  const vertices = geometry.vertices as Point[];
  const i = Number(handleId);
  if (!Number.isInteger(i) || i < 0 || i >= vertices.length) {
    throw new Error(`unknown ${geometry.kind} handle '${handleId}'`);
  }
  const moved = vertices.map((v, idx) => (idx === i ? newPos : v));
  if (geometry.kind === 'line') return { ...geometry, vertices: moved as [Point, Point] };
  if (geometry.kind === 'box') return { ...geometry, vertices: moved as [Point, Point, Point, Point] };
  return { ...geometry, vertices: moved }; // polygon
}

// ---- arrowheads --------------------------------------------------------------

/** Triangle polygon for an arrowhead at `tip`, pointing away from `from`. The tip
 * vertex is the caller's own point (a line's stored endpoint), not a copy — the
 * triangle only ever feeds a PolygonLayer accessor, which reads it into an attribute
 * buffer. */
export function arrowheadTriangle(from: Point, tip: Point, size: number): Point[] {
  const dx = tip[0] - from[0], dy = tip[1] - from[1];
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;   // unit vector along the line, toward tip
  const px = -uy, py = ux;               // perpendicular unit vector
  const backX = tip[0] - ux * size, backY = tip[1] - uy * size;
  return [
    tip,
    [backX + px * size * 0.5, backY + py * size * 0.5],
    [backX - px * size * 0.5, backY - py * size * 0.5],
  ];
}
