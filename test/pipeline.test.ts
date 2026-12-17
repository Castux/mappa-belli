import { describe, it, expect } from "vitest";
import { makeConfig, WORLD_STYLES } from "../src/config";
import { generateVariant, variantToDict } from "../src/pipeline";
import { renderSvg } from "../src/render";

describe("pipeline", () => {
  it("generates the default map quickly and validates", () => {
    const t0 = performance.now();
    const v = generateVariant(makeConfig());
    const ms = performance.now() - t0;
    console.log("default total ms", ms.toFixed(0), v.config.world_style, JSON.stringify(v.stats.spaces));
    expect(v.stats.spaces).toMatchObject({ total: 75, land: 56, sea: 19, coastal: 42, inland: 14 });
    expect(v.stats.supply_centers).toMatchObject({ total: 34, home: 22, neutral: 12 });
    const d = variantToDict(v);
    expect(JSON.stringify(d)).not.toMatch(/capital/);
    expect(d.spaces.length).toBe(75);
  });

  for (const style of WORLD_STYLES) {
    it(`style ${style} works for several seeds`, () => {
      let fails = 0;
      const times: number[] = [];
      for (let seed = 1; seed <= 8; seed++) {
        const t0 = performance.now();
        try {
          const v = generateVariant(makeConfig({ seed, world_style: style }));
          expect(v.stats.spaces.coastal).toBe(42);
          renderSvg(v, "political");
        } catch (e) { fails++; console.log(style, seed, (e as Error).message); }
        times.push(performance.now() - t0);
      }
      console.log(style, "fails", fails, "avg ms", (times.reduce((a, b) => a + b, 0) / times.length).toFixed(0));
      expect(fails).toBe(0);
    }, 120000);
  }

  it("handles other board sizes", () => {
    for (const [land, sea, pw, neu] of [[40, 14, 5, 8], [30, 10, 4, 6], [80, 26, 9, 18], [100, 30, 10, 30], [20, 8, 3, 4]]) {
      const v = generateVariant(makeConfig({ seed: 5, land_provinces: land, sea_zones: sea, num_powers: pw, neutral_scs: neu }));
      expect(v.stats.spaces.land).toBe(land);
      expect(v.stats.spaces.sea).toBe(sea);
    }
  }, 120000);
});
