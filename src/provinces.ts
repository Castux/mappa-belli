/**
 * Partition the terrain mesh into Diplomacy-style land provinces and sea zones.
 *
 * Land and water cells are grouped by weighted k-means++ seeding followed by balanced
 * region growing on the cell graph; the coastal/inland split is calibrated against the
 * configured target, repaired, refined for area balance and compacted.
 */
import type { Cell, Coast, Mesh, Polygon, Province, Pt, TerrainResult } from "./types";
import type { MapConfig } from "./config";
import { resolvedCoastalTarget, resolvedInlandTarget } from "./config";
import { boxRing, labelPoint, largestPolygon, polygonCentroid, unionRings } from "./geom";
import { MinHeap } from "./heap";
import { cellComponents } from "./mesh";
import { Rng, rngFor } from "./rng";

type Labels = Map<number, number>;
type Groups = Map<number, Set<number>>;

export interface ProvinceBuild {
  provinces: Map<number, Province>;
  landLabels: Map<number, number>;
  seaLabels: Map<number, number>;
  calibration: Record<string, any>;
}

const TAU = Math.PI * 2;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const sumArea = (mesh: Mesh, ids: Iterable<number>): number => {
  let s = 0;
  for (const i of ids) s += mesh.cells[i].area;
  return s;
};

function setLabels(dst: Labels, src: Labels): void {
  dst.clear();
  for (const [k, v] of src) dst.set(k, v);
}
function setGroups(dst: Groups, src: Groups): void {
  dst.clear();
  for (const [k, v] of src) dst.set(k, new Set(v));
}
const cloneGroups = (g: Groups): Groups => {
  const o: Groups = new Map();
  for (const [k, v] of g) o.set(k, new Set(v));
  return o;
};

function isCellCoastal(mesh: Mesh, i: number): boolean {
  const cells = mesh.cells;
  for (const j of cells[i].neighbors) if (cells[j].isWater) return true;
  return false;
}

function groupCoastal(mesh: Mesh, ids: Iterable<number>): boolean {
  for (const i of ids) if (isCellCoastal(mesh, i)) return true;
  return false;
}

/** Connected test of `cells` (optionally with one cell removed). */
function isConnectedSubset(mesh: Mesh, cells: Set<number>, exclude = -1): boolean {
  const n = exclude >= 0 && cells.has(exclude) ? cells.size - 1 : cells.size;
  if (n <= 1) return true;
  let start = -1;
  for (const i of cells) if (i !== exclude) { start = i; break; }
  const seen = new Set<number>([start]);
  const stack = [start];
  while (stack.length) {
    const i = stack.pop() as number;
    for (const j of mesh.cells[i].neighbors) {
      if (j !== exclude && cells.has(j) && !seen.has(j)) { seen.add(j); stack.push(j); }
    }
  }
  return seen.size === n;
}

function landGroups(labels: Labels): Groups {
  const g: Groups = new Map();
  for (const [cell, pid] of labels) {
    let s = g.get(pid);
    if (!s) g.set(pid, (s = new Set()));
    s.add(cell);
  }
  return g;
}

function maxOf<T>(items: T[], key: (t: T) => number): T {
  let best = items[0], bk = key(best);
  for (let i = 1; i < items.length; i++) {
    const k = key(items[i]);
    if (k > bk) { bk = k; best = items[i]; }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Seeding and assignment
// ---------------------------------------------------------------------------

function kmeansppSeeds(mesh: Mesh, ids: number[], k: number, weights: number[], rng: Rng, minSeparation = 0): number[] {
  if (k <= 0 || ids.length === 0) return [];
  const n = ids.length;
  k = Math.min(k, n);
  const xs = new Float64Array(n), ys = new Float64Array(n);
  for (let i = 0; i < n; i++) { xs[i] = mesh.cells[ids[i]].x; ys[i] = mesh.cells[ids[i]].y; }
  const w = new Float64Array(n);
  let ws = 0;
  for (let i = 0; i < n; i++) { w[i] = Math.max(weights[i], 1e-9); ws += w[i]; }
  for (let i = 0; i < n; i++) w[i] /= ws;
  let total = 0;
  for (let i = 0; i < n; i++) total += w[i];

  const search = (arr: Float64Array, r: number): number => {
    let c = 0;
    for (let i = 0; i < n; i++) { c += arr[i]; if (c >= r) return i; }
    return n;
  };
  const first = Math.min(search(w, rng.random() * total), n - 1);
  const seeds = [ids[first]];
  const d2 = new Float64Array(n);
  for (let i = 0; i < n; i++) d2[i] = (xs[i] - xs[first]) ** 2 + (ys[i] - ys[first]) ** 2;
  const ww = new Float64Array(n);
  const ms2 = minSeparation * minSeparation;
  for (let t = 0; t < k - 1; t++) {
    let s = 0;
    for (let i = 0; i < n; i++) {
      ww[i] = w[i] * Math.max(d2[i], 1e-6);
      if (minSeparation > 0 && d2[i] < ms2) ww[i] = 0;
      s += ww[i];
    }
    if (s <= 1e-15) {
      s = 0;
      for (let i = 0; i < n; i++) { ww[i] = w[i] * Math.max(d2[i], 1e-6); s += ww[i]; }
    }
    const idx = Math.min(search(ww, rng.random() * s), n - 1);
    seeds.push(ids[idx]);
    for (let i = 0; i < n; i++) {
      const d = (xs[i] - xs[idx]) ** 2 + (ys[i] - ys[idx]) ** 2;
      if (d < d2[i]) d2[i] = d;
    }
  }
  return seeds;
}

/**
 * Balanced multi-source region growing: the region with the smallest area relative to its
 * target claims its nearest unclaimed frontier cell next.
 */
function balancedGrow(mesh: Mesh, seedsIn: number[], allowed: Set<number>, targetAreas: number[] | null = null): Labels {
  if (seedsIn.length === 0 || allowed.size === 0) return new Map();
  const seeds = seedsIn.filter(s => allowed.has(s));
  const n = seeds.length;
  if (n === 0) return new Map();
  let targets: number[];
  if (targetAreas === null || targetAreas.length !== n) {
    const total = sumArea(mesh, allowed);
    targets = new Array(n).fill(total / n);
  } else targets = targetAreas;
  targets = targets.map(t => Math.max(1, t));
  const cells = mesh.cells;
  const regOf: Labels = new Map();
  seeds.forEach((s, r) => regOf.set(s, r));
  const area = seeds.map(s => cells[s].area);
  type F = [number, number];
  const fless = (a: F, b: F) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  const frontier: MinHeap<F>[] = seeds.map(() => new MinHeap<F>(fless));

  const addFrontier = (r: number, cellId: number): void => {
    const sc = cells[seeds[r]];
    for (const k of cells[cellId].neighbors) {
      if (allowed.has(k) && !regOf.has(k)) {
        const c = cells[k];
        frontier[r].push([Math.hypot(c.x - sc.x, c.y - sc.y), k]);
      }
    }
  };
  for (let r = 0; r < n; r++) addFrontier(r, seeds[r]);
  const pq = new MinHeap<F>(fless);
  for (let r = 0; r < n; r++) pq.push([0, r]);
  let remaining = allowed.size - regOf.size;
  while (pq.size > 0 && remaining > 0) {
    const r = (pq.pop() as F)[1];
    const h = frontier[r];
    while (h.size > 0 && regOf.has((h.peek() as F)[1])) h.pop();
    if (h.size === 0) continue;
    const j = (h.pop() as F)[1];
    if (regOf.has(j)) { pq.push([area[r] / targets[r], r]); continue; }
    regOf.set(j, r);
    area[r] += cells[j].area;
    remaining--;
    addFrontier(r, j);
    pq.push([area[r] / targets[r], r]);
  }

  // Safety net for unreachable pockets.
  while (remaining > 0) {
    let progressed = false;
    const rest = [...allowed].filter(i => !regOf.has(i)).sort((a, b) => a - b);
    for (const i of rest) {
      for (const j of cells[i].neighbors) {
        const rj = regOf.get(j);
        if (rj !== undefined) {
          regOf.set(i, rj);
          area[rj] += cells[i].area;
          remaining--;
          progressed = true;
          break;
        }
      }
      if (remaining <= 0) break;
    }
    if (!progressed) break;
  }
  return regOf;
}

/** Largest-remainder allocation with a minimum per component. */
function allocate(total: number, scores: number[], minimum = 1): number[] {
  const n = scores.length;
  if (n === 0) return [];
  minimum = Math.min(minimum, Math.max(1, Math.floor(total / Math.max(1, n))));
  const remaining = Math.max(0, total - minimum * n);
  const ss = scores.reduce((a, b) => a + b, 0) || 1;
  const quotas = scores.map(s => (s / ss) * remaining);
  const floors = quotas.map(q => Math.floor(q));
  const leftover = remaining - floors.reduce((a, b) => a + b, 0);
  const order = [...Array(n).keys()].sort((a, b) => (quotas[b] - floors[b]) - (quotas[a] - floors[a]));
  for (const i of order.slice(0, leftover)) floors[i]++;
  return floors.map(f => minimum + f);
}

function coastWeightCell(mesh: Mesh, i: number): number {
  const c = mesh.cells[i];
  if (c.isWater) {
    return c.neighbors.some(j => !mesh.cells[j].isWater) ? 1 : Math.exp(-Math.max(0, c.distLand - 1) / 2);
  }
  return c.neighbors.some(j => mesh.cells[j].isWater) ? 1 : Math.exp(-Math.max(0, c.distWater - 1) / 1.8);
}

function landSeedWeights(mesh: Mesh, ids: number[], bias: number): number[] {
  // Squared coastal bonus: even modest bias strongly favours seeds near the shore.
  return ids.map(i => mesh.cells[i].area * (0.04 + (1 + bias * coastWeightCell(mesh, i)) ** 2));
}

function partitionLandOnce(mesh: Mesh, cfg: MapConfig, bias: number, seed: number, stream: string): Labels {
  const rng = rngFor(seed, stream);
  const landIds = mesh.cells.filter(c => !c.isWater).map(c => c.id);
  if (landIds.length === 0) throw new Error("No land cells to partition");
  let comps = cellComponents(mesh.cells, landIds, i => !mesh.cells[i].isWater);
  const areaOf = (comp: number[]) => sumArea(mesh, comp);
  if (comps.length > cfg.land_provinces) {
    comps.sort((a, b) => areaOf(b) - areaOf(a));
    comps = comps.slice(0, cfg.land_provinces);
  }
  comps.sort((a, b) => areaOf(b) - areaOf(a));
  const compAreas = comps.map(areaOf);
  const counts = allocate(cfg.land_provinces, compAreas, 1);

  const labels: Labels = new Map();
  let offset = 0;
  comps.forEach((comp, ci) => {
    const count = counts[ci];
    if (count <= 0) return;
    const allowedComp = new Set(comp);
    // Avoid seeding one-cell-wide headlands: need at least three land neighbours.
    const roomy = comp.filter(i => {
      let c = 0;
      for (const j of mesh.cells[i].neighbors) if (allowedComp.has(j)) c++;
      return c >= 3;
    });
    const pool = roomy.length >= count ? roomy : comp;
    const weights = landSeedWeights(mesh, pool, bias);
    const seeds = kmeansppSeeds(mesh, pool, count, weights, rng, cfg.spacing * 0.6);
    const nu = Math.max(1, new Set(seeds).size);
    const target = areaOf(comp) / nu;
    const local = balancedGrow(mesh, seeds, allowedComp, new Array(new Set(seeds).size).fill(target));
    let maxId = -1;
    for (const [cell, rid] of local) { labels.set(cell, offset + rid); if (rid > maxId) maxId = rid; }
    offset += maxId + 1;
  });
  return labels;
}

interface LandStats {
  areas: Map<number, number>;
  coastal: Map<number, boolean>;
  neighbors: Map<number, Set<number>>;
}

function landStats(mesh: Mesh, labels: Labels, groups: Groups): LandStats {
  const areas = new Map<number, number>();
  const coastal = new Map<number, boolean>();
  const neighbors = new Map<number, Set<number>>();
  for (const [pid, cells] of groups) {
    areas.set(pid, sumArea(mesh, cells));
    coastal.set(pid, groupCoastal(mesh, cells));
    neighbors.set(pid, new Set());
  }
  for (const [i, pid] of labels) {
    for (const j of mesh.cells[i].neighbors) {
      const q = labels.get(j);
      if (q !== undefined && q !== pid) (neighbors.get(pid) as Set<number>).add(q);
    }
  }
  return { areas, coastal, neighbors };
}

function scoreLandPartition(mesh: Mesh, labels: Labels, cfg: MapConfig, targetCoastal: number): [number, number, number] {
  const groups = landGroups(labels);
  const n = groups.size;
  if (n === 0) return [1e9, 0, 1e9];
  const areas = [...groups.values()].map(g => sumArea(mesh, g));
  const mean = areas.reduce((a, b) => a + b, 0) / n;
  const ratios = areas.map(a => a / mean);
  const areaPenalty = ratios.reduce((s, r) => s + (r - 1) ** 2, 0) / n;
  const tiny = ratios.filter(r => r < cfg.min_province_area_ratio).length;
  const huge = ratios.filter(r => r > cfg.max_province_area_ratio).length;
  let coastal = 0;
  for (const g of groups.values()) if (groupCoastal(mesh, g)) coastal++;
  const score = Math.abs(coastal - targetCoastal) * 25 + areaPenalty * 12 + tiny * 30 + huge * 12;
  return [score, coastal, areaPenalty];
}

// ---------------------------------------------------------------------------
// Coastal repair (keeps the number of land provinces constant)
// ---------------------------------------------------------------------------

function mergeGroups(labels: Labels, groups: Groups, keep: number, drop: number): void {
  const dropped = groups.get(drop) as Set<number>;
  const kept = groups.get(keep) as Set<number>;
  for (const i of dropped) { labels.set(i, keep); kept.add(i); }
  groups.delete(drop);
}

function splitProvince(mesh: Mesh, labels: Labels, groups: Groups, pid: number, rng: Rng, preferCoastal: boolean): [number, number] | null {
  const cells = [...(groups.get(pid) as Set<number>)];
  if (cells.length < 2) return null;
  let pool: number[];
  if (preferCoastal) {
    pool = cells.filter(i => isCellCoastal(mesh, i));
    if (pool.length < 2) return null;
  } else pool = cells;
  const d2 = (i: number, ref: Cell) => (mesh.cells[i].x - ref.x) ** 2 + (mesh.cells[i].y - ref.y) ** 2;
  const start = rng.choice(pool);
  const s1 = maxOf(pool, i => d2(i, mesh.cells[start]));
  const s2 = maxOf(pool, i => d2(i, mesh.cells[s1]));
  if (s1 === s2) return null;
  const allowed = new Set(cells);
  const total = sumArea(mesh, cells);
  const lab = balancedGrow(mesh, [s1, s2], allowed, [total * 0.5, total * 0.5]);
  const part1 = new Set<number>(), part2 = new Set<number>();
  for (const [i, l] of lab) (l === 0 ? part1 : part2).add(i);
  if (part1.size === 0 || part2.size === 0) return null;
  let maxKey = -Infinity;
  for (const k of groups.keys()) if (k > maxKey) maxKey = k;
  const newId = maxKey + 1;
  for (const i of part2) labels.set(i, newId);
  groups.set(pid, part1);
  groups.set(newId, part2);
  return [pid, newId];
}

/** Smallest (combined area, a, b) tuple among pairs. */
function minPair(pairs: [number, number, number][]): [number, number, number] {
  let best = pairs[0];
  for (const p of pairs) {
    if (p[0] < best[0] || (p[0] === best[0] && (p[1] < best[1] || (p[1] === best[1] && p[2] < best[2])))) best = p;
  }
  return best;
}

function repairCoastal(mesh: Mesh, labels: Labels, target: number, seed: number): Labels {
  const rng = rngFor(seed, "coastal-repair");
  const groups = landGroups(labels);
  for (let iter = 0; iter < 250; iter++) {
    let stats = landStats(mesh, labels, groups);
    const coastalPids = [...groups.keys()].filter(p => stats.coastal.get(p));
    if (coastalPids.length === target) break;
    if (coastalPids.length > target) {
      const pairs: [number, number, number][] = [];
      for (const a of coastalPids) {
        for (const b of stats.neighbors.get(a) as Set<number>) {
          if (b > a && stats.coastal.get(b)) pairs.push([(stats.areas.get(a) as number) + (stats.areas.get(b) as number), a, b]);
        }
      }
      if (pairs.length === 0) break;
      let [, a, b] = minPair(pairs);
      if ((stats.areas.get(a) as number) < (stats.areas.get(b) as number)) [a, b] = [b, a];
      mergeGroups(labels, groups, a, b);
      stats = landStats(mesh, labels, groups);
      const inland = [...groups.keys()].filter(p => !stats.coastal.get(p) && (groups.get(p) as Set<number>).size >= 2);
      if (inland.length === 0) break;
      const pid = maxOf(inland, p => stats.areas.get(p) as number);
      splitProvince(mesh, labels, groups, pid, rng, false);
    } else {
      let candidates: number[] = [];
      for (const p of coastalPids) {
        const g = groups.get(p) as Set<number>;
        if (g.size < 2) continue;
        let cc = 0;
        for (const i of g) if (isCellCoastal(mesh, i)) cc++;
        if (cc >= 2) candidates.push(p);
      }
      if (candidates.length === 0) break;
      let areaSum = 0;
      for (const v of stats.areas.values()) areaSum += v;
      const meanArea = areaSum / groups.size;
      candidates.sort((x, y) => (stats.areas.get(y) as number) - (stats.areas.get(x) as number));
      candidates.sort((x, y) => -Math.abs((stats.areas.get(x) as number) - 1.35 * meanArea) + Math.abs((stats.areas.get(y) as number) - 1.35 * meanArea));
      let splitResult: [number, number] | null = null;
      for (const p of candidates.slice(0, 8)) {
        const snapL = new Map(labels);
        const snapG = cloneGroups(groups);
        const res = splitProvince(mesh, labels, groups, p, rng, true);
        if (res) {
          const s2 = landStats(mesh, labels, groups);
          if (s2.coastal.get(res[0]) && s2.coastal.get(res[1])) { splitResult = res; break; }
        }
        setLabels(labels, snapL);
        setGroups(groups, snapG);
      }
      if (!splitResult) break;
      stats = landStats(mesh, labels, groups);
      const inland = [...groups.keys()].filter(p => !stats.coastal.get(p));
      const pairs: [number, number, number][] = [];
      for (const a of inland) {
        for (const b of stats.neighbors.get(a) as Set<number>) {
          if (b > a && !stats.coastal.get(b)) pairs.push([(stats.areas.get(a) as number) + (stats.areas.get(b) as number), a, b]);
        }
      }
      if (pairs.length) {
        let [, a, b] = minPair(pairs);
        if ((stats.areas.get(a) as number) < (stats.areas.get(b) as number)) [a, b] = [b, a];
        mergeGroups(labels, groups, a, b);
      } else {
        let pair: [number, number] | null = null;
        const byArea = (x: number, y: number) => (stats.areas.get(x) as number) - (stats.areas.get(y) as number);
        for (const a of [...inland].sort(byArea)) {
          for (const b of [...(stats.neighbors.get(a) as Set<number>)].sort(byArea)) {
            if (stats.coastal.get(b) && (groups.get(b) as Set<number>).size >= 3) { pair = [a, b]; break; }
          }
          if (pair) break;
        }
        if (!pair) break;
        mergeGroups(labels, groups, pair[1], pair[0]);
        stats = landStats(mesh, labels, groups);
        const cands = [...groups.keys()].filter(p => stats.coastal.get(p) && (groups.get(p) as Set<number>).size >= 2);
        cands.sort((x, y) => (stats.areas.get(y) as number) - (stats.areas.get(x) as number));
        let done = false;
        for (const p of cands.slice(0, 6)) {
          const res = splitProvince(mesh, labels, groups, p, rng, true);
          if (res) {
            const s3 = landStats(mesh, labels, groups);
            if (s3.coastal.get(res[0]) && s3.coastal.get(res[1])) { done = true; break; }
          }
        }
        if (!done) break;
      }
    }
  }
  return labels;
}

/** Move boundary cells from oversized provinces to undersized neighbours. */
function refineBalance(mesh: Mesh, labels: Labels, targetCoastal: number, maxMoves = 1200): Labels {
  const groups = landGroups(labels);
  if (groups.size < 2) return labels;
  let totalArea = 0;
  for (const i of labels.keys()) totalArea += mesh.cells[i].area;
  const mean = totalArea / groups.size;
  const area = new Map<number, number>();
  const coastalCells = new Map<number, Set<number>>();
  for (const [pid, cells] of groups) {
    area.set(pid, sumArea(mesh, cells));
    const cs = new Set<number>();
    for (const i of cells) if (isCellCoastal(mesh, i)) cs.add(i);
    coastalCells.set(pid, cs);
  }
  let coastalCount = 0;
  for (const cs of coastalCells.values()) if (cs.size > 0) coastalCount++;
  const preserve = coastalCount === targetCoastal;

  for (let mv = 0; mv < maxMoves; mv++) {
    let best: [number, number, number, number] | null = null;
    for (const [pid, cells] of groups) {
      const aPid = area.get(pid) as number;
      if (aPid <= mean * 1.02 || cells.size <= 1) continue;
      for (const c of cells) {
        const w = mesh.cells[c].area;
        const nbp = new Set<number>();
        for (const j of mesh.cells[c].neighbors) {
          const lj = labels.get(j);
          if (lj !== undefined && lj !== pid) nbp.add(lj);
        }
        if (nbp.size === 0) continue;
        for (const q of nbp) {
          const gain = aPid - (area.get(q) as number) - w;
          if (gain <= 0.02 * mean) continue;
          if (preserve) {
            const cp = coastalCells.get(pid) as Set<number>, cq = coastalCells.get(q) as Set<number>;
            const before = (cp.size > 0 ? 1 : 0) + (cq.size > 0 ? 1 : 0);
            const remP = cp.size - (cp.has(c) ? 1 : 0);
            const after = (remP > 0 ? 1 : 0) + (cq.size > 0 || isCellCoastal(mesh, c) ? 1 : 0);
            if (before !== after) continue;
          }
          if (best !== null && gain <= best[0]) continue;
          if (!isConnectedSubset(mesh, cells, c)) continue;
          best = [gain, c, pid, q];
        }
      }
    }
    if (best === null) break;
    const [, c, pid, q] = best;
    (groups.get(pid) as Set<number>).delete(c);
    (groups.get(q) as Set<number>).add(c);
    labels.set(c, q);
    const w = mesh.cells[c].area;
    area.set(pid, (area.get(pid) as number) - w);
    area.set(q, (area.get(q) as number) + w);
    (coastalCells.get(pid) as Set<number>).delete(c);
    if (isCellCoastal(mesh, c)) (coastalCells.get(q) as Set<number>).add(c);
  }
  return labels;
}

function fixMicroProvinces(mesh: Mesh, labels: Labels, targetCoastal: number, seed: number, floorRatio = 0.42): Labels {
  const rng = rngFor(seed, "micro-repair");
  for (let iter = 0; iter < 16; iter++) {
    const groups = landGroups(labels);
    const areas = new Map<number, number>();
    for (const [pid, cells] of groups) areas.set(pid, sumArea(mesh, cells));
    if (groups.size < 3) break;
    let as = 0;
    for (const v of areas.values()) as += v;
    const mean = as / areas.size;
    const micros = [...groups.keys()].filter(p => (areas.get(p) as number) < floorRatio * mean)
      .sort((x, y) => (areas.get(x) as number) - (areas.get(y) as number));
    if (micros.length === 0) break;
    const m = micros[0];
    const nbp = new Set<number>();
    for (const i of groups.get(m) as Set<number>) {
      for (const j of mesh.cells[i].neighbors) {
        const q = labels.get(j);
        if (q !== undefined && q !== m) nbp.add(q);
      }
    }
    if (nbp.size === 0) break;
    let success = false;
    for (const n of [...nbp].sort((x, y) => (areas.get(x) as number) - (areas.get(y) as number))) {
      const baseL = new Map(labels);
      const baseG = cloneGroups(groups);
      const gm = groups.get(m) as Set<number>;
      const gn = groups.get(n) as Set<number>;
      for (const i of gm) { labels.set(i, n); gn.add(i); }
      groups.delete(m);
      const merged = landStats(mesh, labels, groups);
      const donors = [...merged.areas.keys()].sort((x, y) => (merged.areas.get(y) as number) - (merged.areas.get(x) as number));
      for (const donor of donors.slice(0, 10)) {
        if ((groups.get(donor) as Set<number>).size < 2) continue;
        for (const prefer of [false, true]) {
          const snapL = new Map(labels);
          const snapG = cloneGroups(groups);
          const res = splitProvince(mesh, labels, groups, donor, rng, prefer);
          if (res) {
            const s = landStats(mesh, labels, groups);
            let co = 0;
            for (const p of groups.keys()) if (s.coastal.get(p)) co++;
            let newMicro = false;
            for (const cs of groups.values()) {
              if (cs.size <= 5 && sumArea(mesh, cs) < 0.34 * mean) { newMicro = true; break; }
            }
            if (co === targetCoastal && !newMicro) { success = true; break; }
          }
          setLabels(labels, snapL);
          setGroups(groups, snapG);
        }
        if (success) break;
      }
      if (success) break;
      setLabels(labels, baseL);
      setGroups(groups, baseG);
    }
    if (!success) break;
  }
  return labels;
}

// ---------------------------------------------------------------------------
// Compaction and sea partition
// ---------------------------------------------------------------------------

/**
 * Make regions rounder by moving boundary cells to a better neighbour (majority of
 * neighbours or clearly nearer centre), rejecting moves that disconnect or unbalance.
 */
function compactRegions(
  mesh: Mesh,
  labelsIn: Labels,
  opts: { keepCoastalFlags: boolean; minAreaRatio: number; maxAreaRatio: number; strength?: number; maxPasses?: number },
): Labels {
  const strength = opts.strength ?? 1;
  const maxPasses = opts.maxPasses ?? 40;
  const labels: Labels = new Map(labelsIn);
  const cells = mesh.cells;
  const groups = landGroups(labels);
  if (groups.size < 2) return labels;
  const area = new Map<number, number>(), sx = new Map<number, number>(), sy = new Map<number, number>();
  let tot = 0;
  for (const [pid, g] of groups) {
    let a = 0, x = 0, y = 0;
    for (const i of g) { a += cells[i].area; x += cells[i].cx; y += cells[i].cy; }
    area.set(pid, a); sx.set(pid, x); sy.set(pid, y);
    tot += a;
  }
  const mean = tot / area.size;
  const spacing = Math.sqrt(mean / Math.max(1, (groups.values().next().value as Set<number>).size)) || 1;
  const coastal = (pid: number) => groupCoastal(mesh, groups.get(pid) as Set<number>);
  const flags = new Map<number, boolean>();
  if (opts.keepCoastalFlags) for (const pid of groups.keys()) flags.set(pid, coastal(pid));
  const order = [...labels.keys()].sort((a, b) => a - b);

  for (let pass = 0; pass < maxPasses; pass++) {
    let moved = 0;
    for (const i of order) {
      const a = labels.get(i) as number;
      const counts = new Map<number, number>();
      for (const j of cells[i].neighbors) {
        const b = labels.get(j);
        if (b !== undefined) counts.set(b, (counts.get(b) ?? 0) + 1);
      }
      const own = counts.get(a) ?? 0;
      const ci = cells[i];
      const nA = (groups.get(a) as Set<number>).size;
      const da = Math.hypot(ci.cx - (sx.get(a) as number) / nA, ci.cy - (sy.get(a) as number) / nA);
      let bestB = -1, bestGain = 0;
      for (const [b, cnt] of counts) {
        if (b === a) continue;
        const nB = (groups.get(b) as Set<number>).size;
        const db = Math.hypot(ci.cx - (sx.get(b) as number) / nB, ci.cy - (sy.get(b) as number) / nB);
        const gain = cnt - own + (strength * 0.9 * (da - db)) / spacing;
        if (gain > bestGain && gain > 0.9) { bestB = b; bestGain = gain; }
      }
      if (bestB < 0) continue;
      const b = bestB;
      const ar = ci.area;
      if (nA <= 1 || (area.get(a) as number) - ar < opts.minAreaRatio * mean || (area.get(b) as number) + ar > opts.maxAreaRatio * mean) continue;
      const ga = groups.get(a) as Set<number>, gb = groups.get(b) as Set<number>;
      ga.delete(i);
      if (!isConnectedSubset(mesh, ga)) { ga.add(i); continue; }
      gb.add(i);
      if (opts.keepCoastalFlags && (coastal(a) !== flags.get(a) || coastal(b) !== flags.get(b))) {
        gb.delete(i);
        ga.add(i);
        continue;
      }
      labels.set(i, b);
      area.set(a, (area.get(a) as number) - ar);
      area.set(b, (area.get(b) as number) + ar);
      sx.set(a, (sx.get(a) as number) - ci.cx); sy.set(a, (sy.get(a) as number) - ci.cy);
      sx.set(b, (sx.get(b) as number) + ci.cx); sy.set(b, (sy.get(b) as number) + ci.cy);
      moved++;
    }
    if (moved === 0) break;
  }
  return labels;
}

function partitionSeaOnce(mesh: Mesh, cfg: MapConfig, seed: number, stream: string): Labels {
  const rng = rngFor(seed, stream);
  const waterIds = mesh.cells.filter(c => c.isWater).map(c => c.id);
  if (waterIds.length === 0) throw new Error("No water cells for sea zones");
  const comps = cellComponents(mesh.cells, waterIds, i => mesh.cells[i].isWater);
  if (comps.length > cfg.sea_zones) {
    throw new Error(`${comps.length} separate water bodies cannot be split into ${cfg.sea_zones} sea zones`);
  }
  const areaOf = (comp: number[]) => sumArea(mesh, comp);
  comps.sort((a, b) => areaOf(b) - areaOf(a));
  const counts = allocate(cfg.sea_zones, comps.map(areaOf), 1);
  const labels: Labels = new Map();
  let offset = 0;
  comps.forEach((comp, ci) => {
    const weights = comp.map(i => mesh.cells[i].area * (1 + 1.3 * coastWeightCell(mesh, i)) ** 2);
    const seeds = kmeansppSeeds(mesh, comp, counts[ci], weights, rng, cfg.spacing);
    const nu = Math.max(1, new Set(seeds).size);
    const target = areaOf(comp) / nu;
    const local = balancedGrow(mesh, seeds, new Set(comp), new Array(new Set(seeds).size).fill(target));
    let maxId = -1;
    for (const [cell, rid] of local) { labels.set(cell, offset + rid); if (rid > maxId) maxId = rid; }
    offset += maxId + 1;
  });
  return labels;
}

function scoreSeaPartition(mesh: Mesh, labels: Labels): number {
  const groups = landGroups(labels);
  const areas = [...groups.values()].map(g => sumArea(mesh, g));
  if (areas.length === 0) return 1e9;
  const mean = areas.reduce((a, b) => a + b, 0) / areas.length;
  return areas.reduce((s, a) => s + (a / mean - 1) ** 2, 0) / areas.length;
}

// ---------------------------------------------------------------------------
// Coast variants and adjacency
// ---------------------------------------------------------------------------

function angleDiff(a: number, b: number): number {
  let d = (a - b + Math.PI) % TAU;
  if (d < 0) d += TAU;
  return Math.abs(d - Math.PI);
}

/** Detect provinces whose adjacent sea zones form two separate coasts (conservative). */
function detectCoasts(prov: Province, provinces: Map<number, Province>): Coast[] {
  const seaIds = [...prov.seaNeighbors].sort((a, b) => a - b);
  if (seaIds.length < 2) return [];
  const [px, py] = prov.labelPoint;
  const items: [number, number][] = seaIds.map(sid => {
    const [sx, sy] = (provinces.get(sid) as Province).labelPoint;
    return [Math.atan2(sy - py, sx - px), sid];
  });
  items.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const gapsOf = (seq: [number, number][]): [number, number][] => {
    const n = seq.length;
    const gaps: [number, number][] = [];
    for (let k = 0; k < n; k++) {
      const a1 = seq[k][0];
      const a2 = seq[(k + 1) % n][0] + (k === n - 1 ? TAU : 0);
      gaps.push([a2 - a1, k]);
    }
    return gaps;
  };
  const maxGap = (gaps: [number, number][]): [number, number] => {
    let b = gaps[0];
    for (const g of gaps) if (g[0] > b[0] || (g[0] === b[0] && g[1] > b[1])) b = g;
    return b;
  };
  const [g1, k1] = maxGap(gapsOf(items));
  const rotated: [number, number][] = items.map((_, j) => items[(k1 + 1 + j) % items.length]);
  const [g2, k2] = maxGap(gapsOf(rotated));
  const rad = (d: number) => (d * Math.PI) / 180;
  if (g1 + g2 < rad(205) || g2 < rad(32)) return [];
  const groupA = rotated.slice(0, k2 + 1);
  const groupB = rotated.slice(k2 + 1);
  if (groupA.length === 0 || groupB.length === 0) return [];

  const centroidDir = (group: [number, number][]): [number, number] => {
    let vx = 0, vy = 0;
    for (const [a] of group) { vx += Math.cos(a); vy += Math.sin(a); }
    const n = Math.hypot(vx, vy) || 1;
    return [vx / n, vy / n];
  };
  const [ax, ay] = centroidDir(groupA);
  const [bx, by] = centroidDir(groupB);
  let names: [string, string, [number, number][]][];
  if (Math.abs(ay) >= Math.abs(ax) * 0.75 && Math.abs(by) >= Math.abs(bx) * 0.75 && ay * by < 0) {
    const [north, south] = ay < by ? [groupA, groupB] : [groupB, groupA];
    names = [["nc", "north coast", north], ["sc", "south coast", south]];
  } else {
    const [east, west] = ax > bx ? [groupA, groupB] : [groupB, groupA];
    names = [["ec", "east coast", east], ["wc", "west coast", west]];
  }

  const coasts: Coast[] = [];
  const coastalLandNeighbors = [...prov.landNeighbors].filter(n => (provinces.get(n) as Province).coastal);
  for (const [code, title, group] of names) {
    const [gx, gy] = centroidDir(group);
    const seaSet = new Set(group.map(g => g[1]));
    const fleet = new Set(seaSet);
    for (const n of coastalLandNeighbors) {
      const [nx, ny] = (provinces.get(n) as Province).labelPoint;
      const ang = Math.atan2(ny - py, nx - px);
      if (angleDiff(ang, Math.atan2(gy, gx)) <= rad(100)) fleet.add(n);
    }
    let avgX = 0, avgY = 0;
    for (const sid of seaSet) {
      const lp = (provinces.get(sid) as Province).labelPoint;
      avgX += lp[0]; avgY += lp[1];
    }
    avgX /= seaSet.size; avgY /= seaSet.size;
    coasts.push({ code, title, seaZones: seaSet, fleetAdjacent: fleet, labelPoint: [0.58 * avgX + 0.42 * px, 0.58 * avgY + 0.42 * py] });
  }
  return coasts;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

function unionPolygon(mesh: Mesh, ids: number[]): Polygon {
  const poly = largestPolygon(unionRings(ids.map(i => mesh.cells[i].ring)));
  if (poly) return poly;
  let x = 0, y = 0;
  for (const i of ids) { x += mesh.cells[i].cx; y += mesh.cells[i].cy; }
  x /= ids.length; y /= ids.length;
  return { outer: boxRing(x - 0.5, y - 0.5, x + 0.5, y + 0.5), holes: [] };
}

function renumber(mesh: Mesh, labels: Labels, base: number): { labels: Labels; count: number } {
  const groups = landGroups(labels);
  const stat = (p: number): [number, number] => {
    const g = groups.get(p) as Set<number>;
    let cy = 0, cx = 0;
    for (const i of g) { cy += mesh.cells[i].cy; cx += mesh.cells[i].cx; }
    return [cy / g.size, cx / g.size];
  };
  const order = [...groups.keys()].map(p => ({ p, s: stat(p) })).sort((a, b) => a.s[0] - b.s[0] || a.s[1] - b.s[1]).map(o => o.p);
  const remap = new Map<number, number>();
  order.forEach((old, k) => remap.set(old, base + k));
  const out: Labels = new Map();
  for (const [cell, pid] of labels) out.set(cell, remap.get(pid) as number);
  return { labels: out, count: order.length };
}

export function buildProvinces(mesh: Mesh, terrain: TerrainResult, cfg: MapConfig, seed: number): ProvinceBuild {
  const targetCoastal = resolvedCoastalTarget(cfg);

  // ------------------------- land partition -------------------------
  const biasCandidates = [0, 2, 3.5, 5, 6.5, 8, 9.5, 11, 13, 15, 17.5, 20, 23, 27, 32];
  let bestLabels: Labels | null = null;
  let bestScore = Infinity, bestBias = 0, bestPenalty = Infinity;
  let bestRawLabels: Labels | null = null, bestRawScore = Infinity;
  const attempts = Math.max(1, cfg.calibration_attempts);
  for (let t = 0; t < attempts; t++) {
    let bias: number;
    if (cfg.coastal_bias !== null && cfg.coastal_bias !== undefined) bias = cfg.coastal_bias;
    else bias = biasCandidates[t % biasCandidates.length] + 1.5 * Math.floor(t / biasCandidates.length);
    const labels = partitionLandOnce(mesh, cfg, bias, seed, `land-partition-${t}`);
    const [score, coastal, penalty] = scoreLandPartition(mesh, labels, cfg, targetCoastal);
    if (score < bestRawScore) { bestRawScore = score; bestRawLabels = labels; }
    if (score < bestScore) { bestScore = score; bestLabels = labels; bestBias = bias; bestPenalty = penalty; }
    if (coastal === targetCoastal && penalty < 0.13) break;
  }
  if (bestLabels === null) throw new Error("land partition failed");

  const toRepair: Labels[] = [bestLabels];
  if (bestRawLabels !== null && bestRawLabels !== bestLabels) toRepair.push(bestRawLabels);
  let chosen: Labels | null = null;
  let chosenScore = Infinity, chosenPenalty = Infinity;
  let fallback: [Labels, number] | null = null;
  for (const cand of toRepair) {
    let repaired = repairCoastal(mesh, cand, targetCoastal, seed);
    repaired = refineBalance(mesh, repaired, targetCoastal);
    repaired = fixMicroProvinces(mesh, repaired, targetCoastal, seed);
    repaired = refineBalance(mesh, repaired, targetCoastal);
    const [qScore, qCoastal, qPenalty] = scoreLandPartition(mesh, repaired, cfg, targetCoastal);
    if (fallback === null) fallback = [repaired, qPenalty];
    if (qCoastal === targetCoastal && qScore < chosenScore) { chosen = repaired; chosenScore = qScore; chosenPenalty = qPenalty; }
  }
  if (chosen === null) [chosen, chosenPenalty] = fallback as [Labels, number];
  bestLabels = chosen;
  bestPenalty = chosenPenalty;
  if (cfg.compactness > 0) {
    bestLabels = compactRegions(mesh, bestLabels, {
      keepCoastalFlags: true,
      minAreaRatio: 0.5 * cfg.min_province_area_ratio + 0.2,
      maxAreaRatio: cfg.max_province_area_ratio * 0.9,
      strength: cfg.compactness,
    });
  }
  const { labels: landLabels, count: nLand } = renumber(mesh, bestLabels, 0);

  // ------------------------- sea partition --------------------------
  let bestSea: Labels | null = null;
  let bestSeaScore = Infinity;
  for (let t = 0; t < Math.max(1, Math.min(8, cfg.calibration_attempts)); t++) {
    const sl = partitionSeaOnce(mesh, cfg, seed, `sea-partition-${t}`);
    const sc = scoreSeaPartition(mesh, sl);
    if (sc < bestSeaScore) { bestSeaScore = sc; bestSea = sl; }
  }
  if (bestSea === null) throw new Error("sea partition failed");
  if (cfg.compactness > 0) {
    bestSea = compactRegions(mesh, bestSea, { keepCoastalFlags: false, minAreaRatio: 0.35, maxAreaRatio: 2.6, strength: cfg.compactness });
  }
  const { labels: seaLabels, count: nSea } = renumber(mesh, bestSea, nLand);

  for (const c of mesh.cells) c.province = -1;
  const allGroups = new Map<number, number[]>();
  for (const lab of [landLabels, seaLabels]) {
    for (const [cell, pid] of lab) {
      mesh.cells[cell].province = pid;
      let l = allGroups.get(pid);
      if (!l) allGroups.set(pid, (l = []));
      l.push(cell);
    }
  }

  const provinces = new Map<number, Province>();
  for (let pid = 0; pid < nLand + nSea; pid++) {
    const cells = (allGroups.get(pid) as number[]).sort((a, b) => a - b);
    const kind = pid < nLand ? "land" : "sea";
    const poly = unionPolygon(mesh, cells);
    const area = sumArea(mesh, cells);
    const centroid: Pt = polygonCentroid(poly);
    const lp = labelPoint(poly, 0.6);
    const biomeAreas: Record<string, number> = {};
    for (const i of cells) {
      const b = mesh.cells[i].biome;
      biomeAreas[b] = (biomeAreas[b] ?? 0) + mesh.cells[i].area;
    }
    let dominant: string, depth: number;
    if (kind === "land") {
      delete biomeAreas["sea"];
      const entries = Object.entries(biomeAreas);
      dominant = entries.length ? maxOf(entries, e => e[1])[0] : "grassland";
      depth = 0;
    } else {
      dominant = "sea";
      let d = 0;
      for (const i of cells) d += mesh.cells[i].distLand;
      depth = d / Math.max(1, cells.length) / Math.max(1, terrain.maxWaterDist);
    }
    provinces.set(pid, {
      id: pid, kind, cells, poly, area, centroid, labelPoint: lp,
      neighbors: new Set(), landNeighbors: new Set(), seaNeighbors: new Set(),
      coastal: false, name: "", code: "", sc: null, power: null, coasts: [],
      fleetAdjacent: new Set(), armyAdjacent: new Set(),
      dominantBiome: dominant, biomeAreas, waterDepth: depth,
    });
  }

  // ------------------------- adjacency ------------------------------
  for (const cell of mesh.cells) {
    const p = cell.province;
    if (p < 0) continue;
    for (const j of cell.neighbors) {
      if (j <= cell.id) continue;
      const q = mesh.cells[j].province;
      if (q < 0 || q === p) continue;
      (provinces.get(p) as Province).neighbors.add(q);
      (provinces.get(q) as Province).neighbors.add(p);
    }
  }
  for (const p of provinces.values()) {
    for (const n of p.neighbors) ((provinces.get(n) as Province).kind === "land" ? p.landNeighbors : p.seaNeighbors).add(n);
    if (p.kind === "land") {
      p.coastal = p.seaNeighbors.size > 0;
      p.armyAdjacent = new Set(p.landNeighbors);
    }
  }

  // ------------------------- coasts and fleet movement --------------
  for (const p of provinces.values()) if (p.kind === "land" && p.coastal) p.coasts = detectCoasts(p, provinces);
  for (const p of provinces.values()) {
    if (p.kind === "sea") p.fleetAdjacent = new Set([...p.landNeighbors, ...p.seaNeighbors]);
    else if (p.coasts.length) {
      const f = new Set<number>();
      for (const c of p.coasts) for (const x of c.fleetAdjacent) f.add(x);
      p.fleetAdjacent = f;
    } else {
      p.fleetAdjacent = new Set([...p.seaNeighbors, ...[...p.landNeighbors].filter(n => (provinces.get(n) as Province).coastal)]);
    }
  }

  // ------------------------- calibration report ---------------------
  let coastalCount = 0;
  for (const p of provinces.values()) if (p.kind === "land" && p.coastal) coastalCount++;
  const calibration = {
    target_coastal: targetCoastal,
    target_inland: resolvedInlandTarget(cfg),
    coastal: coastalCount,
    inland: nLand - coastalCount,
    coastal_bias: bestBias,
    land_area_penalty: bestPenalty,
    sea_area_penalty: bestSeaScore,
    split_coast_provinces: [...provinces.values()].filter(p => p.kind === "land" && p.coasts.length).map(p => p.id).sort((a, b) => a - b),
  };
  return { provinces, landLabels, seaLabels, calibration };
}
