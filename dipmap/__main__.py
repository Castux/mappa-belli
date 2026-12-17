"""Command-line interface: ``python -m dipmap``."""

from __future__ import annotations

import argparse
import dataclasses
import shutil
import subprocess
import sys
import time
from pathlib import Path

from . import __version__
from .config import MapConfig
from .pipeline import generate_variant
from .render import render_svg


def build_parser() -> argparse.ArgumentParser:
    d = MapConfig()
    p = argparse.ArgumentParser(
        prog="dipmap",
        description="Generate a procedural Diplomacy-style variant map (SVG, JSON, optional PNG).",
    )
    p.add_argument("--version", action="version", version=f"dipmap {__version__}")
    p.add_argument("-s", "--seed", type=int, default=d.seed, help="random seed (default: %(default)s)")
    p.add_argument("--style", dest="world_style", default=d.world_style,
                   choices=["random", "continent", "sprawl", "archipelago", "straits", "twin", "lakeland", "custom"],
                   help="world shape preset (default: %(default)s = picked from the seed)")
    p.add_argument("--title", default=d.title, help="map title")
    p.add_argument("--subtitle", default=d.subtitle, help="map subtitle")
    p.add_argument("-o", "--output-dir", default=d.output_dir, help="output directory (default: %(default)s)")
    p.add_argument("--filename", default=None, help="base file name without extension (default: derived from title and seed)")
    p.add_argument("--land", type=int, dest="land_provinces", default=d.land_provinces, help="number of land provinces")
    p.add_argument("--sea", type=int, dest="sea_zones", default=d.sea_zones, help="number of sea zones")
    p.add_argument("--coastal", type=int, dest="coastal_target", default=d.coastal_target,
                   help="coastal land provinces (negative = standard board ratio)")
    p.add_argument("--powers", type=int, dest="num_powers", default=d.num_powers, help="number of powers")
    p.add_argument("--neutral", type=int, dest="neutral_scs", default=d.neutral_scs, help="neutral supply centres")
    p.add_argument("--rivers", type=int, dest="num_rivers", default=d.num_rivers, help="number of decorative rivers")
    p.add_argument("--width", type=float, default=d.width)
    p.add_argument("--height", type=float, default=d.height)
    p.add_argument("--spacing", type=float, default=d.spacing, help="Poisson-disc spacing (smaller = finer terrain)")
    p.add_argument("--no-parchment", dest="parchment", action="store_false", help="plain background")
    p.add_argument("--no-grain", dest="grain", action="store_false", help="disable paper grain filters")
    p.add_argument("--no-png", dest="make_preview", action="store_false", help="skip the PNG preview")
    p.add_argument("--preview-width", type=int, default=d.preview_width, help="PNG width in pixels")
    p.add_argument("--no-political", action="store_true", help="skip the political map (biome-free, powers highlighted)")
    p.add_argument("--no-json", action="store_true", help="skip the JSON variant data")
    p.add_argument("-q", "--quiet", action="store_true")
    return p


def _png(svg: Path, png: Path, width: int) -> str | None:
    """Rasterise with rsvg-convert, ImageMagick or cairosvg. Returns an error string on failure."""
    attempts = []
    if shutil.which("rsvg-convert"):
        attempts.append(["rsvg-convert", "-w", str(width), "-o", str(png), str(svg)])
    if shutil.which("magick"):
        attempts.append(["magick", "-density", "144", str(svg), "-resize", f"{width}x", str(png)])
    for cmd in attempts:
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode == 0 and png.exists():
            return None
    try:
        import cairosvg  # type: ignore

        cairosvg.svg2png(url=str(svg), write_to=str(png), output_width=width)
        return None
    except Exception:
        return "no SVG rasteriser found (install librsvg, ImageMagick or cairosvg)"


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    fields = {f.name for f in dataclasses.fields(MapConfig)}
    opts = {k: v for k, v in vars(args).items() if k in fields}
    cfg = MapConfig(**opts)
    log = (lambda *_: None) if args.quiet else (lambda m: print(m, file=sys.stderr))

    try:
        t0 = time.time()
        variant = generate_variant(cfg)
    except ValueError as e:
        print(f"error: invalid configuration: {e}", file=sys.stderr)
        return 2
    log(f"generated in {time.time() - t0:.1f}s")

    out = Path(cfg.output_dir)
    out.mkdir(parents=True, exist_ok=True)
    base = cfg.filename or cfg.slug()
    written: list[Path] = []
    styles = [("physical", "")]
    if not args.no_political:
        styles.append(("political", "-political"))
    for style, suffix in styles:
        svg_path = out / f"{base}{suffix}.svg"
        svg_path.write_text(render_svg(variant, style), encoding="utf-8")
        written.append(svg_path)
        if cfg.make_preview:
            png_path = out / f"{base}{suffix}.png"
            err = _png(svg_path, png_path, cfg.preview_width)
            if err:
                log(f"warning: PNG preview skipped: {err}")
            else:
                written.append(png_path)
    if not args.no_json:
        json_path = out / f"{base}.json"
        json_path.write_text(variant.to_json(), encoding="utf-8")
        written.append(json_path)
    for w in written:
        print(w)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
