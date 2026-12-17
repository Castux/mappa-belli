/** End-to-end generation pipeline, validation, and variant data export. */
import {
  MapConfig, STANDARD_COASTAL, STANDARD_INLAND, STANDARD_NEUTRAL_CENTERS, STANDARD_SEA, STANDARD_SUPPLY_CENTERS,
  STANDARD_TOTAL, resolvedCoastalTarget, resolvedHomeScs, resolvedInlandTarget, totalSpaces, validateConfig,
} from "./config";
import { buildMesh } from "./mesh";
import { assignNames, assignPowers, powerToDict } from "./politics";
import { buildProvinces } from "./provinces";
import { generateTerrain } from "./terrain";
import type { Province, Variant } from "./types";
import { applyStyle, resolveStyle } from "./worldstyle";

export class ValidationError extends Error {}

const landOf = (v: Variant) => [...v.provinces.values()].filter(p => p.kind === "land");
const seaOf = (v: Variant) => [...v.provinces.values()].filter(p => p.kind === "sea");

export function computeStats(v: Variant): Record<string, any> {
  const lands = landOf(v), seas = seaOf(v);
  const nLand = lands.length, nSea = seas.length;
  const nCoastal = lands.filter(p => p.coastal).length;
  const nInland = nLand - nCoastal;
  const total = nLand + nSea;
  if (total === 0) return {};
  const home = lands.filter(p => p.sc === "home");
  const neutral = lands.filter(p => p.sc === "neutral");
  const landArea = lands.reduce((s, p) => s + p.area, 0);
  const seaArea = seas.reduce((s, p) => s + p.area, 0);
  const areaTotal = Math.max(1e-9, landArea + seaArea);
  return {
    spaces: { total, land: nLand, sea: nSea, coastal: nCoastal, inland: nInland },
    fractions: { sea: nSea / total, coastal: nCoastal / total, inland: nInland / total, land: nLand / total },
    standard_fractions: {
      sea: STANDARD_SEA / STANDARD_TOTAL, coastal: STANDARD_COASTAL / STANDARD_TOTAL, inland: STANDARD_INLAND / STANDARD_TOTAL,
    },
    supply_centers: {
      total: home.length + neutral.length, home: home.length, neutral: neutral.length,
      fraction_of_spaces: (home.length + neutral.length) / total,
      standard_total: STANDARD_SUPPLY_CENTERS, standard_home: 22, standard_neutral: STANDARD_NEUTRAL_CENTERS,
    },
    area: { land_fraction: landArea / areaTotal, sea_fraction: seaArea / areaTotal },
    powers: v.powers.length,
    split_coast_provinces: lands.filter(p => p.coasts.length > 0).map(p => p.code),
    target: {
      land_provinces: v.config.land_provinces, sea_zones: v.config.sea_zones,
      coastal: resolvedCoastalTarget(v.config), inland: resolvedInlandTarget(v.config),
    },
  };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function isConnected(provinces: Map<number, Province>): boolean {
  if (provinces.size === 0) return true;
  const start = provinces.keys().next().value as number;
  const seen = new Set([start]);
  const stack = [start];
  while (stack.length) {
    const i = stack.pop() as number;
    for (const j of provinces.get(i)!.neighbors) if (!seen.has(j)) { seen.add(j); stack.push(j); }
  }
  return seen.size === provinces.size;
}

export function validateVariant(v: Variant): void {
  const cfg = v.config, provinces = v.provinces;
  const lands = landOf(v), seas = seaOf(v);
  const errors: string[] = [];

  if (lands.length !== cfg.land_provinces) errors.push(`expected ${cfg.land_provinces} land provinces, got ${lands.length}`);
  if (seas.length !== cfg.sea_zones) errors.push(`expected ${cfg.sea_zones} sea zones, got ${seas.length}`);
  if (provinces.size !== totalSpaces(cfg)) errors.push(`expected ${totalSpaces(cfg)} spaces, got ${provinces.size}`);

  for (const [pid, p] of provinces) {
    if (p.neighbors.has(pid)) errors.push(`${p.name} is adjacent to itself`);
    for (const n of p.neighbors) {
      const q = provinces.get(n);
      if (!q) errors.push(`${p.name} references missing neighbour ${n}`);
      else if (!q.neighbors.has(pid)) errors.push(`adjacency ${p.name}-${q.name} is not symmetric`);
    }
    if (p.kind === "land") {
      if (p.landNeighbors.size === 0 && p.seaNeighbors.size === 0) errors.push(`land province ${p.name} has no neighbours`);
      if (p.coastal !== p.seaNeighbors.size > 0) errors.push(`coastal flag wrong for ${p.name}`);
    } else if (p.neighbors.size === 0) errors.push(`sea zone ${p.name} has no neighbours`);
  }
  if (!isConnected(provinces)) errors.push("province adjacency graph is disconnected");

  const all = [...provinces.values()];
  if (new Set(all.map(p => p.name)).size !== all.length) errors.push("duplicate province names");
  if (new Set(all.map(p => p.code)).size !== all.length) errors.push("duplicate province codes");
  if (all.some(p => !p.name || !p.code)) errors.push("unnamed province");

  const scTotal = all.filter(p => p.sc).length;
  const homeSum = resolvedHomeScs(cfg).reduce((a, b) => a + b, 0);
  if (scTotal !== homeSum + cfg.neutral_scs) errors.push(`supply centre count ${scTotal} does not match configuration`);
  for (const p of all) {
    if (p.sc && p.kind !== "land") errors.push(`sea zone ${p.name} has a supply centre`);
    if (p.sc === "home" && !p.power) errors.push(`home centre ${p.name} has no owning power`);
    if (p.sc !== "home" && p.power) errors.push(`non-home province ${p.name} has an owner`);
  }

  const ids = v.powers.map(p => p.id);
  if (new Set(ids).size !== ids.length) errors.push("duplicate power codes");
  const seenHomes = new Set<number>();
  for (const power of v.powers) {
    if (power.homeCenters.length < 1) errors.push(`power ${power.name} has no home centres`);
    if (power.units.length !== power.homeCenters.length) errors.push(`power ${power.name} has wrong unit count`);
    const unitProvs = new Set(power.units.map(u => u.province));
    for (const pid of power.homeCenters) {
      const p = provinces.get(pid)!;
      if (p.sc !== "home" || p.power !== power.id) errors.push(`home centre bookkeeping wrong for ${power.name}/${p.name}`);
      if (!unitProvs.has(p.code)) errors.push(`power ${power.name} has no starting unit in ${p.name}`);
      if (seenHomes.has(pid)) errors.push("two powers share a home centre");
      seenHomes.add(pid);
    }
  }

  for (const p of lands) {
    if (p.coasts.length) {
      const union = new Set<number>();
      for (const c of p.coasts) for (const z of c.seaZones) union.add(z);
      if (union.size !== p.seaNeighbors.size || [...union].some(z => !p.seaNeighbors.has(z))) {
        errors.push(`coast variants of ${p.name} do not cover its sea neighbours`);
      }
      if (p.coasts.some(c => c.seaZones.size === 0)) errors.push(`empty coast variant on ${p.name}`);
    }
  }
  if (errors.length) throw new ValidationError(errors.slice(0, 8).join("; "));
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function generateOnce(cfg: MapConfig): Variant {
  validateConfig(cfg);
  const mesh = buildMesh(cfg.width, cfg.height, cfg.spacing, cfg.seed, cfg.lloyd_iterations, cfg.boundary_inset);
  const terrain = generateTerrain(mesh, cfg, cfg.seed);
  const pb = buildProvinces(mesh, terrain, cfg, cfg.seed);
  const nameGen = assignNames(pb.provinces, cfg, cfg.seed);
  const powers = assignPowers(pb.provinces, cfg, cfg.seed, nameGen);
  const variant: Variant = {
    config: cfg, mesh, terrain, provinces: pb.provinces, powers, calibration: pb.calibration, nameGen, stats: {},
  };
  variant.stats = computeStats(variant);
  validateVariant(variant);
  return variant;
}

/**
 * Generate a variant, drawing a world shape from cfg.world_style. A shape that cannot be partitioned into the
 * requested province counts (or misses the coastal target) is redrawn with the next attempt; last resort is "continent".
 */
export function generateVariant(cfg: MapConfig): Variant {
  validateConfig(cfg);
  if (cfg.world_style === "custom") return generateOnce(cfg);
  const attempts: Array<{ fallback: boolean; attempt: number }> = [];
  for (let a = 0; a < 6; a++) attempts.push({ fallback: false, attempt: a });
  for (let a = 6; a < 12; a++) attempts.push({ fallback: true, attempt: a });
  let last: unknown = null;
  for (const { fallback, attempt } of attempts) {
    const trial = fallback ? applyStyle(cfg, "continent", attempt) : resolveStyle(cfg, attempt);
    try {
      const v = generateOnce(trial);
      if (v.stats.spaces.coastal !== resolvedCoastalTarget(trial)) {
        last = new ValidationError("coastal/inland split missed target");
        continue;
      }
      return v;
    } catch (e) {
      last = e;
    }
  }
  throw new ValidationError(`could not generate a valid world: ${(last as Error)?.message ?? last}`);
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

const round = (x: number, n: number) => Math.round(x * 10 ** n) / 10 ** n;

function spaceDict(v: Variant, p: Province): Record<string, any> {
  const codes = (ids: Iterable<number>) => [...ids].map(i => v.provinces.get(i)!.code).sort();
  const out: Record<string, any> = {
    code: p.code, name: p.name, type: p.kind,
    coastal: p.kind === "land" ? p.coastal : false,
    supply_center: p.sc, power: p.power,
    dominant_biome: p.dominantBiome,
    area: round(p.area, 2),
    center: [round(p.labelPoint[0], 2), round(p.labelPoint[1], 2)],
    adjacent: codes(p.neighbors),
    army_adjacent: p.kind === "land" ? codes(p.armyAdjacent) : [],
    fleet_adjacent: codes(p.fleetAdjacent),
  };
  if (p.kind === "sea") {
    out.water_depth = round(p.waterDepth, 3);
    out.land_adjacent = codes(p.landNeighbors);
    out.sea_adjacent = codes(p.seaNeighbors);
  } else {
    out.land_adjacent = codes(p.landNeighbors);
    out.sea_adjacent = codes(p.seaNeighbors);
    if (p.coasts.length) {
      out.coasts = p.coasts.map(c => ({
        code: c.code, name: c.title, sea_adjacent: codes(c.seaZones), fleet_adjacent: codes(c.fleetAdjacent),
      }));
    }
  }
  return out;
}

/** JSON-serialisable description of the generated variant (spaces, adjacency, powers, parameters, ...). */
export function variantToDict(v: Variant): Record<string, any> {
  const ids = [...v.provinces.keys()].sort((a, b) => a - b);
  const spaces = ids.map(i => spaceDict(v, v.provinces.get(i)!));
  const adjacency: Record<string, string[]> = {};
  for (const s of spaces) adjacency[s.code] = [...s.adjacent].sort();
  const cfg = v.config;
  const t = v.terrain.stats;
  return {
    name: cfg.title,
    subtitle: cfg.subtitle,
    seed: cfg.seed,
    generator: "mappa-belli 2.0.0",
    world_style: cfg.world_style,
    algorithm:
      "Red Blob Games polygon map generation (Poisson/Delaunay/Voronoi, fBm land shape, coast-distance elevation, downslope rivers, moisture, biomes) followed by Diplomacy province partitioning.",
    proportions: v.stats,
    calibration: v.calibration,
    parameters: {
      ...cfg,
      resolved_coastal_target: resolvedCoastalTarget(cfg),
      resolved_inland_target: resolvedInlandTarget(cfg),
      resolved_home_scs: resolvedHomeScs(cfg),
    },
    powers: v.powers.map(p => powerToDict(p, v.provinces)),
    spaces,
    adjacency,
    terrain: {
      cells: t.cells, land_cells: t.land_cells, water_cells: t.water_cells,
      land_components: t.land_components, water_components: t.water_components,
      land_area_fraction: t.land_area_fraction, rivers: t.rivers,
      biomes: Object.fromEntries(Object.entries((t.biomes ?? {}) as Record<string, number>).map(([k, x]) => [k, round(x, 1)])),
      inland_sea_basins: v.terrain.basins.map(([x, y, r, d]) => ({ x: round(x, 4), y: round(y, 4), radius: round(r, 4), depth: round(d, 4) })),
    },
    notes: [
      "Fictional variant map generated procedurally; province names, power names and history are invented.",
      "Sea and coastal proportions target the standard Diplomacy board: 19 sea / 42 coastal / 14 inland of 75 spaces.",
      "Rivers are decorative and do not block movement. Split coasts are represented as coast variants for fleet movement.",
    ],
  };
}
