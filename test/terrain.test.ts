import { describe, it, expect } from "vitest";
import { buildMesh } from "../src/mesh";
import { makeConfig } from "../src/config";
import { generateTerrain, Perlin2D } from "../src/terrain";

function run(seed: number, over = {}) {
  const cfg = makeConfig({ seed, ...over });
  const mesh = buildMesh(cfg.width, cfg.height, cfg.spacing, seed);
  const t = generateTerrain(mesh, cfg, seed);
  return { mesh, t };
}

describe("terrain", () => {
  it("is deterministic and sane", () => {
    const t0 = performance.now();
    const a = run(1830), b = run(1830);
    console.log("terrain ms", ((performance.now() - t0) / 2).toFixed(0));
    expect(a.mesh.cells.map((c) => c.biome)).toEqual(b.mesh.cells.map((c) => c.biome));
    const f = a.t.stats.land_area_fraction;
    expect(f).toBeGreaterThan(0.15);
    expect(f).toBeLessThan(0.8);
    expect(a.t.riverPaths.length).toBeGreaterThan(0);
    expect(a.t.riverEdges.length).toBeGreaterThan(0);
  });
  it("classifies cells and components consistently", () => {
    for (const seed of [1, 2, 3, 42]) {
      const { mesh, t } = run(seed);
      for (const c of mesh.cells) {
        expect(c.biome).toBeTruthy();
        if (c.isWater) { expect(c.biome).toBe("sea"); expect(t.waterComponents[c.waterComponent]).toContain(c.id); }
        else expect(t.landComponents[c.landComponent]).toContain(c.id);
      }
      const nw = t.waterComponents.reduce((s, c) => s + c.length, 0);
      const nl = t.landComponents.reduce((s, c) => s + c.length, 0);
      expect(nw + nl).toBe(mesh.cells.length);
    }
  });
  it("works with rifts", () => {
    const { t } = run(7, { rifts: 2, rift_breaks: 0.4 });
    expect(t.stats.land_cells).toBeGreaterThan(0);
  });
  it("noise is bounded", () => {
    const p = new Perlin2D(5);
    for (let i = 0; i < 200; i++) { const v = p.noise(i * 0.37, i * 0.11); expect(Math.abs(v)).toBeLessThanOrEqual(1); }
  });
});
