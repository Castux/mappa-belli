import { describe, expect, it } from "vitest";
import { makeConfig } from "../src/config";
import { NameGenerator } from "../src/naming";
import { assignNames, assignPowers, powerToDict } from "../src/politics";
import type { Province } from "../src/types";

/** Grid of land provinces (cols x rows) with a ring of sea provinces around it. */
function synthetic(cols: number, rows: number, w: number, h: number): Map<number, Province> {
  const map = new Map<number, Province>();
  const gid = (c: number, r: number) => (r + 1) * (cols + 2) + (c + 1); // includes border ring
  const biomes = ["forest", "hills", "grassland", "mountains", "marsh"];
  for (let r = -1; r <= rows; r++) {
    for (let c = -1; c <= cols; c++) {
      const sea = r < 0 || c < 0 || r >= rows || c >= cols;
      const id = gid(c, r);
      const cx = ((c + 1.5) / (cols + 2)) * w, cy = ((r + 1.5) / (rows + 2)) * h;
      map.set(id, {
        id, kind: sea ? "sea" : "land", cells: [], poly: { outer: [], holes: [] }, area: 1000 + (id % 7) * 50,
        centroid: [cx, cy], labelPoint: [cx, cy], neighbors: new Set(), landNeighbors: new Set(),
        seaNeighbors: new Set(), coastal: false, name: "", code: "", sc: null, power: null,
        coasts: [], fleetAdjacent: new Set(), armyAdjacent: new Set(),
        dominantBiome: biomes[id % biomes.length], biomeAreas: {}, waterDepth: 0,
      });
    }
  }
  for (let r = -1; r <= rows; r++) for (let c = -1; c <= cols; c++) {
    const p = map.get(gid(c, r))!;
    for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const q = map.get(gid(c + dc, r + dr));
      if (!q) continue;
      p.neighbors.add(q.id);
      (q.kind === "land" ? p.landNeighbors : p.seaNeighbors).add(q.id);
      if (p.kind === "land" && q.kind === "sea") p.coastal = true;
    }
  }
  for (const p of map.values()) if (p.kind === "land" && p.coastal && p.id % 3 === 0) {
    p.coasts = [{ code: "nc", title: "north coast", seaZones: new Set(), fleetAdjacent: new Set(), labelPoint: p.centroid }];
  }
  return map;
}

function run(seed: number, numPowers: number, home: number[], neutral: number) {
  const provinces = synthetic(9, 8, 1600, 1000);
  const cfg = makeConfig({ seed, num_powers: numPowers, home_scs: home, neutral_scs: neutral });
  const gen = assignNames(provinces, cfg, seed);
  const powers = assignPowers(provinces, cfg, seed, gen);
  return { provinces, cfg, gen, powers };
}

describe("naming and politics", () => {
  it("gives unique names and unique 3-letter codes across seeds", () => {
    for (let seed = 1; seed <= 25; seed++) {
      const { provinces } = run(seed, 7, [3, 3, 3, 3, 3, 3, 4], 12);
      const names = new Set<string>(), codes = new Set<string>();
      for (const p of provinces.values()) {
        expect(p.name).not.toBe("");
        expect(p.code).toMatch(/^[A-Z]{3}$/);
        names.add(p.name.toLowerCase());
        codes.add(p.code);
      }
      expect(names.size).toBe(provinces.size);
      expect(codes.size).toBe(provinces.size);
    }
  });

  it("assigns powers consistently", () => {
    for (let seed = 1; seed <= 15; seed++) {
      const { provinces, powers } = run(seed, 7, [3, 3, 3, 3, 3, 3, 4], 12);
      expect(powers.length).toBe(7);
      expect(new Set(powers.map(p => p.id)).size).toBe(7);
      const seen = new Set<number>();
      for (const pw of powers) {
        for (const h of pw.homeCenters) {
          expect(seen.has(h)).toBe(false);
          seen.add(h);
          expect(provinces.get(h)!.power).toBe(pw.id);
          expect(provinces.get(h)!.sc).toBe("home");
        }
        expect(pw.units.length).toBe(pw.homeCenters.length);
        expect(pw.units.every(u => u.kind === "A" || u.coast === null || typeof u.coast === "string")).toBe(true);
      }
      expect(seen.size).toBe(22);
      const neutral = [...provinces.values()].filter(p => p.sc === "neutral");
      expect(neutral.length).toBe(12);
      expect(neutral.every(p => p.kind === "land" && p.power === null)).toBe(true);
      const d = powerToDict(powers[0], provinces);
      expect("capital" in d).toBe(false);
      expect(d.home_centers.length).toBe(powers[0].homeCenters.length);
    }
  });

  it("is deterministic", () => {
    const a = run(7, 7, [3, 3, 3, 3, 3, 3, 4], 12);
    const b = run(7, 7, [3, 3, 3, 3, 3, 3, 4], 12);
    expect(JSON.stringify(a.powers)).toBe(JSON.stringify(b.powers));
    expect([...a.provinces.values()].map(p => p.name)).toEqual([...b.provinces.values()].map(p => p.name));
  });

  it("handles 5 and 9 powers", () => {
    for (const [n, home, neutral] of [[5, [3], 8], [9, [3, 3, 3, 3, 3, 3, 3, 3, 4], 6]] as const) {
      const { powers, provinces } = run(3, n, [...home], neutral);
      expect(powers.length).toBe(n);
      const total = powers.reduce((s, p) => s + p.homeCenters.length, 0);
      expect(total).toBe(n === 5 ? 15 : 28);
      expect([...provinces.values()].filter(p => p.sc === "neutral").length).toBe(neutral);
    }
  });

  it("throws on impossible configs", () => {
    const provinces = synthetic(3, 3, 1600, 1000);
    const cfg = makeConfig({ num_powers: 7, home_scs: [3], neutral_scs: 12 });
    const gen = assignNames(provinces, cfg, 1);
    expect(() => assignPowers(provinces, cfg, 1, gen)).toThrow("Too many supply centres for the number of land provinces");
    expect(() => assignPowers(provinces, makeConfig({ num_powers: 20, home_scs: [1], neutral_scs: 0 }), 1, gen))
      .toThrow("num_powers exceeds the number of land provinces");
  });

  it("adjectives and generator basics", () => {
    expect(NameGenerator.adjective("Valia")).toBe("Valian");
    expect(NameGenerator.adjective("Norland")).toBe("Norlander");
    const g = new NameGenerator(1);
    expect(g.landName("forest", true).length).toBeGreaterThanOrEqual(4);
  });
});
