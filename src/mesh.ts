/** Point sampling (Bridson Poisson-disc + boundary ring) and the Delaunay/Voronoi dual mesh. */
import { Delaunay } from "d3-delaunay";
import type { Cell, Mesh, Pt, Ring } from "./types";
import { polygonCentroid, signedArea } from "./geom";
import { Rng, rngFor } from "./rng";

// ---------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------

export function poissonDisk(width: number, height: number, radius: number, rng: Rng, k = 24, margin = 0): Pt[] {
  if (radius <= 0) throw new Error("radius must be positive");
  const x0 = margin, y0 = margin, x1 = width - margin, y1 = height - margin;
  if (x1 <= x0 || y1 <= y0) throw new Error("sampling area is empty");
  const cell = radius / Math.SQRT2;
  const nx = Math.max(1, Math.ceil((x1 - x0) / cell));
  const ny = Math.max(1, Math.ceil((y1 - y0) / cell));
  const grid = new Int32Array(nx * ny).fill(-1);
  const points: Pt[] = [];
  const active: number[] = [];
  const gx = (x: number) => Math.min(nx - 1, Math.max(0, Math.floor((x - x0) / cell)));
  const gy = (y: number) => Math.min(ny - 1, Math.max(0, Math.floor((y - y0) / cell)));
  const r2 = radius * radius;

  const fits = (p: Pt): boolean => {
    const cx = gx(p[0]), cy = gy(p[1]);
    for (let yy = Math.max(0, cy - 2); yy < Math.min(ny, cy + 3); yy++) {
      for (let xx = Math.max(0, cx - 2); xx < Math.min(nx, cx + 3); xx++) {
        const idx = grid[yy * nx + xx];
        if (idx < 0) continue;
        const q = points[idx];
        const dx = p[0] - q[0], dy = p[1] - q[1];
        if (dx * dx + dy * dy < r2) return false;
      }
    }
    return true;
  };
  const add = (p: Pt) => {
    grid[gy(p[1]) * nx + gx(p[0])] = points.length;
    points.push(p);
    active.push(points.length - 1);
  };

  add([rng.uniform(x0, x1), rng.uniform(y0, y1)]);
  while (active.length) {
    const ai = rng.randrange(active.length);
    const p = points[active[ai]];
    let accepted = false;
    for (let t = 0; t < k; t++) {
      const angle = rng.random() * Math.PI * 2;
      const dist = radius * (1 + rng.random());
      const q: Pt = [p[0] + Math.cos(angle) * dist, p[1] + Math.sin(angle) * dist];
      if (!(q[0] >= x0 && q[0] < x1 && q[1] >= y0 && q[1] < y1)) continue;
      if (fits(q)) { add(q); accepted = true; break; }
    }
    if (!accepted) { active[ai] = active[active.length - 1]; active.pop(); }
  }
  return points;
}

export function boundaryRing(width: number, height: number, spacing: number, inset = 0): Pt[] {
  const x0 = inset, y0 = inset, x1 = width - inset, y1 = height - inset;
  if (x1 <= x0 || y1 <= y0) return [];
  const nX = Math.max(1, Math.round((x1 - x0) / spacing));
  const nY = Math.max(1, Math.round((y1 - y0) / spacing));
  const pts: Pt[] = [];
  for (let i = 0; i < nX; i++) pts.push([x0 + ((x1 - x0) * i) / nX, y0]);
  for (let i = 0; i < nY; i++) pts.push([x1, y0 + ((y1 - y0) * i) / nY]);
  for (let i = 0; i < nX; i++) pts.push([x1 - ((x1 - x0) * i) / nX, y1]);
  for (let i = 0; i < nY; i++) pts.push([x0, y1 - ((y1 - y0) * i) / nY]);
  return pts;
}

/** Remove points closer than `minD` to an earlier point (grid-accelerated). */
function dedupe(points: Pt[], minD: number): Pt[] {
  const cs = Math.max(minD, 1e-6);
  const grid = new Map<string, Pt[]>();
  const out: Pt[] = [];
  const m2 = minD * minD;
  for (const p of points) {
    const cx = Math.floor(p[0] / cs), cy = Math.floor(p[1] / cs);
    let ok = true;
    for (let dx = -1; dx <= 1 && ok; dx++) {
      for (let dy = -1; dy <= 1 && ok; dy++) {
        const l = grid.get(`${cx + dx},${cy + dy}`);
        if (!l) continue;
        for (const q of l) if ((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 < m2) { ok = false; break; }
      }
    }
    if (!ok) continue;
    out.push(p);
    const key = `${cx},${cy}`;
    const l = grid.get(key);
    if (l) l.push(p); else grid.set(key, [p]);
  }
  return out;
}

export function samplePoints(width: number, height: number, spacing: number, rng: Rng, inset = 0): Pt[] {
  const edge = Math.max(inset, 0);
  const interior = poissonDisk(width, height, spacing, rng, 24, edge + spacing * 0.55);
  const ring = boundaryRing(width, height, spacing, edge);
  return dedupe([...interior, ...ring], spacing * 0.18);
}

// ---------------------------------------------------------------------------
// Mesh
// ---------------------------------------------------------------------------

const SNAP = 1e4;
const snap = (v: number) => Math.round(v * SNAP) / SNAP;

/** Voronoi cell rings clipped to the map rectangle, aligned to `points`; vertices snapped to a 1e-4 grid. */
function voronoiCells(points: Pt[], width: number, height: number): { rings: Ring[]; delaunay: Delaunay<Pt> } {
  const delaunay = Delaunay.from(points);
  const vor = delaunay.voronoi([0, 0, width, height]);
  const rings: Ring[] = points.map((p, i) => {
    const poly = vor.cellPolygon(i) as number[][] | null | undefined;
    let ring: Ring = [];
    if (poly && poly.length >= 4) {
      ring = poly.slice(0, -1).map(q => [snap(q[0]), snap(q[1])] as Pt);
      // drop consecutive duplicates created by snapping
      ring = ring.filter((q, j) => j === 0 || q[0] !== ring[j - 1][0] || q[1] !== ring[j - 1][1]);
    }
    if (ring.length < 3 || Math.abs(signedArea(ring)) <= 0) {
      const r = Math.max(0.35, Math.min(width, height) * 0.0008);
      ring = [[p[0] - r, p[1] - r], [p[0] + r, p[1] - r], [p[0] + r, p[1] + r], [p[0] - r, p[1] + r]];
    }
    return ring;
  });
  return { rings, delaunay };
}

const isBoundaryPoint = (p: Pt, w: number, h: number, eps = 1e-6) =>
  p[0] <= eps || p[0] >= w - eps || p[1] <= eps || p[1] >= h - eps;

export function buildMesh(
  width: number,
  height: number,
  spacing: number,
  seed: number,
  lloydIterations = 1,
  boundaryInset = 0,
): Mesh {
  const rng = rngFor(seed, "mesh");
  let points = samplePoints(width, height, spacing, rng, boundaryInset);

  for (let it = 0; it < Math.max(0, lloydIterations); it++) {
    const { rings } = voronoiCells(points, width, height);
    const moved: Pt[] = points.map((p, i) => {
      if (isBoundaryPoint(p, width, height)) return p;
      const [cx, cy] = polygonCentroid({ outer: rings[i], holes: [] });
      return [Math.min(width - 0.5, Math.max(0.5, cx)), Math.min(height - 0.5, Math.max(0.5, cy))] as Pt;
    });
    points = dedupe(moved, 0.5);
  }

  const { rings, delaunay } = voronoiCells(points, width, height);
  const cells: Cell[] = points.map((p, i) => {
    const ring = rings[i];
    const [cx, cy] = polygonCentroid({ outer: ring, holes: [] });
    const nb: number[] = [];
    for (const j of delaunay.neighbors(i)) nb.push(j);
    nb.sort((a, b) => a - b);
    return {
      id: i, x: p[0], y: p[1], ring, area: Math.max(1e-9, Math.abs(signedArea(ring))),
      neighbors: nb, cx, cy,
      isWater: false, waterComponent: -1, landComponent: -1, distWater: 0, distLand: 0,
      elevation: 0, relief: 0, moisture: 0, temperature: 0.5, biome: "grassland", riverFlow: 0,
      province: -1,
    };
  });
  return { cells, width, height, points };
}

/** Connected components of `ids`, moving only through cells for which `allowed` is true (default: all of `ids`). */
export function cellComponents(cells: Cell[], ids: Iterable<number>, allowed?: (i: number) => boolean): number[][] {
  const idSet = new Set(ids);
  const ok = allowed ?? ((i: number) => idSet.has(i));
  const seen = new Set<number>();
  const comps: number[][] = [];
  for (const start of idSet) {
    if (seen.has(start) || !ok(start)) continue;
    const stack = [start];
    seen.add(start);
    const comp: number[] = [];
    while (stack.length) {
      const i = stack.pop() as number;
      comp.push(i);
      for (const j of cells[i].neighbors) {
        if (idSet.has(j) && !seen.has(j) && ok(j)) { seen.add(j); stack.push(j); }
      }
    }
    comps.push(comp);
  }
  return comps;
}

/** Assign every reachable allowed cell to the nearest source; ties broken by source order. */
export function multiSourceBfs(
  cells: Cell[],
  sources: number[],
  allowed: (i: number) => boolean,
  maxCells: number | null = null,
): { label: Map<number, number>; dist: Map<number, number> } {
  const label = new Map<number, number>();
  const dist = new Map<number, number>();
  const q: number[] = [];
  for (const s of sources) {
    if (allowed(s) && !label.has(s)) { label.set(s, s); dist.set(s, 0); q.push(s); }
  }
  for (let h = 0; h < q.length; h++) {
    const i = q[h];
    const d = dist.get(i) as number;
    if (maxCells !== null && d > maxCells) continue;
    for (const j of cells[i].neighbors) {
      if (allowed(j) && !label.has(j)) {
        label.set(j, label.get(i) as number);
        dist.set(j, d + 1);
        q.push(j);
      }
    }
  }
  return { label, dist };
}
