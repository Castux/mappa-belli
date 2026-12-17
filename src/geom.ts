/**
 * Small polygon toolkit replacing the shapely functions the generator needs.
 *
 * Conventions: a Ring is an OPEN list of points (no repeated closing point).
 * Orientation is meaningful for outputs of `unionRings`: outer rings have
 * positive signed area (see `signedArea`), holes negative.
 */
import polylabel from "polylabel";

export type Pt = [number, number];
export type Ring = Pt[];
export interface Polygon { outer: Ring; holes: Ring[] }

/** Signed area (shoelace). Positive for counter-clockwise in a y-up frame. */
export function signedArea(ring: Ring): number {
  let s = 0;
  for (let i = 0, n = ring.length; i < n; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % n];
    s += x1 * y2 - x2 * y1;
  }
  return s / 2;
}

export function polygonArea(p: Polygon): number {
  let a = Math.abs(signedArea(p.outer));
  for (const h of p.holes) a -= Math.abs(signedArea(h));
  return a;
}

/** Area-weighted centroid of a polygon (holes subtracted). */
export function polygonCentroid(p: Polygon): Pt {
  let a = 0, cx = 0, cy = 0;
  const acc = (ring: Ring, sign: number) => {
    const orient = Math.sign(signedArea(ring)) || 1;
    for (let i = 0, n = ring.length; i < n; i++) {
      const [x1, y1] = ring[i];
      const [x2, y2] = ring[(i + 1) % n];
      const cr = x1 * y2 - x2 * y1;
      a += sign * orient * cr / 2;
      cx += sign * orient * (x1 + x2) * cr / 6;
      cy += sign * orient * (y1 + y2) * cr / 6;
    }
  };
  acc(p.outer, 1);
  for (const h of p.holes) acc(h, -1);
  if (Math.abs(a) < 1e-12) {
    const n = p.outer.length || 1;
    return [p.outer.reduce((s, q) => s + q[0], 0) / n, p.outer.reduce((s, q) => s + q[1], 0) / n];
  }
  return [cx / a, cy / a];
}

export function pointInRing(ring: Ring, x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function pointInPolygon(p: Polygon, x: number, y: number): boolean {
  if (!pointInRing(p.outer, x, y)) return false;
  for (const h of p.holes) if (pointInRing(h, x, y)) return false;
  return true;
}

/** A point guaranteed (when the polygon has area) to lie inside it: widest horizontal chord midpoint. */
export function representativePoint(p: Polygon): Pt {
  const ys = p.outer.map(q => q[1]);
  const y0 = Math.min(...ys), y1 = Math.max(...ys);
  let best: Pt | null = null, bestW = -1;
  const samples = 9;
  for (let k = 1; k <= samples; k++) {
    const y = y0 + ((y1 - y0) * k) / (samples + 1);
    const xs: number[] = [];
    for (const ring of [p.outer, ...p.holes]) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i], [xj, yj] = ring[j];
        if ((yi > y) !== (yj > y)) xs.push(xi + ((y - yi) * (xj - xi)) / (yj - yi));
      }
    }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const w = xs[i + 1] - xs[i];
      if (w > bestW) { bestW = w; best = [(xs[i] + xs[i + 1]) / 2, y]; }
    }
  }
  if (best) return best;
  return polygonCentroid(p);
}

/** Pole of inaccessibility (visual centre); falls back to a representative point. */
export function labelPoint(p: Polygon, tolerance = 0.6): Pt {
  try {
    const rings = [p.outer, ...p.holes].map(r => {
      const pts = r.map(q => [q[0], q[1]]);
      pts.push([r[0][0], r[0][1]]);
      return pts;
    });
    const res = polylabel(rings, tolerance);
    const pt: Pt = [res[0], res[1]];
    if (Number.isFinite(pt[0]) && Number.isFinite(pt[1]) && pointInPolygon(p, pt[0], pt[1])) return pt;
  } catch { /* fall through */ }
  return representativePoint(p);
}

function perpDist(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function dp(pts: Pt[], lo: number, hi: number, tol: number, keep: boolean[]): void {
  let maxD = -1, idx = -1;
  for (let i = lo + 1; i < hi; i++) {
    const d = perpDist(pts[i], pts[lo], pts[hi]);
    if (d > maxD) { maxD = d; idx = i; }
  }
  if (maxD > tol && idx >= 0) {
    keep[idx] = true;
    dp(pts, lo, idx, tol, keep);
    dp(pts, idx, hi, tol, keep);
  }
}

/** Douglas-Peucker on an open polyline (endpoints kept). */
export function simplifyLine(pts: Pt[], tol: number): Pt[] {
  if (pts.length < 3 || tol <= 0) return pts.slice();
  const keep = new Array<boolean>(pts.length).fill(false);
  keep[0] = keep[pts.length - 1] = true;
  dp(pts, 0, pts.length - 1, tol, keep);
  return pts.filter((_, i) => keep[i]);
}

/** Douglas-Peucker on a closed ring; keeps at least 3 points. */
export function simplifyRing(ring: Ring, tol: number): Ring {
  if (ring.length <= 3 || tol <= 0) return ring.slice();
  // Split at the two mutually farthest-ish vertices so the closing seam is not special.
  let a = 0, b = 0, best = -1;
  for (let i = 0; i < ring.length; i += Math.max(1, Math.floor(ring.length / 24))) {
    const d = (ring[i][0] - ring[0][0]) ** 2 + (ring[i][1] - ring[0][1]) ** 2;
    if (d > best) { best = d; b = i; }
  }
  const first = simplifyLine(ring.slice(a, b + 1), tol);
  const second = simplifyLine([...ring.slice(b), ring[a]], tol);
  const out = [...first.slice(0, -1), ...second.slice(0, -1)];
  return out.length >= 3 ? out : ring.slice();
}

export function simplifyPolygon(p: Polygon, tol: number): Polygon {
  const holes = p.holes.map(h => simplifyRing(h, tol)).filter(h => Math.abs(signedArea(h)) > 1e-9);
  return { outer: simplifyRing(p.outer, tol), holes };
}

const KEY_SCALE = 1e4;
const keyOf = (p: Pt): string => `${Math.round(p[0] * KEY_SCALE)},${Math.round(p[1] * KEY_SCALE)}`;

/**
 * Union of convex/simple rings that tile the plane without overlap (mesh cells):
 * edges shared by two rings cancel, the rest are chained into boundary loops.
 * Vertices that agree to within 1e-4 are treated as identical.
 * Returns polygons (separate components), each with its holes.
 */
export function unionRings(rings: Ring[]): Polygon[] {
  type Edge = { a: Pt; b: Pt; ka: string; kb: string; used: boolean };
  const edgesByKey = new Map<string, Edge>();          // directed edge "ka>kb"
  for (const r0 of rings) {
    const r = signedArea(r0) < 0 ? r0.slice().reverse() : r0;   // normalise to positive orientation
    for (let i = 0, n = r.length; i < n; i++) {
      const a = r[i], b = r[(i + 1) % n];
      const ka = keyOf(a), kb = keyOf(b);
      if (ka === kb) continue;
      const rev = `${kb}>${ka}`;
      if (edgesByKey.has(rev)) edgesByKey.delete(rev);   // shared interior edge cancels
      else edgesByKey.set(`${ka}>${kb}`, { a, b, ka, kb, used: false });
    }
  }
  const out = new Map<string, Edge[]>();
  for (const e of edgesByKey.values()) {
    let l = out.get(e.ka);
    if (!l) out.set(e.ka, (l = []));
    l.push(e);
  }
  const loops: Ring[] = [];
  for (const start of edgesByKey.values()) {
    if (start.used) continue;
    const loop: Ring = [];
    let e: Edge | undefined = start;
    while (e && !e.used) {
      e.used = true;
      loop.push(e.a);
      const next: Edge[] | undefined = out.get(e.kb);
      e = next?.find(x => !x.used);
    }
    if (loop.length >= 3) loops.push(loop);
  }
  const outers: Polygon[] = [];
  const holes: Ring[] = [];
  for (const l of loops) (signedArea(l) > 0 ? outers.push({ outer: l, holes: [] }) : holes.push(l));
  for (const h of holes) {
    const [hx, hy] = h[0];
    let host: Polygon | null = null, hostArea = Infinity;
    for (const o of outers) {
      if (pointInRing(o.outer, hx, hy) || pointInRing(o.outer, (h[0][0] + h[1][0]) / 2, (h[0][1] + h[1][1]) / 2)) {
        const a = Math.abs(signedArea(o.outer));
        if (a < hostArea) { hostArea = a; host = o; }
      }
    }
    if (host) host.holes.push(h);
  }
  return outers;
}

/** Largest polygon (by net area) of a union result. */
export function largestPolygon(polys: Polygon[]): Polygon | null {
  let best: Polygon | null = null, ba = -1;
  for (const p of polys) {
    const a = polygonArea(p);
    if (a > ba) { ba = a; best = p; }
  }
  return best;
}

export function boxRing(x0: number, y0: number, x1: number, y1: number): Ring {
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}
