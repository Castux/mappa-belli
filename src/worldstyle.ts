/**
 * World-shape presets: continent, sprawl, archipelago, straits, twin, lakeland.
 * A preset draws the land-shape fields of MapConfig from a style-specific range, using the map seed.
 */
import { MapConfig, WORLD_STYLES, WorldStyleName } from "./config";
import { rngFor } from "./rng";

export const STYLE_WEIGHTS: Record<WorldStyleName, number> = {
  continent: 2, sprawl: 2, archipelago: 2, straits: 2, twin: 1, lakeland: 2,
};

export const STYLE_DESCRIPTIONS: Record<WorldStyleName, string> = {
  continent: "one rounded landmass inside open sea",
  sprawl: "land runs to the map edges, broken by bays and inland seas",
  archipelago: "scattered islands and landmasses shaped by the coastline noise itself",
  straits: "soft, patchy channels: gulfs, isthmuses and straits instead of clean cuts",
  twin: "land split by one or two sea rifts into separate continents",
  lakeland: "one landmass pocked with many inland seas",
};

export function pickStyle(seed: number, attempt = 0): WorldStyleName {
  const rng = rngFor(seed, `world-style-pick-${attempt}`);
  return rng.choices(WORLD_STYLES, WORLD_STYLES.map(n => STYLE_WEIGHTS[n]))[0];
}

/** Return `cfg` with the shape fields drawn for `style` (world_style is set to that style). */
export function applyStyle(cfg: MapConfig, style: WorldStyleName, attempt = 0): MapConfig {
  if (!WORLD_STYLES.includes(style)) throw new Error(`unknown world style '${style}'`);
  const r = rngFor(cfg.seed, `world-shape-${style}-${attempt}`);
  const u = (a: number, b: number) => r.uniform(a, b);
  const o: Partial<MapConfig> = {
    world_style: style, rifts: 0, noise_contrast: 1, rift_wobble: 0.22, rift_breaks: 0,
  };
  switch (style) {
    case "continent":
      Object.assign(o, { shape_round: u(0.05, 0.2), shape_inflate: u(0.25, 0.36), falloff_power: u(1.9, 2.4),
        noise_scale: u(3, 5), domain_warp: u(0.25, 0.4), inland_seas: r.randint(2, 4) });
      break;
    case "sprawl":
      Object.assign(o, { shape_round: u(0, 0.1), shape_inflate: u(0.4, 0.52), falloff_power: u(3.5, 6),
        noise_scale: u(3, 4.5), domain_warp: u(0.3, 0.45), inland_seas: r.randint(2, 5),
        inland_sea_radius: [0.08, 0.15] as [number, number] });
      break;
    case "archipelago":
      Object.assign(o, { shape_round: u(0, 0.05), shape_inflate: u(0.28, 0.4), falloff_power: u(2, 3),
        noise_scale: u(3.5, 5.5), noise_contrast: u(1.7, 2.3), domain_warp: u(0.3, 0.5), inland_seas: r.randint(0, 2) });
      break;
    case "straits":
      Object.assign(o, { shape_round: u(0.05, 0.15), shape_inflate: u(0.34, 0.46), falloff_power: u(2, 3),
        noise_scale: u(3, 4.5), noise_contrast: u(1.2, 1.5), domain_warp: u(0.3, 0.45),
        inland_seas: r.randint(1, 3), rifts: r.randint(1, 2), rift_width: u(0.05, 0.09),
        rift_depth: u(0.9, 1.3), rift_wobble: u(0.35, 0.55), rift_breaks: u(0.55, 0.8) });
      break;
    case "twin":
      Object.assign(o, { shape_round: u(0.05, 0.15), shape_inflate: u(0.38, 0.5), falloff_power: u(2, 3),
        noise_scale: u(3, 4.5), domain_warp: u(0.3, 0.45), inland_seas: r.randint(1, 3),
        rifts: r.choice([1, 1, 2]), rift_width: u(0.05, 0.09), rift_depth: u(1.1, 1.5),
        rift_wobble: 0.22, rift_breaks: 0 });
      break;
    case "lakeland":
      Object.assign(o, { shape_round: u(0.05, 0.15), shape_inflate: u(0.3, 0.42), falloff_power: u(2, 2.8),
        noise_scale: u(3, 4.5), domain_warp: u(0.25, 0.4), inland_seas: r.randint(5, 8),
        inland_sea_radius: [0.08, 0.16] as [number, number], inland_sea_depth: [0.5, 0.8] as [number, number] });
      break;
  }
  return { ...cfg, ...o };
}

/** Resolve "random" or a style name into concrete shape fields; "custom" leaves the config untouched. */
export function resolveStyle(cfg: MapConfig, attempt = 0): MapConfig {
  if (cfg.world_style === "custom") return cfg;
  const style = cfg.world_style === "random" ? pickStyle(cfg.seed, attempt) : cfg.world_style;
  return applyStyle(cfg, style, attempt);
}
