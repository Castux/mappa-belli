/**
 * Terrain generation following Red Blob Games' polygon map generation:
 * noise + radial falloff land/sea field (with inland basins and rifts), pond/island cleanup,
 * coast-distance elevation, downslope rivers, moisture and biomes.
 */
import type { MapConfig } from "./config";
import type { Mesh, TerrainResult } from "./types";
import { cellComponents } from "./mesh";
import { Rng, rngFor } from "./rng";

const TAU = Math.PI * 2;
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** Seeded 2-D gradient noise with a fBm helper. */
export class Perlin2D {
  private p: Uint8Array;
  private gx: Float64Array;
  private gy: Float64Array;

  constructor(seed: number) {
    const rng = new Rng(`perlin2d:${seed}`);
    const perm: number[] = [];
    for (let i = 0; i < 256; i++) perm.push(i);
    rng.shuffle(perm);
    this.p = new Uint8Array(512);
    for (let i = 0; i < 512; i++) this.p[i] = perm[i & 255];
    this.gx = new Float64Array(256);
    this.gy = new Float64Array(256);
    for (let i = 0; i < 256; i++) {
      const a = rng.uniform(0, TAU);
      this.gx[i] = Math.cos(a);
      this.gy[i] = Math.sin(a);
    }
  }

  private grad(ix: number, iy: number, dx: number, dy: number): number {
    const h = this.p[this.p[ix] + iy] & 255;
    return this.gx[h] * dx + this.gy[h] * dy;
  }

  noise(x: number, y: number): number {
    const fx = Math.floor(x), fy = Math.floor(y);
    const xf = x - fx, yf = y - fy;
    const xi = fx & 255, yi = fy & 255;
    const xj = (xi + 1) & 255, yj = (yi + 1) & 255;
    const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
    const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);
    const n00 = this.grad(xi, yi, xf, yf);
    const n10 = this.grad(xj, yi, xf - 1, yf);
    const n01 = this.grad(xi, yj, xf, yf - 1);
    const n11 = this.grad(xj, yj, xf - 1, yf - 1);
    const nx0 = n00 + u * (n10 - n00);
    const nx1 = n01 + u * (n11 - n01);
    return clamp((nx0 + v * (nx1 - nx0)) * 1.41421356, -1, 1);
  }

  fbm(x: number, y: number, octaves = 4, persistence = 0.5, lacunarity = 2): number {
    let total = 0, amp = 1, freq = 1, norm = 0;
    for (let o = 0; o < Math.max(1, octaves); o++) {
      const ox = 17.31 * o + 3.7;
      const oy = -9.17 * o + 8.1;
      total += amp * this.noise(x * freq + ox, y * freq + oy);
      norm += amp;
      amp *= persistence;
      freq *= lacunarity;
    }
    return total / Math.max(norm, 1e-9);
  }
}

/** Seed a handful of interior water basins in normalised [-1,1] space. */
export function makeInlandSeas(cfg: MapConfig, rng: Rng): [number, number, number, number][] {
  if (cfg.inland_seas <= 0) return [];
  const basins: [number, number, number, number][] = [];
  let attempts = 0;
  while (basins.length < cfg.inland_seas && attempts < 400) {
    attempts++;
    const angle = rng.uniform(0, TAU);
    const radial = rng.uniform(0.08, 0.58);
    const cx = Math.cos(angle) * radial;
    const cy = Math.sin(angle) * radial * 0.85;
    const sigma = rng.uniform(cfg.inland_sea_radius[0], cfg.inland_sea_radius[1]);
    const depth = rng.uniform(cfg.inland_sea_depth[0], cfg.inland_sea_depth[1]);
    let ok = true;
    for (const [bx, by, bs] of basins) {
      if ((cx - bx) ** 2 + (cy - by) ** 2 < (sigma + bs + 0.1) ** 2) { ok = false; break; }
    }
    if (ok) basins.push([cx, cy, sigma, depth]);
  }
  return basins;
}

export function generateTerrain(mesh: Mesh, cfg: MapConfig, seed: number): TerrainResult {
  const cells = mesh.cells;
  const n = cells.length;
  const rng = rngFor(seed, "terrain");
  const noise = new Perlin2D(rngFor(seed, "perlin").randrange(2 ** 31 - 1));
  const result: TerrainResult = {
    basins: [], parent: new Map(), riverPaths: [], riverEdges: [],
    waterComponents: [], landComponents: [], maxLandDist: 1, maxWaterDist: 1,
    landArea: 0, waterArea: 0, stats: {},
  };
  const area = (ids: number[]) => { let s = 0; for (const i of ids) s += cells[i].area; return s; };
  const waterComps = () => {
    const ids: number[] = [];
    for (const c of cells) if (c.isWater) ids.push(c.id);
    return { ids, comps: cellComponents(cells, ids, (i) => cells[i].isWater) };
  };
  const landComps = () => {
    const ids: number[] = [];
    for (const c of cells) if (!c.isWater) ids.push(c.id);
    return { ids, comps: cellComponents(cells, ids, (i) => !cells[i].isWater) };
  };

  // 1. Land/sea field
  const nx = new Float64Array(n), ny = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    nx[i] = (cells[i].x / mesh.width - 0.5) * 2;
    ny[i] = (cells[i].y / mesh.height - 0.5) * 2;
  }
  const score = new Float64Array(n);
  const warp = cfg.domain_warp;
  const fp = cfg.falloff_power;
  for (let i = 0; i < n; i++) {
    const x = nx[i], y = ny[i];
    const wx = x + warp * noise.fbm(x * 1.15 + 3.1, y * 1.15 - 1.7, 3, 0.5, 2);
    const wy = y + warp * noise.fbm(x * 1.15 - 5.4, y * 1.15 + 7.2, 3, 0.5, 2);
    const nn = noise.fbm(wx * cfg.noise_scale, wy * cfg.noise_scale, cfg.noise_octaves, cfg.noise_persistence, cfg.noise_lacunarity);
    let n01 = 0.5 + 0.5 * nn;
    n01 = 0.5 + (n01 - 0.5) * cfg.noise_contrast;
    n01 = n01 * (1 - cfg.shape_round) + 0.5 * cfg.shape_round;
    const distance = (Math.abs(x) ** fp + Math.abs(y) ** fp) ** (1 / fp);
    score[i] = n01 - (1 - cfg.shape_inflate) * distance * distance;
  }
  result.basins = makeInlandSeas(cfg, rng);
  for (const [cx, cy, sigma, depth] of result.basins) {
    for (let i = 0; i < n; i++) {
      const d2 = (nx[i] - cx) ** 2 + (ny[i] - cy) ** 2;
      score[i] -= depth * Math.exp(-d2 / (2 * sigma * sigma));
    }
  }
  for (let k = 0; k < Math.max(0, cfg.rifts); k++) {
    const ang = rng.uniform(0, Math.PI);
    const off = rng.uniform(-0.35, 0.35);
    const ux = Math.cos(ang), uy = Math.sin(ang);
    for (let i = 0; i < n; i++) {
      const x = nx[i], y = ny[i];
      const wob = noise.fbm(x * 1.6 + 11 * k, y * 1.6 - 4 * k, 3, 0.5, 2);
      const d = (x * -uy + y * ux) - off + cfg.rift_wobble * wob;
      let depth = cfg.rift_depth;
      if (cfg.rift_breaks > 0) {
        const brk = noise.fbm(x * 2.4 + 5 * k + 40, y * 2.4 + 9, 2, 0.5, 2);
        depth = depth * clamp(1 - cfg.rift_breaks + cfg.rift_breaks * (0.5 + 1.4 * brk), 0, 1.6);
      }
      score[i] -= depth * Math.exp(-((d / cfg.rift_width) ** 2));
    }
  }
  for (let i = 0; i < n; i++) cells[i].isWater = score[i] < cfg.sea_level;

  // 2. Cleanup
  let totalArea = 0, landAreaInit = 0;
  for (const c of cells) { totalArea += c.area; if (!c.isWater) landAreaInit += c.area; }
  if (landAreaInit <= 0.05 * totalArea) {
    throw new Error("Terrain has too little land. Lower sea_level or raise shape_inflate.");
  }
  const avgProvinceArea = landAreaInit / Math.max(1, cfg.land_provinces);
  const minWaterArea = cfg.min_water_area * avgProvinceArea;
  const minIslandArea = cfg.min_island_area * avgProvinceArea;

  {
    const comps = waterComps().comps.map((c) => ({ c, a: area(c) })).sort((p, q) => p.a - q.a);
    for (const { c, a } of comps) if (a < minWaterArea) for (const i of c) cells[i].isWater = false;
  }
  {
    const comps = landComps().comps.map((c) => ({ c, a: area(c) })).sort((p, q) => q.a - p.a);
    const keepComponents = 12;
    comps.forEach(({ c, a }, rank) => {
      if (a < minIslandArea || rank >= keepComponents) for (const i of c) cells[i].isWater = true;
    });
  }
  for (let it = 0; it < 20; it++) {
    const { comps } = waterComps();
    if (comps.length <= cfg.sea_zones) break;
    let best = comps[0], bestA = area(best);
    for (const c of comps) { const a = area(c); if (a < bestA) { best = c; bestA = a; } }
    for (const i of best) cells[i].isWater = false;
  }
  const W = waterComps();
  const L = landComps();
  const waterIds = W.ids, landIds = L.ids;
  if (L.comps.length === 0) throw new Error("No land remained after cleanup; adjust land/sea parameters.");
  result.waterComponents = W.comps;
  result.landComponents = L.comps;
  W.comps.forEach((comp, ci) => { for (const i of comp) cells[i].waterComponent = ci; });
  L.comps.forEach((comp, ci) => { for (const i of comp) cells[i].landComponent = ci; });

  // 3. Coast distance and elevation
  const distWater = new Int32Array(n).fill(-1);
  const parent = new Map<number, number>();
  let q: number[] = [];
  for (const i of waterIds) { distWater[i] = 0; cells[i].distWater = 0; q.push(i); }
  for (let h = 0; h < q.length; h++) {
    const i = q[h];
    for (const j of cells[i].neighbors) {
      if (distWater[j] >= 0) continue;
      distWater[j] = distWater[i] + 1;
      parent.set(j, i);
      cells[j].distWater = distWater[j];
      q.push(j);
    }
  }
  for (const i of landIds) if (distWater[i] < 0) distWater[i] = 1;
  let maxLandDist = 1;
  for (const i of landIds) maxLandDist = Math.max(maxLandDist, distWater[i]);
  result.maxLandDist = maxLandDist;
  result.parent = parent;

  const sortedLand = [...landIds].sort((a, b) => distWater[a] - distWater[b] || a - b);
  const scaleFactor = 1.1;
  const nLand = sortedLand.length;
  sortedLand.forEach((i, rank) => {
    const y = rank / Math.max(1, nLand - 1);
    const x = Math.sqrt(scaleFactor) - Math.sqrt(scaleFactor * (1 - y));
    cells[i].elevation = Math.min(1, Math.max(0, x));
  });

  const distLand = new Int32Array(n).fill(-1);
  q = [];
  for (const i of landIds) { distLand[i] = 0; cells[i].distLand = 0; q.push(i); }
  for (let h = 0; h < q.length; h++) {
    const i = q[h];
    for (const j of cells[i].neighbors) {
      if (distLand[j] >= 0) continue;
      distLand[j] = distLand[i] + 1;
      cells[j].distLand = distLand[j];
      q.push(j);
    }
  }
  let maxWaterDist = 1;
  for (const i of waterIds) maxWaterDist = Math.max(maxWaterDist, distLand[i]);
  result.maxWaterDist = maxWaterDist;

  for (let i = 0; i < n; i++) {
    const r = 0.5 + 0.5 * noise.fbm(nx[i] * 5.2 + 12.7, ny[i] * 5.2 - 4.3, 4, 0.55, 2);
    cells[i].relief = clamp(r, 0, 1);
    if (cells[i].isWater) cells[i].elevation = 0;
  }

  // 4. Rivers
  const candidates = landIds.filter((i) => cells[i].elevation >= cfg.river_min_elevation && distWater[i] >= 2);
  const cscore = new Map<number, number>();
  for (const i of candidates) cscore.set(i, cells[i].elevation + 0.35 * cells[i].relief + 0.22 * rng.random());
  candidates.sort((a, b) => (cscore.get(b) as number) - (cscore.get(a) as number));
  const springs: number[] = [];
  const minD2 = cfg.river_spacing * cfg.river_spacing;
  for (const i of candidates) {
    if (springs.length >= cfg.num_rivers) break;
    const ci = cells[i];
    if (springs.every((s) => (ci.x - cells[s].x) ** 2 + (ci.y - cells[s].y) ** 2 >= minD2)) springs.push(i);
  }
  if (springs.length < cfg.num_rivers) {
    const have = new Set(springs);
    for (const i of candidates) {
      if (springs.length >= cfg.num_rivers) break;
      if (!have.has(i)) { springs.push(i); have.add(i); }
    }
  }
  const flow = new Float64Array(n);
  const riverPaths: number[][] = [];
  for (const s of springs) {
    const path = [s];
    let cur = s, guard = 0;
    while (parent.has(cur) && guard < 5000) {
      const nxt = parent.get(cur) as number;
      path.push(nxt);
      cur = nxt;
      guard++;
      if (cells[cur].isWater) break;
    }
    for (let k = 0; k < path.length - 1; k++) if (!cells[path[k]].isWater) flow[path[k]] += 1;
    riverPaths.push(path);
  }
  const riverEdges: [number, number, number][] = [];
  for (const i of landIds) {
    if (flow[i] > 0 && parent.has(i)) {
      riverEdges.push([i, parent.get(i) as number, flow[i]]);
      cells[i].riverFlow = flow[i];
    }
  }
  result.riverPaths = riverPaths;
  result.riverEdges = riverEdges;

  // 5. Moisture, temperature, biomes
  const moistDist = new Int32Array(n).fill(-1);
  q = [];
  for (const i of waterIds) { moistDist[i] = 0; q.push(i); }
  for (const i of landIds) if (flow[i] > 0) { moistDist[i] = 0; q.push(i); }
  for (let h = 0; h < q.length; h++) {
    const i = q[h];
    for (const j of cells[i].neighbors) {
      if (moistDist[j] >= 0) continue;
      moistDist[j] = moistDist[i] + 1;
      q.push(j);
    }
  }
  let maxMoistDist = 1;
  for (const i of landIds) maxMoistDist = Math.max(maxMoistDist, moistDist[i] < 0 ? 0 : moistDist[i]);

  for (let i = 0; i < n; i++) {
    const cell = cells[i];
    if (cell.isWater) {
      cell.moisture = 1;
      cell.temperature = 0.35;
      cell.biome = "sea";
      continue;
    }
    const mNoise = 0.5 + 0.5 * noise.fbm(nx[i] * 3.1 - 2.2, ny[i] * 3.1 + 6.4, 3, 0.5, 2);
    const tNoise = noise.fbm(nx[i] * 2 + 9.1, ny[i] * 2 + 1.3, 2, 0.5, 2);
    const md = moistDist[i] < 0 ? maxMoistDist : moistDist[i];
    const m = 1 - md / maxMoistDist;
    cell.moisture = clamp(0.04 + 0.68 * m + 0.24 * (mNoise - 0.5), 0, 1);
    const latitude = cell.y / mesh.height;
    cell.temperature = clamp(1.08 - 0.42 * latitude - 0.55 * cell.elevation + 0.05 * tNoise, 0, 1);
    const elev = cell.elevation, moist = cell.moisture, temp = cell.temperature;
    if (elev > 0.75) cell.biome = "mountains";
    else if (elev > 0.57) cell.biome = "hills";
    else if (temp < 0.24) cell.biome = "tundra";
    else if (moist < 0.24 && temp > 0.56) cell.biome = "desert";
    else if (moist > 0.72 && elev < 0.22) cell.biome = "marsh";
    else if (moist > 0.54) cell.biome = "forest";
    else cell.biome = "grassland";
  }

  result.landArea = area(landIds);
  result.waterArea = area(waterIds);
  const biomes: Record<string, number> = {};
  for (const c of cells) biomes[c.biome] = (biomes[c.biome] ?? 0) + c.area;
  result.stats = {
    cells: n,
    land_cells: landIds.length,
    water_cells: waterIds.length,
    land_components: L.comps.length,
    water_components: W.comps.length,
    land_area_fraction: result.landArea / Math.max(1e-9, totalArea),
    water_area_fraction: result.waterArea / Math.max(1e-9, totalArea),
    max_land_distance: maxLandDist,
    rivers: riverPaths.length,
    river_edges: riverEdges.length,
    biomes,
  };
  return result;
}
