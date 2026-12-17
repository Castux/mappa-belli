import { describe, it, expect } from "vitest";
import { buildMesh } from "../src/mesh";
import { unionRings, polygonArea } from "../src/geom";

describe("mesh", () => {
  it("builds a tiling mesh whose union is the map rectangle", () => {
    const t0 = performance.now();
    const m = buildMesh(1600, 1000, 24, 1830);
    const ms = performance.now() - t0;
    console.log("cells", m.cells.length, "ms", ms.toFixed(0));
    expect(m.cells.length).toBeGreaterThan(1500);
    const total = m.cells.reduce((s, c) => s + c.area, 0);
    expect(Math.abs(total - 1.6e6)).toBeLessThan(10);
    const u = unionRings(m.cells.map(c => c.ring));
    expect(u.length).toBe(1);
    expect(u[0].holes.length).toBe(0);
    expect(Math.abs(polygonArea(u[0]) - 1.6e6)).toBeLessThan(10);
    // neighbours symmetric
    for (const c of m.cells) for (const j of c.neighbors) expect(m.cells[j].neighbors).toContain(c.id);
  });
  it("is deterministic", () => {
    const a = buildMesh(800, 500, 30, 7), b = buildMesh(800, 500, 30, 7);
    expect(a.points).toEqual(b.points);
  });
});
