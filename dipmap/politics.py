"""Supply centres, great-power starting positions, and starting units."""

from __future__ import annotations

import heapq
import math
from dataclasses import dataclass, field

from .config import MapConfig
from .naming import NameGenerator
from .provinces import Province
from .rng import rng_for


# Muted heraldic colours that sit comfortably on parchment.
POWER_COLORS = [
    "#8c3a35",  # crimson
    "#2f4868",  # navy
    "#3e6b7a",  # teal blue
    "#4d4b47",  # charcoal
    "#4f6a45",  # forest green
    "#a2742e",  # ochre
    "#6d3b52",  # burgundy
    "#5b5f8a",  # slate violet
    "#7a553a",  # umber
    "#3f6f5a",  # pine
    "#8a5a3c",  # sienna
    "#5e4a6e",  # plum
]


@dataclass
class Unit:
    kind: str                 # "A" or "F"
    province: str             # space code
    coast: str | None = None  # e.g. "nc" for a fleet on a split coast

    def to_dict(self) -> dict:
        out = {"kind": self.kind, "province": self.province}
        if self.coast:
            out["coast"] = self.coast
        return out


@dataclass
class Power:
    id: str
    name: str
    adjective: str
    color: str
    home_centers: list[int] = field(default_factory=list)
    capital: int = -1
    units: list[Unit] = field(default_factory=list)

    def to_dict(self, provinces: dict[int, Province]) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "adjective": self.adjective,
            "color": self.color,
            "home_centers": [provinces[p].code for p in self.home_centers],
            "home_center_names": [provinces[p].name for p in self.home_centers],
            "capital": provinces[self.capital].code,
            "units": [u.to_dict() for u in self.units],
        }


# ---------------------------------------------------------------------------
# Graph helpers
# ---------------------------------------------------------------------------


def _edge_cost(provinces: dict[int, Province], a: int, b: int) -> float:
    ka = provinces[a].kind
    kb = provinces[b].kind
    if ka == "land" and kb == "land":
        return 1.0
    if ka == "sea" and kb == "sea":
        return 1.8
    return 1.55


def _dijkstra(provinces: dict[int, Province], source: int) -> dict[int, float]:
    dist: dict[int, float] = {source: 0.0}
    pq: list[tuple[float, int]] = [(0.0, source)]
    while pq:
        d, u = heapq.heappop(pq)
        if d > dist.get(u, math.inf) + 1e-12:
            continue
        for v in provinces[u].neighbors:
            nd = d + _edge_cost(provinces, u, v)
            if nd < dist.get(v, math.inf) - 1e-12:
                dist[v] = nd
                heapq.heappush(pq, (nd, v))
    return dist


def _all_pairs(provinces: dict[int, Province]) -> dict[int, dict[int, float]]:
    return {p: _dijkstra(provinces, p) for p in provinces}


def _power_code(name: str, used: set[str]) -> str:
    letters = "".join(ch for ch in name.upper() if ch.isalpha())
    candidates = []
    if len(letters) >= 3:
        candidates += [letters[:3], letters[:2] + letters[-1], letters[0] + letters[-2:]]
    for c in candidates:
        if c not in used:
            used.add(c)
            return c
    base = (letters + "XXX")[:3]
    i = 0
    while True:
        cand = base[0] + base[1] + chr(ord("A") + (i % 26))
        if cand not in used:
            used.add(cand)
            return cand
        i += 1


# ---------------------------------------------------------------------------
# Main assignment
# ---------------------------------------------------------------------------


def assign_names(
    provinces: dict[int, Province],
    cfg: MapConfig,
    seed: int,
) -> NameGenerator:
    """Name every land province, sea zone, and power; assign 3-letter codes."""
    gen = NameGenerator(seed, "names")
    land = [provinces[i] for i in sorted(provinces) if provinces[i].kind == "land"]
    sea = [provinces[i] for i in sorted(provinces) if provinces[i].kind == "sea"]

    for p in land:
        p.name = gen.land_name(p.dominant_biome, p.coastal)

    mean_sea_area = sum(p.area for p in sea) / max(1, len(sea))
    for p in sea:
        adjacent = [provinces[n].name for n in sorted(p.land_neighbors) if provinces[n].name]
        p.name = gen.sea_name(adjacent, p.area / max(1.0, mean_sea_area))

    codes = gen.assign_codes([provinces[i].name for i in sorted(provinces)])
    for p in provinces.values():
        p.code = codes[p.name]
    return gen


def assign_powers(
    provinces: dict[int, Province],
    cfg: MapConfig,
    seed: int,
    name_gen: NameGenerator,
) -> list[Power]:
    """Choose capitals, home centres, neutral centres, units, and names."""
    rng = rng_for(seed, "politics")
    land_ids = sorted(i for i, p in provinces.items() if p.kind == "land")
    n_powers = cfg.num_powers
    if n_powers > len(land_ids):
        raise ValueError("num_powers exceeds the number of land provinces")
    home_counts = list(cfg.resolved_home_scs())
    n_home = sum(home_counts)
    if n_home + cfg.neutral_scs > len(land_ids):
        raise ValueError("Too many supply centres for the number of land provinces")

    all_dist = _all_pairs(provinces)
    cx0, cy0 = cfg.width / 2.0, cfg.height / 2.0
    max_r = 0.5 * math.hypot(cfg.width, cfg.height)

    def periphery(pid: int) -> float:
        p = provinces[pid]
        r = math.hypot(p.centroid[0] - cx0, p.centroid[1] - cy0) / max_r
        return min(1.0, r)

    def angle(pid: int) -> float:
        p = provinces[pid]
        return math.atan2(p.centroid[1] - cy0, p.centroid[0] - cx0)

    areas = {p: provinces[p].area for p in land_ids}
    median_area = sorted(areas.values())[len(areas) // 2]

    def size_bonus(pid: int) -> float:
        return min(1.5, areas[pid] / max(1.0, median_area))

    # ------------------------------------------------------------------
    # Capitals: multi-start farthest-point sampling on the province graph
    # ------------------------------------------------------------------
    trials = 140
    best_score = -1e18
    best_caps: list[int] = []
    for _ in range(trials):
        # Weighted random start, favouring larger, more peripheral provinces.
        start_weights = [areas[p] * (0.45 + periphery(p)) for p in land_ids]
        start = rng.choices(land_ids, weights=start_weights, k=1)[0]
        caps = [start]
        while len(caps) < n_powers:
            best_p, best_val = None, -1e18
            for p in land_ids:
                if p in caps:
                    continue
                dmin = min(all_dist[p].get(c, 0.0) for c in caps)
                val = (
                    dmin
                    + 0.55 * periphery(p)
                    + 0.30 * (1.0 if provinces[p].coastal else 0.0)
                    + 0.35 * min(1.2, size_bonus(p))
                    + rng.random() * 0.04
                )
                if val > best_val:
                    best_val, best_p = val, p
            if best_p is None:
                break
            caps.append(best_p)
        if len(caps) < n_powers:
            continue
        min_pair = min(
            all_dist[a].get(b, 0.0) for i, a in enumerate(caps) for b in caps[i + 1 :]
        )
        mean_periph = sum(periphery(p) for p in caps) / n_powers
        coastal_share = sum(1 for p in caps if provinces[p].coastal) / n_powers
        set_score = min_pair + 0.55 * mean_periph + 0.45 * coastal_share
        if set_score > best_score:
            best_score, best_caps = set_score, caps

    if len(best_caps) < n_powers:
        raise RuntimeError("Could not choose enough capitals")

    # Order the capitals clockwise around the map, starting at the top.
    def clockwise_key(pid: int):
        a = angle(pid)
        # angle -pi/2 is north; rotate so north is first.
        return (a + math.pi / 2) % math.tau

    capitals = sorted(best_caps, key=clockwise_key)

    # Match the largest home-centre quotas to the capitals with the most
    # surrounding land (so a four-centre power gets a substantial realm).
    local_area = {}
    for c in capitals:
        local_area[c] = sum(
            areas[p] for p in land_ids if all_dist[c].get(p, 99.0) <= 3.6
        )
    quotas = sorted(home_counts, reverse=True)
    capital_by_room = sorted(capitals, key=lambda c: local_area[c], reverse=True)
    quota_for = {c: quotas[i] if i < len(quotas) else 1 for i, c in enumerate(capital_by_room)}

    # ------------------------------------------------------------------
    # Great powers and home supply centres
    # ------------------------------------------------------------------
    power_names = [name_gen.power_name() for _ in range(n_powers)]
    used_power_codes: set[str] = set()
    powers: list[Power] = []
    # Process bigger realms first so they are not boxed in by small ones.
    order = sorted(capitals, key=lambda c: quota_for[c], reverse=True)
    reserved_capitals = set(capitals)
    assigned_home: set[int] = set()
    power_by_capital: dict[int, Power] = {}
    for idx, c in enumerate(order):
        name = power_names[idx]
        power = Power(
            id=_power_code(name, used_power_codes),
            name=name,
            adjective=name_gen.adjective(name),
            color=POWER_COLORS[idx % len(POWER_COLORS)],
            capital=c,
        )
        quota = max(1, quota_for[c])
        candidates = sorted(
            (p for p in land_ids if p not in assigned_home and p not in reserved_capitals),
            key=lambda p: (all_dist[c].get(p, 99.0), -areas[p]),
        )
        chosen = [c]
        for p in candidates:
            if len(chosen) >= quota:
                break
            chosen.append(p)
        if len(chosen) < quota:
            raise RuntimeError("Not enough land provinces for home supply centres")
        assigned_home.update(chosen)
        power.home_centers = chosen
        provinces[c].capital = True
        power_by_capital[c] = power
        powers.append(power)

    # Restore clockwise order for colours/roster.
    powers = [power_by_capital[c] for c in capitals]
    for i, power in enumerate(powers):
        power.color = POWER_COLORS[i % len(POWER_COLORS)]

    home_all: set[int] = set()
    for power in powers:
        for p in power.home_centers:
            home_all.add(p)
            provinces[p].sc = "home"
            provinces[p].power = power.id
        provinces[power.capital].capital = True

    # ------------------------------------------------------------------
    # Neutral supply centres
    # ------------------------------------------------------------------
    remaining = [p for p in land_ids if p not in home_all]
    d_home = {
        p: min(all_dist[p].get(h, 99.0) for h in home_all) for p in remaining
    }
    d_near = dict(d_home)
    neutrals: list[int] = []
    for _ in range(cfg.neutral_scs):
        pool = [p for p in remaining if p not in neutrals]
        if not pool:
            break
        weights = []
        for p in pool:
            size = (areas[p] / max(1.0, median_area)) ** 0.5
            weights.append(max(0.05, d_near[p]) ** 2 * size)
        pick = rng.choices(pool, weights=weights, k=1)[0]
        neutrals.append(pick)
        for p in pool:
            d_near[p] = min(d_near[p], all_dist[pick].get(p, 99.0))
    for p in neutrals:
        provinces[p].sc = "neutral"

    # ------------------------------------------------------------------
    # Starting units: one per home centre; convert the most maritime home
    # centres into fleets.  Most coastal powers begin with one fleet; the
    # largest realm and the single most maritime three-centre realm get two.
    # ------------------------------------------------------------------
    fleet_counts: dict[str, int] = {}
    for power in powers:
        homes = power.home_centers
        coastal_homes = [p for p in homes if provinces[p].coastal]
        count = 1 if coastal_homes else 0
        if len(homes) >= 4 and len(coastal_homes) >= 2:
            count = 2
        fleet_counts[power.id] = min(count, len(coastal_homes))
    maritime_candidates = [
        p
        for p in powers
        if len(p.home_centers) == 3
        and all(provinces[h].coastal for h in p.home_centers)
        and fleet_counts[p.id] == 1
    ]
    if maritime_candidates:
        best = max(
            maritime_candidates,
            key=lambda p: sum(len(provinces[h].sea_neighbors) for h in p.home_centers),
        )
        fleet_counts[best.id] = 2

    for power in powers:
        homes = power.home_centers
        coastal_homes = [p for p in homes if provinces[p].coastal]
        fleet_count = fleet_counts[power.id]
        fleet_priority = sorted(
            coastal_homes,
            key=lambda p: (-len(provinces[p].sea_neighbors), provinces[p].code),
        )
        fleet_set = set(fleet_priority[:fleet_count])
        units: list[Unit] = []
        for p in homes:
            prov = provinces[p]
            if p in fleet_set:
                coast = prov.coasts[0].code if prov.coasts else None
                units.append(Unit(kind="F", province=prov.code, coast=coast))
            else:
                units.append(Unit(kind="A", province=prov.code))
        # Present units in a stable order: fleets first, then alphabetical code.
        units.sort(key=lambda u: (0 if u.kind == "F" else 1, u.province))
        power.units = units

    return powers
