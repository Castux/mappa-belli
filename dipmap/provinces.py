"""Partition the terrain mesh into Diplomacy-style land provinces and sea zones.

The Red Blob terrain stage works on small Voronoi cells.  A playable board
needs larger spaces, so this module groups cells into:

* ``land_provinces`` contiguous land provinces (default 56)
* ``sea_zones`` contiguous sea zones (default 19)

The grouping uses weighted k-means++ seeding followed by a geodesic
multi-source BFS on the cell graph.  Seeding is biased toward the coast so the
coastal/inland split can be calibrated to the standard board's 42/14 split.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
from shapely import make_valid
from shapely.geometry import GeometryCollection, MultiPolygon, Point as SPoint, Polygon
from shapely.ops import polylabel, unary_union

from .config import MapConfig
from .mesh import Cell, Mesh, cell_components, multi_source_bfs
from .rng import rng_for
from .terrain import TerrainResult


# ---------------------------------------------------------------------------
# Data structures
# ---------------------------------------------------------------------------


@dataclass
class Coast:
    """A named coast of a province that has more than one coastline."""

    code: str                 # "nc", "sc", "ec", "wc"
    title: str                # "north coast", ...
    sea_zones: set[int] = field(default_factory=set)
    fleet_adjacent: set[int] = field(default_factory=set)
    label_point: tuple[float, float] = (0.0, 0.0)


@dataclass
class Province:
    id: int
    kind: str                       # "land" or "sea"
    cells: list[int]
    poly: Polygon
    area: float
    centroid: tuple[float, float]
    label_point: tuple[float, float]
    neighbors: set[int] = field(default_factory=set)
    land_neighbors: set[int] = field(default_factory=set)
    sea_neighbors: set[int] = field(default_factory=set)
    coastal: bool = False
    name: str = ""
    code: str = ""
    sc: str | None = None           # None, "home", "neutral"
    power: str | None = None
    capital: bool = False
    coasts: list[Coast] = field(default_factory=list)
    fleet_adjacent: set[int] = field(default_factory=set)
    army_adjacent: set[int] = field(default_factory=set)
    dominant_biome: str = ""
    biome_areas: dict[str, float] = field(default_factory=dict)
    water_depth: float = 0.0

    @property
    def is_land(self) -> bool:
        return self.kind == "land"

    @property
    def is_sea(self) -> bool:
        return self.kind == "sea"

    @property
    def has_split_coast(self) -> bool:
        return bool(self.coasts)


# ---------------------------------------------------------------------------
# Geometry helpers
# ---------------------------------------------------------------------------


def _largest_polygon(geom) -> Polygon | None:
    if geom is None or geom.is_empty:
        return None
    if isinstance(geom, Polygon):
        return geom if geom.area > 0 else None
    if isinstance(geom, MultiPolygon):
        return max(geom.geoms, key=lambda g: g.area) if geom.geoms else None
    if isinstance(geom, GeometryCollection):
        polys = [g for g in geom.geoms if isinstance(g, Polygon) and g.area > 0]
        if polys:
            return max(polys, key=lambda g: g.area)
        multi = [g for g in geom.geoms if isinstance(g, MultiPolygon)]
        if multi:
            return max((p for m in multi for p in m.geoms), key=lambda g: g.area)
    return None


def _union_polygon(cells: list[Cell]) -> Polygon:
    geom = unary_union([c.poly for c in cells])
    if not geom.is_valid:
        geom = make_valid(geom)
    poly = _largest_polygon(geom)
    if poly is None:
        x = sum(c.cx for c in cells) / len(cells)
        y = sum(c.cy for c in cells) / len(cells)
        from shapely.geometry import box

        poly = box(x - 0.5, y - 0.5, x + 0.5, y + 0.5)
    return poly


def _label_point(poly: Polygon) -> tuple[float, float]:
    try:
        p = polylabel(poly, tolerance=0.6)
        if poly.contains(p):
            return (float(p.x), float(p.y))
    except Exception:
        pass
    p = poly.representative_point()
    return (float(p.x), float(p.y))


# ---------------------------------------------------------------------------
# Seeding and assignment
# ---------------------------------------------------------------------------


def _kmeanspp_seeds(
    mesh: Mesh,
    ids: list[int],
    k: int,
    weights: np.ndarray,
    rng,
    min_separation: float = 0.0,
) -> list[int]:
    """Weighted k-means++ seeding on cell coordinates."""
    if k <= 0 or not ids:
        return []
    k = min(k, len(ids))
    xy = np.array([(mesh.cells[i].x, mesh.cells[i].y) for i in ids], dtype=float)
    w = np.maximum(weights.astype(float), 1e-9)
    w = w / w.sum()
    total = w.sum()
    r = rng.random() * total
    first = int(np.searchsorted(np.cumsum(w), r))
    first = min(first, len(ids) - 1)
    seeds = [ids[first]]
    d2 = ((xy - xy[first]) ** 2).sum(axis=1)
    for _ in range(k - 1):
        ww = w * np.maximum(d2, 1e-6)
        if min_separation > 0:
            ww[d2 < min_separation * min_separation] = 0.0
        s = ww.sum()
        if s <= 1e-15:
            ww = w * np.maximum(d2, 1e-6)
            s = ww.sum()
        r = rng.random() * s
        idx = int(np.searchsorted(np.cumsum(ww), r))
        idx = min(idx, len(ids) - 1)
        seeds.append(ids[idx])
        d2 = np.minimum(d2, ((xy - xy[idx]) ** 2).sum(axis=1))
    return seeds


def _balanced_grow(
    mesh: Mesh,
    seeds: list[int],
    allowed: set[int],
    target_areas: list[float] | None = None,
) -> dict[int, int]:
    """Balanced multi-source region growing on the cell graph.

    Each seed owns a region.  At every step the region with the smallest
    current area relative to its target area gets to claim its nearest
    unclaimed frontier cell.  Compared with a plain geodesic Voronoi/BFS
    partition this keeps province areas close to equal even on ragged
    coastlines and long peninsulas, while every region stays connected.
    """
    import heapq

    if not seeds or not allowed:
        return {}
    n = len(seeds)
    seeds = [s for s in seeds if s in allowed]
    n = len(seeds)
    if n == 0:
        return {}
    if target_areas is None or len(target_areas) != n:
        total = sum(mesh.cells[i].area for i in allowed)
        target_areas = [total / n] * n
    targets = [max(1.0, float(t)) for t in target_areas]
    reg_of: dict[int, int] = {s: r for r, s in enumerate(seeds)}
    area = [mesh.cells[s].area for s in seeds]
    frontier: list[list[tuple[float, int]]] = [[] for _ in range(n)]
    seed_xy = [(mesh.cells[s].x, mesh.cells[s].y) for s in seeds]

    def add_frontier(r: int, cell_id: int) -> None:
        sx, sy = seed_xy[r]
        for k in mesh.cells[cell_id].neighbors:
            if k in allowed and k not in reg_of:
                c = mesh.cells[k]
                heapq.heappush(frontier[r], (math.hypot(c.x - sx, c.y - sy), k))

    for r, s in enumerate(seeds):
        add_frontier(r, s)
    # Every region takes one growth step before any region takes a second:
    # this prevents a seed on a narrow peninsula from being boxed in while
    # it waits behind larger seed cells.
    pq: list[tuple[float, int]] = [(0.0, r) for r in range(n)]
    heapq.heapify(pq)
    remaining = len(allowed) - len(reg_of)
    while pq and remaining > 0:
        _, r = heapq.heappop(pq)
        h = frontier[r]
        while h and h[0][1] in reg_of:
            heapq.heappop(h)
        if not h:
            continue
        _, j = heapq.heappop(h)
        if j in reg_of:
            heapq.heappush(pq, (area[r] / targets[r], r))
            continue
        reg_of[j] = r
        area[r] += mesh.cells[j].area
        remaining -= 1
        add_frontier(r, j)
        heapq.heappush(pq, (area[r] / targets[r], r))

    # Safety net: if an enclosed pocket was unreachable, grow into it from
    # the surrounding (already assigned) regions.
    while remaining > 0:
        progressed = False
        for i in sorted(allowed - set(reg_of)):
            for j in mesh.cells[i].neighbors:
                if j in reg_of:
                    reg_of[i] = reg_of[j]
                    area[reg_of[j]] += mesh.cells[i].area
                    remaining -= 1
                    progressed = True
                    break
            if remaining <= 0:
                break
        if not progressed:
            break
    return reg_of


def _allocate(total: int, scores: list[float], minimum: int = 1) -> list[int]:
    """Largest-remainder allocation with a minimum per component."""
    n = len(scores)
    if n == 0:
        return []
    minimum = min(minimum, max(1, total // max(1, n)))
    base = [minimum] * n
    remaining = max(0, total - sum(base))
    score_sum = sum(scores) or 1.0
    quotas = [s / score_sum * remaining for s in scores]
    floors = [int(q) for q in quotas]
    leftover = remaining - sum(floors)
    order = sorted(range(n), key=lambda i: quotas[i] - floors[i], reverse=True)
    for i in order[:leftover]:
        floors[i] += 1
    return [base[i] + floors[i] for i in range(n)]


def _coast_weight_cell(mesh: Mesh, i: int) -> float:
    c = mesh.cells[i]
    if c.is_water:
        return 1.0 if any(not mesh.cells[j].is_water for j in c.neighbors) else math.exp(-max(0, c.dist_land - 1) / 2.0)
    return 1.0 if any(mesh.cells[j].is_water for j in c.neighbors) else math.exp(-max(0, c.dist_water - 1) / 1.8)


def _land_seed_weights(mesh: Mesh, ids: list[int], bias: float) -> np.ndarray:
    # Squared coastal bonus: even modest bias values strongly favour seeds
    # near the shore, which is what produces many small coastal provinces
    # and a smaller number of larger inland ones.
    return np.array(
        [
            mesh.cells[i].area * (0.04 + (1.0 + bias * _coast_weight_cell(mesh, i)) ** 2)
            for i in ids
        ],
        dtype=float,
    )


def _partition_land_once(
    mesh: Mesh,
    cfg: MapConfig,
    bias: float,
    seed: int,
    stream: str,
) -> dict[int, int]:
    rng = rng_for(seed, stream)
    land_ids = [c.id for c in mesh.cells if not c.is_water]
    if not land_ids:
        raise RuntimeError("No land cells to partition")
    comps = cell_components(mesh.cells, land_ids, allowed=lambda i: not mesh.cells[i].is_water)
    if len(comps) > cfg.land_provinces:
        # Keep the largest land masses only.
        comps.sort(key=lambda comp: sum(mesh.cells[i].area for i in comp), reverse=True)
        comps = comps[: cfg.land_provinces]
    comps.sort(key=lambda comp: sum(mesh.cells[i].area for i in comp), reverse=True)
    comp_areas = [sum(mesh.cells[i].area for i in comp) for comp in comps]
    counts = _allocate(cfg.land_provinces, comp_areas, minimum=1)

    labels: dict[int, int] = {}
    for comp, count in zip(comps, counts):
        if count <= 0:
            continue
        comp = list(comp)
        # Avoid seeding one-cell-wide headlands: a seed there can be boxed in
        # by its neighbours and end up as a micro-province.  Cells with at
        # least three land neighbours leave room for a region to grow.
        allowed_comp = set(comp)
        roomy = [
            i
            for i in comp
            if sum(1 for j in mesh.cells[i].neighbors if j in allowed_comp) >= 3
        ]
        pool = roomy if len(roomy) >= count else comp
        weights = _land_seed_weights(mesh, pool, bias)
        seeds = _kmeanspp_seeds(mesh, pool, count, weights, rng, min_separation=cfg.spacing * 0.6)
        # Prefix each component's region ids so they never collide, then
        # remap to a clean global id below.
        allowed_set = set(comp)
        target = sum(mesh.cells[i].area for i in comp) / max(1, len(set(seeds)))
        local = _balanced_grow(mesh, seeds, allowed_set, [target] * len(set(seeds)))
        offset = (max(labels.values()) + 1) if labels else 0
        for cell, rid in local.items():
            labels[cell] = offset + rid
    return labels


def _land_groups(labels: dict[int, int]) -> dict[int, set[int]]:
    groups: dict[int, set[int]] = {}
    for cell, pid in labels.items():
        groups.setdefault(pid, set()).add(cell)
    return groups


def _land_stats(mesh: Mesh, labels: dict[int, int], groups: dict[int, set[int]]) -> dict:
    areas = {pid: sum(mesh.cells[i].area for i in cells) for pid, cells in groups.items()}
    coastal = {}
    neighbors: dict[int, set[int]] = {pid: set() for pid in groups}
    for pid, cells in groups.items():
        coastal[pid] = any(
            mesh.cells[j].is_water for i in cells for j in mesh.cells[i].neighbors
        )
    for i, pid in labels.items():
        for j in mesh.cells[i].neighbors:
            q = labels.get(j)
            if q is not None and q != pid:
                neighbors[pid].add(q)
    return {"areas": areas, "coastal": coastal, "neighbors": neighbors}


def _score_land_partition(
    mesh: Mesh,
    labels: dict[int, int],
    cfg: MapConfig,
    target_coastal: int,
) -> tuple[float, int, float]:
    groups = _land_groups(labels)
    n = len(groups)
    if n == 0:
        return 1e9, 0, 1e9
    areas = [sum(mesh.cells[i].area for i in g) for g in groups.values()]
    mean = sum(areas) / n
    ratios = [a / mean for a in areas]
    area_penalty = sum((r - 1.0) ** 2 for r in ratios) / n
    tiny = sum(1 for r in ratios if r < cfg.min_province_area_ratio)
    huge = sum(1 for r in ratios if r > cfg.max_province_area_ratio)
    coastal = sum(
        1 for g in groups.values() if any(mesh.cells[j].is_water for i in g for j in mesh.cells[i].neighbors)
    )
    score = (
        abs(coastal - target_coastal) * 25.0
        + area_penalty * 12.0
        + tiny * 30.0
        + huge * 12.0
    )
    return score, coastal, area_penalty


# ---------------------------------------------------------------------------
# Coastal repair (keeps the number of land provinces constant)
# ---------------------------------------------------------------------------


def _merge(labels: dict[int, int], groups: dict[int, set[int]], keep: int, drop: int) -> None:
    for i in groups[drop]:
        labels[i] = keep
    groups[keep] |= groups[drop]
    del groups[drop]


def _split_province(
    mesh: Mesh,
    labels: dict[int, int],
    groups: dict[int, set[int]],
    pid: int,
    rng,
    prefer_coastal: bool,
) -> tuple[int, int] | None:
    cells = list(groups[pid])
    if len(cells) < 2:
        return None

    def is_coastal_cell(i: int) -> bool:
        return any(mesh.cells[j].is_water for j in mesh.cells[i].neighbors)

    if prefer_coastal:
        pool = [i for i in cells if is_coastal_cell(i)]
        if len(pool) < 2:
            return None
    else:
        pool = cells

    def dist2_to(i: int, ref: Cell) -> float:
        c = mesh.cells[i]
        return (c.x - ref.x) ** 2 + (c.y - ref.y) ** 2

    # Double sweep for two well-separated seeds (deterministic start keeps
    # the result reproducible; rng breaks ties among equal candidates).
    start = rng.choice(pool)
    s1 = max(pool, key=lambda i: dist2_to(i, mesh.cells[start]))
    s2 = max(pool, key=lambda i: dist2_to(i, mesh.cells[s1]))
    if s1 == s2:
        return None
    allowed_set = set(cells)
    total = sum(mesh.cells[i].area for i in cells)
    lab_map = _balanced_grow(mesh, [s1, s2], allowed_set, [total * 0.5, total * 0.5])
    part1 = {i for i, l in lab_map.items() if l == 0}
    part2 = {i for i, l in lab_map.items() if l == 1}
    if not part1 or not part2:
        return None
    new_id = max(groups.keys()) + 1
    for i in part2:
        labels[i] = new_id
    groups[pid] = part1
    groups[new_id] = part2
    return pid, new_id


def _repair_coastal(
    mesh: Mesh,
    labels: dict[int, int],
    cfg: MapConfig,
    target: int,
    seed: int,
) -> dict[int, int]:
    """Nudge a partition toward the requested coastal/inland split.

    One merge (two adjacent coastal provinces) plus one split (an inland
    province) changes coastal count by -1 without changing the total.  The
    reverse operation changes it by +1.
    """
    rng = rng_for(seed, "coastal-repair")
    groups = _land_groups(labels)
    for _ in range(250):
        stats = _land_stats(mesh, labels, groups)
        coastal_pids = [p for p in groups if stats["coastal"][p]]
        if len(coastal_pids) == target:
            break
        if len(coastal_pids) > target:
            # Merge the adjacent coastal pair with the smallest combined
            # area, then split the largest inland province to restore the
            # total province count.
            pairs = []
            for a in coastal_pids:
                for b in stats["neighbors"][a]:
                    if b > a and stats["coastal"][b]:
                        pairs.append((stats["areas"][a] + stats["areas"][b], a, b))
            if not pairs:
                break
            _, a, b = min(pairs)
            if stats["areas"][a] < stats["areas"][b]:
                a, b = b, a
            _merge(labels, groups, a, b)
            stats = _land_stats(mesh, labels, groups)
            inland = [
                p for p in groups if not stats["coastal"][p] and len(groups[p]) >= 2
            ]
            if not inland:
                break
            pid = max(inland, key=lambda p: stats["areas"][p])
            _split_province(mesh, labels, groups, pid, rng, prefer_coastal=False)
        else:
            # Split a coastal province into two coastal pieces.  Prefer
            # provinces with plenty of coastline and try the largest first.
            candidates = []
            for p in coastal_pids:
                if len(groups[p]) < 2:
                    continue
                coast_cells = sum(
                    1
                    for i in groups[p]
                    if any(mesh.cells[j].is_water for j in mesh.cells[i].neighbors)
                )
                if coast_cells >= 2:
                    candidates.append(p)
            candidates.sort(key=lambda p: stats["areas"][p], reverse=True)
            if not candidates:
                break
            # Prefer a province that is large but not the very largest, so
            # splitting it improves balance rather than breaking up a giant.
            mean_area = sum(stats["areas"].values()) / len(groups)
            candidates.sort(
                key=lambda p: -abs(stats["areas"][p] - 1.35 * mean_area)
            )
            split_result = None
            for p in candidates[:8]:
                snap_labels = labels.copy()
                snap_groups = {k: set(v) for k, v in groups.items()}
                res = _split_province(mesh, labels, groups, p, rng, prefer_coastal=True)
                if res is not None:
                    s2 = _land_stats(mesh, labels, groups)
                    if s2["coastal"][res[0]] and s2["coastal"][res[1]]:
                        split_result = res
                        break
                labels.clear()
                labels.update(snap_labels)
                groups.clear()
                groups.update(snap_groups)
            if split_result is None:
                break
            stats = _land_stats(mesh, labels, groups)
            # Merge the adjacent inland pair with the smallest combined area.
            inland = [p for p in groups if not stats["coastal"][p]]
            pairs = []
            for a in inland:
                for b in stats["neighbors"][a]:
                    if b > a and not stats["coastal"][b]:
                        pairs.append((stats["areas"][a] + stats["areas"][b], a, b))
            if pairs:
                _, a, b = min(pairs)
                if stats["areas"][a] < stats["areas"][b]:
                    a, b = b, a
                _merge(labels, groups, a, b)
            else:
                # No adjacent inland pair: merge an inland province into a
                # neighbouring coastal province, then split off a new coastal
                # province elsewhere (changes coastal count by +1 overall).
                pair = None
                for a in sorted(inland, key=lambda p: stats["areas"][p]):
                    for b in sorted(stats["neighbors"][a], key=lambda p: stats["areas"][p]):
                        if stats["coastal"][b] and len(groups[b]) >= 3:
                            pair = (a, b)
                            break
                    if pair:
                        break
                if pair is None:
                    break
                a, b = pair
                _merge(labels, groups, b, a)
                stats = _land_stats(mesh, labels, groups)
                cands = [
                    p
                    for p in groups
                    if stats["coastal"][p] and len(groups[p]) >= 2
                ]
                cands.sort(key=lambda p: stats["areas"][p], reverse=True)
                done = False
                for p in cands[:6]:
                    res = _split_province(mesh, labels, groups, p, rng, prefer_coastal=True)
                    if res is not None:
                        s3 = _land_stats(mesh, labels, groups)
                        if s3["coastal"][res[0]] and s3["coastal"][res[1]]:
                            done = True
                            break
                if not done:
                    break
    return labels


def _is_connected_subset(mesh: Mesh, cells: set[int]) -> bool:
    if len(cells) <= 1:
        return True
    start = next(iter(cells))
    seen = {start}
    stack = [start]
    while stack:
        i = stack.pop()
        for j in mesh.cells[i].neighbors:
            if j in cells and j not in seen:
                seen.add(j)
                stack.append(j)
    return len(seen) == len(cells)


def _refine_balance(
    mesh: Mesh,
    labels: dict[int, int],
    target_coastal: int,
    max_moves: int = 1200,
) -> dict[int, int]:
    """Move boundary cells from oversized provinces to undersized neighbours.

    Single-cell moves improve the sum of squared area deviations while
    preserving connectivity of both provinces and (when the coastal target is
    already met) the number of coastal provinces.
    """
    groups = _land_groups(labels)
    if len(groups) < 2:
        return labels
    total_area = sum(mesh.cells[i].area for i in range(len(mesh.cells)) if i in labels)
    n = len(groups)
    mean = total_area / n
    area = {pid: sum(mesh.cells[i].area for i in cells) for pid, cells in groups.items()}

    def cell_is_coastal(i: int) -> bool:
        return any(mesh.cells[j].is_water for j in mesh.cells[i].neighbors)

    coastal_cells = {pid: {i for i in cells if cell_is_coastal(i)} for pid, cells in groups.items()}
    coastal_count = sum(1 for pid in groups if coastal_cells[pid])
    preserve_coastal = coastal_count == target_coastal

    for _ in range(max_moves):
        best = None
        # Recompute after each move only for the touched provinces (cheap).
        for pid, cells in groups.items():
            a_pid = area[pid]
            if a_pid <= mean * 1.02 or len(cells) <= 1:
                continue
            for c in cells:
                w = mesh.cells[c].area
                neighbour_pids = {
                    labels[j]
                    for j in mesh.cells[c].neighbors
                    if j in labels and labels[j] != pid
                }
                if not neighbour_pids:
                    continue
                for q in neighbour_pids:
                    if len(groups[q]) < 1:
                        continue
                    a_q = area[q]
                    gain = a_pid - a_q - w
                    if gain <= 0.02 * mean:
                        continue
                    if preserve_coastal:
                        before = (1 if coastal_cells[pid] else 0) + (1 if coastal_cells[q] else 0)
                        after = (
                            1
                            if (coastal_cells[pid] - {c})
                            else 0
                        ) + (1 if (coastal_cells[q] or cell_is_coastal(c)) else 0)
                        if before != after:
                            continue
                    # Only consider moving a cell if it borders q directly.
                    if not any(
                        j in labels and labels[j] == q for j in mesh.cells[c].neighbors
                    ):
                        continue
                    # Prefer improving the score per unit of area moved.
                    score = gain
                    if best is not None and score <= best[0]:
                        continue
                    remaining = cells - {c}
                    if not _is_connected_subset(mesh, remaining):
                        continue
                    best = (score, c, pid, q)
        if best is None:
            break
        _, c, pid, q = best
        groups[pid].remove(c)
        groups[q].add(c)
        labels[c] = q
        w = mesh.cells[c].area
        area[pid] -= w
        area[q] += w
        was_coastal_cell = cell_is_coastal(c)
        coastal_cells[pid].discard(c)
        if was_coastal_cell:
            coastal_cells[q].add(c)
    return labels


def _fix_micro_provinces(
    mesh: Mesh,
    labels: dict[int, int],
    target_coastal: int,
    seed: int,
    floor_ratio: float = 0.42,
) -> dict[int, int]:
    """Remove micro-provinces by merging them and splitting a larger one.

    Tiny provinces (often a sliver on a headland) cannot grow by boundary
    moves alone when their neighbours' contact cells are articulation points.
    The fix is a swap of the same size as the coastal repair: absorb the
    micro-province into its smallest neighbour, then bisect the largest
    province.  The number of provinces and the coastal count are preserved.
    """
    rng = rng_for(seed, "micro-repair")
    for _ in range(16):
        groups = _land_groups(labels)
        areas = {pid: sum(mesh.cells[i].area for i in cells) for pid, cells in groups.items()}
        if len(groups) < 3:
            break
        mean = sum(areas.values()) / len(areas)
        micros = sorted(
            (pid for pid in groups if areas[pid] < floor_ratio * mean),
            key=lambda p: areas[p],
        )
        if not micros:
            break
        m = micros[0]
        neighbour_pids = set()
        for i in groups[m]:
            for j in mesh.cells[i].neighbors:
                q = labels.get(j)
                if q is not None and q != m:
                    neighbour_pids.add(q)
        if not neighbour_pids:
            break
        success = False
        for n in sorted(neighbour_pids, key=lambda q: areas[q]):
            base_labels = labels.copy()
            base_groups = {k: set(v) for k, v in groups.items()}
            for i in groups[m]:
                labels[i] = n
            groups[n] |= groups[m]
            del groups[m]
            merged_stats = _land_stats(mesh, labels, groups)
            merged_areas = merged_stats["areas"]
            donors = sorted(merged_areas.keys(), key=lambda q: merged_areas[q], reverse=True)
            for donor in donors[:10]:
                if len(groups[donor]) < 2:
                    continue
                for prefer in (False, True):
                    snap_labels = labels.copy()
                    snap_groups = {k: set(v) for k, v in groups.items()}
                    res = _split_province(mesh, labels, groups, donor, rng, prefer_coastal=prefer)
                    if res is not None:
                        s = _land_stats(mesh, labels, groups)
                        co = sum(1 for p in groups if s["coastal"][p])
                        sizes = [
                            (sum(mesh.cells[i].area for i in cells), cells)
                            for cells in groups.values()
                        ]
                        new_micro = any(
                            a < 0.34 * mean and len(c) <= 5 for a, c in sizes
                        )
                        if co == target_coastal and not new_micro:
                            success = True
                            break
                    labels.clear()
                    labels.update(snap_labels)
                    groups.clear()
                    groups.update(snap_groups)
                if success:
                    break
            if success:
                break
            labels.clear()
            labels.update(base_labels)
            groups.clear()
            groups.update(base_groups)
        if not success:
            break
    return labels


# ---------------------------------------------------------------------------
# Sea partition
# ---------------------------------------------------------------------------


def _compact_regions(
    mesh: Mesh,
    labels: dict[int, int],
    *,
    keep_coastal_flags: bool,
    min_area_ratio: float,
    max_area_ratio: float,
    strength: float = 1.0,
    max_passes: int = 40,
) -> dict[int, int]:
    """Make regions rounder by moving boundary cells to a better neighbour.

    A boundary cell switches region when most of its neighbours already
    belong to the other region (this shortens the border and erodes
    tendrils), or when it lies clearly nearer to the other region's centre
    (this reduces elongation).  A move is rejected if it would disconnect or
    shrink the donor too much, overgrow the receiver, or (for land) flip
    either region between coastal and inland, so the calibrated proportions
    are preserved.
    """
    labels = dict(labels)
    cells = mesh.cells
    groups = _land_groups(labels)
    if len(groups) < 2:
        return labels
    area = {pid: sum(cells[i].area for i in g) for pid, g in groups.items()}
    mean = sum(area.values()) / len(area)
    sx = {pid: sum(cells[i].cx for i in g) for pid, g in groups.items()}
    sy = {pid: sum(cells[i].cy for i in g) for pid, g in groups.items()}
    spacing = math.sqrt(mean / max(1, len(groups[next(iter(groups))]))) or 1.0

    def coastal(pid: int) -> bool:
        return any(cells[j].is_water for i in groups[pid] for j in cells[i].neighbors)

    flags = {pid: coastal(pid) for pid in groups} if keep_coastal_flags else {}

    for _ in range(max_passes):
        moved = 0
        for i in sorted(labels):
            a = labels[i]
            counts: dict[int, int] = {}
            for j in cells[i].neighbors:
                b = labels.get(j)
                if b is not None:
                    counts[b] = counts.get(b, 0) + 1
            own = counts.get(a, 0)
            ci = cells[i]
            n_a = len(groups[a])
            da = math.hypot(ci.cx - sx[a] / n_a, ci.cy - sy[a] / n_a)
            best_b, best_gain = None, 0.0
            for b, cnt in counts.items():
                if b == a:
                    continue
                n_b = len(groups[b])
                db = math.hypot(ci.cx - sx[b] / n_b, ci.cy - sy[b] / n_b)
                gain = (cnt - own) + strength * 0.9 * (da - db) / spacing
                if gain > best_gain and gain > 0.9:
                    best_b, best_gain = b, gain
            if best_b is None:
                continue
            b = best_b
            ar = ci.area
            if n_a <= 1 or area[a] - ar < min_area_ratio * mean or area[b] + ar > max_area_ratio * mean:
                continue
            groups[a].discard(i)
            if not _is_connected_subset(mesh, groups[a]):
                groups[a].add(i)
                continue
            groups[b].add(i)
            if keep_coastal_flags and (coastal(a) != flags[a] or coastal(b) != flags[b]):
                groups[b].discard(i)
                groups[a].add(i)
                continue
            labels[i] = b
            area[a] -= ar
            area[b] += ar
            sx[a] -= ci.cx; sy[a] -= ci.cy
            sx[b] += ci.cx; sy[b] += ci.cy
            moved += 1
        if moved == 0:
            break
    return labels


def _partition_sea_once(
    mesh: Mesh,
    cfg: MapConfig,
    seed: int,
    stream: str,
) -> dict[int, int]:
    rng = rng_for(seed, stream)
    water_ids = [c.id for c in mesh.cells if c.is_water]
    if not water_ids:
        raise RuntimeError("No water cells for sea zones")
    comps = cell_components(mesh.cells, water_ids, allowed=lambda i: mesh.cells[i].is_water)
    if len(comps) > cfg.sea_zones:
        raise RuntimeError(
            f"{len(comps)} separate water bodies cannot be split into {cfg.sea_zones} sea zones"
        )
    comps.sort(key=lambda comp: sum(mesh.cells[i].area for i in comp), reverse=True)
    areas = [sum(mesh.cells[i].area for i in comp) for comp in comps]
    counts = _allocate(cfg.sea_zones, areas, minimum=1)

    labels: dict[int, int] = {}
    for comp, count in zip(comps, counts):
        comp = list(comp)
        weights = np.array(
            [mesh.cells[i].area * (1.0 + 1.3 * _coast_weight_cell(mesh, i)) ** 2 for i in comp],
            dtype=float,
        )
        seeds = _kmeanspp_seeds(mesh, comp, count, weights, rng, min_separation=cfg.spacing)
        allowed_set = set(comp)
        target = sum(mesh.cells[i].area for i in comp) / max(1, len(set(seeds)))
        local = _balanced_grow(mesh, seeds, allowed_set, [target] * len(set(seeds)))
        offset = (max(labels.values()) + 1) if labels else 0
        for cell, rid in local.items():
            labels[cell] = offset + rid
    return labels


def _score_sea_partition(mesh: Mesh, labels: dict[int, int]) -> float:
    groups: dict[int, list[int]] = {}
    for cell, pid in labels.items():
        groups.setdefault(pid, []).append(cell)
    areas = [sum(mesh.cells[i].area for i in g) for g in groups.values()]
    if not areas:
        return 1e9
    mean = sum(areas) / len(areas)
    return sum((a / mean - 1.0) ** 2 for a in areas) / len(areas)


# ---------------------------------------------------------------------------
# Coast variants and adjacency
# ---------------------------------------------------------------------------


def _angle_diff(a: float, b: float) -> float:
    d = (a - b + math.pi) % math.tau - math.pi
    return abs(d)


def _detect_coasts(prov: Province, provinces: dict[int, Province]) -> list[Coast]:
    """Detect provinces whose adjacent sea zones form two separate coasts.

    A province gets split coasts when its adjacent sea zones form two angular
    clusters separated by two large gaps (for example, a peninsula with a
    northern and a southern sea).  The check is deliberately conservative.
    """
    sea_ids = sorted(prov.sea_neighbors)
    if len(sea_ids) < 2:
        return []
    px, py = prov.label_point
    items: list[tuple[float, int]] = []
    for sid in sea_ids:
        sx, sy = provinces[sid].label_point
        items.append((math.atan2(sy - py, sx - px), sid))
    items.sort()

    def gaps_of(seq):
        gaps = []
        n = len(seq)
        for k in range(n):
            a1 = seq[k][0]
            a2 = seq[(k + 1) % n][0] + (math.tau if k == n - 1 else 0.0)
            gaps.append((a2 - a1, k))
        return gaps

    gaps = gaps_of(items)
    g1, k1 = max(gaps)
    # Rotate so the largest gap is the wrap-around gap at the end.
    rotated = [items[(k1 + 1 + j) % len(items)] for j in range(len(items))]
    gaps2 = gaps_of(rotated)
    g2, k2 = max(gaps2)
    if g1 + g2 < math.radians(205) or g2 < math.radians(32):
        return []
    group_a = rotated[: k2 + 1]
    group_b = rotated[k2 + 1 :]
    if not group_a or not group_b:
        return []

    def centroid_dir(group):
        vx = sum(math.cos(a) for a, _ in group)
        vy = sum(math.sin(a) for a, _ in group)
        n = math.hypot(vx, vy) or 1.0
        return vx / n, vy / n

    ax, ay = centroid_dir(group_a)
    bx, by = centroid_dir(group_b)
    # North/south orientation if both clusters are predominantly vertical.
    if abs(ay) >= abs(ax) * 0.75 and abs(by) >= abs(bx) * 0.75 and ay * by < 0:
        north, south = (group_a, group_b) if ay < by else (group_b, group_a)
        g_n, g_s = north, south
        names = [("nc", "north coast", g_n), ("sc", "south coast", g_s)]
    else:
        east, west = (group_a, group_b) if ax > bx else (group_b, group_a)
        names = [("ec", "east coast", east), ("wc", "west coast", west)]

    coasts: list[Coast] = []
    # Adjacent coastal land provinces are assigned to the nearest coast.
    coastal_land_neighbors = [
        n for n in prov.land_neighbors if provinces[n].coastal
    ]
    for code, title, group in names:
        gx, gy = centroid_dir(group)
        sea_set = {sid for _, sid in group}
        fleet = set(sea_set)
        for n in coastal_land_neighbors:
            nx, ny = provinces[n].label_point
            ang = math.atan2(ny - py, nx - px)
            if _angle_diff(ang, math.atan2(gy, gx)) <= math.radians(100):
                fleet.add(n)
        # Place the coast caption partway from the province label toward the sea.
        avg_sx = sum(provinces[sid].label_point[0] for sid in sea_set) / len(sea_set)
        avg_sy = sum(provinces[sid].label_point[1] for sid in sea_set) / len(sea_set)
        coasts.append(
            Coast(
                code=code,
                title=title,
                sea_zones=sea_set,
                fleet_adjacent=fleet,
                label_point=(0.58 * avg_sx + 0.42 * px, 0.58 * avg_sy + 0.42 * py),
            )
        )
    return coasts


# ---------------------------------------------------------------------------
# Public entry point
# ---------------------------------------------------------------------------


@dataclass
class ProvinceBuild:
    provinces: dict[int, Province]
    land_labels: dict[int, int]
    sea_labels: dict[int, int]
    calibration: dict


def build_provinces(
    mesh: Mesh,
    terrain: TerrainResult,
    cfg: MapConfig,
    seed: int,
) -> ProvinceBuild:
    """Partition land and water, calibrate, build geometry and adjacency."""
    target_coastal = cfg.resolved_coastal_target()

    # ------------------------- land partition -------------------------
    bias_candidates = [0.0, 2.0, 3.5, 5.0, 6.5, 8.0, 9.5, 11.0, 13.0, 15.0, 17.5, 20.0, 23.0, 27.0, 32.0]
    best_labels: dict[int, int] | None = None
    best_score = float("inf")
    best_bias = 0.0
    best_penalty = float("inf")
    attempts = max(1, cfg.calibration_attempts)
    best_raw_labels: dict[int, int] | None = None
    best_raw_score = float("inf")
    for t in range(attempts):
        if cfg.coastal_bias is not None:
            bias = float(cfg.coastal_bias)
        else:
            cycle = t // len(bias_candidates)
            bias = bias_candidates[t % len(bias_candidates)] + 1.5 * cycle
        labels = _partition_land_once(mesh, cfg, bias, seed, f"land-partition-{t}")
        score, coastal, penalty = _score_land_partition(mesh, labels, cfg, target_coastal)
        if score < best_raw_score:
            best_raw_score, best_raw_labels = score, labels
        if score < best_score:
            best_score, best_labels, best_bias, best_penalty = score, labels, bias, penalty
        # An exact split with balanced areas is good enough to stop.
        if coastal == target_coastal and penalty < 0.13:
            break
    assert best_labels is not None
    # Repair both the best-scoring candidate and the best raw candidate;
    # keep whichever hits the target with the lower balance penalty.
    chosen_labels = None
    chosen_score = float("inf")
    chosen_penalty = float("inf")
    candidates_to_repair = [best_labels]
    if best_raw_labels is not None and best_raw_labels is not best_labels:
        candidates_to_repair.append(best_raw_labels)
    fallback = None
    for cand in candidates_to_repair:
        repaired = _repair_coastal(mesh, cand, cfg, target_coastal, seed)
        repaired = _refine_balance(mesh, repaired, target_coastal)
        repaired = _fix_micro_provinces(mesh, repaired, target_coastal, seed)
        repaired = _refine_balance(mesh, repaired, target_coastal)
        q_score, q_coastal, q_penalty = _score_land_partition(mesh, repaired, cfg, target_coastal)
        if fallback is None:
            fallback = (repaired, q_penalty)
        if q_coastal == target_coastal and q_score < chosen_score:
            chosen_labels, chosen_score, chosen_penalty = repaired, q_score, q_penalty
    if chosen_labels is None:
        chosen_labels, chosen_penalty = fallback
    best_labels, best_penalty = chosen_labels, chosen_penalty
    if cfg.compactness > 0:
        best_labels = _compact_regions(
            mesh, best_labels, keep_coastal_flags=True,
            min_area_ratio=0.5 * cfg.min_province_area_ratio + 0.2,
            max_area_ratio=cfg.max_province_area_ratio * 0.9,
            strength=cfg.compactness,
        )

    # Renumber land provinces deterministically (top-to-bottom, left-to-right).
    groups = _land_groups(best_labels)
    order = sorted(
        groups.keys(),
        key=lambda p: (
            sum(mesh.cells[i].cy for i in groups[p]) / len(groups[p]),
            sum(mesh.cells[i].cx for i in groups[p]) / len(groups[p]),
        ),
    )
    remap = {old: new for new, old in enumerate(order)}
    land_labels = {cell: remap[pid] for cell, pid in best_labels.items()}
    n_land = len(order)

    # ------------------------- sea partition --------------------------
    best_sea: dict[int, int] | None = None
    best_sea_score = float("inf")
    for t in range(max(1, min(8, cfg.calibration_attempts))):
        sea_labels = _partition_sea_once(mesh, cfg, seed, f"sea-partition-{t}")
        sc = _score_sea_partition(mesh, sea_labels)
        if sc < best_sea_score:
            best_sea_score, best_sea = sc, sea_labels
    assert best_sea is not None
    if cfg.compactness > 0:
        best_sea = _compact_regions(
            mesh, best_sea, keep_coastal_flags=False,
            min_area_ratio=0.35, max_area_ratio=2.6,
            strength=cfg.compactness,
        )
    sea_groups = _land_groups(best_sea)
    sea_order = sorted(
        sea_groups.keys(),
        key=lambda p: (
            sum(mesh.cells[i].cy for i in sea_groups[p]) / len(sea_groups[p]),
            sum(mesh.cells[i].cx for i in sea_groups[p]) / len(sea_groups[p]),
        ),
    )
    sea_remap = {old: n_land + new for new, old in enumerate(sea_order)}
    sea_labels = {cell: sea_remap[pid] for cell, pid in best_sea.items()}

    # Assign province ids to cells.
    for cell in mesh.cells:
        cell.province = -1
    for cell, pid in land_labels.items():
        mesh.cells[cell].province = pid
    for cell, pid in sea_labels.items():
        mesh.cells[cell].province = pid

    all_groups: dict[int, set[int]] = {}
    for cell, pid in land_labels.items():
        all_groups.setdefault(pid, set()).add(cell)
    for cell, pid in sea_labels.items():
        all_groups.setdefault(pid, set()).add(cell)

    provinces: dict[int, Province] = {}
    for pid in range(n_land + len(sea_order)):
        cells = sorted(all_groups[pid])
        kind = "land" if pid < n_land else "sea"
        poly = _union_polygon([mesh.cells[i] for i in cells])
        area = float(sum(mesh.cells[i].area for i in cells))
        centroid = (float(poly.centroid.x), float(poly.centroid.y))
        label_point = _label_point(poly)
        biome_areas: dict[str, float] = {}
        for i in cells:
            b = mesh.cells[i].biome
            biome_areas[b] = biome_areas.get(b, 0.0) + mesh.cells[i].area
        if kind == "land":
            biome_areas.pop("sea", None)
            dominant = max(biome_areas.items(), key=lambda kv: kv[1])[0] if biome_areas else "grassland"
            depth = 0.0
        else:
            dominant = "sea"
            depth = float(
                sum(mesh.cells[i].dist_land for i in cells)
                / max(1, len(cells))
                / max(1, terrain.max_water_dist)
            )
        provinces[pid] = Province(
            id=pid,
            kind=kind,
            cells=cells,
            poly=poly,
            area=area,
            centroid=centroid,
            label_point=label_point,
            dominant_biome=dominant,
            biome_areas=biome_areas,
            water_depth=depth,
        )

    # ------------------------- adjacency ------------------------------
    for cell in mesh.cells:
        p = cell.province
        if p < 0:
            continue
        for j in cell.neighbors:
            if j <= cell.id:
                continue
            q = mesh.cells[j].province
            if q < 0 or q == p:
                continue
            provinces[p].neighbors.add(q)
            provinces[q].neighbors.add(p)

    for p in provinces.values():
        p.land_neighbors = {n for n in p.neighbors if provinces[n].kind == "land"}
        p.sea_neighbors = {n for n in p.neighbors if provinces[n].kind == "sea"}
        if p.kind == "land":
            p.coastal = bool(p.sea_neighbors)
            p.army_adjacent = set(p.land_neighbors)
        else:
            p.coastal = False

    # ------------------------- coasts and fleet movement --------------
    for p in provinces.values():
        if p.kind == "land" and p.coastal:
            p.coasts = _detect_coasts(p, provinces)

    for p in provinces.values():
        if p.kind == "sea":
            p.fleet_adjacent = set(p.land_neighbors) | set(p.sea_neighbors)
        else:
            if p.coasts:
                fleet: set[int] = set()
                for coast in p.coasts:
                    fleet |= coast.fleet_adjacent
                p.fleet_adjacent = fleet
            else:
                p.fleet_adjacent = set(p.sea_neighbors) | {
                    n for n in p.land_neighbors if provinces[n].coastal
                }

    # ------------------------- calibration report ---------------------
    coastal_count = sum(1 for p in provinces.values() if p.kind == "land" and p.coastal)
    inland_count = n_land - coastal_count
    calibration = {
        "target_coastal": target_coastal,
        "target_inland": cfg.resolved_inland_target(),
        "coastal": coastal_count,
        "inland": inland_count,
        "coastal_bias": best_bias,
        "land_area_penalty": best_penalty,
        "sea_area_penalty": best_sea_score,
        "split_coast_provinces": sorted(
            p.id for p in provinces.values() if p.kind == "land" and p.coasts
        ),
    }
    return ProvinceBuild(
        provinces=provinces,
        land_labels=land_labels,
        sea_labels=sea_labels,
        calibration=calibration,
    )
