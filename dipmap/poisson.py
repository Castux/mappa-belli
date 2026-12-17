"""Point sampling: Bridson Poisson-disc sampling plus a boundary ring."""

from __future__ import annotations

import math
import random

Point = tuple[float, float]


def poisson_disk(
    width: float,
    height: float,
    radius: float,
    rng: random.Random,
    k: int = 24,
    margin: float = 0.0,
) -> list[Point]:
    """Bridson's Poisson-disc sampling algorithm.

    Returns points inside [margin, width-margin] x [margin, height-margin].
    """
    if radius <= 0:
        raise ValueError("radius must be positive")
    x0, y0 = margin, margin
    x1, y1 = width - margin, height - margin
    if x1 <= x0 or y1 <= y0:
        raise ValueError("sampling area is empty")

    cell = radius / math.sqrt(2.0)
    nx = max(1, int(math.ceil((x1 - x0) / cell)))
    ny = max(1, int(math.ceil((y1 - y0) / cell)))
    grid: list[int | None] = [None] * (nx * ny)
    points: list[Point] = []
    active: list[int] = []

    def grid_index(p: Point) -> tuple[int, int]:
        return (
            min(nx - 1, max(0, int((p[0] - x0) / cell))),
            min(ny - 1, max(0, int((p[1] - y0) / cell))),
        )

    def fits(p: Point) -> bool:
        gx, gy = grid_index(p)
        for yy in range(max(0, gy - 2), min(ny, gy + 3)):
            for xx in range(max(0, gx - 2), min(nx, gx + 3)):
                idx = grid[yy * nx + xx]
                if idx is None:
                    continue
                q = points[idx]
                dx = p[0] - q[0]
                dy = p[1] - q[1]
                if dx * dx + dy * dy < radius * radius:
                    return False
        return True

    def add(p: Point) -> None:
        gx, gy = grid_index(p)
        grid[gy * nx + gx] = len(points)
        points.append(p)
        active.append(len(points) - 1)

    # Seed with a random point.
    add((rng.uniform(x0, x1), rng.uniform(y0, y1)))

    while active:
        ai = rng.randrange(len(active))
        pi = active[ai]
        p = points[pi]
        accepted = False
        for _ in range(k):
            angle = rng.random() * math.tau
            dist = radius * (1.0 + rng.random())
            q = (p[0] + math.cos(angle) * dist, p[1] + math.sin(angle) * dist)
            if not (x0 <= q[0] < x1 and y0 <= q[1] < y1):
                continue
            if fits(q):
                add(q)
                accepted = True
                break
        if not accepted:
            active[ai] = active[-1]
            active.pop()

    return points


def boundary_ring(
    width: float,
    height: float,
    spacing: float,
    inset: float = 0.0,
) -> list[Point]:
    """Points evenly spaced around the map rectangle, including corners."""
    x0, y0 = inset, inset
    x1, y1 = width - inset, height - inset
    if x1 <= x0 or y1 <= y0:
        return []
    n_x = max(1, int(round((x1 - x0) / spacing)))
    n_y = max(1, int(round((y1 - y0) / spacing)))
    pts: list[Point] = []
    for i in range(n_x):
        pts.append((x0 + (x1 - x0) * i / n_x, y0))
    for i in range(n_y):
        pts.append((x1, y0 + (y1 - y0) * i / n_y))
    for i in range(n_x):
        pts.append((x1 - (x1 - x0) * i / n_x, y1))
    for i in range(n_y):
        pts.append((x0, y1 - (y1 - y0) * i / n_y))
    return pts


def sample_points(
    width: float,
    height: float,
    spacing: float,
    rng: random.Random,
    inset: float = 0.0,
) -> list[Point]:
    """Interior Poisson points plus a fixed boundary ring.

    Interior points too close to the boundary are discarded so that the
    boundary cells are not slivers.
    """
    edge = max(inset, 0.0)
    interior = poisson_disk(
        width,
        height,
        spacing,
        rng,
        margin=edge + spacing * 0.55,
    )
    ring = boundary_ring(width, height, spacing, inset=edge)
    points = interior + ring

    # Deduplicate points that are extremely close (the ring and interior
    # samplers can occasionally agree).
    out: list[Point] = []
    min_d2 = (spacing * 0.18) ** 2
    for p in points:
        if all((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 >= min_d2 for q in out):
            out.append(p)
    return out
