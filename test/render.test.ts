import { describe, it, expect } from "vitest";
import { makeConfig } from "../src/config";
import { generateVariant } from "../src/pipeline";
import { renderSvg } from "../src/render";
import { fmt, ringToPath, polygonsToPath, polylineToPath, esc } from "../src/svgutil";

function balanced(svg: string): boolean {
  const stack: string[] = [];
  const re = /<(\/?)([A-Za-z][\w:-]*)([^>]*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(svg))) {
    if (m[4] === "/") continue;
    if (m[1] === "/") { if (stack.pop() !== m[2]) return false; }
    else stack.push(m[2]);
  }
  return stack.length === 0;
}

describe("svgutil", () => {
  it("formats", () => {
    expect(fmt(1.2000)).toBe("1.2");
    expect(fmt(-0.01)).toBe("0");
    expect(fmt(3, 2)).toBe("3");
    expect(esc("a&b<c>")).toBe("a&amp;b&lt;c&gt;");
    expect(ringToPath([[0, 0], [10, 0], [10, 10]], false)).toBe("M0,0 L10,0 L10,10 Z");
    expect(polylineToPath([[0, 0], [1, 1]])).toBe("M0,0 L1,1");
    expect(polygonsToPath([{ outer: [[0, 0], [10, 0], [10, 10]], holes: [] }], 0, false)).toContain("Z");
  });
});

describe("render", () => {
  const v = generateVariant(makeConfig({ seed: 1830 }));
  const phys = renderSvg(v);
  const pol = renderSvg(v, "political");
  it("is well-formed with no NaN/undefined", () => {
    for (const s of [phys, pol]) {
      expect(s.startsWith("<svg")).toBe(true);
      expect(balanced(s)).toBe(true);
      expect(s).not.toMatch(/NaN|undefined|Infinity/);
      expect(s).toContain('viewBox="0 0 1800 1360"');
      expect(s).not.toContain("Capital");
      expect(s).not.toContain("crownShape");
    }
  });
  it("differs by style and has all names", () => {
    expect(phys).not.toBe(pol);
    expect(pol).toContain("Political Map");
    for (const p of v.provinces.values()) expect(phys).toContain(p.name.split(" ")[0].replace(/&/g, "&amp;"));
  });
  it("is fast", () => {
    const t = performance.now();
    renderSvg(v);
    const ms = performance.now() - t;
    console.log("render ms", ms.toFixed(0));
    expect(ms).toBeLessThan(1500);
  });
});
