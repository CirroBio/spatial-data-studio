/** Ray-casting point-in-polygon test for one ring (array of [x,y] vertices). Point and
 * ring must share a coordinate space; used both for cell membership and for hit-testing
 * a pointer against a drawn selection shape. */
export function pointInRing(x: number, y: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

// How finely a ring's height is sliced: about one edge crosses a slab, however many
// vertices a drawn ring has, up to this many slabs.
const MAX_SLABS = 4096;

/** A ring's edges filed by the horizontal slabs they cross, so a point is tested against
 * the few edges level with it rather than every one. A lasso has hundreds of vertices, and
 * there are as many points as cells. */
interface RingIndex {
  ring: [number, number][];
  y0: number;
  y1: number;
  slabs: number;
  slabsPerUnit: number;
  /** Slab s holds the edges `edges[start[s]] .. edges[start[s + 1] - 1]`, an edge being
   *  named by the vertex it ends at. */
  start: Int32Array;
  edges: Int32Array;
}

function indexRing(ring: [number, number][]): RingIndex {
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const [, y] of ring) {
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const slabs = Math.min(MAX_SLABS, ring.length);
  const slabsPerUnit = y1 > y0 ? slabs / (y1 - y0) : 0;
  const index = { ring, y0, y1, slabs, slabsPerUnit };
  const start = new Int32Array(slabs + 1);
  const eachSlab = (visit: (slab: number, edge: number) => void) => {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = slabOf(index, ring[i][1]);
      const b = slabOf(index, ring[j][1]);
      for (let s = Math.min(a, b); s <= Math.max(a, b); s++) visit(s, i);
    }
  };
  eachSlab((s) => { start[s + 1]++; });
  for (let s = 0; s < slabs; s++) start[s + 1] += start[s];
  const edges = new Int32Array(start[slabs]);
  const next = start.slice(0, slabs);
  eachSlab((s, i) => { edges[next[s]++] = i; });
  return { ...index, start, edges };
}

function slabOf({ y0, slabs, slabsPerUnit }: Pick<RingIndex, 'y0' | 'slabs' | 'slabsPerUnit'>, y: number): number {
  return Math.min(slabs - 1, Math.floor((y - y0) * slabsPerUnit));
}

/** `pointInRing`, over the edges level with the point. */
function inIndexedRing(index: RingIndex, x: number, y: number): boolean {
  // Written so that NaN, a cell with no position, is outside.
  if (!(y >= index.y0 && y <= index.y1)) return false;
  const { ring, start, edges } = index;
  const slab = slabOf(index, y);
  let inside = false;
  for (let k = start[slab]; k < start[slab + 1]; k++) {
    const i = edges[k];
    const a = ring[i];
    const b = ring[i === 0 ? ring.length - 1 : i - 1];
    if ((a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

/** Row indices of the `numRows` points (a flat stride-2-or-3 [x,y,(z)] buffer, as
 * produced by useArrowPositions) that fall inside the union of `rings`. Rings and
 * points must share the same 2D coordinate space; the z of a 3-stride buffer is
 * ignored (callers that need a 3D→screen projection pre-project into a stride-2
 * screen buffer and pass screen-space rings). */
export function indicesInRings(coords: Float32Array, numRows: number, rings: [number, number][][]): number[] {
  const usable = rings.filter((r) => r.length >= 3);
  if (!usable.length || numRows === 0) return [];
  const stride = coords.length / numRows;
  const indexed = usable.map(indexRing);
  const out: number[] = [];
  for (let i = 0; i < numRows; i++) {
    const x = coords[i * stride];
    const y = coords[i * stride + 1];
    if (indexed.some((r) => inIndexedRing(r, x, y))) out.push(i);
  }
  return out;
}

/** Count of points inside the union of `rings` (see indicesInRings). */
export function countPointsInRings(coords: Float32Array, numRows: number, rings: [number, number][][]): number {
  return indicesInRings(coords, numRows, rings).length;
}
