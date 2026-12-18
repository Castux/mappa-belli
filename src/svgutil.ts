/** Small SVG geometry/path helpers. */
import type { Polygon, Pt, Ring } from "./geom";
import { simplifyPolygon } from "./geom";

export function fmt(value: number, nd = 1): string {
  let s = value.toFixed(nd);
  if (s.indexOf(".") >= 0) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" || s === "" ? "0" : s;
}

/** Fraction of each edge consumed by a rounded corner (0 = sharp, 0.5 = fully smoothed). */
let CORNER = 0.16;
export function setCornerRound(v: number): void {
  CORNER = Math.min(0.5, Math.max(0, v));
}

/** Closed ring to SVG path data, optionally with quadratic corner rounding. */
export function ringToPath(coords: readonly Pt[], smooth = true, nd = 1): string {
  let pts: Pt[] = coords as Pt[];
  if (pts.length > 1 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) {
    pts = pts.slice(0, -1);
  }
  const clean: Pt[] = [];
  for (const p of pts) {
    const l = clean[clean.length - 1];
    if (!l || Math.abs(p[0] - l[0]) > 1e-9 || Math.abs(p[1] - l[1]) > 1e-9) clean.push(p);
  }
  pts = clean;
  const n = pts.length;
  if (n < 3) {
    if (n === 2) return `M${fmt(pts[0][0], nd)},${fmt(pts[0][1], nd)} L${fmt(pts[1][0], nd)},${fmt(pts[1][1], nd)}`;
    return "";
  }
  const parts: string[] = [];
  if (!smooth) {
    parts.push(`M${fmt(pts[0][0], nd)},${fmt(pts[0][1], nd)}`);
    for (let i = 1; i < n; i++) parts.push(`L${fmt(pts[i][0], nd)},${fmt(pts[i][1], nd)}`);
    parts.push("Z");
    return parts.join(" ");
  }
  const f = (x: number, y: number) => `${fmt(x, nd)},${fmt(y, nd)}`;
  const cut = (p: Pt, q: Pt): Pt => [p[0] + (q[0] - p[0]) * CORNER, p[1] + (q[1] - p[1]) * CORNER];
  const start = cut(pts[0], pts[1]);
  parts.push(`M${f(start[0], start[1])}`);
  for (let i = 1; i <= n; i++) {
    const p = pts[i % n], prev = pts[i - 1], nx = pts[(i + 1) % n];
    const a = cut(p, prev), b = cut(p, nx);
    parts.push(`L${f(a[0], a[1])} Q${f(p[0], p[1])} ${f(b[0], b[1])}`);
  }
  parts.push("Z");
  return parts.join(" ");
}

export function polylineToPath(points: readonly Pt[], smooth = true, nd = 1): string {
  const pts = points;
  if (pts.length < 2) return "";
  const parts = [`M${fmt(pts[0][0], nd)},${fmt(pts[0][1], nd)}`];
  if (!smooth || pts.length === 2) {
    for (let i = 1; i < pts.length; i++) parts.push(`L${fmt(pts[i][0], nd)},${fmt(pts[i][1], nd)}`);
    return parts.join(" ");
  }
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i], prev = pts[i - 1], nx = pts[i + 1];
    const a = [p[0] + (prev[0] - p[0]) * CORNER, p[1] + (prev[1] - p[1]) * CORNER];
    const b = [p[0] + (nx[0] - p[0]) * CORNER, p[1] + (nx[1] - p[1]) * CORNER];
    parts.push(`L${fmt(a[0], nd)},${fmt(a[1], nd)} Q${fmt(p[0], nd)},${fmt(p[1], nd)} ${fmt(b[0], nd)},${fmt(b[1], nd)}`);
  }
  const l = pts[pts.length - 1];
  parts.push(`L${fmt(l[0], nd)},${fmt(l[1], nd)}`);
  return parts.join(" ");
}

/** Polygons (outer + holes) to a single SVG path string (use even-odd/nonzero holes via opposite winding). */
export function polygonsToPath(polys: readonly Polygon[], simplify = 0, smooth = true, nd = 1): string {
  const parts: string[] = [];
  for (let poly of polys) {
    if (poly.outer.length < 3) continue;
    if (simplify > 0) poly = simplifyPolygon(poly, simplify);
    const o = ringToPath(poly.outer, smooth, nd);
    if (o) parts.push(o);
    for (const h of poly.holes) {
      const s = ringToPath(h, smooth, nd);
      if (s) parts.push(s);
    }
  }
  return parts.join(" ");
}

export function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export type { Ring };
