import { describe, it, expect } from "vitest";
import { makeConfig, resolvedCoastalTarget } from "../src/config";
import type { MapConfig } from "../src/config";
import { buildMesh } from "../src/mesh";
import { generateTerrain } from "../src/terrain";
import { buildProvinces } from "../src/provinces";
import { resolveStyle } from "../src/worldstyle";
import { cellComponents } from "../src/mesh";
import type { Mesh, Province } from "../src/types";
import type { Pt } from "../src/geom";

function hullArea(pts: Pt[]): number {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: Pt, a: Pt, b: Pt) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: Pt[] = [], up: Pt[] = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (const q of p.slice().reverse()) { while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  const h = [...lo.slice(0, -1), ...up.slice(0, -1)];
  let s = 0;
  for (let i = 0; i < h.length; i++) { const a = h[i], b = h[(i + 1) % h.length]; s += a[0] * b[1] - b[0] * a[1]; }
  return Math.abs(s) / 2;
}

function run(cfg: MapConfig) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const trial = resolveStyle(cfg, attempt);
    const mesh = buildMesh(trial.width, trial.height, trial.spacing, trial.seed, trial.lloyd_iterations, trial.boundary_inset);
    const terrain = generateTerrain(mesh, trial, trial.seed);
    try {
      const t0 = performance.now();
      const pb = buildProvinces(mesh, terrain, trial, trial.seed);
      return { mesh, pb, trial, ms: performance.now() - t0 };
    } catch { /* redraw shape like the pipeline does */ }
  }
  throw new Error("no valid world");
}

function compactness(mesh: Mesh, provs: Province[]): number {
  let s = 0;
  for (const p of provs) {
    const pts: Pt[] = [];
    for (const i of p.cells) pts.push(...mesh.cells[i].ring);
    s += p.area / hullArea(pts);
  }
  return s / provs.length;
}

const cases: [number, number, number][] = [[1830, 56, 19], [7, 56, 19], [42, 40, 14], [99, 80, 26]];

describe("buildProvinces", () => {
  for (const [seed, land, sea] of cases) {
    it(`seed ${seed} ${land}/${sea}`, () => {
      const cfg = makeConfig({ seed, land_provinces: land, sea_zones: sea, home_scs: [3, 3, 3, 3, 3, 3, 4], neutral_scs: 1 });
      const { mesh, pb, trial, ms } = run(cfg);
      const provs = [...pb.provinces.values()];
      const lands = provs.filter(p => p.kind === "land"), seas = provs.filter(p => p.kind === "sea");
      console.log(seed, land, sea, "ms", ms.toFixed(0), JSON.stringify({ ...pb.calibration, split_coast_provinces: pb.calibration.split_coast_provinces.length }));
      expect(ms).toBeLessThan(2000);
      expect(lands.length).toBe(land);
      expect(seas.length).toBe(sea);
      expect(lands.filter(p => p.coastal).length).toBe(resolvedCoastalTarget(trial));
      // assignment
      for (const c of mesh.cells) {
        expect(c.province).toBeGreaterThanOrEqual(0);
        expect(pb.provinces.get(c.province)!.kind).toBe(c.isWater ? "sea" : "land");
      }
      // adjacency symmetric, graph connected, cells connected
      for (const p of provs) {
        for (const n of p.neighbors) expect(pb.provinces.get(n)!.neighbors.has(p.id)).toBe(true);
        expect(cellComponents(mesh.cells, p.cells).length).toBe(1);
        expect(p.poly.outer.length).toBeGreaterThanOrEqual(3);
        expect(p.armyAdjacent.size).toBe(p.kind === "land" ? p.landNeighbors.size : 0);
      }
      const seen = new Set([0]); const st = [0];
      while (st.length) for (const n of pb.provinces.get(st.pop()!)!.neighbors) if (!seen.has(n)) { seen.add(n); st.push(n); }
      expect(seen.size).toBe(provs.length);
      // area ratios
      const mean = lands.reduce((s, p) => s + p.area, 0) / lands.length;
      for (const p of lands) { expect(p.area / mean).toBeGreaterThan(0.2); expect(p.area / mean).toBeLessThan(3.2); }
      const smean = seas.reduce((s, p) => s + p.area, 0) / seas.length;
      for (const p of seas) { expect(p.area / smean).toBeGreaterThan(0.15); expect(p.area / smean).toBeLessThan(4); }
      // coasts cover sea neighbours
      for (const p of lands) if (p.coasts.length) {
        const u = new Set<number>(); for (const c of p.coasts) for (const z of c.seaZones) u.add(z);
        expect(u.size).toBe(p.seaNeighbors.size);
      }
    });
  }

  it("compactness improves over compactness=0", () => {
    let on = 0, off = 0;
    for (const seed of [1830, 5]) {
      const a = run(makeConfig({ seed, compactness: 1 }));
      const b = run(makeConfig({ seed, compactness: 0 }));
      on += compactness(a.mesh, [...a.pb.provinces.values()]);
      off += compactness(b.mesh, [...b.pb.provinces.values()]);
    }
    console.log("compactness on/off", (on / 2).toFixed(3), (off / 2).toFixed(3));
    expect(on).toBeGreaterThan(off);
  });
});
