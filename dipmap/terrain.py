"""Terrain generation following Red Blob Games' polygon map generation.

Stages implemented here:

1. A noise + radial-falloff land/sea field (``water.js`` in mapgen2), with
   optional carved inland-sea basins.
2. Water/land cleanup: tiny ponds are filled and tiny islands are drowned.
3. Coast-distance elevation by breadth-first search (``elevation.js``).
4. Downslope river networks (``rivers.js``).
5. Moisture by multi-source BFS from water and rivers (``moisture.js``) and
   a simplified temperature/biome model (``biomes.js``).

Cells are Voronoi regions rather than triangular corners, so the BFS steps run
on the cell adjacency graph.  The formulas and stage ordering follow Amit
Patel's article and mapgen2 source; the implementation is independent.
"""

from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass, field

import numpy as np

from .config import MapConfig
from .mesh import Cell, Mesh, cell_components
from .rng import np_rng_for, rng_for


class Perlin2D:
    """Seeded, vectorised 2-D gradient noise with a fBm helper."""

    def __init__(self, seed: int) -> None:
        rng = np.random.default_rng(seed & 0xFFFFFFFF)
        p = np.arange(256, dtype=np.int64)
        rng.shuffle(p)
        self.p = np.concatenate([p, p])
        angles = rng.uniform(0.0, math.tau, size=256)
        self.gx = np.cos(angles)
        self.gy = np.sin(angles)

    def noise(self, x, y):
        x = np.asarray(x, dtype=float)
        y = np.asarray(y, dtype=float)
        xi = np.floor(x).astype(np.int64)
        yi = np.floor(y).astype(np.int64)
        xf = x - xi
        yf = y - yi
        xi &= 255
        yi &= 255
        u = xf * xf * xf * (xf * (xf * 6.0 - 15.0) + 10.0)
        v = yf * yf * yf * (yf * (yf * 6.0 - 15.0) + 10.0)

        def grad(ix, iy, dx, dy):
            h = self.p[self.p[ix] + iy] & 255
            return self.gx[h] * dx + self.gy[h] * dy

        n00 = grad(xi, yi, xf, yf)
        n10 = grad((xi + 1) & 255, yi, xf - 1.0, yf)
        n01 = grad(xi, (yi + 1) & 255, xf, yf - 1.0)
        n11 = grad((xi + 1) & 255, (yi + 1) & 255, xf - 1.0, yf - 1.0)
        nx0 = n00 + u * (n10 - n00)
        nx1 = n01 + u * (n11 - n01)
        return np.clip((nx0 + v * (nx1 - nx0)) * 1.41421356, -1.0, 1.0)

    def fbm(self, x, y, octaves: int = 4, persistence: float = 0.5, lacunarity: float = 2.0):
        x = np.asarray(x, dtype=float)
        y = np.asarray(y, dtype=float)
        total = np.zeros_like(x, dtype=float)
        amp = 1.0
        freq = 1.0
        norm = 0.0
        for octave in range(max(1, octaves)):
            ox = 17.31 * octave + 3.7
            oy = -9.17 * octave + 8.1
            total += amp * self.noise(x * freq + ox, y * freq + oy)
            norm += amp
            amp *= persistence
            freq *= lacunarity
        return total / max(norm, 1e-9)


@dataclass
class TerrainResult:
    basins: list[tuple[float, float, float, float]] = field(default_factory=list)
    parent: dict[int, int] = field(default_factory=dict)
    river_paths: list[list[int]] = field(default_factory=list)
    river_edges: list[tuple[int, int, float]] = field(default_factory=list)
    water_components: list[list[int]] = field(default_factory=list)
    land_components: list[list[int]] = field(default_factory=list)
    max_land_dist: int = 1
    max_water_dist: int = 1
    land_area: float = 0.0
    water_area: float = 0.0
    stats: dict = field(default_factory=dict)


def _weighted_choice(rng, items, weights):
    total = sum(weights)
    r = rng.random() * total
    acc = 0.0
    for item, w in zip(items, weights):
        acc += w
        if r <= acc:
            return item
    return items[-1]


def make_inland_seas(cfg: MapConfig, rng) -> list[tuple[float, float, float, float]]:
    """Seed a handful of interior water basins in normalised [-1,1] space."""
    if cfg.inland_seas <= 0:
        return []
    basins: list[tuple[float, float, float, float]] = []
    attempts = 0
    while len(basins) < cfg.inland_seas and attempts < 400:
        attempts += 1
        angle = rng.uniform(0.0, math.tau)
        radial = rng.uniform(0.08, 0.58)
        cx = math.cos(angle) * radial
        cy = math.sin(angle) * radial * 0.85
        sigma = rng.uniform(*cfg.inland_sea_radius)
        depth = rng.uniform(*cfg.inland_sea_depth)
        # Keep basins away from each other so they read as distinct seas.
        ok = True
        for bx, by, bs, _ in basins:
            if (cx - bx) ** 2 + (cy - by) ** 2 < (sigma + bs + 0.10) ** 2:
                ok = False
                break
        if ok:
            basins.append((cx, cy, sigma, depth))
    return basins


def _components(mesh: Mesh, ids: list[int], predicate) -> list[list[int]]:
    return cell_components(mesh.cells, ids, allowed=predicate)


def _area(mesh: Mesh, ids) -> float:
    return float(sum(mesh.cells[i].area for i in ids))


def generate_terrain(mesh: Mesh, cfg: MapConfig, seed: int) -> TerrainResult:
    """Classify cells and fill in all terrain fields on the mesh cells."""
    rng = rng_for(seed, "terrain")
    noise = Perlin2D(int(np_rng_for(seed, "perlin").integers(0, 2**31 - 1)))
    result = TerrainResult()

    # ------------------------------------------------------------------
    # 1. Land/sea field (Red Blob mapgen2 water.js, extended with basins)
    # ------------------------------------------------------------------
    n_cells = len(mesh.cells)
    xs = np.array([c.x for c in mesh.cells], dtype=float)
    ys = np.array([c.y for c in mesh.cells], dtype=float)
    nx = (xs / mesh.width - 0.5) * 2.0
    ny = (ys / mesh.height - 0.5) * 2.0

    # Low-frequency domain warp makes coastlines less mechanically round.
    warp = cfg.domain_warp
    wx = nx + warp * noise.fbm(nx * 1.15 + 3.1, ny * 1.15 - 1.7, 3, 0.5, 2.0)
    wy = ny + warp * noise.fbm(nx * 1.15 - 5.4, ny * 1.15 + 7.2, 3, 0.5, 2.0)
    n = noise.fbm(
        wx * cfg.noise_scale,
        wy * cfg.noise_scale,
        cfg.noise_octaves,
        cfg.noise_persistence,
        cfg.noise_lacunarity,
    )
    n01 = 0.5 + 0.5 * n
    n01 = 0.5 + (n01 - 0.5) * cfg.noise_contrast
    n01 = n01 * (1.0 - cfg.shape_round) + 0.5 * cfg.shape_round

    distance = (np.abs(nx) ** cfg.falloff_power + np.abs(ny) ** cfg.falloff_power) ** (
        1.0 / cfg.falloff_power
    )
    score = n01 - (1.0 - cfg.shape_inflate) * distance * distance

    result.basins = make_inland_seas(cfg, rng)
    for cx, cy, sigma, depth in result.basins:
        d2 = (nx - cx) ** 2 + (ny - cy) ** 2
        score -= depth * np.exp(-d2 / (2.0 * sigma * sigma))

    # Rifts: wandering sea channels that cut the land into separate masses.
    for k in range(max(0, cfg.rifts)):
        ang = rng.uniform(0.0, math.pi)
        off = rng.uniform(-0.35, 0.35)
        ux, uy = math.cos(ang), math.sin(ang)
        wob = noise.fbm(nx * 1.6 + 11.0 * k, ny * 1.6 - 4.0 * k, 3, 0.5, 2.0)
        d = (nx * -uy + ny * ux) - off + cfg.rift_wobble * wob
        depth = cfg.rift_depth
        if cfg.rift_breaks > 0:
            # Patchy depth along the rift leaves land bridges and gulfs.
            brk = noise.fbm(nx * 2.4 + 5.0 * k + 40.0, ny * 2.4 + 9.0, 2, 0.5, 2.0)
            depth = depth * np.clip(1.0 - cfg.rift_breaks + cfg.rift_breaks * (0.5 + 1.4 * brk), 0.0, 1.6)
        score -= depth * np.exp(-((d / cfg.rift_width) ** 2))

    for i, cell in enumerate(mesh.cells):
        cell.is_water = bool(score[i] < cfg.sea_level)

    # ------------------------------------------------------------------
    # 2. Clean up tiny ponds and islands
    # ------------------------------------------------------------------
    total_area = sum(c.area for c in mesh.cells)
    land_area = sum(c.area for c in mesh.cells if not c.is_water)
    if land_area <= 0.05 * total_area:
        raise RuntimeError(
            "Terrain has too little land. Lower sea_level or raise shape_inflate."
        )
    avg_province_area = land_area / max(1, cfg.land_provinces)
    min_water_area = cfg.min_water_area * avg_province_area
    min_island_area = cfg.min_island_area * avg_province_area

    # Fill small water bodies.
    water_ids = [c.id for c in mesh.cells if c.is_water]
    water_comps = _components(mesh, water_ids, lambda i: mesh.cells[i].is_water)
    for comp in sorted(water_comps, key=lambda c: _area(mesh, c)):
        if _area(mesh, comp) < min_water_area:
            for i in comp:
                mesh.cells[i].is_water = False

    # Drown small islands (and keep only a manageable number of land masses).
    land_ids = [c.id for c in mesh.cells if not c.is_water]
    land_comps = _components(mesh, land_ids, lambda i: not mesh.cells[i].is_water)
    land_comps.sort(key=lambda c: _area(mesh, c), reverse=True)
    keep_components = 12
    for rank, comp in enumerate(land_comps):
        if _area(mesh, comp) < min_island_area or rank >= keep_components:
            for i in comp:
                mesh.cells[i].is_water = True

    # If there are more water bodies than sea zones, fill the smallest ones:
    # a sea zone cannot span disconnected water.
    for _ in range(20):
        water_ids = [c.id for c in mesh.cells if c.is_water]
        water_comps = _components(mesh, water_ids, lambda i: mesh.cells[i].is_water)
        if len(water_comps) <= cfg.sea_zones:
            break
        smallest = min(water_comps, key=lambda c: _area(mesh, c))
        for i in smallest:
            mesh.cells[i].is_water = False

    # Recompute components after cleanup.
    water_ids = [c.id for c in mesh.cells if c.is_water]
    water_comps = _components(mesh, water_ids, lambda i: mesh.cells[i].is_water)
    land_ids = [c.id for c in mesh.cells if not c.is_water]
    land_comps = _components(mesh, land_ids, lambda i: not mesh.cells[i].is_water)
    if not land_comps:
        raise RuntimeError("No land remained after cleanup; adjust land/sea parameters.")
    result.water_components = water_comps
    result.land_components = land_comps
    for ci, comp in enumerate(water_comps):
        for i in comp:
            mesh.cells[i].water_component = ci
    for ci, comp in enumerate(land_comps):
        for i in comp:
            mesh.cells[i].land_component = ci

    # ------------------------------------------------------------------
    # 3. Coast distance and elevation (Red Blob elevation.js)
    # ------------------------------------------------------------------
    dist_water: dict[int, int] = {}
    parent: dict[int, int] = {}
    q: deque[int] = deque()
    for i in water_ids:
        dist_water[i] = 0
        mesh.cells[i].dist_water = 0
        q.append(i)
    while q:
        i = q.popleft()
        di = dist_water[i]
        for j in mesh.cells[i].neighbors:
            if j in dist_water:
                continue
            dist_water[j] = di + 1
            parent[j] = i
            mesh.cells[j].dist_water = di + 1
            q.append(j)

    if any(i not in dist_water for i in land_ids):
        # Should not happen on a connected map, but guard anyway.
        for i in land_ids:
            dist_water.setdefault(i, 1)

    max_land_dist = max(1, max(dist_water[i] for i in land_ids))
    result.max_land_dist = max_land_dist
    result.parent = parent

    # Redistribute land elevations so low elevations are more common:
    # area below elevation x is y(x) = 1 - (1-x)^2, inverted here.
    sorted_land = sorted(land_ids, key=lambda i: (dist_water[i], i))
    scale_factor = 1.1
    n_land = len(sorted_land)
    for rank, i in enumerate(sorted_land):
        y = rank / max(1, n_land - 1)
        x = math.sqrt(scale_factor) - math.sqrt(scale_factor * (1.0 - y))
        mesh.cells[i].elevation = min(1.0, max(0.0, x))

    # Distance from land into water, useful for depth shading.
    dist_land: dict[int, int] = {i: 0 for i in land_ids}
    q = deque(land_ids)
    for i in land_ids:
        mesh.cells[i].dist_land = 0
    while q:
        i = q.popleft()
        di = dist_land[i]
        for j in mesh.cells[i].neighbors:
            if j in dist_land:
                continue
            dist_land[j] = di + 1
            mesh.cells[j].dist_land = di + 1
            q.append(j)
    result.max_water_dist = max(1, max((dist_land[i] for i in water_ids), default=1))

    # A separate relief field gives mountains some texture instead of a
    # perfectly symmetric central cone.
    relief = 0.5 + 0.5 * noise.fbm(
        nx * 5.2 + 12.7, ny * 5.2 - 4.3, 4, 0.55, 2.0
    )
    for i, cell in enumerate(mesh.cells):
        cell.relief = float(np.clip(relief[i], 0.0, 1.0))
        if cell.is_water:
            cell.elevation = 0.0

    # ------------------------------------------------------------------
    # 4. Rivers: trace downslope parent pointers from high springs
    # ------------------------------------------------------------------
    candidates = [
        i
        for i in land_ids
        if mesh.cells[i].elevation >= cfg.river_min_elevation and dist_water.get(i, 0) >= 2
    ]
    candidate_scores = {
        i: mesh.cells[i].elevation + 0.35 * mesh.cells[i].relief + 0.22 * rng.random()
        for i in candidates
    }
    candidates.sort(key=lambda i: candidate_scores[i], reverse=True)
    springs: list[int] = []
    min_spring_d2 = cfg.river_spacing * cfg.river_spacing
    for i in candidates:
        if len(springs) >= cfg.num_rivers:
            break
        ci = mesh.cells[i]
        if all((ci.x - mesh.cells[s].x) ** 2 + (ci.y - mesh.cells[s].y) ** 2 >= min_spring_d2 for s in springs):
            springs.append(i)
    if len(springs) < cfg.num_rivers:
        for i in candidates:
            if len(springs) >= cfg.num_rivers:
                break
            if i not in springs:
                springs.append(i)

    flow = {i: 0.0 for i in land_ids}
    river_paths: list[list[int]] = []
    for s in springs:
        path = [s]
        cur = s
        guard = 0
        while cur in parent and guard < 5000:
            nxt = parent[cur]
            path.append(nxt)
            cur = nxt
            guard += 1
            if mesh.cells[cur].is_water:
                break
        for i in path[:-1]:
            if i in flow:
                flow[i] += 1.0
        river_paths.append(path)

    river_edges: list[tuple[int, int, float]] = []
    for i in land_ids:
        if flow.get(i, 0.0) > 0 and i in parent:
            j = parent[i]
            river_edges.append((i, j, flow[i]))
            mesh.cells[i].river_flow = flow[i]
    result.river_paths = river_paths
    result.river_edges = river_edges

    # ------------------------------------------------------------------
    # 5. Moisture, temperature, and biomes (Red Blob moisture.js / biomes.js)
    # ------------------------------------------------------------------
    sources = set(water_ids) | {i for i in land_ids if flow.get(i, 0.0) > 0}
    moisture_dist: dict[int, int] = {i: 0 for i in sources}
    q = deque(sources)
    while q:
        i = q.popleft()
        di = moisture_dist[i]
        for j in mesh.cells[i].neighbors:
            if j in moisture_dist:
                continue
            moisture_dist[j] = di + 1
            q.append(j)
    max_moisture_dist = max(1, max(moisture_dist.get(i, 0) for i in land_ids))
    moisture_noise = 0.5 + 0.5 * noise.fbm(nx * 3.1 - 2.2, ny * 3.1 + 6.4, 3, 0.5, 2.0)
    temp_noise = noise.fbm(nx * 2.0 + 9.1, ny * 2.0 + 1.3, 2, 0.5, 2.0)

    for i, cell in enumerate(mesh.cells):
        if cell.is_water:
            cell.moisture = 1.0
            cell.temperature = 0.35
            cell.biome = "sea"
            continue
        md = moisture_dist.get(i, max_moisture_dist)
        m = 1.0 - md / max_moisture_dist
        cell.moisture = float(np.clip(0.04 + 0.68 * m + 0.24 * (moisture_noise[i] - 0.5), 0.0, 1.0))
        latitude = cell.y / mesh.height
        cell.temperature = float(
            np.clip(1.08 - 0.42 * latitude - 0.55 * cell.elevation + 0.05 * temp_noise[i], 0.0, 1.0)
        )

        elev = cell.elevation
        moist = cell.moisture
        temp = cell.temperature
        if elev > 0.75:
            cell.biome = "mountains"
        elif elev > 0.57:
            cell.biome = "hills"
        elif temp < 0.24:
            cell.biome = "tundra"
        elif moist < 0.24 and temp > 0.56:
            cell.biome = "desert"
        elif moist > 0.72 and elev < 0.22:
            cell.biome = "marsh"
        elif moist > 0.54:
            cell.biome = "forest"
        else:
            cell.biome = "grassland"

    result.land_area = _area(mesh, land_ids)
    result.water_area = _area(mesh, water_ids)
    result.stats = {
        "cells": n_cells,
        "land_cells": len(land_ids),
        "water_cells": len(water_ids),
        "land_components": len(land_comps),
        "water_components": len(water_comps),
        "land_area_fraction": result.land_area / max(1e-9, total_area),
        "water_area_fraction": result.water_area / max(1e-9, total_area),
        "max_land_distance": max_land_dist,
        "rivers": len(river_paths),
        "river_edges": len(river_edges),
        "biomes": _biome_areas(mesh),
    }
    return result


def _biome_areas(mesh: Mesh) -> dict[str, float]:
    out: dict[str, float] = {}
    for cell in mesh.cells:
        out[cell.biome] = out.get(cell.biome, 0.0) + cell.area
    return out
