"""Browser API: parameter validation and map generation as JSON.

The static web app (``webapp/``) runs this module inside Pyodide, in a Web
Worker, so no server code is needed.  ``handle`` takes and returns JSON text.
"""

from __future__ import annotations

import json
import time

from . import __version__
from .config import MapConfig
from .pipeline import ValidationError, generate_variant
from .render import render_svg
from .worldstyle import DESCRIPTIONS, STYLES

# name -> (type, min, max).  Only these fields can be set from the browser.
PARAMS: dict[str, tuple] = {
    "seed": (int, 0, 2**31 - 1),
    "title": (str, 1, 60),
    "subtitle": (str, 0, 80),
    "world_style": (str, None, None),
    "land_provinces": (int, 12, 110),
    "sea_zones": (int, 3, 40),
    "coastal_target": (int, -1, 110),
    "num_powers": (int, 2, 12),
    "neutral_scs": (int, 0, 60),
    "home_scs": (list, 1, 8),
    "num_rivers": (int, 0, 80),
    "spacing": (float, 14.0, 40.0),
    "compactness": (float, 0.0, 3.0),
    "shape_round": (float, 0.0, 1.0),
    "shape_inflate": (float, 0.0, 0.8),
    "falloff_power": (float, 1.5, 8.0),
    "sea_level": (float, -0.3, 0.3),
    "noise_scale": (float, 1.5, 9.0),
    "noise_octaves": (int, 1, 7),
    "noise_contrast": (float, 0.6, 3.0),
    "domain_warp": (float, 0.0, 0.8),
    "inland_seas": (int, 0, 10),
    "rifts": (int, 0, 4),
    "rift_width": (float, 0.02, 0.2),
    "rift_depth": (float, 0.3, 2.0),
    "rift_wobble": (float, 0.0, 0.8),
    "rift_breaks": (float, 0.0, 1.0),
    "grain": (bool, None, None),
    "show_graticule": (bool, None, None),
    "show_rhumb_lines": (bool, None, None),
    "show_compass": (bool, None, None),
    "show_sea_monster": (bool, None, None),
}


class BadRequest(ValueError):
    pass


def build_config(raw: dict) -> MapConfig:
    """Validate browser input and build a MapConfig."""
    if not isinstance(raw, dict):
        raise BadRequest("parameters must be an object")
    out: dict = {}
    for key, val in raw.items():
        if key not in PARAMS:
            continue  # ignore unknown keys rather than trusting them
        typ, lo, hi = PARAMS[key]
        try:
            if typ is bool:
                v = bool(val)
            elif typ is str:
                v = str(val).strip()
                if key == "world_style":
                    if v not in STYLES + ("random", "custom"):
                        raise BadRequest(f"unknown world style {v!r}")
                elif not (lo <= len(v) <= hi):
                    raise BadRequest(f"{key} must be {lo}-{hi} characters")
            elif typ is list:
                items = val if isinstance(val, list) else str(val).replace(" ", "").split(",")
                v = tuple(int(x) for x in items if str(x) != "")
                if not (lo <= len(v) <= hi) or any(not 1 <= x <= 9 for x in v):
                    raise BadRequest("home_scs needs 1-8 numbers between 1 and 9")
            else:
                v = typ(val)
                if not (lo <= v <= hi):
                    raise BadRequest(f"{key} must be between {lo} and {hi}")
        except (TypeError, ValueError) as e:
            if isinstance(e, BadRequest):
                raise
            raise BadRequest(f"{key}: invalid value {val!r}") from e
        out[key] = v
    cfg = MapConfig(**out)
    try:
        cfg.validate()
    except ValueError as e:
        raise BadRequest(str(e)) from e
    return cfg


def defaults_payload() -> dict:
    d = MapConfig()
    values = {k: getattr(d, k) for k in PARAMS}
    values["home_scs"] = list(d.resolved_home_scs())
    return {
        "version": __version__,
        "defaults": values,
        "limits": {k: [v[1], v[2]] for k, v in PARAMS.items() if v[0] in (int, float)},
        "styles": {name: DESCRIPTIONS[name] for name in STYLES},
    }


def generate_payload(raw: dict) -> dict:
    cfg = build_config(raw)
    t0 = time.time()
    try:
        variant = generate_variant(cfg)
    except (ValidationError, RuntimeError, ValueError) as e:
        raise BadRequest(f"Could not generate this configuration: {e}") from e
    gen_s = time.time() - t0
    return {
        "svg": {"physical": render_svg(variant, "physical"), "political": render_svg(variant, "political")},
        "json": variant.to_dict(),
        "slug": cfg.slug(),
        "world_style": variant.config.world_style,
        "stats": variant.stats,
        "seconds": round(gen_s, 2),
    }


def handle(request_json: str) -> str:
    """Generate a map from a JSON parameter object; always returns JSON text."""
    try:
        payload = generate_payload(json.loads(request_json))
        return json.dumps({"ok": True, **payload}, ensure_ascii=False)
    except BadRequest as e:
        return json.dumps({"ok": False, "error": str(e)})
    except json.JSONDecodeError:
        return json.dumps({"ok": False, "error": "invalid JSON"})
    except Exception as e:  # generator bug: report it, keep the worker alive
        return json.dumps({"ok": False, "error": f"internal error: {type(e).__name__}: {e}"})
