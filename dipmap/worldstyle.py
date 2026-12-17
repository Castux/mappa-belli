"""World-shape presets: continent, sprawl, archipelago, twin, lakeland.

A preset is a recipe that draws the land-shape parameters of ``MapConfig``
(roundness, falloff, noise scale, inland seas, rifts) from a style-specific
range, using the map seed, so every seed gets its own kind of world.
"""

from __future__ import annotations

from .config import MapConfig
from .rng import rng_for

STYLES = ("continent", "sprawl", "archipelago", "straits", "twin", "lakeland")
# Relative odds when world_style == "random".
STYLE_WEIGHTS = {"continent": 2, "sprawl": 2, "archipelago": 2, "straits": 2, "twin": 1, "lakeland": 2}

DESCRIPTIONS = {
    "continent": "one rounded landmass inside open sea",
    "sprawl": "land runs to the map edges, broken by bays and inland seas",
    "archipelago": "scattered islands and landmasses shaped by the coastline noise itself",
    "straits": "soft, patchy channels: gulfs, isthmuses and straits instead of clean cuts",
    "twin": "land split by one or two sea rifts into separate continents",
    "lakeland": "one landmass pocked with many inland seas",
}


def pick_style(seed: int, attempt: int = 0) -> str:
    rng = rng_for(seed, f"world-style-pick-{attempt}")
    names = list(STYLE_WEIGHTS)
    return rng.choices(names, weights=[STYLE_WEIGHTS[n] for n in names])[0]


def apply_style(cfg: MapConfig, style: str, attempt: int = 0) -> MapConfig:
    """Return ``cfg`` with the shape fields drawn for ``style``."""
    if style not in STYLES:
        raise ValueError(f"unknown world style {style!r}; choose from {', '.join(STYLES)} or 'random'")
    r = rng_for(cfg.seed, f"world-shape-{style}-{attempt}")
    u = r.uniform
    o: dict = dict(world_style=style, rifts=0, noise_contrast=1.0, rift_wobble=0.22, rift_breaks=0.0)
    if style == "continent":
        o.update(shape_round=u(0.05, 0.2), shape_inflate=u(0.25, 0.36), falloff_power=u(1.9, 2.4),
                 noise_scale=u(3.0, 5.0), domain_warp=u(0.25, 0.4), inland_seas=r.randint(2, 4))
    elif style == "sprawl":
        o.update(shape_round=u(0.0, 0.1), shape_inflate=u(0.4, 0.52), falloff_power=u(3.5, 6.0),
                 noise_scale=u(3.0, 4.5), domain_warp=u(0.3, 0.45), inland_seas=r.randint(2, 5),
                 inland_sea_radius=(0.08, 0.15))
    elif style == "archipelago":
        o.update(shape_round=u(0.0, 0.05), shape_inflate=u(0.28, 0.4), falloff_power=u(2.0, 3.0),
                 noise_scale=u(3.5, 5.5), noise_contrast=u(1.7, 2.3), domain_warp=u(0.3, 0.5),
                 inland_seas=r.randint(0, 2))
    elif style == "straits":
        o.update(shape_round=u(0.05, 0.15), shape_inflate=u(0.34, 0.46), falloff_power=u(2.0, 3.0),
                 noise_scale=u(3.0, 4.5), noise_contrast=u(1.2, 1.5), domain_warp=u(0.3, 0.45),
                 inland_seas=r.randint(1, 3), rifts=r.randint(1, 2), rift_width=u(0.05, 0.09),
                 rift_depth=u(0.9, 1.3), rift_wobble=u(0.35, 0.55), rift_breaks=u(0.55, 0.8))
    elif style == "twin":
        o.update(shape_round=u(0.05, 0.15), shape_inflate=u(0.38, 0.5), falloff_power=u(2.0, 3.0),
                 noise_scale=u(3.0, 4.5), domain_warp=u(0.3, 0.45), inland_seas=r.randint(1, 3),
                 rifts=r.choice([1, 1, 2]), rift_width=u(0.05, 0.09), rift_depth=u(1.1, 1.5),
                 rift_wobble=0.22, rift_breaks=0.0)
    else:  # lakeland
        o.update(shape_round=u(0.05, 0.15), shape_inflate=u(0.3, 0.42), falloff_power=u(2.0, 2.8),
                 noise_scale=u(3.0, 4.5), domain_warp=u(0.25, 0.4), inland_seas=r.randint(5, 8),
                 inland_sea_radius=(0.08, 0.16), inland_sea_depth=(0.5, 0.8))
    return cfg.with_overrides(**o)


def resolve(cfg: MapConfig, attempt: int = 0) -> MapConfig:
    """Resolve ``world_style`` ("random" or a style name) into concrete shape fields.

    ``"custom"`` leaves the raw ``MapConfig`` fields untouched.
    """
    if cfg.world_style == "custom":
        return cfg
    style = pick_style(cfg.seed, attempt) if cfg.world_style == "random" else cfg.world_style
    return apply_style(cfg, style, attempt)
