/**
 * Public API used by the web app (and tests): parameter validation, generation, settings files.
 * The worker calls `generate`; the UI imports `PARAMS`, `defaultsPayload`, `parseSettings`, `serializeSettings`.
 */
import { DEFAULT_CONFIG, MapConfig, WORLD_STYLES, makeConfig, resolvedHomeScs, slug, validateConfig } from "./config";
import { generateVariant, variantToDict } from "./pipeline";
import { renderSvg } from "./render";
import { STYLE_DESCRIPTIONS } from "./worldstyle";

export class BadRequest extends Error {}

type ParamSpec =
  | { type: "int" | "float"; min: number; max: number }
  | { type: "string"; min: number; max: number }
  | { type: "bool" }
  | { type: "style" }
  | { type: "ints"; min: number; max: number; lo: number; hi: number };

/** Parameters the UI may set. Everything else in MapConfig is internal. */
export const PARAMS: Record<string, ParamSpec> = {
  seed: { type: "int", min: 0, max: 2 ** 31 - 1 },
  title: { type: "string", min: 1, max: 60 },
  subtitle: { type: "string", min: 0, max: 80 },
  world_style: { type: "style" },
  land_provinces: { type: "int", min: 12, max: 110 },
  sea_zones: { type: "int", min: 3, max: 40 },
  coastal_target: { type: "int", min: -1, max: 110 },
  num_powers: { type: "int", min: 2, max: 12 },
  neutral_scs: { type: "int", min: 0, max: 60 },
  home_scs: { type: "ints", min: 1, max: 8, lo: 1, hi: 9 },
  num_rivers: { type: "int", min: 0, max: 80 },
  spacing: { type: "float", min: 14, max: 40 },
  compactness: { type: "float", min: 0, max: 3 },
  corner_round: { type: "float", min: 0, max: 0.5 },
  shape_round: { type: "float", min: 0, max: 1 },
  shape_inflate: { type: "float", min: 0, max: 0.8 },
  falloff_power: { type: "float", min: 1.5, max: 8 },
  sea_level: { type: "float", min: -0.3, max: 0.3 },
  noise_scale: { type: "float", min: 1.5, max: 9 },
  noise_octaves: { type: "int", min: 1, max: 7 },
  noise_contrast: { type: "float", min: 0.6, max: 3 },
  domain_warp: { type: "float", min: 0, max: 0.8 },
  inland_seas: { type: "int", min: 0, max: 10 },
  rifts: { type: "int", min: 0, max: 4 },
  rift_width: { type: "float", min: 0.02, max: 0.2 },
  rift_depth: { type: "float", min: 0.3, max: 2 },
  rift_wobble: { type: "float", min: 0, max: 0.8 },
  rift_breaks: { type: "float", min: 0, max: 1 },
  grain: { type: "bool" },
  show_graticule: { type: "bool" },
  show_rhumb_lines: { type: "bool" },
  show_compass: { type: "bool" },
  show_sea_monster: { type: "bool" },
};

export type Params = Partial<MapConfig>;

/** Validate one value against its spec and return the normalised value, or throw BadRequest. */
function checkValue(key: string, spec: ParamSpec, val: unknown): unknown {
  const bad = (m: string) => new BadRequest(m);
  switch (spec.type) {
    case "bool":
      return Boolean(val);
    case "style": {
      const v = String(val).trim();
      if (!(WORLD_STYLES as readonly string[]).includes(v) && v !== "random" && v !== "custom") throw bad(`unknown world style '${v}'`);
      return v;
    }
    case "string": {
      const v = String(val).trim();
      if (v.length < spec.min || v.length > spec.max) throw bad(`${key} must be ${spec.min}-${spec.max} characters`);
      return v;
    }
    case "ints": {
      const items = Array.isArray(val) ? val : String(val).replace(/\s/g, "").split(",").filter(x => x !== "");
      const v = items.map(x => Number(x));
      if (v.some(n => !Number.isInteger(n))) throw bad(`${key}: invalid value`);
      if (v.length < spec.min || v.length > spec.max || v.some(n => n < spec.lo || n > spec.hi)) {
        throw bad("home_scs needs 1-8 numbers between 1 and 9");
      }
      return v;
    }
    default: {
      const n = Number(val);
      if (!Number.isFinite(n) || (spec.type === "int" && !Number.isInteger(n))) throw bad(`${key}: invalid value ${JSON.stringify(val)}`);
      if (n < spec.min || n > spec.max) throw bad(`${key} must be between ${spec.min} and ${spec.max}`);
      return n;
    }
  }
}

/** Validate browser input and build a MapConfig. Unknown keys are ignored. */
export function buildConfig(raw: unknown): MapConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new BadRequest("parameters must be an object");
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const spec = PARAMS[key];
    if (!spec) continue;
    out[key] = checkValue(key, spec, val);
  }
  const cfg = makeConfig(out as Partial<MapConfig>);
  try { validateConfig(cfg); } catch (e) { throw new BadRequest((e as Error).message); }
  return cfg;
}

export interface DefaultsPayload {
  defaults: Record<string, unknown>;
  limits: Record<string, [number, number]>;
  styles: Record<string, string>;
}

export function defaultsPayload(): DefaultsPayload {
  const defaults: Record<string, unknown> = {};
  for (const k of Object.keys(PARAMS)) defaults[k] = (DEFAULT_CONFIG as unknown as Record<string, unknown>)[k];
  defaults.home_scs = resolvedHomeScs(DEFAULT_CONFIG);
  const limits: Record<string, [number, number]> = {};
  for (const [k, s] of Object.entries(PARAMS)) if (s.type === "int" || s.type === "float") limits[k] = [s.min, s.max];
  return { defaults, limits, styles: { ...STYLE_DESCRIPTIONS } };
}

export interface GenerateResult {
  svg: { physical: string; political: string };
  /** Full variant data (spaces, adjacency, powers, parameters, ...), JSON-serialisable. */
  json: Record<string, any>;
  slug: string;
  worldStyle: string;
  stats: Record<string, any>;
  seconds: number;
}

/** Generate a map from raw (untrusted) parameters. Throws BadRequest on invalid input or an ungeneratable world. */
export function generate(raw: unknown): GenerateResult {
  const cfg = buildConfig(raw);
  const t0 = performance.now();
  let variant;
  try {
    variant = generateVariant(cfg);
  } catch (e) {
    throw new BadRequest(`Could not generate this configuration: ${(e as Error).message}`);
  }
  const seconds = Math.round((performance.now() - t0)) / 1000;
  return {
    svg: { physical: renderSvg(variant, "physical"), political: renderSvg(variant, "political") },
    json: variantToDict(variant),
    slug: slug(cfg),
    worldStyle: variant.config.world_style,
    stats: variant.stats,
    seconds,
  };
}

// ---------------------------------------------------------------------------
// Settings files (save / reload parameters)
// ---------------------------------------------------------------------------

export const SETTINGS_FORMAT = "mappa-belli-settings";

export function serializeSettings(params: Record<string, unknown>): string {
  const clean: Record<string, unknown> = {};
  for (const k of Object.keys(PARAMS)) if (k in params) clean[k] = params[k];
  return JSON.stringify({ format: SETTINGS_FORMAT, version: 1, params: clean }, null, 2) + "\n";
}

/**
 * Parse a settings file. Also accepts a full exported map JSON (uses its `parameters`) or a bare params object.
 * Returns validated params plus human-readable warnings for anything dropped. Throws BadRequest if unusable.
 */
export function parseSettings(text: string): { params: Record<string, unknown>; warnings: string[] } {
  let data: any;
  try { data = JSON.parse(text); } catch { throw new BadRequest("Not a valid JSON file"); }
  if (typeof data !== "object" || data === null) throw new BadRequest("Not a settings file");
  const src = data.format === SETTINGS_FORMAT ? data.params : data.parameters ?? data.params ?? data;
  if (typeof src !== "object" || src === null) throw new BadRequest("Settings file has no parameters");
  const params: Record<string, unknown> = {};
  const warnings: string[] = [];
  for (const [k, spec] of Object.entries(PARAMS)) {
    if (!(k in src)) continue;
    try { params[k] = checkValue(k, spec, src[k]); } catch (e) { warnings.push(`${k}: ${(e as Error).message} (ignored)`); }
  }
  if (Object.keys(params).length === 0) throw new BadRequest("No recognised parameters in this file");
  return { params, warnings };
}
