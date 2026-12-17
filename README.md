# Mappa Belli

*A procedural map generator for Diplomacy variants, running entirely in your browser.* **[Open the tool](https://snake-eyes.io/mappa-belli/)**

Every seed produces a fictional world — land provinces, sea zones, supply centres and seven powers with starting units — drawn as an illustrated parchment-style map, plus machine-readable variant data (adjacency, army/fleet moves, powers, units). The default configuration reproduces the standard board's proportions: 75 spaces (19 sea / 42 coastal / 14 inland) and 34 supply centres (22 home, 12 neutral).

| Physical | Political |
|---|---|
| ![physical map](docs/example.jpg) | ![political map](docs/example-political.jpg) |

Every seed draws a different kind of world (continents, sprawling lands, archipelagos, straits, lakelands):

![variety of generated worlds](docs/variety.jpg)

## Using the tool

Maps generate in a fraction of a second, so everything updates live.

- **Controls:** seed, title, world style, province roundness, land/sea/coastal counts, powers and home centres per power, neutral centres, rivers, terrain detail, decoration toggles. The `custom` world style unlocks every land-shape parameter and starts from the map on screen.
- **Views:** Physical (biomes, rivers, terrain) and Political (each power's realm in its colour; other provinces get a light tint of the nearest power, a sphere of influence rather than a game rule).
- **Downloads:** SVG, PNG and JSON (all spaces, adjacency, powers, parameters) for the view on screen.
- **Save / load settings:** *Save settings* downloads a small JSON file with every parameter (including the seed); *Load settings* (or drag the file onto the page) restores it. A full exported map JSON can be loaded the same way. Settings that differ from the defaults are also kept in the URL hash, so a link reproduces a map.

### World styles

| Style | Result |
|---|---|
| `random` | picked from the seed |
| `continent` | one rounded landmass inside open sea |
| `sprawl` | land runs to the map edges, broken by bays and inland seas |
| `archipelago` | scattered islands and landmasses shaped by the coastline noise (subtle, organic) |
| `straits` | soft, patchy channels: gulfs, isthmuses and straits (subtle) |
| `twin` | land split by one or two clean sea rifts into separate continents |
| `lakeland` | one landmass pocked with many inland seas |
| `custom` | use the raw shape parameters as given |

A style redraws the land-shape parameters from a style-specific range, so seeds of the same style still differ. If a drawn world can't be partitioned to the requested counts it is redrawn automatically.

## How it works

TypeScript, no server: the generator runs in a Web Worker and the result is a static site.

1. **Mesh** (`src/mesh.ts`) — Poisson-disc points, Delaunay/Voronoi cells with Lloyd relaxation (`d3-delaunay`).
2. **Terrain** (`src/terrain.ts`) — fBm noise with domain warping shapes the land; inland seas and rifts are carved; coast-distance elevation, downslope rivers, moisture and biomes follow. After [Red Blob Games' polygon map generation](https://www.redblobgames.com/maps/mapgen2/) by Amit Patel.
3. **Provinces** (`src/provinces.ts`) — partitions land and water into provinces and sea zones, calibrates the coastal/inland split, balances areas, rounds shapes (`compactness`), derives adjacency and army/fleet moves.
4. **Politics and naming** (`src/politics.ts`, `src/naming.ts`) — places supply centres and powers, starting units, invents names and three-letter codes.
5. **Render** (`src/render.ts`) — SVG with terrain, borders, rivers, labels, compass, legend.

`src/api.ts` holds parameter validation and limits; `src/app/` is the UI.

## Development

```sh
npm ci
npm test            # vitest: every stage plus end-to-end generation for all world styles
npm run typecheck
npm run build       # -> ./site (static; serve with anything, works under a sub-path)
npm run dev         # watch + local server on :8000
```

Pushes to `main` deploy `site/` to GitHub Pages (`.github/workflows/pages.yml`).

The first version of this project was a Python generator run in the browser through Pyodide; it is preserved at the `python-v1` tag. The TypeScript port makes generation about 15x faster (≈0.15 s versus ≈2 s) and the page about 200x smaller (≈140 KB versus ≈30 MB). Seeds do not reproduce maps from the Python version.

## Notes

- Names, powers and history are invented. Fictional fan tool; not affiliated with Hasbro or Avalon Hill.
- Rivers are decorative and do not affect movement.
- MIT licensed, see `LICENSE`.
