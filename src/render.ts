/**
 * Old-parchment SVG renderer for a generated Diplomacy variant.
 * Physical style: biomes, rivers, terrain glyphs. Political style: power spheres.
 * Everything is vector geometry; paper grain uses native SVG filters.
 */
import type { Variant, Province, Cell } from "./types";
import type { Polygon, Pt, Ring } from "./geom";
import { pointInPolygon, unionRings } from "./geom";
import { rngFor } from "./rng";
import { esc, fmt, polygonsToPath, setCornerRound } from "./svgutil";

const PAGE_W = 1800;
const PAGE_H = 1360;
const MAP_X = 100;
const MAP_Y = 130;
const MAP_W = 1600;
const MAP_H = 1000;
const FRAME_X = 78;
const FRAME_Y = 106;
const FRAME_W = 1644;
const FRAME_H = 1048;

const BIOME_FILL: Record<string, [string, number]> = {
  grassland: ["#dccb96", 0.52],
  forest: ["#a9b184", 0.58],
  hills: ["#cdb27c", 0.52],
  mountains: ["#b59a78", 0.58],
  desert: ["#e8cf99", 0.55],
  marsh: ["#9fb3a2", 0.48],
  tundra: ["#ded8c2", 0.48],
};

const SEA_ZONE_TINTS = ["#a7beb7", "#9eb6b0", "#a2bab3"];
const BORDER = "#3d2a18";
const SEA_BORDER = "#2f5a5e";
const TAU = Math.PI * 2;

function roman(num: number): string {
  const vals: [number, string][] = [
    [1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"],
    [90, "XC"], [50, "L"], [40, "XL"], [10, "X"], [9, "IX"],
    [5, "V"], [4, "IV"], [1, "I"],
  ];
  let out = "";
  for (const [v, sym] of vals) while (num >= v) { out += sym; num -= v; }
  return out;
}

function escAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}

type Attrs = Record<string, string | number | null | undefined>;

function attrs(a: Attrs): string {
  let out = "";
  for (const k in a) {
    const v = a[k];
    if (v === null || v === undefined) continue;
    out += ` ${k}="${escAttr(String(v))}"`;
  }
  return out;
}

function pathEl(d: string, a: Attrs = {}): string {
  return d ? `<path d="${d}"${attrs(a)}/>` : "";
}

function useEl(href: string, x: number, y: number, scale = 1, rotate = 0, a: Attrs = {}): string {
  let t = `translate(${fmt(x, 2)},${fmt(y, 2)})`;
  if (Math.abs(rotate) > 1e-6) t += ` rotate(${fmt(rotate, 1)})`;
  if (Math.abs(scale - 1) > 1e-6) t += ` scale(${fmt(scale, 3)})`;
  return `<use href="#${href}" transform="${t}"${attrs(a)}/>`;
}

const byId = <T extends { id: number }>(a: T, b: T): number => a.id - b.id;

class SvgRenderer {
  private readonly political: boolean;
  private readonly cfg;
  private readonly W: number;
  private readonly H: number;
  private readonly rng;
  private readonly scale: number;
  private readonly ox: number;
  private readonly oy: number;
  private readonly out: string[] = [];
  private readonly lands: Province[];
  private readonly seas: Province[];
  private readonly sphere: Map<number, string>;
  private readonly powerById = new Map<string, { color: string }>();
  private landUnion: Polygon[] | null = null;
  private landPath: string | null = null;

  constructor(private readonly v: Variant, style: "physical" | "political") {
    if (style !== "physical" && style !== "political") throw new Error(`unknown style ${style}`);
    this.political = style === "political";
    this.cfg = v.config;
    this.W = v.config.width;
    this.H = v.config.height;
    this.rng = rngFor(this.cfg.seed, "render");
    this.scale = Math.min(MAP_W / this.W, MAP_H / this.H);
    this.ox = MAP_X + (MAP_W - this.W * this.scale) * 0.5;
    this.oy = MAP_Y + (MAP_H - this.H * this.scale) * 0.5;
    const all = [...v.provinces.values()];
    this.lands = all.filter(p => p.kind === "land").sort(byId);
    this.seas = all.filter(p => p.kind === "sea").sort(byId);
    for (const pw of v.powers) this.powerById.set(pw.id, pw);
    this.sphere = this.political ? this.computeSpheres() : new Map();
  }

  private add(s: string): void {
    if (s) this.out.push(s);
  }

  private unionOf(cells: Cell[]): Polygon[] {
    return unionRings(cells.map(c => c.ring));
  }

  private getLandUnion(): Polygon[] {
    if (!this.landUnion) {
      const cells = this.v.mesh.cells;
      const rings: Ring[] = [];
      for (const p of this.lands) for (const id of p.cells) rings.push(cells[id].ring);
      this.landUnion = this.lands.length ? unionRings(rings) : [];
    }
    return this.landUnion;
  }

  private getLandPath(): string {
    if (this.landPath === null) this.landPath = polygonsToPath(this.getLandUnion(), 1.25, true);
    return this.landPath;
  }

  /** Multi-source BFS over land from each power's home centres (ties: lower id). */
  private computeSpheres(): Map<number, string> {
    const owner = new Map<number, string>();
    let frontier: number[] = [];
    for (const power of this.v.powers) {
      for (const pid of [...power.homeCenters].sort((a, b) => a - b)) {
        owner.set(pid, power.id);
        frontier.push(pid);
      }
    }
    while (frontier.length) {
      const nxt: number[] = [];
      for (const pid of frontier) {
        const prov = this.v.provinces.get(pid);
        if (!prov) continue;
        for (const n of [...prov.landNeighbors].sort((a, b) => a - b)) {
          if (!owner.has(n)) {
            owner.set(n, owner.get(pid)!);
            nxt.push(n);
          }
        }
      }
      frontier = nxt;
    }
    return owner;
  }

  private textPair(
    x: number, y: number, lines: string[], fs: number, fillCls: string, haloCls: string,
    lineHeight = 1.05,
  ): string[] {
    const out: string[] = [];
    const blockH = lines.length * fs * lineHeight;
    const first = y - blockH * 0.5 + fs * 0.82;
    for (let i = 0; i < lines.length; i++) {
      const by = first + i * fs * lineHeight;
      const common = `x="${fmt(x, 2)}" y="${fmt(by, 2)}" font-size="${fmt(fs, 2)}" text-anchor="middle"`;
      const t = esc(lines[i]);
      out.push(`<text class="${haloCls}" ${common}>${t}</text>`);
      out.push(`<text class="${fillCls}" ${common}>${t}</text>`);
    }
    return out;
  }

  render(): string {
    const c = this.cfg;
    this.add(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${PAGE_W} ${PAGE_H}" width="${PAGE_W}" height="${PAGE_H}" role="img" aria-labelledby="mapTitle mapDesc">`,
    );
    this.add(`<title id="mapTitle">${esc(c.title)} — ${esc(c.subtitle)}</title>`);
    this.add(
      `<desc id="mapDesc">A procedurally generated parchment-style Diplomacy variant map. Seed ${c.seed}. ${this.lands.length} land provinces, ${this.seas.length} sea zones, ${this.v.powers.length} powers.</desc>`,
    );
    this.emitDefs();
    this.emitPageBackground();
    this.emitFrame();
    this.emitMap();
    this.emitTitleCartouche();
    this.emitFooterBand();
    this.emitAging();
    this.add("</svg>");
    return this.out.join("\n");
  }

  private emitDefs(): void {
    const seed = Math.trunc(this.cfg.seed) % 9973;
    const FONT = "'Palatino Linotype','Book Antiqua',Palatino,Georgia,serif";
    this.add("<defs>");
    this.add(
      '<radialGradient id="parchmentGrad" cx="50%" cy="44%" r="78%"><stop offset="0%" stop-color="#f4e8cb"/><stop offset="52%" stop-color="#ebd9b4"/><stop offset="100%" stop-color="#d9bf8d"/></radialGradient>',
    );
    this.add(
      '<radialGradient id="vignetteGrad" cx="50%" cy="50%" r="72%"><stop offset="55%" stop-color="#6b4a2a" stop-opacity="0"/><stop offset="88%" stop-color="#6b4a2a" stop-opacity="0.12"/><stop offset="100%" stop-color="#51351c" stop-opacity="0.34"/></radialGradient>',
    );
    this.add(
      '<linearGradient id="seaGrad" x1="0" y1="0" x2="0.25" y2="1"><stop offset="0%" stop-color="#a8c0b8"/><stop offset="55%" stop-color="#98b2ab"/><stop offset="100%" stop-color="#8ba6a0"/></linearGradient>',
    );
    this.add(
      '<linearGradient id="landGrad" x1="0" y1="0" x2="0.4" y2="1"><stop offset="0%" stop-color="#eddbb6"/><stop offset="100%" stop-color="#e2cca1"/></linearGradient>',
    );
    this.add(
      '<radialGradient id="cartoucheGrad" cx="50%" cy="40%" r="80%"><stop offset="0%" stop-color="#f5eacc"/><stop offset="100%" stop-color="#e3cfa5"/></radialGradient>',
    );
    this.add(
      `<filter id="grain" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="0.72" numOctaves="4" seed="${seed % 251}" stitchTiles="stitch" result="noise"/><feColorMatrix in="noise" type="matrix" values="0 0 0 0 0.30  0 0 0 0 0.21  0 0 0 0 0.11  0.82 0 0 0 0"/></filter>`,
    );
    this.add(
      `<filter id="fibres" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="0.012 0.42" numOctaves="2" seed="${Math.floor(seed / 7) % 211}" stitchTiles="stitch" result="noise"/><feColorMatrix in="noise" type="matrix" values="0 0 0 0 0.36  0 0 0 0 0.27  0 0 0 0 0.16  0.55 0 0 0 0"/></filter>`,
    );
    this.add(
      `<filter id="rough" x="-2%" y="-2%" width="104%" height="104%"><feTurbulence type="fractalNoise" baseFrequency="0.022" numOctaves="2" seed="${seed % 193}" result="t"/><feDisplacementMap in="SourceGraphic" in2="t" scale="1.6" xChannelSelector="R" yChannelSelector="G"/></filter>`,
    );
    this.add(
      '<filter id="softBlur" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="2.2"/></filter>',
    );
    this.add(
      '<pattern id="seaLines" width="96" height="28" patternUnits="userSpaceOnUse"><path d="M0 14 Q24 8 48 14 T96 14" fill="none" stroke="#4b6b68" stroke-width="0.65" opacity="0.55"/></pattern>',
    );
    this.add(`<clipPath id="mapClip"><rect x="0" y="0" width="${fmt(this.W, 1)}" height="${fmt(this.H, 1)}"/></clipPath>`);
    this.add(
      '<path id="starShape" d="M0,-5.8 L1.75,-1.8 L5.7,-1.7 L2.65,0.95 L3.55,4.9 L0,2.65 L-3.55,4.9 L-2.65,0.95 L-5.7,-1.7 L-1.75,-1.8 Z"/>',
    );
    this.add(
      '<g id="mtn"><path d="M-9,4 L-3.5,-5 L-0.5,-1.5 L3.5,-7.5 L9.5,4 Z" fill="#ccb690" stroke="#5b4530" stroke-width="0.85" stroke-linejoin="round"/><path d="M-3.5,-5 L-1.6,4 M3.5,-7.5 L4.8,4" fill="none" stroke="#5b4530" stroke-width="0.55" opacity="0.6"/></g>',
    );
    this.add(
      '<g id="hill"><path d="M-8,2.5 Q-4,-4.5 0,2.5 M0.5,2.5 Q5,-3.8 9.5,2.5" fill="none" stroke="#6a5238" stroke-width="0.9" stroke-linecap="round"/></g>',
    );
    this.add(
      '<g id="tree"><path d="M0,3.2 L0,-1" stroke="#5a4530" stroke-width="0.7"/><path d="M0,-7.5 L-3.2,-1.8 L3.2,-1.8 Z M0,-4.8 L-3.9,1.9 L3.9,1.9 Z" fill="#7d8a5e" stroke="#4e5b39" stroke-width="0.5" stroke-linejoin="round"/></g>',
    );
    this.add(
      '<g id="tree2"><path d="M0,3.2 L0,0" stroke="#5a4530" stroke-width="0.7"/><path d="M0,-6 C3,-6 4.5,-3.5 3.5,-1.5 C5,0 3.5,2.5 1,2.2 C-0.5,3 -2.5,2 -3,0.8 C-5,-0.5 -4.5,-3.5 -2.8,-4 C-2.8,-5.5 -1,-6 0,-6 Z" fill="#8b976b" stroke="#4e5b39" stroke-width="0.5"/></g>',
    );
    this.add(
      '<g id="marsh"><path d="M-6,2 L-2,2 M0,2 L4,2 M5,-1.5 L8,-1.5 M-5.5,-2.2 L-2.5,-2.2" stroke="#56706a" stroke-width="0.8" stroke-linecap="round"/><path d="M-3,2 L-3,-2 M2,2 L2,-1" stroke="#56706a" stroke-width="0.6"/></g>',
    );
    this.add(
      '<g id="desert"><circle cx="-4" cy="1" r="0.9" fill="#9a7a4e"/><circle cx="0" cy="-1.2" r="0.8" fill="#9a7a4e"/><circle cx="4.2" cy="1.5" r="0.8" fill="#9a7a4e"/><path d="M-6,3.2 L-2,3.2 M1,3.2 L5,3.2" stroke="#9a7a4e" stroke-width="0.6" stroke-linecap="round"/></g>',
    );
    this.add(
      '<g id="ship"><path d="M-19,6 L19,6 L14,13 L-14,13 Z" fill="#b69a72" stroke="#4f3b26" stroke-width="1" stroke-linejoin="round"/><path d="M0,6 L0,-18" stroke="#4f3b26" stroke-width="1.2"/><path d="M1,-16 Q13,-8 2,1 Z" fill="#ead9b6" stroke="#4f3b26" stroke-width="0.8" stroke-linejoin="round"/><path d="M-1,-12 Q-11,-5 -2,2 Z" fill="#ead9b6" stroke="#4f3b26" stroke-width="0.8" stroke-linejoin="round"/><path d="M-19,3 Q0,7 19,3" fill="none" stroke="#4f3b26" stroke-width="1"/></g>',
    );
    this.add(
      "<style>" +
        ".serif{font-family:'Palatino Linotype','Book Antiqua',Palatino,Georgia,'Times New Roman',serif;}" +
        `.land-halo{font-family:${FONT};font-weight:700;fill:none;stroke:#f4e7c9;stroke-width:3.6;stroke-linejoin:round;letter-spacing:0.9px;opacity:0.93;}` +
        `.land-label{font-family:${FONT};font-weight:700;fill:#33231a;letter-spacing:0.9px;}` +
        `.sea-halo{font-family:${FONT};font-style:italic;fill:none;stroke:#a9c3bc;stroke-width:3.4;stroke-linejoin:round;letter-spacing:1.1px;opacity:0.95;}` +
        `.sea-label{font-family:${FONT};font-style:italic;fill:#31575a;letter-spacing:1.1px;}` +
        `.coast-halo{font-family:${FONT};font-style:italic;fill:none;stroke:#f4e7c9;stroke-width:2.6;stroke-linejoin:round;letter-spacing:0.4px;opacity:0.9;}` +
        `.coast-label{font-family:${FONT};font-style:italic;fill:#2f5a5c;letter-spacing:0.4px;font-weight:700;}` +
        "text{user-select:none;}" +
        "</style>",
    );
    this.add("</defs>");
  }

  private emitPageBackground(): void {
    this.add(`<rect x="0" y="0" width="${PAGE_W}" height="${PAGE_H}" fill="url(#parchmentGrad)"/>`);
    for (let i = 0; i < 8; i++) {
      const cx = this.rng.uniform(0, PAGE_W);
      const cy = this.rng.uniform(0, PAGE_H);
      const r = this.rng.uniform(90, 260);
      this.add(`<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(r)}" fill="#b48b54" opacity="${fmt(this.rng.uniform(0.025, 0.055), 3)}"/>`);
    }
  }

  private emitFrame(): void {
    this.add(`<rect x="26" y="26" width="${PAGE_W - 52}" height="${PAGE_H - 52}" rx="10" fill="none" stroke="#4a3523" stroke-width="3"/>`);
    this.add(`<rect x="36" y="36" width="${PAGE_W - 72}" height="${PAGE_H - 72}" rx="6" fill="none" stroke="#4a3523" stroke-width="1.1"/>`);
    this.add(`<rect x="${FRAME_X}" y="${FRAME_Y}" width="${FRAME_W}" height="${FRAME_H}" fill="none" stroke="#4a3523" stroke-width="2.4"/>`);
    this.add(`<rect x="${FRAME_X + 9}" y="${FRAME_Y + 9}" width="${FRAME_W - 18}" height="${FRAME_H - 18}" fill="none" stroke="#4a3523" stroke-width="0.9"/>`);
    const corners: Pt[] = [
      [FRAME_X, FRAME_Y], [FRAME_X + FRAME_W, FRAME_Y],
      [FRAME_X, FRAME_Y + FRAME_H], [FRAME_X + FRAME_W, FRAME_Y + FRAME_H],
    ];
    for (const [cx, cy] of corners) {
      this.add(`<path d="M${cx},${cy - 9} L${cx + 9},${cy} L${cx},${cy + 9} L${cx - 9},${cy} Z" fill="#ead8b4" stroke="#4a3523" stroke-width="1.4"/>`);
    }
    for (let i = 1; i < Math.floor(this.W / 100); i++) {
      const x = fmt(this.ox + i * 100 * this.scale);
      this.add(`<line x1="${x}" y1="${MAP_Y - 9}" x2="${x}" y2="${MAP_Y + 9}" stroke="#4a3523" stroke-width="0.9"/>`);
      this.add(`<line x1="${x}" y1="${MAP_Y + MAP_H - 9}" x2="${x}" y2="${MAP_Y + MAP_H + 9}" stroke="#4a3523" stroke-width="0.9"/>`);
    }
    for (let i = 1; i < Math.floor(this.H / 100); i++) {
      const y = fmt(this.oy + i * 100 * this.scale);
      this.add(`<line x1="${MAP_X - 9}" y1="${y}" x2="${MAP_X + 9}" y2="${y}" stroke="#4a3523" stroke-width="0.9"/>`);
      this.add(`<line x1="${MAP_X + MAP_W - 9}" y1="${y}" x2="${MAP_X + MAP_W + 9}" y2="${y}" stroke="#4a3523" stroke-width="0.9"/>`);
    }
  }

  private emitTitleCartouche(): void {
    const cx = PAGE_W / 2;
    const w = 900, h = 78;
    const x = cx - w / 2, y = 42;
    this.add(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="url(#cartoucheGrad)" stroke="#4a3523" stroke-width="2.4"/>`);
    this.add(`<rect x="${x + 7}" y="${y + 7}" width="${w - 14}" height="${h - 14}" rx="6" fill="none" stroke="#4a3523" stroke-width="0.9"/>`);
    for (const sx of [x + 30, x + w - 30]) {
      this.add(`<path d="M${sx},${y + h / 2 - 9} L${sx + 9},${y + h / 2} L${sx},${y + h / 2 + 9} L${sx - 9},${y + h / 2} Z" fill="#8c6a42" stroke="#4a3523" stroke-width="0.8"/>`);
    }
    const title = this.cfg.title.toUpperCase();
    const fs = title.length <= 20 ? 31 : 26;
    this.add(`<text class="serif" x="${cx}" y="${y + 37}" text-anchor="middle" font-size="${fs}" font-weight="700" letter-spacing="4" fill="#332314">${esc(title)}</text>`);
    this.add(`<text class="serif" x="${cx}" y="${y + 62}" text-anchor="middle" font-size="13.5" font-style="italic" letter-spacing="1.6" fill="#5a432c">${esc(this.subtitle())}</text>`);
  }

  private subtitle(): string {
    return this.political ? `${this.cfg.subtitle} — Political Map` : this.cfg.subtitle;
  }

  private emitFooterBand(): void {
    const x = 100, y = 1162, w = 1600, h = 148;
    this.add(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="#f1e4c6" fill-opacity="0.93" stroke="#4a3523" stroke-width="1.9"/>`);
    this.add(`<rect x="${x + 8}" y="${y + 8}" width="${w - 16}" height="${h - 16}" rx="3" fill="none" stroke="#4a3523" stroke-width="0.8"/>`);

    this.add('<text class="serif" x="124" y="1188" font-size="11.5" font-weight="700" letter-spacing="2.6" fill="#6a4e33">THE GREAT POWERS</text>');
    this.add('<line x1="124" y1="1195" x2="1676" y2="1195" stroke="#6a4e33" stroke-width="0.7" opacity="0.55"/>');
    const powers = this.v.powers;
    const colW = (1676 - 124) / Math.max(1, powers.length);
    powers.forEach((power, i) => {
      const px = 124 + i * colW;
      const cy = 1221;
      const sx = px + 14;
      this.add(
        `<path d="M${fmt(sx - 11, 2)},${cy - 16} L${fmt(sx + 11, 2)},${cy - 16} L${fmt(sx + 11, 2)},${cy - 1} Q${fmt(sx + 11, 2)},${cy + 9} ${fmt(sx, 2)},${cy + 14} Q${fmt(sx - 11, 2)},${cy + 9} ${fmt(sx - 11, 2)},${cy - 1} Z" fill="${escAttr(power.color)}" stroke="#2e2015" stroke-width="0.9"/>`,
      );
      this.add(
        `<path d="M${fmt(sx - 7, 2)},${cy - 12} L${fmt(sx + 7, 2)},${cy - 12} L${fmt(sx + 7, 2)},${cy - 2} Q${fmt(sx + 7, 2)},${cy + 5} ${fmt(sx, 2)},${cy + 8} Q${fmt(sx - 7, 2)},${cy + 5} ${fmt(sx - 7, 2)},${cy - 2} Z" fill="none" stroke="#f0e2c2" stroke-width="0.7" opacity="0.75"/>`,
      );
      const nameFs = power.name.length <= 11 ? 12.8 : 11.2;
      this.add(`<text class="serif" x="${fmt(px + 33)}" y="${cy - 4}" font-size="${fmt(nameFs, 1)}" font-weight="700" letter-spacing="0.5" fill="#322214">${esc(power.name.toUpperCase())}</text>`);
      this.add(`<text class="serif" x="${fmt(px + 33)}" y="${cy + 9}" font-size="9" font-style="italic" fill="#6a4e33">${esc(power.adjective)}</text>`);
      const unitText = power.units.map(u => `${u.kind} ${u.province}`).join(" · ");
      let ufs = 8.8;
      if (unitText.length * ufs * 0.58 > colW - 40) ufs = Math.max(7.4, (colW - 40) / Math.max(1, unitText.length * 0.58));
      this.add(`<text class="serif" x="${fmt(px + 33)}" y="${cy + 23}" font-size="${fmt(ufs, 1)}" fill="#4a3523">${esc(unitText)}</text>`);
    });

    // Legend row (capital entry removed; spacing re-balanced).
    const ly = 1276;
    this.add(`<text class="serif" x="124" y="${ly}" font-size="10.5" font-weight="700" letter-spacing="2.4" fill="#6a4e33">LEGEND</text>`);
    const items: string[] = [];
    items.push(
      `<use href="#starShape" transform="translate(212,${ly - 4}) scale(0.95)" fill="#8c3a35" stroke="#2e2015" stroke-width="0.8"/>` +
        `<text class="serif" x="224" y="${ly}" font-size="9.5" fill="#4a3523">Home supply centre</text>`,
    );
    items.push(
      `<use href="#starShape" transform="translate(388,${ly - 4}) scale(0.95)" fill="#f0e2bf" stroke="#3a2919" stroke-width="0.8"/>` +
        `<text class="serif" x="400" y="${ly}" font-size="9.5" fill="#4a3523">Neutral supply centre</text>`,
    );
    items.push(
      `<line x1="590" y1="${ly - 4}" x2="626" y2="${ly - 4}" stroke="${BORDER}" stroke-width="2" stroke-dasharray="7 3.2"/>` +
        `<text class="serif" x="634" y="${ly}" font-size="9.5" fill="#4a3523">Province border</text>`,
    );
    items.push(
      `<line x1="770" y1="${ly - 4}" x2="806" y2="${ly - 4}" stroke="${SEA_BORDER}" stroke-width="1.9" stroke-dasharray="7 4.5"/>` +
        `<text class="serif" x="814" y="${ly}" font-size="9.5" fill="#4a3523">Sea zone border</text>`,
    );
    if (this.political) {
      items.push(
        `<rect x="950" y="${ly - 9}" width="14" height="9" fill="#6d3b52" opacity="0.8" stroke="#2e2015" stroke-width="0.6"/>` +
          `<rect x="968" y="${ly - 9}" width="14" height="9" fill="#6d3b52" opacity="0.34" stroke="#2e2015" stroke-width="0.6"/>` +
          `<text class="serif" x="988" y="${ly}" font-size="9.5" fill="#4a3523">Home / sphere</text>`,
      );
    } else {
      items.push(
        `<path d="M950,${ly - 4} Q962,${ly - 9} 974,${ly - 4} T998,${ly - 4}" fill="none" stroke="#5f8288" stroke-width="1.5" stroke-linecap="round"/>` +
          `<text class="serif" x="1006" y="${ly}" font-size="9.5" fill="#4a3523">River</text>`,
      );
    }
    this.add(items.join(""));

    // Proportions plaque
    const px = 1088, py = 1251, pw = 588, ph = 49;
    this.add(`<rect x="${px}" y="${py}" width="${pw}" height="${ph}" rx="5" fill="#e9d8b5" fill-opacity="0.76" stroke="#6a4e33" stroke-width="0.9"/>`);
    this.add(`<text class="serif" x="${px + 14}" y="${py + 13}" font-size="8.8" font-weight="700" letter-spacing="2" fill="#6a4e33">BOARD PROPORTIONS</text>`);
    const st = this.v.stats ?? {};
    const sp = pick(st, "spaces");
    const fr = pick(st, "fractions");
    const sc = pick(st, "supply_centers", "supplyCenters");
    const n = (o: any, k: string): number => (typeof o?.[k] === "number" && isFinite(o[k]) ? o[k] : 0);
    const pct = (k: string): string => (n(fr, k) * 100).toFixed(1);
    const line =
      `${n(sp, "total")} spaces · ${n(sp, "sea")} seas (${pct("sea")}%) · ` +
      `${n(sp, "coastal")} coasts (${pct("coastal")}%) · ` +
      `${n(sp, "inland")} inland (${pct("inland")}%) · ${n(sc, "total")} supply centres`;
    this.add(`<text class="serif" x="${px + 14}" y="${py + 27}" font-size="10" font-weight="700" fill="#3a2819">${esc(line)}</text>`);
    this.add(
      `<text class="serif" x="${px + 14}" y="${py + 40}" font-size="8.6" font-style="italic" fill="#6a4e33">Standard board reference: 75 spaces = 19 seas (25.3%) · 42 coasts (56.0%) · 14 inland (18.7%) · 34 centres</text>`,
    );

    const year = 1600 + (Math.trunc(this.cfg.seed) % 400);
    this.add(`<text class="serif" x="104" y="1320" font-size="8.6" fill="#6a4e33">Polygon generation after Red Blob Games (Amit Patel) · Fictional fan variant · Not affiliated with Hasbro / Avalon Hill</text>`);
    this.add(`<text class="serif" x="1696" y="1320" text-anchor="end" font-size="9" fill="#4a3523">Seed ${this.cfg.seed} · Anno ${roman(year)}</text>`);
  }

  private emitMap(): void {
    this.add(`<g transform="translate(${fmt(this.ox, 2)},${fmt(this.oy, 2)}) scale(${fmt(this.scale, 4)})" clip-path="url(#mapClip)">`);
    const W = fmt(this.W, 1), H = fmt(this.H, 1);
    this.add(`<rect x="0" y="0" width="${W}" height="${H}" fill="url(#seaGrad)"/>`);
    this.add(`<rect x="0" y="0" width="${W}" height="${H}" fill="url(#seaLines)" opacity="0.42"/>`);
    this.emitSeaDepth();
    this.emitSeaZoneFills();
    if (this.political) {
      this.emitPoliticalLand();
    } else {
      this.emitLandAndBiomes();
      this.emitPowerWashes();
      this.emitRivers();
      this.emitTerrainGlyphs();
    }
    this.emitBorders();
    if (this.political) this.emitPowerOutlines();
    this.emitDecorations();
    this.emitLabels();
    this.add(`<rect x="0" y="0" width="${W}" height="${H}" fill="none" stroke="#4a3523" stroke-width="1.2" opacity="0.55"/>`);
    this.add("</g>");
  }

  private emitSeaDepth(): void {
    const maxD = Math.max(1, this.v.terrain.maxWaterDist);
    const bins: Cell[][] = [[], [], []];
    for (const cell of this.v.mesh.cells) {
      if (!cell.isWater) continue;
      const frac = cell.distLand / maxD;
      bins[frac > 0.66 ? 2 : frac > 0.33 ? 1 : 0].push(cell);
    }
    const colors = ["#a2bab3", "#8da8a1", "#7c9893"];
    for (const b of [2, 1, 0]) {
      if (!bins[b].length) continue;
      const d = polygonsToPath(this.unionOf(bins[b]), 1.4, true);
      this.add(pathEl(d, { fill: colors[b], opacity: b === 2 ? 0.55 : 0.45, stroke: "none" }));
    }
  }

  private emitSeaZoneFills(): void {
    for (const p of this.seas) {
      const d = polygonsToPath([p.poly], 1.1, true);
      this.add(pathEl(d, { fill: SEA_ZONE_TINTS[p.id % SEA_ZONE_TINTS.length], opacity: 0.13, stroke: "none" }));
    }
  }

  private emitLandAndBiomes(): void {
    if (!this.lands.length) return;
    const landD = this.getLandPath();
    this.add(pathEl(landD, { fill: "none", stroke: "#ead9b5", "stroke-width": 7, opacity: 0.28, "stroke-linejoin": "round" }));
    this.add(pathEl(landD, { fill: "url(#landGrad)", stroke: "none" }));
    const groups = new Map<string, Cell[]>();
    for (const cell of this.v.mesh.cells) {
      if (cell.isWater) continue;
      let g = groups.get(cell.biome);
      if (!g) groups.set(cell.biome, (g = []));
      g.push(cell);
    }
    this.add("<g>");
    for (const biome of ["grassland", "tundra", "desert", "hills", "mountains", "forest", "marsh"]) {
      const g = groups.get(biome);
      if (!g) continue;
      const d = polygonsToPath(this.unionOf(g), 1.35, true);
      const [fill, op] = BIOME_FILL[biome] ?? ["#dccb96", 0.4];
      this.add(pathEl(d, { fill, opacity: op, stroke: "none" }));
    }
    this.add("</g>");
  }

  private emitPoliticalLand(): void {
    if (!this.lands.length) return;
    const landD = this.getLandPath();
    this.add(pathEl(landD, { fill: "none", stroke: "#ead9b5", "stroke-width": 7, opacity: 0.28, "stroke-linejoin": "round" }));
    this.add(pathEl(landD, { fill: "#e6d7b0", stroke: "none" }));
    const homes = new Set<number>();
    for (const pw of this.v.powers) for (const pid of pw.homeCenters) homes.add(pid);
    for (const p of this.lands) {
      const owner = this.sphere.get(p.id);
      if (owner === undefined) continue;
      const d = polygonsToPath([p.poly], 1.0, true);
      this.add(pathEl(d, { fill: this.powerById.get(owner)!.color, opacity: homes.has(p.id) ? 0.8 : 0.34, stroke: "none" }));
    }
  }

  private emitPowerOutlines(): void {
    const cells = this.v.mesh.cells;
    for (const power of this.v.powers) {
      const rings: Ring[] = [];
      for (const p of this.lands) if (this.sphere.get(p.id) === power.id) for (const id of p.cells) rings.push(cells[id].ring);
      if (!rings.length) continue;
      const d = polygonsToPath(unionRings(rings), 1.0, true);
      this.add(pathEl(d, { fill: "none", stroke: "#2a1d12", "stroke-width": 5.2, opacity: 0.55, "stroke-linejoin": "round" }));
      this.add(pathEl(d, { fill: "none", stroke: power.color, "stroke-width": 3.0, "stroke-linejoin": "round" }));
    }
  }

  private emitPowerWashes(): void {
    for (const power of this.v.powers) {
      for (const pid of power.homeCenters) {
        const p = this.v.provinces.get(pid);
        if (!p) continue;
        this.add(pathEl(polygonsToPath([p.poly], 1.0, true), { fill: power.color, opacity: 0.11, stroke: "none" }));
      }
    }
  }

  private emitRivers(): void {
    if (this.cfg.num_rivers <= 0) return;
    const cells = this.v.mesh.cells;
    const edges = this.v.terrain.riverEdges;
    const under: string[] = [];
    const over: string[] = [];
    for (const [i, j, flow] of edges) {
      const a = cells[i], b = cells[j];
      const w = 0.65 + 0.42 * Math.sqrt(Math.max(1, flow));
      const co = `x1="${fmt(a.cx, 1)}" y1="${fmt(a.cy, 1)}" x2="${fmt(b.cx, 1)}" y2="${fmt(b.cy, 1)}"`;
      under.push(`<line ${co} stroke="#efe1bf" stroke-width="${fmt(w + 1.8, 2)}" opacity="0.32"/>`);
      over.push(`<line ${co} stroke="#5f8288" stroke-width="${fmt(w, 2)}" opacity="0.78"/>`);
    }
    this.add('<g fill="none" stroke-linecap="round">');
    for (const s of under) this.add(s);
    for (const s of over) this.add(s);
    this.add("</g>");
  }

  private placeGlyphs(
    candidates: [number, number, number][], minDist: number, maxCount: number,
    avoid: [number, number, number][],
  ): [number, number, number][] {
    const placed: [number, number, number][] = [];
    const occupied = avoid.slice();
    const sorted = candidates
      .map((c, i) => [c, i] as const)
      .sort((a, b) => b[0][2] - a[0][2] || a[1] - b[1])
      .map(t => t[0]);
    for (const [x, y, score] of sorted) {
      if (placed.length >= maxCount) break;
      let ok = true;
      for (const [ox, oy, r] of occupied) {
        if ((x - ox) ** 2 + (y - oy) ** 2 < (minDist + r) ** 2) { ok = false; break; }
      }
      if (ok) {
        for (const [px, py] of placed) {
          if ((x - px) ** 2 + (y - py) ** 2 < minDist * minDist) { ok = false; break; }
        }
      }
      if (ok) {
        placed.push([x, y, score]);
        occupied.push([x, y, 0]);
      }
    }
    return placed;
  }

  private emitTerrainGlyphs(): void {
    const rng = rngFor(this.cfg.seed, "glyph-jitter");
    const land = this.v.mesh.cells.filter(c => !c.isWater);
    const avoid: [number, number, number][] = this.lands.map(p => [p.labelPoint[0], p.labelPoint[1], 12]);
    const xy = (c: Cell): [number, number] => [c.cx + rng.uniform(-3, 3), c.cy + rng.uniform(-3, 3)];

    let cand: [number, number, number][] = [];
    for (const c of land) {
      if (c.biome === "mountains" || c.elevation > 0.65) {
        const [x, y] = xy(c);
        cand.push([x, y, c.elevation + 0.35 * c.relief]);
      }
    }
    this.add('<g id="mountains">');
    for (const [x, y, score] of this.placeGlyphs(cand, 17, 78, avoid)) {
      this.add(useEl("mtn", x, y, 0.72 + 0.45 * Math.max(0, score - 0.55), rng.uniform(-9, 9)));
    }
    this.add("</g>");

    cand = [];
    for (const c of land) {
      if (c.biome === "hills" && c.elevation <= 0.85) {
        const [x, y] = xy(c);
        cand.push([x, y, 0.55 + 0.25 * c.relief + 0.2 * c.elevation]);
      }
    }
    this.add('<g id="hills">');
    for (const [x, y] of this.placeGlyphs(cand, 18, 96, avoid)) {
      this.add(useEl("hill", x, y, 0.78 + 0.25 * rng.random(), rng.uniform(-6, 6)));
    }
    this.add("</g>");

    cand = [];
    for (const c of land) {
      if (c.biome === "forest") {
        const [x, y] = xy(c);
        cand.push([x, y, c.moisture + 0.18 * c.relief + rng.random() * 0.12]);
      }
    }
    this.add('<g id="forests">');
    this.placeGlyphs(cand, 13.5, 190, avoid).forEach(([x, y], i) => {
      this.add(useEl(i % 3 ? "tree" : "tree2", x, y, 0.72 + 0.28 * rng.random(), rng.uniform(-5, 5)));
    });
    this.add("</g>");

    cand = [];
    for (const c of land) {
      if (c.biome === "marsh") {
        const [x, y] = xy(c);
        cand.push([x, y, 0.6 + rng.random() * 0.3]);
      }
    }
    this.add('<g id="marshes">');
    for (const [x, y] of this.placeGlyphs(cand, 15, 46, avoid)) {
      this.add(useEl("marsh", x, y, 0.8 + 0.2 * rng.random(), rng.uniform(-5, 5)));
    }
    this.add("</g>");

    cand = [];
    for (const c of land) {
      if (c.biome === "desert") {
        const [x, y] = xy(c);
        cand.push([x, y, rng.random()]);
      }
    }
    this.add('<g id="deserts">');
    for (const [x, y] of this.placeGlyphs(cand, 19, 54, avoid)) {
      this.add(useEl("desert", x, y, 0.8 + 0.25 * rng.random(), rng.uniform(-10, 10)));
    }
    this.add("</g>");
  }

  private emitBorders(): void {
    this.add(`<g fill="none" stroke="${SEA_BORDER}" stroke-width="1.9" stroke-dasharray="7 4.5" stroke-linecap="round" opacity="0.9">`);
    for (const p of this.seas) this.add(pathEl(polygonsToPath([p.poly], 1.1, true), { stroke: SEA_BORDER }));
    this.add("</g>");
    this.add(`<g fill="none" stroke="${BORDER}" stroke-width="2.1" stroke-dasharray="7 3.2" stroke-linecap="round" opacity="0.95">`);
    for (const p of this.lands) this.add(pathEl(polygonsToPath([p.poly], 0.95, true)));
    this.add("</g>");
    if (this.lands.length) {
      const landD = this.getLandPath();
      this.add(pathEl(landD, { fill: "none", stroke: "#f2e4c3", "stroke-width": 4.6, opacity: 0.45, "stroke-linejoin": "round" }));
      this.add(pathEl(landD, { fill: "none", stroke: "#3c2c1d", "stroke-width": 2.15, "stroke-linejoin": "round" }));
    }
  }

  private findSeaPointNear(x: number, y: number, margin = 70): [number, number, number] | null {
    let best: [number, number, number, Province] | null = null;
    for (const p of this.seas) {
      const [lx, ly] = p.labelPoint;
      const d = Math.hypot(lx - x, ly - y) + (pointInPolygon(p.poly, x, y) ? 0 : 300);
      if (best === null || d < best[2]) best = [lx, ly, d, p];
    }
    if (best !== null && best[2] < 600) {
      if (pointInPolygon(best[3].poly, x, y) && Math.hypot(best[0] - x, best[1] - y) > margin) return [x, y, best[2]];
      return [best[0], best[1], best[2]];
    }
    return null;
  }

  private emitDecorations(): void {
    const W = this.W, H = this.H;
    if (this.cfg.show_graticule) {
      this.add('<g stroke="#3f2d1e" stroke-width="0.6" opacity="0.07" fill="none">');
      for (let i = 1; i < 8; i++) {
        const x = fmt((W * i) / 8);
        this.add(`<line x1="${x}" y1="0" x2="${x}" y2="${fmt(H)}"/>`);
      }
      for (let j = 1; j < 5; j++) {
        const y = fmt((H * j) / 5);
        this.add(`<line x1="0" y1="${y}" x2="${fmt(W)}" y2="${y}"/>`);
      }
      this.add("</g>");
    }
    let compass: Pt | null = null;
    if (this.cfg.show_compass) {
      const cands: Pt[] = [[W - 125, 135], [W - 125, H - 135], [135, 135], [135, H - 135]];
      for (const [cx, cy] of cands) {
        const f = this.findSeaPointNear(cx, cy);
        if (f) { compass = [f[0], f[1]]; break; }
      }
    }
    if (compass && this.cfg.show_rhumb_lines) {
      const [cx, cy] = compass;
      this.add('<g stroke="#3f2d1e" stroke-width="0.55" opacity="0.10" fill="none">');
      for (let k = 0; k < 16; k++) {
        const ang = (k * TAU) / 16;
        this.add(`<line x1="${fmt(cx)}" y1="${fmt(cy)}" x2="${fmt(cx + Math.cos(ang) * 2600)}" y2="${fmt(cy + Math.sin(ang) * 2600)}"/>`);
      }
      this.add("</g>");
    }
    if (compass) this.drawCompass(compass[0], compass[1], 52);
    if (this.cfg.show_sea_monster) this.drawShip();
    this.drawScaleBar();
  }

  private drawCompass(cx: number, cy: number, r: number): void {
    this.add(`<g transform="translate(${fmt(cx)},${fmt(cy)})" opacity="0.78">`);
    this.add(`<circle r="${fmt(r * 1.04)}" fill="#f0e2c2" fill-opacity="0.42" stroke="#4a3523" stroke-width="1.3"/>`);
    this.add(`<circle r="${fmt(r * 0.86)}" fill="none" stroke="#4a3523" stroke-width="0.8"/>`);
    this.add(`<circle r="${fmt(r * 0.58)}" fill="none" stroke="#4a3523" stroke-width="0.6" stroke-dasharray="2 3"/>`);
    for (let k = 0; k < 8; k++) {
      const ang = ((k + 0.5) * TAU) / 8;
      this.add(`<line x1="0" y1="0" x2="${fmt(Math.cos(ang) * r * 0.72)}" y2="${fmt(Math.sin(ang) * r * 0.72)}" stroke="#4a3523" stroke-width="1.0"/>`);
    }
    for (let k = 0; k < 8; k++) {
      const ang = (k * TAU) / 8 - Math.PI / 2;
      const length = r * (k % 2 === 0 ? 0.96 : 0.66);
      const hw = k % 2 === 0 ? 8.5 : 6.5;
      const tx = Math.cos(ang) * length, ty = Math.sin(ang) * length;
      const lx = Math.cos(ang + Math.PI / 2) * hw, ly = Math.sin(ang + Math.PI / 2) * hw;
      const rx = Math.cos(ang - Math.PI / 2) * hw, ry = Math.sin(ang - Math.PI / 2) * hw;
      this.add(`<path d="M0,0 L${fmt(lx)},${fmt(ly)} L${fmt(tx)},${fmt(ty)} Z" fill="#4a3523" stroke="#3a2919" stroke-width="0.6"/>`);
      this.add(`<path d="M0,0 L${fmt(rx)},${fmt(ry)} L${fmt(tx)},${fmt(ty)} Z" fill="#ead9b5" stroke="#3a2919" stroke-width="0.6"/>`);
    }
    this.add('<circle r="5" fill="#d6b06a" stroke="#3a2919" stroke-width="0.9"/>');
    const labels: [string, number, number][] = [["N", 0, -r * 1.18], ["E", r * 1.18, 0], ["S", 0, r * 1.25], ["W", -r * 1.18, 0]];
    for (const [label, dx, dy] of labels) {
      this.add(`<text class="serif" x="${fmt(dx)}" y="${fmt(dy)}" text-anchor="middle" font-size="14" font-weight="700" fill="#3a2919">${label}</text>`);
    }
    this.add("</g>");
  }

  private drawShip(): void {
    let best: [number, Cell] | null = null;
    for (const c of this.v.mesh.cells) {
      if (!c.isWater || c.distLand < 2) continue;
      if (c.x < 200 || c.x > this.W - 220 || c.y < 200 || c.y > this.H - 170) continue;
      let d = c.distLand + 0.25 * c.relief;
      for (const p of this.seas) {
        if (Math.hypot(c.cx - p.labelPoint[0], c.cy - p.labelPoint[1]) < 75) d -= 3;
      }
      if (best === null || d > best[0]) best = [d, c];
    }
    if (!best) return;
    const c = best[1];
    this.add('<g opacity="0.38">');
    this.add(useEl("ship", c.cx, c.cy, 0.9, -8));
    this.add("</g>");
  }

  private drawScaleBar(): void {
    const H = this.H;
    const x = 124, y = H - 58, seg = 62, n = 4;
    this.add(`<rect x="${fmt(x - 16)}" y="${fmt(y - 29)}" width="${fmt(seg * n + 34)}" height="47" rx="4" fill="#f0e2c2" fill-opacity="0.74" stroke="#4a3523" stroke-width="0.8"/>`);
    for (let i = 0; i < n; i++) {
      const fill = i % 2 === 0 ? "#3a2919" : "#e9d7b2";
      this.add(`<rect x="${fmt(x + i * seg)}" y="${fmt(y - 12)}" width="${fmt(seg)}" height="6" fill="${fill}" stroke="#3a2919" stroke-width="0.8"/>`);
    }
    for (let i = 0; i <= n; i++) {
      const tx = fmt(x + i * seg);
      this.add(`<line x1="${tx}" y1="${fmt(y - 15)}" x2="${tx}" y2="${fmt(y - 3)}" stroke="#3a2919" stroke-width="0.9"/>`);
    }
    for (let i = 0; i <= n; i += 2) {
      this.add(`<text class="serif" x="${fmt(x + i * seg)}" y="${fmt(y + 9)}" text-anchor="middle" font-size="8.5" fill="#3a2919">${i * 60}</text>`);
    }
    this.add(`<text class="serif" x="${fmt(x + (seg * n) / 2)}" y="${fmt(y - 18)}" text-anchor="middle" font-size="8.2" letter-spacing="1.4" fill="#4a3523">LEAGUES</text>`);
  }

  private fitLabel(name: string, area: number, minFs: number, maxFs: number, factor: number): [string[], number] {
    const radius = Math.sqrt(Math.max(area, 1) / Math.PI);
    let fs = Math.min(maxFs, Math.max(minFs, factor * radius));
    const words = name.split(/\s+/).filter(Boolean);
    let lines = [name];
    if (words.length >= 2 && (name.length > 13 || name.length * fs * 0.6 > 1.72 * radius)) {
      let bestScore = Infinity;
      for (let i = 1; i < words.length; i++) {
        const a = words.slice(0, i).join(" ");
        const b = words.slice(i).join(" ");
        const score = Math.max(a.length, b.length);
        if (score < bestScore) { bestScore = score; lines = [a, b]; }
      }
    }
    const longest = Math.max(...lines.map(l => l.length));
    while (fs > minFs && longest * fs * 0.6 > 1.78 * radius) fs -= 0.4;
    return [lines, Math.max(minFs, fs)];
  }

  private emitLabels(): void {
    for (const p of this.seas) {
      const [x, y] = p.labelPoint;
      const [lines, fs] = this.fitLabel(p.name, p.area, 9.4, 15.5, 0.128);
      this.add('<g class="sea">');
      for (const s of this.textPair(x, y, lines, fs, "sea-label", "sea-halo", 1.05)) this.add(s);
      this.add("</g>");
    }
    for (const p of this.lands) {
      const [x, y] = p.labelPoint;
      const [lines, fs] = this.fitLabel(p.name, p.area, 8.4, 15.2, 0.2);
      const lineHeight = 1.05;
      const blockH = lines.length * fs * lineHeight;
      const hasSc = !!p.sc;
      const starY = hasSc ? y - blockH * 0.5 - fs * 0.62 - fs * 0.22 : y;
      this.add('<g class="land-label-group">');
      if (hasSc) {
        const color = p.power && !this.political ? this.powerById.get(p.power)?.color ?? "#f2e4c2" : "#f2e4c2";
        const starScale = Math.min(1.05, Math.max(0.72, fs / 12));
        this.add(useEl("starShape", x, starY, starScale, 0, { fill: color, stroke: "#2e2015", "stroke-width": 0.85 }));
      }
      const textCy = y + (hasSc ? fs * 0.46 : 0);
      for (const s of this.textPair(x, textCy, lines, fs, "land-label", "land-halo", lineHeight)) this.add(s);
      for (const coast of p.coasts) {
        const [cx, cy] = coast.labelPoint;
        for (const s of this.textPair(cx, cy, [coast.code], 7, "coast-label", "coast-halo")) this.add(s);
      }
      this.add("</g>");
    }
  }

  private emitAging(): void {
    const rng = rngFor(this.cfg.seed, "foxing");
    this.add('<g id="foxing" filter="url(#softBlur)">');
    for (let k = 0; k < 26; k++) {
      let x: number, y: number;
      if (rng.random() < 0.65) {
        const side = rng.randrange(4);
        if (side === 0) { x = rng.uniform(0, PAGE_W); y = rng.uniform(0, 90); }
        else if (side === 1) { x = rng.uniform(0, PAGE_W); y = rng.uniform(PAGE_H - 90, PAGE_H); }
        else if (side === 2) { x = rng.uniform(0, 90); y = rng.uniform(0, PAGE_H); }
        else { x = rng.uniform(PAGE_W - 90, PAGE_W); y = rng.uniform(0, PAGE_H); }
      } else {
        x = rng.uniform(0, PAGE_W);
        y = rng.uniform(0, PAGE_H);
      }
      const r = rng.uniform(2, 11);
      const op = rng.uniform(0.05, 0.14);
      const ry = r * rng.uniform(0.65, 1);
      this.add(`<ellipse cx="${fmt(x)}" cy="${fmt(y)}" rx="${fmt(r)}" ry="${fmt(ry)}" fill="#7a4f2a" opacity="${fmt(op, 3)}"/>`);
    }
    this.add("</g>");
    if (this.cfg.grain) {
      this.add(`<rect x="0" y="0" width="${PAGE_W}" height="${PAGE_H}" filter="url(#grain)" opacity="0.52" style="mix-blend-mode:multiply" pointer-events="none"/>`);
      this.add(`<rect x="0" y="0" width="${PAGE_W}" height="${PAGE_H}" filter="url(#fibres)" opacity="0.24" style="mix-blend-mode:multiply" pointer-events="none"/>`);
    }
    this.add(`<rect x="0" y="0" width="${PAGE_W}" height="${PAGE_H}" fill="url(#vignetteGrad)" pointer-events="none"/>`);
    this.add(`<rect x="0" y="0" width="${PAGE_W}" height="${PAGE_H}" fill="none" stroke="#4a3523" stroke-width="2" opacity="0.35" pointer-events="none"/>`);
  }
}

function pick(o: Record<string, any>, ...keys: string[]): any {
  for (const k of keys) if (o[k] !== undefined) return o[k];
  return undefined;
}

/** Render the map. "physical" = biomes, rivers, glyphs; "political" = power territories. */
export function renderSvg(variant: Variant, style: "physical" | "political" = "physical"): string {
  setCornerRound(variant.config.corner_round);
  return new SvgRenderer(variant, style).render();
}
