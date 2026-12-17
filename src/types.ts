/** Shared data model for the generator pipeline. Property names are camelCase; MapConfig keeps its serialised names. */
import type { MapConfig } from "./config";
import type { Polygon, Ring, Pt } from "./geom";
import type { NameGenerator } from "./naming";

export type { Pt, Ring, Polygon };

/** One Voronoi cell of the dual mesh. */
export interface Cell {
  id: number;
  /** Site (Poisson point). */
  x: number;
  y: number;
  /** Convex cell outline (open ring), clipped to the map rectangle. */
  ring: Ring;
  area: number;
  /** Delaunay (= Voronoi) neighbour cell ids, ascending. */
  neighbors: number[];
  /** Polygon centroid. */
  cx: number;
  cy: number;
  // Terrain (filled by terrain.ts)
  isWater: boolean;
  waterComponent: number;
  landComponent: number;
  distWater: number;
  distLand: number;
  elevation: number;
  relief: number;
  moisture: number;
  temperature: number;
  biome: string;
  riverFlow: number;
  // Political (filled by provinces.ts); -1 = none
  province: number;
}

export interface Mesh {
  cells: Cell[];
  width: number;
  height: number;
  points: Pt[];
}

export interface TerrainResult {
  basins: [number, number, number, number][];   // [cx, cy, sigma, depth]
  parent: Map<number, number>;
  riverPaths: number[][];
  riverEdges: [number, number, number][];
  waterComponents: number[][];
  landComponents: number[][];
  maxLandDist: number;
  maxWaterDist: number;
  landArea: number;
  waterArea: number;
  stats: Record<string, any>;
}

export interface Coast {
  code: string;               // "nc", "sc", "ec", "wc"
  title: string;              // "north coast", ...
  seaZones: Set<number>;
  fleetAdjacent: Set<number>;
  labelPoint: Pt;
}

export type ProvinceKind = "land" | "sea";

export interface Province {
  id: number;
  kind: ProvinceKind;
  cells: number[];
  poly: Polygon;
  area: number;
  centroid: Pt;
  labelPoint: Pt;
  neighbors: Set<number>;
  landNeighbors: Set<number>;
  seaNeighbors: Set<number>;
  coastal: boolean;
  name: string;
  code: string;
  sc: "home" | "neutral" | null;
  power: string | null;
  coasts: Coast[];
  fleetAdjacent: Set<number>;
  armyAdjacent: Set<number>;
  dominantBiome: string;
  biomeAreas: Record<string, number>;
  waterDepth: number;
}

export interface Unit {
  kind: "A" | "F";
  province: string;           // space code
  coast: string | null;
}

export interface Power {
  id: string;
  name: string;
  adjective: string;
  color: string;
  homeCenters: number[];      // province ids
  units: Unit[];
}

export interface Variant {
  config: MapConfig;          // fully resolved (world style drawn, shape fields filled)
  mesh: Mesh;
  terrain: TerrainResult;
  provinces: Map<number, Province>;
  powers: Power[];
  calibration: Record<string, any>;
  nameGen: NameGenerator;
  stats: Record<string, any>;
}
