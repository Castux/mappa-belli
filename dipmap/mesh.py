"""Delaunay/Voronoi dual mesh built from Poisson-disc points."""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Callable, Iterable, Sequence

import numpy as np
from scipy.spatial import Delaunay, cKDTree
from shapely import make_valid
from shapely.geometry import (
    GeometryCollection,
    MultiPoint,
    MultiPolygon,
    Point as SPoint,
    Polygon,
    box,
)
from shapely.ops import voronoi_diagram

from .poisson import Point, sample_points
from .rng import rng_for

Point2 = tuple[float, float]


@dataclass
class Cell:
    """One Voronoi cell (a polygon region) in the dual mesh."""

    id: int
    x: float
    y: float
    poly: Polygon
    area: float
    neighbors: tuple[int, ...] = ()
    cx: float = 0.0
    cy: float = 0.0
    px: float = 0.0
    py: float = 0.0

    # Terrain fields, filled by terrain.py
    is_water: bool = False
    water_component: int = -1
    land_component: int = -1
    dist_water: int = 0
    dist_land: int = 0
    elevation: float = 0.0
    relief: float = 0.0
    moisture: float = 0.0
    temperature: float = 0.5
    biome: str = "grassland"
    river_flow: float = 0.0

    # Political fields, filled by provinces.py
    province: int = -1


@dataclass
class Mesh:
    cells: list[Cell]
    width: float
    height: float
    points: list[Point2] = field(default_factory=list)

    def __post_init__(self) -> None:
        self._neighbor_lists = [list(c.neighbors) for c in self.cells]

    def __len__(self) -> int:
        return len(self.cells)

    def __iter__(self):
        return iter(self.cells)

    def __getitem__(self, i: int) -> Cell:
        return self.cells[i]

    def neighbors(self, i: int) -> list[int]:
        return self._neighbor_lists[i]

    def land_cells(self) -> list[int]:
        return [c.id for c in self.cells if not c.is_water]

    def water_cells(self) -> list[int]:
        return [c.id for c in self.cells if c.is_water]

    def cell_at(self, x: float, y: float) -> Cell | None:
        best: Cell | None = None
        best_d = float("inf")
        for c in self.cells:
            d = (c.x - x) ** 2 + (c.y - y) ** 2
            if d < best_d:
                best_d = d
                best = c
        return best


def _largest_polygon(geom) -> Polygon | None:
    """Return the largest polygonal component of a possibly messy geometry."""
    if geom is None or geom.is_empty:
        return None
    if isinstance(geom, Polygon):
        return geom
    if isinstance(geom, MultiPolygon):
        return max(geom.geoms, key=lambda g: g.area)
    if isinstance(geom, GeometryCollection):
        polys = [g for g in geom.geoms if isinstance(g, Polygon)]
        if polys:
            return max(polys, key=lambda g: g.area)
        multi = [g for g in geom.geoms if isinstance(g, MultiPolygon)]
        if multi:
            return max((p for m in multi for p in m.geoms), key=lambda g: g.area)
    return None


def _safe_polygon(geom, fallback_point: Point2, width: float, height: float) -> Polygon:
    poly = _largest_polygon(geom)
    if poly is None or poly.area <= 0:
        x, y = fallback_point
        r = max(0.35, min(width, height) * 0.0008)
        poly = box(x - r, y - r, x + r, y + r)
    if not poly.is_valid:
        poly = _largest_polygon(make_valid(poly)) or poly
    if poly.is_empty:
        x, y = fallback_point
        r = 0.5
        poly = box(x - r, y - r, x + r, y + r)
    return poly


def _voronoi_cells(points: Sequence[Point2], width: float, height: float) -> list[Polygon]:
    """Voronoi polygons clipped to the map rectangle, aligned to points."""
    if not points:
        return []
    envelope = box(-width * 0.02, -height * 0.02, width * 1.02, height * 1.02)
    diagram = voronoi_diagram(
        MultiPoint([SPoint(x, y) for x, y in points]),
        envelope=envelope,
        edges=False,
    )
    clip = box(0.0, 0.0, width, height)
    tree = cKDTree(np.asarray(points, dtype=float))
    result: list[Polygon | None] = [None] * len(points)
    result_area = [0.0] * len(points)

    for geom in diagram.geoms:
        poly = _largest_polygon(geom)
        if poly is None or poly.area <= 0:
            continue
        rp = poly.representative_point()
        _, idx = tree.query((rp.x, rp.y))
        idx = int(idx)
        clipped = poly.intersection(clip)
        cp = _largest_polygon(clipped)
        if cp is None or cp.area <= 0:
            continue
        if result[idx] is None or cp.area > result_area[idx]:
            result[idx] = cp
            result_area[idx] = cp.area

    out: list[Polygon] = []
    for i, p in enumerate(points):
        out.append(_safe_polygon(result[i], p, width, height))
    return out


def _is_boundary_point(p: Point2, width: float, height: float, eps: float = 1e-6) -> bool:
    x, y = p
    return x <= eps or x >= width - eps or y <= eps or y >= height - eps


def build_mesh(
    width: float,
    height: float,
    spacing: float,
    seed: int,
    lloyd_iterations: int = 1,
    boundary_inset: float = 0.0,
) -> Mesh:
    """Sample points, relax them, and build the dual mesh."""
    rng = rng_for(seed, "mesh")
    points = sample_points(width, height, spacing, rng, inset=boundary_inset)

    for _ in range(max(0, lloyd_iterations)):
        polys = _voronoi_cells(points, width, height)
        new_points: list[Point2] = []
        for p, poly in zip(points, polys):
            if _is_boundary_point(p, width, height):
                new_points.append(p)
                continue
            c = poly.centroid
            nx = min(width - 0.5, max(0.5, c.x))
            ny = min(height - 0.5, max(0.5, c.y))
            new_points.append((nx, ny))
        # Avoid coincident points after relaxation.
        deduped: list[Point2] = []
        for p in new_points:
            if all((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 > 0.25 for q in deduped):
                deduped.append(p)
        points = deduped

    polys = _voronoi_cells(points, width, height)

    # Delaunay adjacency: Delaunay neighbours are Voronoi neighbours.
    arr = np.asarray(points, dtype=float)
    tri = Delaunay(arr)
    neighbor_sets: list[set[int]] = [set() for _ in points]
    for simplex in tri.simplices:
        a, b, c = int(simplex[0]), int(simplex[1]), int(simplex[2])
        neighbor_sets[a].update((b, c))
        neighbor_sets[b].update((a, c))
        neighbor_sets[c].update((a, b))

    cells: list[Cell] = []
    for i, (p, poly) in enumerate(zip(points, polys)):
        c = poly.centroid
        rp = poly.representative_point()
        area = max(1e-9, poly.area)
        cells.append(
            Cell(
                id=i,
                x=p[0],
                y=p[1],
                poly=poly,
                area=area,
                neighbors=tuple(sorted(neighbor_sets[i])),
                cx=c.x,
                cy=c.y,
                px=rp.x,
                py=rp.y,
            )
        )

    return Mesh(cells=cells, width=width, height=height, points=list(points))


def cell_components(
    cells: Sequence[Cell],
    ids: Iterable[int],
    allowed: Callable[[int], bool] | None = None,
) -> list[list[int]]:
    """Connected components of a cell subset.

    ``allowed`` may be a predicate taking a cell id and returning whether it
    can be entered.  By default the subset itself defines the allowed cells.
    """
    id_set = set(ids)
    if allowed is None:
        allowed = lambda i: i in id_set
    seen: set[int] = set()
    comps: list[list[int]] = []
    for start in id_set:
        if start in seen or not allowed(start):
            continue
        stack = [start]
        seen.add(start)
        comp: list[int] = []
        while stack:
            i = stack.pop()
            comp.append(i)
            for j in cells[i].neighbors:
                if j in id_set and j not in seen and allowed(j):
                    seen.add(j)
                    stack.append(j)
        comps.append(comp)
    return comps


def multi_source_bfs(
    cells: Sequence[Cell],
    sources: Sequence[int],
    allowed: Callable[[int], bool],
    max_cells: int | None = None,
) -> tuple[dict[int, int], dict[int, int]]:
    """Assign every reachable allowed cell to the nearest source.

    Returns (label_by_cell, distance_by_cell).  Ties are broken by source
    order, which keeps the result deterministic.
    """
    from collections import deque

    label: dict[int, int] = {}
    dist: dict[int, int] = {}
    q: deque[int] = deque()
    for s in sources:
        if allowed(s) and s not in label:
            label[s] = s
            dist[s] = 0
            q.append(s)
    while q:
        i = q.popleft()
        d = dist[i]
        if max_cells is not None and d > max_cells:
            continue
        for j in cells[i].neighbors:
            if allowed(j) and j not in label:
                label[j] = label[i]
                dist[j] = d + 1
                q.append(j)
    return label, dist
