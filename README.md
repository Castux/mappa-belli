# Mappa Belli

*A procedural map generator for Diplomacy variants.* ([Live tool](https://castux.github.io/mappa-belli/))

Mappa Belli generates **Diplomacy-style variant maps**. Each seed produces a fictional world — land provinces, sea zones, supply centres, seven powers with starting units — rendered as an illustrated parchment-style map, plus machine-readable variant data (adjacency, coasts, powers).

The default configuration reproduces the standard board's proportions: 75 spaces (19 sea / 42 coastal / 14 inland) and 34 supply centres (22 home, 12 neutral).

| Physical | Political |
|---|---|
| ![physical map](docs/example.jpg) | ![political map](docs/example-political.jpg) |

Every seed draws a different kind of world (continents, sprawling lands, archipelagos, straits, lakelands):

![variety of generated worlds](docs/variety.jpg)

The Python package is named `dipmap`.

## Quick start

Requires Python 3.10+.

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m dipmap --seed 1830
```

Output goes to `./output/`:

| File | Contents |
|------|----------|
| `<title>-seed-<n>.svg` | The physical map (biomes, rivers, terrain glyphs) |
| `<title>-seed-<n>-political.svg` | The political map: no biomes, each power's realm in its colour |
| `<title>-seed-<n>.json` | Provinces, adjacency (army/fleet), split coasts, powers, units, stats, parameters |
| `*.png` | Raster previews of both maps (optional, see below) |

The PNG needs an SVG rasteriser: `rsvg-convert` (librsvg), ImageMagick (`magick`), or the `cairosvg` Python package. If none is found the preview is skipped with a warning. Use `--no-png` to skip it deliberately.

## Browser tool

The whole generator runs **inside the browser**: the page loads [Pyodide](https://pyodide.org) (CPython + numpy, scipy and shapely compiled to WebAssembly) in a Web Worker and runs the unmodified `dipmap` package there. The result is a plain static site, so any passive web server (GitHub Pages, Netlify, S3, nginx, …) can host it — no backend.

```sh
.venv/bin/python tools/build_site.py                   # builds ./site (Pyodide loaded from the jsDelivr CDN, ~100 KB)
.venv/bin/python tools/build_site.py --vendor-pyodide  # builds a fully self-contained ./site (~30 MB, works offline)
cd site && python3 -m http.server 8000                 # or upload ./site anywhere
```

Open `http://localhost:8000/`. (Serve over HTTP; `file://` can't start the worker.) The first visit downloads the Python runtime (~30 MB, then cached by the browser); a map takes about 2 s to generate afterwards.

Controls: seed, title, world style, province roundness, land/sea/coastal counts, powers and home centres, neutral centres, rivers, terrain detail and decoration toggles. The `custom` style unlocks every land-shape parameter and starts from the shape of the map on screen. Changes regenerate after a short pause (untick *Auto-update* to generate manually). Physical and political views switch instantly, and SVG, PNG and JSON download for the view on screen. Settings that differ from the defaults are kept in the URL hash, so a link reproduces a map.

Layout: `webapp/` holds the page and worker sources, `dipmap/webapi.py` is the JSON entry point the worker calls (validation and limits live there), and `tools/build_site.py` assembles `site/` (page, worker, `dipmap.zip`, `defaults.json`). Rebuild after changing any of them.

## Command line

```
python -m dipmap [-s SEED] [--style STYLE] [--title T] [--subtitle T] [-o DIR] [--filename NAME]
                 [--land N] [--sea N] [--coastal N] [--powers N] [--neutral N]
                 [--rivers N] [--width W] [--height H] [--spacing S]
                 [--no-parchment] [--no-grain] [--no-png] [--no-political] [--preview-width PX]
                 [--no-json] [-q]
```

Generation is deterministic: the same seed and options always give the same map.

```sh
# A different world
python -m dipmap --seed 42 --title "THE NINE SEAS"

# A bigger board with more powers
python -m dipmap --land 80 --sea 26 --coastal 60 --powers 9 --neutral 18 --spacing 20
```

### World styles

Each seed draws its own kind of world (`--style random`, the default). Force one with `--style NAME`:

| Style | Result |
|---|---|
| `continent` | one rounded landmass inside open sea |
| `sprawl` | land runs to the map edges, cut by bays and inland seas |
| `archipelago` | scattered islands and landmasses shaped by the coastline noise itself (subtle, organic) |
| `straits` | soft, patchy channels: gulfs, isthmuses and straits instead of clean cuts (subtle) |
| `twin` | land split by one or two clean, obvious sea rifts into separate continents |
| `lakeland` | one landmass pocked with many inland seas |
| `custom` | use the raw shape fields of `MapConfig` as given (no preset) |

A style redraws the shape fields (`shape_inflate`, `falloff_power`, `noise_scale`, `noise_contrast`, `inland_seas`, `rifts`, `rift_breaks`, …) from a style-specific range, so seeds of the same style still differ. If a drawn world can't be partitioned to the requested counts, it is redrawn automatically. The chosen style is stored as `world_style` in the JSON.

Province shape is controlled by `compactness` in `MapConfig` (default `1.0`; `0` disables smoothing and gives the raw, more ragged partition; larger values give rounder provinces). Smoothing never changes the calibrated coastal/inland counts.

Options not exposed on the command line (land shape, noise, inland seas, home-centre distribution, decorations, …) are fields of `MapConfig` in `dipmap/config.py`.

## Python API

```python
from dipmap.config import MapConfig
from dipmap.pipeline import generate_variant
from dipmap.render import render_svg

variant = generate_variant(MapConfig(seed=7, home_scs=(3, 3, 3, 3, 3, 3, 4)))
open("map.svg", "w").write(render_svg(variant))
open("political.svg", "w").write(render_svg(variant, style="political"))
data = variant.to_dict()            # same content as the JSON file
print(variant.stats["spaces"])
```

`generate_variant` validates its own output (province counts, symmetric adjacency, connectivity, unique names/codes, supply-centre ownership, coast variants) and raises `ValidationError` if something is inconsistent. Invalid configurations raise `ValueError`.

## Political map

Home supply-centre provinces are filled in strong power colours. Every other land province takes a light tint of the power whose home centre is nearest over land (a sphere of influence, not a rule of the game), and each realm gets a heavy outline. Land unreachable from any home centre stays plain parchment. Biome washes, rivers and terrain glyphs are omitted.

## How it works

1. **Mesh** (`poisson.py`, `mesh.py`) — Poisson-disc points, Delaunay triangulation, Voronoi cells with Lloyd relaxation.
2. **Terrain** (`terrain.py`) — fBm noise with domain warping shapes the land; inland seas are carved out; coast-distance elevation, downslope rivers, moisture and biomes follow. After [Red Blob Games' polygon map generation](https://www.redblobgames.com/maps/mapgen2/) by Amit Patel.
3. **Provinces** (`provinces.py`) — Partitions land into provinces and water into sea zones, calibrating the coastal/inland split and balancing areas; derives adjacency, army/fleet moves and split coasts.
4. **Politics and naming** (`politics.py`, `naming.py`) — Places supply centres and powers, assigns capitals and starting units, and invents names and three-letter codes.
5. **Render** (`render.py`, `svgutil.py`) — SVG output with terrain, borders, rivers, labels, compass, legend and a board-proportions plaque.

## Notes

- Names, powers and history are invented. The project is not affiliated with Hasbro or Avalon Hill.
- Rivers are decorative and do not affect movement.
- Some seeds with unusual settings may fail calibration (e.g. very high coastal targets for the land size); try another seed or adjust the counts.

## License

MIT — see `LICENSE`. Fictional fan tool; not affiliated with Hasbro or Avalon Hill.
