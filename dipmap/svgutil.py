"""Small SVG geometry/path helpers."""

from __future__ import annotations

from typing import Iterable, Sequence
from xml.sax.saxutils import escape

from shapely.geometry import GeometryCollection, MultiPolygon, Polygon


def fmt(value: float, nd: int = 1) -> str:
    s = f"{value:.{nd}f}"
    if "." in s:
        s = s.rstrip("0").rstrip(".")
    return s if s not in ("-0", "") else "0"


def _mid(a, b):
    return ((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5)


def ring_to_path(coords: Sequence[tuple[float, float]], smooth: bool = True, nd: int = 1) -> str:
    """Closed ring to SVG path data, optionally with quadratic corner rounding."""
    pts = [(float(x), float(y)) for x, y in coords]
    if len(pts) > 1 and pts[0] == pts[-1]:
        pts = pts[:-1]
    # Drop consecutive duplicates.
    clean: list[tuple[float, float]] = []
    for p in pts:
        if not clean or (abs(p[0] - clean[-1][0]) > 1e-9 or abs(p[1] - clean[-1][1]) > 1e-9):
            clean.append(p)
    pts = clean
    if len(pts) < 3:
        if len(pts) == 2:
            return f"M{fmt(pts[0][0], nd)},{fmt(pts[0][1], nd)} L{fmt(pts[1][0], nd)},{fmt(pts[1][1], nd)}"
        return ""
    if not smooth:
        d = [f"M{fmt(pts[0][0], nd)},{fmt(pts[0][1], nd)}"]
        d += [f"L{fmt(x, nd)},{fmt(y, nd)}" for x, y in pts[1:]]
        d.append("Z")
        return " ".join(d)
    n = len(pts)
    start = _mid(pts[-1], pts[0])
    parts = [f"M{fmt(start[0], nd)},{fmt(start[1], nd)}"]
    for i in range(n):
        p = pts[i]
        q = _mid(p, pts[(i + 1) % n])
        parts.append(f"Q{fmt(p[0], nd)},{fmt(p[1], nd)} {fmt(q[0], nd)},{fmt(q[1], nd)}")
    parts.append("Z")
    return " ".join(parts)


def polyline_to_path(points: Sequence[tuple[float, float]], smooth: bool = True, nd: int = 1) -> str:
    pts = [(float(x), float(y)) for x, y in points]
    if len(pts) < 2:
        return ""
    if not smooth or len(pts) == 2:
        parts = [f"M{fmt(pts[0][0], nd)},{fmt(pts[0][1], nd)}"]
        parts += [f"L{fmt(x, nd)},{fmt(y, nd)}" for x, y in pts[1:]]
        return " ".join(parts)
    parts = [f"M{fmt(pts[0][0], nd)},{fmt(pts[0][1], nd)}"]
    for i in range(1, len(pts) - 1):
        p = pts[i]
        q = _mid(p, pts[i + 1])
        parts.append(f"Q{fmt(p[0], nd)},{fmt(p[1], nd)} {fmt(q[0], nd)},{fmt(q[1], nd)}")
    parts.append(f"L{fmt(pts[-1][0], nd)},{fmt(pts[-1][1], nd)}")
    return " ".join(parts)


def iter_polygons(geom) -> Iterable[Polygon]:
    if geom is None or geom.is_empty:
        return
    if isinstance(geom, Polygon):
        yield geom
    elif isinstance(geom, MultiPolygon):
        yield from geom.geoms
    elif isinstance(geom, GeometryCollection):
        for g in geom.geoms:
            yield from iter_polygons(g)


def geom_to_path(
    geom,
    simplify: float = 0.0,
    smooth: bool = True,
    nd: int = 1,
) -> str:
    """Convert a Polygon/MultiPolygon to a single SVG path (even-odd holes)."""
    if geom is None or geom.is_empty:
        return ""
    if simplify > 0:
        try:
            geom = geom.simplify(simplify, preserve_topology=True)
        except Exception:
            pass
    parts: list[str] = []
    for poly in iter_polygons(geom):
        if poly.is_empty or poly.area <= 1e-9:
            continue
        parts.append(ring_to_path(poly.exterior.coords, smooth=smooth, nd=nd))
        for interior in poly.interiors:
            parts.append(ring_to_path(interior.coords, smooth=smooth, nd=nd))
    return " ".join(p for p in parts if p)


def esc(text: str) -> str:
    return escape(text)
