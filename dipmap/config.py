"""Configuration for the Diplomacy variant map generator."""

from __future__ import annotations

import dataclasses
import math
from dataclasses import dataclass, field
from typing import Sequence


# Standard Diplomacy board proportions, used as the default calibration target.
STANDARD_SEA = 19
STANDARD_COASTAL = 42
STANDARD_INLAND = 14
STANDARD_TOTAL = STANDARD_SEA + STANDARD_COASTAL + STANDARD_INLAND  # 75
STANDARD_SUPPLY_CENTERS = 34
STANDARD_HOME_CENTERS = 22
STANDARD_NEUTRAL_CENTERS = 12

# A few possible titles.  A fixed default is used unless the caller overrides it.
TITLES = (
    "THE SUNDERED REALM",
    "THE CYAN REACHES",
    "THE FRACTURED CROWN",
    "THE WESTERLANDS",
    "THE NINE SEAS",
    "THE AMBER COAST",
    "THE HOLLOW CONTINENT",
)


@dataclass(frozen=True)
class MapConfig:
    """All knobs for one generated map.

    The defaults reproduce the standard board's province proportions on a
    1600 x 1000 map.  Change ``seed`` for a new world; change the numerical
    fields for a different size, density, land/sea balance, or political
    structure.
    """

    # ------------------------------------------------------------------
    # Identity and output
    # ------------------------------------------------------------------
    seed: int = 1830
    title: str = "THE SUNDERED REALM"
    subtitle: str = "A Variant Map for Diplomacy"
    output_dir: str = "output"
    filename: str | None = None
    make_preview: bool = True
    preview_width: int = 1800

    # ------------------------------------------------------------------
    # Mesh: map coordinates are 0..width by 0..height
    # ------------------------------------------------------------------
    width: float = 1600.0
    height: float = 1000.0
    spacing: float = 24.0          # Poisson-disc minimum distance
    lloyd_iterations: int = 1      # Voronoi relaxation passes
    boundary_inset: float = 0.0    # extra inset for the boundary point ring

    # ------------------------------------------------------------------
    # World style: "random" (picked from the seed), one of "continent",
    # "sprawl", "archipelago", "twin", "lakeland", or "custom" to use the
    # raw shape fields below as given.  A style redraws those fields.
    # ------------------------------------------------------------------
    world_style: str = "random"

    # ------------------------------------------------------------------
    # Land shape (Red Blob Games mapgen2 water.js, with a few extensions)
    # ------------------------------------------------------------------
    shape_round: float = 0.10      # 0 = noisy, 1 = perfectly round blob
    shape_inflate: float = 0.31    # larger -> more land
    falloff_power: float = 2.15    # 2 = ellipse, larger = boxier
    sea_level: float = 0.0         # raise -> more water; lower -> more land
    noise_scale: float = 4.0       # frequency of the base fBm field
    noise_octaves: int = 5
    noise_persistence: float = 0.5
    noise_lacunarity: float = 2.0
    domain_warp: float = 0.34      # organic coastline warp
    inland_seas: int = 4           # carved interior water basins
    inland_sea_radius: tuple[float, float] = (0.07, 0.14)
    inland_sea_depth: tuple[float, float] = (0.38, 0.62)
    # Straight-ish sea channels cut across the whole map (split continents).
    rifts: int = 0
    rift_width: float = 0.07
    rift_depth: float = 1.2
    rift_wobble: float = 0.22      # how far a rift wanders off a straight line
    rift_breaks: float = 0.0       # 0 = unbroken channel; ~0.6 = patchy gulfs and isthmuses
    # Stretches the land/sea noise away from 0.5: higher = noise dominates
    # the coastline (scattered islands) instead of the overall blob.
    noise_contrast: float = 1.0

    # Water/land cleanup thresholds, as a fraction of the average land
    # province area.  Small ponds become land; small islands become water.
    min_water_area: float = 0.30
    min_island_area: float = 0.28

    # ------------------------------------------------------------------
    # Province structure
    # ------------------------------------------------------------------
    land_provinces: int = 56
    sea_zones: int = 19
    # If negative, derive the target from the standard board's 42/56 ratio.
    coastal_target: int = 42
    # Auto-calibrated unless set explicitly.  Higher values make coastal
    # provinces smaller and inland provinces larger.
    coastal_bias: float | None = None
    calibration_attempts: int = 18
    # Balance score weights: tiny/huge provinces are discouraged, but some
    # size variation is normal on a Diplomacy board.
    min_province_area_ratio: float = 0.20
    max_province_area_ratio: float = 2.80

    # Roundness of provinces and sea zones. 0 = raw growth (ragged, snaking
    # shapes); 1 = default smoothing; larger = rounder, more convex shapes.
    compactness: float = 1.0

    # ------------------------------------------------------------------
    # Rivers and biomes
    # ------------------------------------------------------------------
    num_rivers: int = 30
    river_min_elevation: float = 0.42
    river_spacing: float = 55.0

    # ------------------------------------------------------------------
    # Powers and supply centres
    # ------------------------------------------------------------------
    num_powers: int = 7
    home_scs: tuple[int, ...] = (3, 3, 3, 3, 3, 3, 4)  # sums to 22
    neutral_scs: int = 12
    power_name_seed: int | None = None

    # ------------------------------------------------------------------
    # Rendering
    # ------------------------------------------------------------------
    parchment: bool = True
    grain: bool = True
    show_units_in_legend: bool = True
    show_graticule: bool = True
    show_rhumb_lines: bool = True
    show_compass: bool = True
    show_sea_monster: bool = True
    debug_cells: bool = False

    # ------------------------------------------------------------------
    # Derived values
    # ------------------------------------------------------------------
    @property
    def total_spaces(self) -> int:
        return self.land_provinces + self.sea_zones

    @property
    def standard_scale(self) -> float:
        """How many standard-board spaces this map represents."""
        return self.total_spaces / STANDARD_TOTAL

    def resolved_coastal_target(self) -> int:
        if self.coastal_target >= 0:
            return min(self.coastal_target, self.land_provinces)
        return max(
            0,
            min(
                self.land_provinces,
                round(self.land_provinces * STANDARD_COASTAL / (STANDARD_COASTAL + STANDARD_INLAND)),
            ),
        )

    def resolved_inland_target(self) -> int:
        return self.land_provinces - self.resolved_coastal_target()

    def resolved_home_scs(self) -> tuple[int, ...]:
        """Return home-centre counts, padding/trimming to the power count."""
        counts = list(self.home_scs)
        if not counts:
            counts = [3] * self.num_powers
        while len(counts) < self.num_powers:
            counts.append(counts[-1])
        counts = counts[: self.num_powers]
        # Keep at least one home centre per power.
        return tuple(max(1, int(c)) for c in counts)

    def validate(self) -> None:
        errors: list[str] = []
        if self.width <= 0 or self.height <= 0:
            errors.append("width and height must be positive")
        if self.spacing <= 0:
            errors.append("spacing must be positive")
        if self.land_provinces < 1:
            errors.append("land_provinces must be at least 1")
        if self.sea_zones < 1:
            errors.append("sea_zones must be at least 1")
        if not (0 <= self.resolved_coastal_target() <= self.land_provinces):
            errors.append("coastal_target must be between 0 and land_provinces")
        if self.num_powers < 1:
            errors.append("num_powers must be at least 1")
        home_total = sum(self.resolved_home_scs())
        if home_total + self.neutral_scs > self.land_provinces:
            errors.append(
                f"home supply centres ({home_total}) + neutral ({self.neutral_scs}) "
                f"exceed land provinces ({self.land_provinces})"
            )
        if self.num_rivers < 0:
            errors.append("num_rivers cannot be negative")
        if errors:
            raise ValueError("; ".join(errors))

    def with_overrides(self, **kwargs) -> "MapConfig":
        return dataclasses.replace(self, **kwargs)

    def slug(self) -> str:
        base = self.title.lower()
        keep = []
        for ch in base:
            if ch.isalnum():
                keep.append(ch)
            elif keep and keep[-1] != "-":
                keep.append("-")
        slug = "".join(keep).strip("-") or "diplomacy-variant"
        return f"{slug}-seed-{self.seed}"
