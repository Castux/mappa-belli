"""End-to-end generation pipeline and variant data export."""

from __future__ import annotations

import dataclasses
import json
from dataclasses import dataclass, field

from .config import (
    MapConfig,
    STANDARD_COASTAL,
    STANDARD_INLAND,
    STANDARD_NEUTRAL_CENTERS,
    STANDARD_SEA,
    STANDARD_SUPPLY_CENTERS,
    STANDARD_TOTAL,
)
from .mesh import Mesh, build_mesh
from .naming import NameGenerator
from .politics import Power, assign_names, assign_powers
from .provinces import Province, ProvinceBuild, build_provinces
from .terrain import TerrainResult, generate_terrain
from .worldstyle import apply_style, resolve


class ValidationError(RuntimeError):
    """Raised when a generated variant fails an internal consistency check."""


@dataclass
class Variant:
    config: MapConfig
    mesh: Mesh
    terrain: TerrainResult
    provinces: dict[int, Province]
    powers: list[Power]
    calibration: dict
    name_gen: NameGenerator
    stats: dict = field(default_factory=dict)

    @property
    def land_provinces(self) -> list[Province]:
        return [p for p in self.provinces.values() if p.kind == "land"]

    @property
    def sea_zones(self) -> list[Province]:
        return [p for p in self.provinces.values() if p.kind == "sea"]

    def power_by_id(self, power_id: str) -> Power:
        for p in self.powers:
            if p.id == power_id:
                return p
        raise KeyError(power_id)

    # ------------------------------------------------------------------
    # Export
    # ------------------------------------------------------------------
    def stats_dict(self) -> dict:
        lands = self.land_provinces
        seas = self.sea_zones
        n_land = len(lands)
        n_sea = len(seas)
        n_coastal = sum(1 for p in lands if p.coastal)
        n_inland = n_land - n_coastal
        total = n_land + n_sea
        if total == 0:
            return {}
        home = [p for p in lands if p.sc == "home"]
        neutral = [p for p in lands if p.sc == "neutral"]
        land_area = sum(p.area for p in lands)
        sea_area = sum(p.area for p in seas)
        return {
            "spaces": {
                "total": total,
                "land": n_land,
                "sea": n_sea,
                "coastal": n_coastal,
                "inland": n_inland,
            },
            "fractions": {
                "sea": n_sea / total,
                "coastal": n_coastal / total,
                "inland": n_inland / total,
                "land": n_land / total,
            },
            "standard_fractions": {
                "sea": STANDARD_SEA / STANDARD_TOTAL,
                "coastal": STANDARD_COASTAL / STANDARD_TOTAL,
                "inland": STANDARD_INLAND / STANDARD_TOTAL,
            },
            "supply_centers": {
                "total": len(home) + len(neutral),
                "home": len(home),
                "neutral": len(neutral),
                "fraction_of_spaces": (len(home) + len(neutral)) / total,
                "standard_total": STANDARD_SUPPLY_CENTERS,
                "standard_home": 22,
                "standard_neutral": STANDARD_NEUTRAL_CENTERS,
            },
            "area": {
                "land_fraction": land_area / max(1e-9, land_area + sea_area),
                "sea_fraction": sea_area / max(1e-9, land_area + sea_area),
            },
            "powers": len(self.powers),
            "split_coast_provinces": [p.code for p in lands if p.coasts],
            "target": {
                "land_provinces": self.config.land_provinces,
                "sea_zones": self.config.sea_zones,
                "coastal": self.config.resolved_coastal_target(),
                "inland": self.config.resolved_inland_target(),
            },
        }

    def space_dict(self, p: Province) -> dict:
        def codes(ids):
            return sorted(self.provinces[i].code for i in ids)

        out = {
            "code": p.code,
            "name": p.name,
            "type": p.kind,
            "coastal": p.coastal if p.kind == "land" else False,
            "supply_center": p.sc,
            "power": p.power,
            "capital": p.capital,
            "dominant_biome": p.dominant_biome,
            "area": round(p.area, 2),
            "center": [round(p.label_point[0], 2), round(p.label_point[1], 2)],
            "adjacent": codes(p.neighbors),
            "army_adjacent": codes(p.army_adjacent) if p.kind == "land" else [],
            "fleet_adjacent": codes(p.fleet_adjacent),
        }
        if p.kind == "sea":
            out["water_depth"] = round(p.water_depth, 3)
            out["land_adjacent"] = codes(p.land_neighbors)
            out["sea_adjacent"] = codes(p.sea_neighbors)
        else:
            out["land_adjacent"] = codes(p.land_neighbors)
            out["sea_adjacent"] = codes(p.sea_neighbors)
            if p.coasts:
                out["coasts"] = [
                    {
                        "code": c.code,
                        "name": c.title,
                        "sea_adjacent": codes(c.sea_zones),
                        "fleet_adjacent": codes(c.fleet_adjacent),
                    }
                    for c in p.coasts
                ]
        return out

    def to_dict(self) -> dict:
        spaces = [self.space_dict(self.provinces[i]) for i in sorted(self.provinces)]
        adjacency = {
            s["code"]: sorted(s["adjacent"]) for s in spaces
        }
        params = dataclasses.asdict(self.config)
        params["resolved_coastal_target"] = self.config.resolved_coastal_target()
        params["resolved_inland_target"] = self.config.resolved_inland_target()
        params["resolved_home_scs"] = list(self.config.resolved_home_scs())
        return {
            "name": self.config.title,
            "subtitle": self.config.subtitle,
            "seed": self.config.seed,
            "generator": "dipmap 1.0.0",
            "world_style": self.config.world_style,
            "algorithm": "Red Blob Games polygon map generation (Poisson/Delaunay/Voronoi, fBm land shape, coast-distance elevation, downslope rivers, moisture, biomes) followed by Diplomacy province partitioning.",
            "proportions": self.stats,
            "calibration": self.calibration,
            "parameters": params,
            "powers": [p.to_dict(self.provinces) for p in self.powers],
            "spaces": spaces,
            "adjacency": adjacency,
            "terrain": {
                "cells": self.terrain.stats.get("cells"),
                "land_cells": self.terrain.stats.get("land_cells"),
                "water_cells": self.terrain.stats.get("water_cells"),
                "land_components": self.terrain.stats.get("land_components"),
                "water_components": self.terrain.stats.get("water_components"),
                "land_area_fraction": self.terrain.stats.get("land_area_fraction"),
                "rivers": self.terrain.stats.get("rivers"),
                "biomes": {
                    k: round(v, 1) for k, v in self.terrain.stats.get("biomes", {}).items()
                },
                "inland_sea_basins": [
                    {"x": round(a, 4), "y": round(b, 4), "radius": round(c, 4), "depth": round(d, 4)}
                    for a, b, c, d in self.terrain.basins
                ],
            },
            "notes": [
                "Fictional variant map generated procedurally; province names, power names and history are invented.",
                "Sea and coastal proportions target the standard Diplomacy board: 19 sea / 42 coastal / 14 inland of 75 spaces.",
                "Rivers are decorative and do not block movement. Split coasts are represented as coast variants for fleet movement.",
            ],
        }

    def to_json(self, indent: int = 2) -> str:
        return json.dumps(self.to_dict(), indent=indent, ensure_ascii=False)


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------


def _is_connected(provinces: dict[int, Province]) -> bool:
    if not provinces:
        return True
    start = next(iter(provinces))
    seen = {start}
    stack = [start]
    while stack:
        i = stack.pop()
        for j in provinces[i].neighbors:
            if j not in seen:
                seen.add(j)
                stack.append(j)
    return len(seen) == len(provinces)


def validate_variant(variant: Variant) -> None:
    cfg = variant.config
    provinces = variant.provinces
    lands = variant.land_provinces
    seas = variant.sea_zones
    errors: list[str] = []

    if len(lands) != cfg.land_provinces:
        errors.append(f"expected {cfg.land_provinces} land provinces, got {len(lands)}")
    if len(seas) != cfg.sea_zones:
        errors.append(f"expected {cfg.sea_zones} sea zones, got {len(seas)}")
    if len(provinces) != cfg.total_spaces:
        errors.append(f"expected {cfg.total_spaces} spaces, got {len(provinces)}")

    # Adjacency symmetry and no self-loops.
    for pid, p in provinces.items():
        if pid in p.neighbors:
            errors.append(f"{p.name} is adjacent to itself")
        for n in p.neighbors:
            if n not in provinces:
                errors.append(f"{p.name} references missing neighbour {n}")
            elif pid not in provinces[n].neighbors:
                errors.append(f"adjacency {p.name}-{provinces[n].name} is not symmetric")
        if p.kind == "land":
            if not (p.land_neighbors or p.sea_neighbors):
                errors.append(f"land province {p.name} has no neighbours")
            if p.coastal != bool(p.sea_neighbors):
                errors.append(f"coastal flag wrong for {p.name}")
        else:
            if not p.neighbors:
                errors.append(f"sea zone {p.name} has no neighbours")

    if not _is_connected(provinces):
        errors.append("province adjacency graph is disconnected")

    # Names and codes.
    names = [p.name for p in provinces.values()]
    codes = [p.code for p in provinces.values()]
    if len(set(names)) != len(names):
        errors.append("duplicate province names")
    if len(set(codes)) != len(codes):
        errors.append("duplicate province codes")
    if any(not p.name or not p.code for p in provinces.values()):
        errors.append("unnamed province")

    # Supply centres and powers.
    sc_total = sum(1 for p in provinces.values() if p.sc)
    if sc_total != sum(cfg.resolved_home_scs()) + cfg.neutral_scs:
        errors.append(f"supply centre count {sc_total} does not match configuration")
    for p in provinces.values():
        if p.sc and p.kind != "land":
            errors.append(f"sea zone {p.name} has a supply centre")
        if p.sc == "home" and not p.power:
            errors.append(f"home centre {p.name} has no owning power")
        if p.sc != "home" and p.power:
            errors.append(f"non-home province {p.name} has an owner")
        if p.capital and p.sc != "home":
            errors.append(f"capital {p.name} is not a home centre")

    power_ids = [p.id for p in variant.powers]
    if len(set(power_ids)) != len(power_ids):
        errors.append("duplicate power codes")
    for power in variant.powers:
        if len(power.home_centers) < 1:
            errors.append(f"power {power.name} has no home centres")
        if power.capital not in power.home_centers:
            errors.append(f"capital of {power.name} is not a home centre")
        if len(power.units) != len(power.home_centers):
            errors.append(f"power {power.name} has wrong unit count")
        for p in power.home_centers:
            if provinces[p].sc != "home" or provinces[p].power != power.id:
                errors.append(f"home centre bookkeeping wrong for {power.name}/{provinces[p].name}")
            if provinces[p].code not in {u.province for u in power.units}:
                errors.append(f"power {power.name} has no starting unit in {provinces[p].name}")
    home_centres = [p for prov in variant.powers for p in prov.home_centers]
    if len(set(home_centres)) != len(home_centres):
        errors.append("two powers share a home centre")

    # Coast variants.
    for p in lands:
        if p.coasts:
            union = set().union(*(c.sea_zones for c in p.coasts))
            if union != p.sea_neighbors:
                errors.append(f"coast variants of {p.name} do not cover its sea neighbours")
            if any(not c.sea_zones for c in p.coasts):
                errors.append(f"empty coast variant on {p.name}")

    if errors:
        raise ValidationError("; ".join(errors))


# ---------------------------------------------------------------------------
# Public entry point
# ---------------------------------------------------------------------------


def generate_variant(cfg: MapConfig) -> Variant:
    """Generate a variant, drawing a world shape from ``cfg.world_style``.

    A shape that cannot be partitioned into the requested province counts
    (or misses the coastal/inland target) is redrawn with the next attempt;
    the last resort is the plain "continent" style.
    """
    cfg.validate()
    if cfg.world_style == "custom":
        return _generate_once(cfg)
    attempts = [(cfg.world_style, a) for a in range(6)] + [("continent", a) for a in range(6, 12)]
    last: Exception | None = None
    for style, attempt in attempts:
        trial = apply_style(cfg, style, attempt) if style != "random" else resolve(cfg, attempt)
        try:
            v = _generate_once(trial)
        except (RuntimeError, ValueError, AssertionError) as e:  # includes ValidationError
            last = e
            continue
        if v.stats["spaces"]["coastal"] != trial.resolved_coastal_target():
            last = ValidationError("coastal/inland split missed target")
            continue
        return v
    raise ValidationError(f"could not generate a valid world: {last}")


def _generate_once(cfg: MapConfig) -> Variant:
    mesh = build_mesh(
        width=cfg.width,
        height=cfg.height,
        spacing=cfg.spacing,
        seed=cfg.seed,
        lloyd_iterations=cfg.lloyd_iterations,
        boundary_inset=cfg.boundary_inset,
    )
    terrain = generate_terrain(mesh, cfg, cfg.seed)
    pb: ProvinceBuild = build_provinces(mesh, terrain, cfg, cfg.seed)
    provinces = pb.provinces
    name_gen = assign_names(provinces, cfg, cfg.seed)
    powers = assign_powers(provinces, cfg, cfg.seed, name_gen)
    variant = Variant(
        config=cfg,
        mesh=mesh,
        terrain=terrain,
        provinces=provinces,
        powers=powers,
        calibration=pb.calibration,
        name_gen=name_gen,
    )
    variant.stats = variant.stats_dict()
    validate_variant(variant)
    return variant
