/** Supply centres, great-power starting positions, and starting units. */
import type { MapConfig } from "./config";
import { resolvedHomeScs } from "./config";
import { MinHeap } from "./heap";
import { NameGenerator } from "./naming";
import { rngFor } from "./rng";
import type { Power, Province, Unit } from "./types";

/** Muted heraldic colours that sit comfortably on parchment. */
export const POWER_COLORS = [
  "#8c3a35", // crimson
  "#2f4868", // navy
  "#3e6b7a", // teal blue
  "#4d4b47", // charcoal
  "#4f6a45", // forest green
  "#a2742e", // ochre
  "#6d3b52", // burgundy
  "#5b5f8a", // slate violet
  "#7a553a", // umber
  "#3f6f5a", // pine
  "#8a5a3c", // sienna
  "#5e4a6e", // plum
];

export function powerToDict(power: Power, provinces: Map<number, Province>): Record<string, any> {
  const prov = (id: number): Province => {
    const p = provinces.get(id);
    if (!p) throw new Error(`Unknown province ${id}`);
    return p;
  };
  return {
    id: power.id,
    name: power.name,
    adjective: power.adjective,
    color: power.color,
    home_centers: power.homeCenters.map(p => prov(p).code),
    home_center_names: power.homeCenters.map(p => prov(p).name),
    units: power.units.map(u => {
      const out: Record<string, string> = { kind: u.kind, province: u.province };
      if (u.coast) out.coast = u.coast;
      return out;
    }),
  };
}

// ---------------------------------------------------------------------------
// Graph helpers
// ---------------------------------------------------------------------------

function edgeCost(provinces: Map<number, Province>, a: number, b: number): number {
  const ka = provinces.get(a)!.kind;
  const kb = provinces.get(b)!.kind;
  if (ka === "land" && kb === "land") return 1.0;
  if (ka === "sea" && kb === "sea") return 1.8;
  return 1.55;
}

function dijkstra(provinces: Map<number, Province>, source: number): Map<number, number> {
  const dist = new Map<number, number>([[source, 0]]);
  const pq = new MinHeap<[number, number]>((x, y) => x[0] < y[0] || (x[0] === y[0] && x[1] < y[1]));
  pq.push([0, source]);
  for (;;) {
    const top = pq.pop();
    if (!top) break;
    const [d, u] = top;
    if (d > (dist.get(u) ?? Infinity) + 1e-12) continue;
    for (const v of provinces.get(u)!.neighbors) {
      if (!provinces.has(v)) continue;
      const nd = d + edgeCost(provinces, u, v);
      if (nd < (dist.get(v) ?? Infinity) - 1e-12) {
        dist.set(v, nd);
        pq.push([nd, v]);
      }
    }
  }
  return dist;
}

function allPairs(provinces: Map<number, Province>): Map<number, Map<number, number>> {
  const out = new Map<number, Map<number, number>>();
  for (const p of provinces.keys()) out.set(p, dijkstra(provinces, p));
  return out;
}

function powerCode(name: string, used: Set<string>): string {
  const letters = [...name.toUpperCase()].filter(ch => /[A-Z]/.test(ch)).join("");
  const candidates: string[] = [];
  if (letters.length >= 3) {
    candidates.push(letters.slice(0, 3), letters.slice(0, 2) + letters[letters.length - 1], letters[0] + letters.slice(-2));
  }
  for (const c of candidates) {
    if (!used.has(c)) { used.add(c); return c; }
  }
  const base = (letters + "XXX").slice(0, 3);
  for (let i = 0; ; i++) {
    const cand = base[0] + base[1] + String.fromCharCode(65 + (i % 26));
    if (!used.has(cand)) { used.add(cand); return cand; }
  }
}

// ---------------------------------------------------------------------------
// Main assignment
// ---------------------------------------------------------------------------

/** Name every land province and sea zone; assign unique 3-letter codes. */
export function assignNames(provinces: Map<number, Province>, cfg: MapConfig, seed: number): NameGenerator {
  void cfg;
  const gen = new NameGenerator(seed, "names");
  const ids = [...provinces.keys()].sort((a, b) => a - b);
  const land = ids.map(i => provinces.get(i)!).filter(p => p.kind === "land");
  const sea = ids.map(i => provinces.get(i)!).filter(p => p.kind === "sea");

  for (const p of land) p.name = gen.landName(p.dominantBiome, p.coastal);

  const meanSeaArea = sea.reduce((s, p) => s + p.area, 0) / Math.max(1, sea.length);
  for (const p of sea) {
    const adjacent = [...p.landNeighbors].sort((a, b) => a - b)
      .map(n => provinces.get(n)?.name ?? "").filter(n => n);
    p.name = gen.seaName(adjacent, p.area / Math.max(1.0, meanSeaArea));
  }

  const codes = gen.assignCodes(ids.map(i => provinces.get(i)!.name));
  for (const p of provinces.values()) p.code = codes.get(p.name)!;
  return gen;
}

/** Choose anchors, home centres, neutral centres, units, and names for the great powers. */
export function assignPowers(
  provinces: Map<number, Province>,
  cfg: MapConfig,
  seed: number,
  nameGen: NameGenerator,
): Power[] {
  const rng = rngFor(seed, "politics");
  const landIds = [...provinces.entries()].filter(([, p]) => p.kind === "land").map(([i]) => i).sort((a, b) => a - b);
  const nPowers = cfg.num_powers;
  if (nPowers > landIds.length) throw new Error("num_powers exceeds the number of land provinces");
  const homeCounts = resolvedHomeScs(cfg);
  const nHome = homeCounts.reduce((a, b) => a + b, 0);
  if (nHome + cfg.neutral_scs > landIds.length) throw new Error("Too many supply centres for the number of land provinces");

  const allDist = allPairs(provinces);
  const cx0 = cfg.width / 2, cy0 = cfg.height / 2;
  const maxR = 0.5 * Math.hypot(cfg.width, cfg.height);
  const prov = (id: number) => provinces.get(id)!;
  const dd = (a: number, b: number, dflt: number) => allDist.get(a)!.get(b) ?? dflt;

  const periphery = (pid: number): number => {
    const p = prov(pid);
    return Math.min(1.0, Math.hypot(p.centroid[0] - cx0, p.centroid[1] - cy0) / maxR);
  };
  const angle = (pid: number): number => {
    const p = prov(pid);
    return Math.atan2(p.centroid[1] - cy0, p.centroid[0] - cx0);
  };

  const areas = new Map<number, number>(landIds.map(p => [p, prov(p).area]));
  const medianArea = [...areas.values()].sort((a, b) => a - b)[Math.floor(areas.size / 2)];
  const sizeBonus = (pid: number) => Math.min(1.5, areas.get(pid)! / Math.max(1.0, medianArea));

  // Anchors: multi-start farthest-point sampling on the province graph.
  const trials = 140;
  let bestScore = -1e18;
  let bestAnchors: number[] = [];
  for (let t = 0; t < trials; t++) {
    const startWeights = landIds.map(p => areas.get(p)! * (0.45 + periphery(p)));
    const start = rng.choices(landIds, startWeights, 1)[0];
    const anchors = [start];
    const inAnchors = new Set(anchors);
    while (anchors.length < nPowers) {
      let bestP: number | null = null;
      let bestVal = -1e18;
      for (const p of landIds) {
        if (inAnchors.has(p)) continue;
        let dmin = Infinity;
        for (const c of anchors) dmin = Math.min(dmin, dd(p, c, 0));
        const val = dmin + 0.55 * periphery(p) + 0.30 * (prov(p).coastal ? 1 : 0)
          + 0.35 * Math.min(1.2, sizeBonus(p)) + rng.random() * 0.04;
        if (val > bestVal) { bestVal = val; bestP = p; }
      }
      if (bestP === null) break;
      anchors.push(bestP);
      inAnchors.add(bestP);
    }
    if (anchors.length < nPowers) continue;
    let minPair = Infinity;
    for (let i = 0; i < anchors.length; i++) {
      for (let j = i + 1; j < anchors.length; j++) minPair = Math.min(minPair, dd(anchors[i], anchors[j], 0));
    }
    if (!isFinite(minPair)) minPair = 0;
    const meanPeriph = anchors.reduce((s, p) => s + periphery(p), 0) / nPowers;
    const coastalShare = anchors.filter(p => prov(p).coastal).length / nPowers;
    const setScore = minPair + 0.55 * meanPeriph + 0.45 * coastalShare;
    if (setScore > bestScore) { bestScore = setScore; bestAnchors = anchors; }
  }
  if (bestAnchors.length < nPowers) throw new Error("Could not choose enough capitals");

  // Order the anchors clockwise around the map, starting at the top.
  const TAU = Math.PI * 2;
  const clockwiseKey = (pid: number) => {
    const v = (angle(pid) + Math.PI / 2) % TAU;
    return v < 0 ? v + TAU : v;
  };
  const anchors = [...bestAnchors].sort((a, b) => clockwiseKey(a) - clockwiseKey(b));

  // Match the largest home-centre quotas to the anchors with the most surrounding land.
  const localArea = new Map<number, number>();
  for (const c of anchors) {
    let s = 0;
    for (const p of landIds) if (dd(c, p, 99) <= 3.6) s += areas.get(p)!;
    localArea.set(c, s);
  }
  const quotas = [...homeCounts].sort((a, b) => b - a);
  const byRoom = [...anchors].sort((a, b) => localArea.get(b)! - localArea.get(a)!);
  const quotaFor = new Map<number, number>(byRoom.map((c, i) => [c, i < quotas.length ? quotas[i] : 1]));

  // Great powers and home supply centres.
  const powerNames = Array.from({ length: nPowers }, () => nameGen.powerName());
  const usedPowerCodes = new Set<string>();
  const order = [...anchors].sort((a, b) => quotaFor.get(b)! - quotaFor.get(a)!);
  const reserved = new Set(anchors);
  const assignedHome = new Set<number>();
  const powerByAnchor = new Map<number, Power>();
  order.forEach((c, idx) => {
    const name = powerNames[idx];
    const power: Power = {
      id: powerCode(name, usedPowerCodes),
      name,
      adjective: NameGenerator.adjective(name),
      color: POWER_COLORS[idx % POWER_COLORS.length],
      homeCenters: [],
      units: [],
    };
    const quota = Math.max(1, quotaFor.get(c)!);
    const candidates = landIds
      .filter(p => !assignedHome.has(p) && !reserved.has(p))
      .sort((a, b) => (dd(c, a, 99) - dd(c, b, 99)) || (areas.get(b)! - areas.get(a)!));
    const chosen = [c];
    for (const p of candidates) {
      if (chosen.length >= quota) break;
      chosen.push(p);
    }
    if (chosen.length < quota) throw new Error("Not enough land provinces for home supply centres");
    for (const p of chosen) assignedHome.add(p);
    power.homeCenters = chosen;
    powerByAnchor.set(c, power);
  });

  // Restore clockwise order for colours/roster.
  const powers = anchors.map(c => powerByAnchor.get(c)!);
  powers.forEach((power, i) => { power.color = POWER_COLORS[i % POWER_COLORS.length]; });

  const homeAll = new Set<number>();
  for (const power of powers) {
    for (const p of power.homeCenters) {
      homeAll.add(p);
      prov(p).sc = "home";
      prov(p).power = power.id;
    }
  }

  // Neutral supply centres.
  const remaining = landIds.filter(p => !homeAll.has(p));
  const dNear = new Map<number, number>();
  for (const p of remaining) {
    let m = Infinity;
    for (const h of homeAll) m = Math.min(m, dd(p, h, 99));
    dNear.set(p, m);
  }
  const neutrals: number[] = [];
  const neutralSet = new Set<number>();
  for (let n = 0; n < cfg.neutral_scs; n++) {
    const pool = remaining.filter(p => !neutralSet.has(p));
    if (pool.length === 0) break;
    const weights = pool.map(p => {
      const size = Math.sqrt(areas.get(p)! / Math.max(1.0, medianArea));
      return Math.max(0.05, dNear.get(p)!) ** 2 * size;
    });
    const pick = rng.choices(pool, weights, 1)[0];
    neutrals.push(pick);
    neutralSet.add(pick);
    for (const p of pool) dNear.set(p, Math.min(dNear.get(p)!, dd(pick, p, 99)));
  }
  for (const p of neutrals) prov(p).sc = "neutral";

  // Starting units: one per home centre; most maritime homes become fleets.
  const fleetCounts = new Map<string, number>();
  for (const power of powers) {
    const homes = power.homeCenters;
    const coastalHomes = homes.filter(p => prov(p).coastal);
    let count = coastalHomes.length > 0 ? 1 : 0;
    if (homes.length >= 4 && coastalHomes.length >= 2) count = 2;
    fleetCounts.set(power.id, Math.min(count, coastalHomes.length));
  }
  const maritime = powers.filter(p => p.homeCenters.length === 3
    && p.homeCenters.every(h => prov(h).coastal) && fleetCounts.get(p.id) === 1);
  if (maritime.length > 0) {
    const score = (p: Power) => p.homeCenters.reduce((s, h) => s + prov(h).seaNeighbors.size, 0);
    let best = maritime[0];
    for (const p of maritime) if (score(p) > score(best)) best = p;
    fleetCounts.set(best.id, 2);
  }

  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  for (const power of powers) {
    const homes = power.homeCenters;
    const coastalHomes = homes.filter(p => prov(p).coastal);
    const fleetCount = fleetCounts.get(power.id)!;
    const priority = [...coastalHomes].sort((a, b) =>
      (prov(b).seaNeighbors.size - prov(a).seaNeighbors.size) || cmp(prov(a).code, prov(b).code));
    const fleetSet = new Set(priority.slice(0, fleetCount));
    const units: Unit[] = homes.map(p => {
      const pr = prov(p);
      if (fleetSet.has(p)) {
        return { kind: "F", province: pr.code, coast: pr.coasts.length > 0 ? pr.coasts[0].code : null };
      }
      return { kind: "A", province: pr.code, coast: null };
    });
    units.sort((a, b) => ((a.kind === "F" ? 0 : 1) - (b.kind === "F" ? 0 : 1)) || cmp(a.province, b.province));
    power.units = units;
  }

  return powers;
}
