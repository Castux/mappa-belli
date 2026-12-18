/** Configuration for the map generator. Property names are the public, serialised parameter names. */

export const STANDARD_SEA = 19;
export const STANDARD_COASTAL = 42;
export const STANDARD_INLAND = 14;
export const STANDARD_TOTAL = STANDARD_SEA + STANDARD_COASTAL + STANDARD_INLAND; // 75
export const STANDARD_SUPPLY_CENTERS = 34;
export const STANDARD_HOME_CENTERS = 22;
export const STANDARD_NEUTRAL_CENTERS = 12;

export const WORLD_STYLES = ["continent", "sprawl", "archipelago", "straits", "twin", "lakeland"] as const;
export type WorldStyleName = (typeof WORLD_STYLES)[number];
export type WorldStyle = "random" | "custom" | WorldStyleName;

export interface MapConfig {
  // Identity
  seed: number;
  title: string;
  subtitle: string;
  // Mesh
  width: number;
  height: number;
  spacing: number;
  lloyd_iterations: number;
  boundary_inset: number;
  // World style ("random" = drawn from the seed; "custom" = use the shape fields as given)
  world_style: WorldStyle;
  // Land shape
  shape_round: number;
  shape_inflate: number;
  falloff_power: number;
  sea_level: number;
  noise_scale: number;
  noise_octaves: number;
  noise_persistence: number;
  noise_lacunarity: number;
  domain_warp: number;
  inland_seas: number;
  inland_sea_radius: [number, number];
  inland_sea_depth: [number, number];
  rifts: number;
  rift_width: number;
  rift_depth: number;
  rift_wobble: number;
  rift_breaks: number;
  noise_contrast: number;
  min_water_area: number;
  min_island_area: number;
  // Province structure
  land_provinces: number;
  sea_zones: number;
  /** Negative = derive from the standard board's 42/56 ratio. */
  coastal_target: number;
  coastal_bias: number | null;
  calibration_attempts: number;
  min_province_area_ratio: number;
  max_province_area_ratio: number;
  compactness: number;
  corner_round: number;
  // Rivers
  num_rivers: number;
  river_min_elevation: number;
  river_spacing: number;
  // Powers
  num_powers: number;
  home_scs: number[];
  neutral_scs: number;
  // Rendering
  grain: boolean;
  show_graticule: boolean;
  show_rhumb_lines: boolean;
  show_compass: boolean;
  show_sea_monster: boolean;
}

export const DEFAULT_CONFIG: MapConfig = {
  seed: 1830,
  title: "THE SUNDERED REALM",
  subtitle: "A Variant Map for Diplomacy",
  width: 1600,
  height: 1000,
  spacing: 24,
  lloyd_iterations: 1,
  boundary_inset: 0,
  world_style: "random",
  shape_round: 0.1,
  shape_inflate: 0.31,
  falloff_power: 2.15,
  sea_level: 0,
  noise_scale: 4,
  noise_octaves: 5,
  noise_persistence: 0.5,
  noise_lacunarity: 2,
  domain_warp: 0.34,
  inland_seas: 4,
  inland_sea_radius: [0.07, 0.14],
  inland_sea_depth: [0.38, 0.62],
  rifts: 0,
  rift_width: 0.07,
  rift_depth: 1.2,
  rift_wobble: 0.22,
  rift_breaks: 0,
  noise_contrast: 1,
  min_water_area: 0.3,
  min_island_area: 0.28,
  land_provinces: 56,
  sea_zones: 19,
  coastal_target: -1,
  coastal_bias: null,
  calibration_attempts: 18,
  min_province_area_ratio: 0.2,
  max_province_area_ratio: 2.8,
  compactness: 1,
  corner_round: 0.16,
  num_rivers: 30,
  river_min_elevation: 0.42,
  river_spacing: 55,
  num_powers: 7,
  home_scs: [3, 3, 3, 3, 3, 3, 4],
  neutral_scs: 12,
  grain: true,
  show_graticule: true,
  show_rhumb_lines: true,
  show_compass: true,
  show_sea_monster: true,
};

export function makeConfig(overrides: Partial<MapConfig> = {}): MapConfig {
  return { ...DEFAULT_CONFIG, home_scs: [...DEFAULT_CONFIG.home_scs], ...overrides };
}

export const totalSpaces = (c: MapConfig): number => c.land_provinces + c.sea_zones;

export function resolvedCoastalTarget(c: MapConfig): number {
  if (c.coastal_target >= 0) return Math.min(c.coastal_target, c.land_provinces);
  const r = Math.round((c.land_provinces * STANDARD_COASTAL) / (STANDARD_COASTAL + STANDARD_INLAND));
  return Math.max(0, Math.min(c.land_provinces, r));
}

export const resolvedInlandTarget = (c: MapConfig): number => c.land_provinces - resolvedCoastalTarget(c);

/** Home-centre counts padded/trimmed to the power count. */
export function resolvedHomeScs(c: MapConfig): number[] {
  let counts = [...c.home_scs];
  if (counts.length === 0) counts = new Array(c.num_powers).fill(3);
  while (counts.length < c.num_powers) counts.push(counts[counts.length - 1]);
  counts = counts.slice(0, c.num_powers);
  return counts.map(n => Math.max(1, Math.trunc(n)));
}

export function validateConfig(c: MapConfig): void {
  const errors: string[] = [];
  if (!(c.width > 0 && c.height > 0)) errors.push("width and height must be positive");
  if (!(c.spacing > 0)) errors.push("spacing must be positive");
  if (c.land_provinces < 1) errors.push("land_provinces must be at least 1");
  if (c.sea_zones < 1) errors.push("sea_zones must be at least 1");
  if (c.num_powers < 1) errors.push("num_powers must be at least 1");
  const homeTotal = resolvedHomeScs(c).reduce((a, b) => a + b, 0);
  if (homeTotal + c.neutral_scs > c.land_provinces) {
    errors.push(`home supply centres (${homeTotal}) + neutral (${c.neutral_scs}) exceed land provinces (${c.land_provinces})`);
  }
  if (c.num_rivers < 0) errors.push("num_rivers cannot be negative");
  if (errors.length) throw new Error(errors.join("; "));
}

export function slug(c: MapConfig): string {
  const keep: string[] = [];
  for (const ch of c.title.toLowerCase()) {
    if (/[a-z0-9]/.test(ch)) keep.push(ch);
    else if (keep.length && keep[keep.length - 1] !== "-") keep.push("-");
  }
  const base = keep.join("").replace(/^-+|-+$/g, "") || "diplomacy-variant";
  return `${base}-seed-${c.seed}`;
}
