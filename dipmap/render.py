"""Old-parchment SVG renderer for a generated Diplomacy variant.

The renderer draws a single self-contained SVG:

* aged parchment page with SVG-filter grain, fibres, foxing and vignette
* engraved sea lines, depth washes, sea-zone borders, land biome washes
* rivers, mountain/hill/forest/marsh glyphs
* hand-smoothed coastlines and dashed province borders
* province labels with halos, supply-centre stars, capitals and coast codes
* title cartouche, compass rose, scale bar, power roster and legend

Everything is vector geometry; the paper grain uses native SVG filters, so
the output needs no external images or fonts.
"""

from __future__ import annotations

import html
import math
from typing import Iterable

from shapely.geometry import Point as SPoint, box
from shapely.ops import unary_union

from .pipeline import Variant
from .provinces import Province
from .rng import rng_for
from .svgutil import esc, fmt, geom_to_path, iter_polygons, polyline_to_path

# Page and map geometry (page coordinates).
PAGE_W = 1800
PAGE_H = 1360
MAP_X = 100
MAP_Y = 130
MAP_W = 1600
MAP_H = 1000
FRAME_X = 78
FRAME_Y = 106
FRAME_W = 1644
FRAME_H = 1048

BIOME_FILL = {
    "grassland": ("#dccb96", 0.52),
    "forest": ("#a9b184", 0.58),
    "hills": ("#cdb27c", 0.52),
    "mountains": ("#b59a78", 0.58),
    "desert": ("#e8cf99", 0.55),
    "marsh": ("#9fb3a2", 0.48),
    "tundra": ("#ded8c2", 0.48),
}

SEA_ZONE_TINTS = ("#a7beb7", "#9eb6b0", "#a2bab3")
SEA_HALO = "#a4bcb5"
INK = "#3a2919"
INK_SOFT = "#5a432c"
BORDER = "#3d2a18"
SEA_BORDER = "#2f5a5e"


def _roman(num: int) -> str:
    vals = [
        (1000, "M"), (900, "CM"), (500, "D"), (400, "CD"), (100, "C"),
        (90, "XC"), (50, "L"), (40, "XL"), (10, "X"), (9, "IX"),
        (5, "V"), (4, "IV"), (1, "I"),
    ]
    out = []
    for v, sym in vals:
        while num >= v:
            out.append(sym)
            num -= v
    return "".join(out)


class SvgRenderer:
    def __init__(self, variant: Variant, style: str = "physical") -> None:
        if style not in ("physical", "political"):
            raise ValueError(f"unknown style {style!r}")
        self.style = style
        self.political = style == "political"
        self.v = variant
        self.cfg = variant.config
        self.W = float(self.cfg.width)
        self.H = float(self.cfg.height)
        self.rng = rng_for(self.cfg.seed, "render")
        self.scale = min(MAP_W / self.W, MAP_H / self.H)
        self.ox = MAP_X + (MAP_W - self.W * self.scale) * 0.5
        self.oy = MAP_Y + (MAP_H - self.H * self.scale) * 0.5
        self.out: list[str] = []
        self.lands = [p for p in self.v.provinces.values() if p.kind == "land"]
        self.seas = [p for p in self.v.provinces.values() if p.kind == "sea"]
        # Cached geometry paths.
        self.land_union = unary_union([p.poly for p in self.lands]) if self.lands else None
        self.sphere = self._compute_spheres() if self.political else {}

    def _compute_spheres(self) -> dict[int, str]:
        """Assign every land province to the power whose home centre is nearest
        over land (multi-source BFS; ties go to the lower province id).
        Provinces cut off from every home centre stay unassigned."""
        owner: dict[int, str] = {}
        frontier: list[int] = []
        for power in self.v.powers:
            for pid in sorted(power.home_centers):
                owner[pid] = power.id
                frontier.append(pid)
        while frontier:
            nxt: list[int] = []
            for pid in frontier:
                for n in sorted(self.v.provinces[pid].land_neighbors):
                    if n not in owner:
                        owner[n] = owner[pid]
                        nxt.append(n)
            frontier = nxt
        return owner

    # ------------------------------------------------------------------
    # Basic SVG helpers
    # ------------------------------------------------------------------
    def add(self, s: str) -> None:
        self.out.append(s)

    @staticmethod
    def _attrs(**attrs) -> str:
        out = []
        for k, val in attrs.items():
            if val is None:
                continue
            k = k.rstrip("_").replace("_", "-")
            out.append(f'{k}="{html.escape(str(val), quote=True)}"')
        return (" " + " ".join(out)) if out else ""

    def path(self, d: str, **attrs) -> str:
        if not d:
            return ""
        return f'<path d="{d}"{self._attrs(**attrs)}/>'

    def use(self, href: str, x: float, y: float, scale: float = 1.0, rotate: float = 0.0, **attrs) -> str:
        t = f"translate({fmt(x, 2)},{fmt(y, 2)})"
        if abs(rotate) > 1e-6:
            t += f" rotate({fmt(rotate, 1)})"
        if abs(scale - 1.0) > 1e-6:
            t += f" scale({fmt(scale, 3)})"
        extra = self._attrs(**attrs)
        return f'<use href="#{href}" transform="{t}"{extra}/>'

    def text_pair(
        self,
        x: float,
        y: float,
        lines: list[str],
        fs: float,
        fill_cls: str,
        halo_cls: str,
        line_height: float = 1.05,
        extra: str = "",
    ) -> list[str]:
        """Emit a halo copy and a fill copy for each line of text."""
        out: list[str] = []
        n = len(lines)
        block_h = n * fs * line_height
        first_baseline = y - block_h * 0.5 + fs * 0.82
        for i, line in enumerate(lines):
            by = first_baseline + i * fs * line_height
            common = f'x="{fmt(x, 2)}" y="{fmt(by, 2)}" font-size="{fmt(fs, 2)}" text-anchor="middle"{extra}'
            out.append(f'<text class="{halo_cls}" {common}>{esc(line)}</text>')
            out.append(f'<text class="{fill_cls}" {common}>{esc(line)}</text>')
        return out

    # ------------------------------------------------------------------
    # Document header / defs
    # ------------------------------------------------------------------
    def render(self) -> str:
        self.add(
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {PAGE_W} {PAGE_H}" '
            f'width="{PAGE_W}" height="{PAGE_H}" role="img" '
            f'aria-labelledby="mapTitle mapDesc">'
        )
        self.add(f'<title id="mapTitle">{esc(self.cfg.title)} — {esc(self.cfg.subtitle)}</title>')
        self.add(
            f'<desc id="mapDesc">A procedurally generated parchment-style Diplomacy variant map. '
            f'Seed {self.cfg.seed}. {len(self.lands)} land provinces, {len(self.seas)} sea zones, '
            f'{len(self.v.powers)} powers.</desc>'
        )
        self.emit_defs()
        self.emit_page_background()
        self.emit_frame()
        self.emit_map()
        self.emit_title_cartouche()
        self.emit_footer_band()
        self.emit_aging()
        self.add("</svg>")
        return "\n".join(self.out)

    def emit_defs(self) -> None:
        seed = int(self.cfg.seed) % 9973
        self.add("<defs>")
        # Gradients
        self.add(
            '<radialGradient id="parchmentGrad" cx="50%" cy="44%" r="78%">'
            '<stop offset="0%" stop-color="#f4e8cb"/>'
            '<stop offset="52%" stop-color="#ebd9b4"/>'
            '<stop offset="100%" stop-color="#d9bf8d"/>'
            "</radialGradient>"
        )
        self.add(
            '<radialGradient id="vignetteGrad" cx="50%" cy="50%" r="72%">'
            '<stop offset="55%" stop-color="#6b4a2a" stop-opacity="0"/>'
            '<stop offset="88%" stop-color="#6b4a2a" stop-opacity="0.12"/>'
            '<stop offset="100%" stop-color="#51351c" stop-opacity="0.34"/>'
            "</radialGradient>"
        )
        self.add(
            '<linearGradient id="seaGrad" x1="0" y1="0" x2="0.25" y2="1">'
            '<stop offset="0%" stop-color="#a8c0b8"/>'
            '<stop offset="55%" stop-color="#98b2ab"/>'
            '<stop offset="100%" stop-color="#8ba6a0"/>'
            "</linearGradient>"
        )
        self.add(
            '<linearGradient id="landGrad" x1="0" y1="0" x2="0.4" y2="1">'
            '<stop offset="0%" stop-color="#eddbb6"/>'
            '<stop offset="100%" stop-color="#e2cca1"/>'
            "</linearGradient>"
        )
        self.add(
            '<radialGradient id="cartoucheGrad" cx="50%" cy="40%" r="80%">'
            '<stop offset="0%" stop-color="#f5eacc"/>'
            '<stop offset="100%" stop-color="#e3cfa5"/>'
            "</radialGradient>"
        )
        # Grain filter: brown fractal noise with alpha derived from the red channel.
        self.add(
            f'<filter id="grain" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">'
            f'<feTurbulence type="fractalNoise" baseFrequency="0.72" numOctaves="4" seed="{seed % 251}" stitchTiles="stitch" result="noise"/>'
            '<feColorMatrix in="noise" type="matrix" '
            'values="0 0 0 0 0.30  0 0 0 0 0.21  0 0 0 0 0.11  0.82 0 0 0 0"/>'
            "</filter>"
        )
        # Coarse paper-fibre filter.
        self.add(
            f'<filter id="fibres" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">'
            f'<feTurbulence type="fractalNoise" baseFrequency="0.012 0.42" numOctaves="2" seed="{(seed // 7) % 211}" stitchTiles="stitch" result="noise"/>'
            '<feColorMatrix in="noise" type="matrix" '
            'values="0 0 0 0 0.36  0 0 0 0 0.27  0 0 0 0 0.16  0.55 0 0 0 0"/>'
            "</filter>"
        )
        # Subtle hand-drawn wobble for coastlines and borders.
        self.add(
            f'<filter id="rough" x="-2%" y="-2%" width="104%" height="104%">'
            f'<feTurbulence type="fractalNoise" baseFrequency="0.022" numOctaves="2" seed="{seed % 193}" result="t"/>'
            '<feDisplacementMap in="SourceGraphic" in2="t" scale="1.6" xChannelSelector="R" yChannelSelector="G"/>'
            "</filter>"
        )
        self.add(
            '<filter id="softBlur" x="-20%" y="-20%" width="140%" height="140%">'
            '<feGaussianBlur stdDeviation="2.2"/>'
            "</filter>"
        )
        # Engraved sea lines.
        self.add(
            '<pattern id="seaLines" width="96" height="28" patternUnits="userSpaceOnUse">'
            '<path d="M0 14 Q24 8 48 14 T96 14" fill="none" stroke="#4b6b68" stroke-width="0.65" opacity="0.55"/>'
            "</pattern>"
        )
        # Clip rectangle in map coordinates.
        self.add(
            f'<clipPath id="mapClip"><rect x="0" y="0" width="{fmt(self.W, 1)}" height="{fmt(self.H, 1)}"/></clipPath>'
        )
        # Symbols
        self.add(
            '<path id="starShape" d="M0,-5.8 L1.75,-1.8 L5.7,-1.7 L2.65,0.95 L3.55,4.9 L0,2.65 L-3.55,4.9 L-2.65,0.95 L-5.7,-1.7 L-1.75,-1.8 Z"/>'
        )
        self.add(
            '<path id="crownShape" d="M-5.2,2.8 L-5.2,-2.8 L-2.5,0 L0,-3.8 L2.5,0 L5.2,-2.8 L5.2,2.8 Z" '
            'fill="#b58734" stroke="#3a2919" stroke-width="0.6" stroke-linejoin="round"/>'
        )
        self.add(
            '<g id="mtn">'
            '<path d="M-9,4 L-3.5,-5 L-0.5,-1.5 L3.5,-7.5 L9.5,4 Z" fill="#ccb690" stroke="#5b4530" stroke-width="0.85" stroke-linejoin="round"/>'
            '<path d="M-3.5,-5 L-1.6,4 M3.5,-7.5 L4.8,4" fill="none" stroke="#5b4530" stroke-width="0.55" opacity="0.6"/>'
            "</g>"
        )
        self.add(
            '<g id="hill">'
            '<path d="M-8,2.5 Q-4,-4.5 0,2.5 M0.5,2.5 Q5,-3.8 9.5,2.5" fill="none" stroke="#6a5238" stroke-width="0.9" stroke-linecap="round"/>'
            "</g>"
        )
        self.add(
            '<g id="tree">'
            '<path d="M0,3.2 L0,-1" stroke="#5a4530" stroke-width="0.7"/>'
            '<path d="M0,-7.5 L-3.2,-1.8 L3.2,-1.8 Z M0,-4.8 L-3.9,1.9 L3.9,1.9 Z" fill="#7d8a5e" stroke="#4e5b39" stroke-width="0.5" stroke-linejoin="round"/>'
            "</g>"
        )
        self.add(
            '<g id="tree2">'
            '<path d="M0,3.2 L0,0" stroke="#5a4530" stroke-width="0.7"/>'
            '<path d="M0,-6 C3,-6 4.5,-3.5 3.5,-1.5 C5,0 3.5,2.5 1,2.2 C-0.5,3 -2.5,2 -3,0.8 C-5,-0.5 -4.5,-3.5 -2.8,-4 C-2.8,-5.5 -1,-6 0,-6 Z" '
            'fill="#8b976b" stroke="#4e5b39" stroke-width="0.5"/>'
            "</g>"
        )
        self.add(
            '<g id="marsh">'
            '<path d="M-6,2 L-2,2 M0,2 L4,2 M5,-1.5 L8,-1.5 M-5.5,-2.2 L-2.5,-2.2" stroke="#56706a" stroke-width="0.8" stroke-linecap="round"/>'
            '<path d="M-3,2 L-3,-2 M2,2 L2,-1" stroke="#56706a" stroke-width="0.6"/>'
            "</g>"
        )
        self.add(
            '<g id="desert">'
            '<circle cx="-4" cy="1" r="0.9" fill="#9a7a4e"/><circle cx="0" cy="-1.2" r="0.8" fill="#9a7a4e"/><circle cx="4.2" cy="1.5" r="0.8" fill="#9a7a4e"/>'
            '<path d="M-6,3.2 L-2,3.2 M1,3.2 L5,3.2" stroke="#9a7a4e" stroke-width="0.6" stroke-linecap="round"/>'
            "</g>"
        )
        self.add(
            '<g id="ship">'
            '<path d="M-19,6 L19,6 L14,13 L-14,13 Z" fill="#b69a72" stroke="#4f3b26" stroke-width="1" stroke-linejoin="round"/>'
            '<path d="M0,6 L0,-18" stroke="#4f3b26" stroke-width="1.2"/>'
            '<path d="M1,-16 Q13,-8 2,1 Z" fill="#ead9b6" stroke="#4f3b26" stroke-width="0.8" stroke-linejoin="round"/>'
            '<path d="M-1,-12 Q-11,-5 -2,2 Z" fill="#ead9b6" stroke="#4f3b26" stroke-width="0.8" stroke-linejoin="round"/>'
            '<path d="M-19,3 Q0,7 19,3" fill="none" stroke="#4f3b26" stroke-width="1"/>'
            "</g>"
        )
        # CSS
        self.add(
            "<style>"
            ".serif{font-family:'Palatino Linotype','Book Antiqua',Palatino,Georgia,'Times New Roman',serif;}"
            ".land-halo{font-family:'Palatino Linotype','Book Antiqua',Palatino,Georgia,serif;font-weight:700;fill:none;stroke:#f4e7c9;stroke-width:3.6;stroke-linejoin:round;letter-spacing:0.9px;opacity:0.93;}"
            ".land-label{font-family:'Palatino Linotype','Book Antiqua',Palatino,Georgia,serif;font-weight:700;fill:#33231a;letter-spacing:0.9px;}"
            ".sea-halo{font-family:'Palatino Linotype','Book Antiqua',Palatino,Georgia,serif;font-style:italic;fill:none;stroke:#a9c3bc;stroke-width:3.4;stroke-linejoin:round;letter-spacing:1.1px;opacity:0.95;}"
            ".sea-label{font-family:'Palatino Linotype','Book Antiqua',Palatino,Georgia,serif;font-style:italic;fill:#31575a;letter-spacing:1.1px;}"
            ".coast-halo{font-family:'Palatino Linotype','Book Antiqua',Palatino,Georgia,serif;font-style:italic;fill:none;stroke:#f4e7c9;stroke-width:2.6;stroke-linejoin:round;letter-spacing:0.4px;opacity:0.9;}"
            ".coast-label{font-family:'Palatino Linotype','Book Antiqua',Palatino,Georgia,serif;font-style:italic;fill:#2f5a5c;letter-spacing:0.4px;font-weight:700;}"
            "text{user-select:none;}"
            "</style>"
        )
        self.add("</defs>")

    # ------------------------------------------------------------------
    # Page, frame, cartouche, band
    # ------------------------------------------------------------------
    def emit_page_background(self) -> None:
        self.add(f'<rect x="0" y="0" width="{PAGE_W}" height="{PAGE_H}" fill="url(#parchmentGrad)"/>')
        # Subtle large-scale stains.
        for i in range(8):
            cx = self.rng.uniform(0, PAGE_W)
            cy = self.rng.uniform(0, PAGE_H)
            r = self.rng.uniform(90, 260)
            self.add(
                f'<circle cx="{fmt(cx)}" cy="{fmt(cy)}" r="{fmt(r)}" fill="#b48b54" opacity="{fmt(self.rng.uniform(0.025, 0.055), 3)}"/>'
            )

    def emit_frame(self) -> None:
        # Outer double rule.
        self.add(f'<rect x="26" y="26" width="{PAGE_W-52}" height="{PAGE_H-52}" rx="10" fill="none" stroke="#4a3523" stroke-width="3"/>')
        self.add(f'<rect x="36" y="36" width="{PAGE_W-72}" height="{PAGE_H-72}" rx="6" fill="none" stroke="#4a3523" stroke-width="1.1"/>')
        # Map frame.
        self.add(f'<rect x="{FRAME_X}" y="{FRAME_Y}" width="{FRAME_W}" height="{FRAME_H}" fill="none" stroke="#4a3523" stroke-width="2.4"/>')
        self.add(f'<rect x="{FRAME_X+9}" y="{FRAME_Y+9}" width="{FRAME_W-18}" height="{FRAME_H-18}" fill="none" stroke="#4a3523" stroke-width="0.9"/>')
        # Corner diamonds on the map frame.
        for cx, cy in (
            (FRAME_X, FRAME_Y), (FRAME_X + FRAME_W, FRAME_Y),
            (FRAME_X, FRAME_Y + FRAME_H), (FRAME_X + FRAME_W, FRAME_Y + FRAME_H),
        ):
            self.add(
                f'<path d="M{cx},{cy-9} L{cx+9},{cy} L{cx},{cy+9} L{cx-9},{cy} Z" fill="#ead8b4" stroke="#4a3523" stroke-width="1.4"/>'
            )
        # Frame ticks every 100 map units.
        for i in range(1, int(self.W // 100)):
            x = self.ox + i * 100 * self.scale
            self.add(f'<line x1="{fmt(x)}" y1="{MAP_Y-9}" x2="{fmt(x)}" y2="{MAP_Y+9}" stroke="#4a3523" stroke-width="0.9"/>')
            self.add(f'<line x1="{fmt(x)}" y1="{MAP_Y+MAP_H-9}" x2="{fmt(x)}" y2="{MAP_Y+MAP_H+9}" stroke="#4a3523" stroke-width="0.9"/>')
        for i in range(1, int(self.H // 100)):
            y = self.oy + i * 100 * self.scale
            self.add(f'<line x1="{MAP_X-9}" y1="{fmt(y)}" x2="{MAP_X+9}" y2="{fmt(y)}" stroke="#4a3523" stroke-width="0.9"/>')
            self.add(f'<line x1="{MAP_X+MAP_W-9}" y1="{fmt(y)}" x2="{MAP_X+MAP_W+9}" y2="{fmt(y)}" stroke="#4a3523" stroke-width="0.9"/>')

    def emit_title_cartouche(self) -> None:
        cx = PAGE_W / 2
        w, h = 900, 78
        x, y = cx - w / 2, 42
        self.add(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="10" fill="url(#cartoucheGrad)" stroke="#4a3523" stroke-width="2.4"/>')
        self.add(f'<rect x="{x+7}" y="{y+7}" width="{w-14}" height="{h-14}" rx="6" fill="none" stroke="#4a3523" stroke-width="0.9"/>')
        # Side ornaments
        for sx in (x + 30, x + w - 30):
            self.add(f'<path d="M{sx},{y+h/2-9} L{sx+9},{y+h/2} L{sx},{y+h/2+9} L{sx-9},{y+h/2} Z" fill="#8c6a42" stroke="#4a3523" stroke-width="0.8"/>')
        title = self.cfg.title.upper()
        fs = 31 if len(title) <= 20 else 26
        self.add(
            f'<text class="serif" x="{cx}" y="{y+37}" text-anchor="middle" font-size="{fs}" font-weight="700" '
            f'letter-spacing="4" fill="#332314">{esc(title)}</text>'
        )
        self.add(
            f'<text class="serif" x="{cx}" y="{y+62}" text-anchor="middle" font-size="13.5" font-style="italic" '
            f'letter-spacing="1.6" fill="#5a432c">{esc(self._subtitle())}</text>'
        )

    def _subtitle(self) -> str:
        return f"{self.cfg.subtitle} \u2014 Political Map" if self.political else self.cfg.subtitle

    def emit_footer_band(self) -> None:
        x, y, w, h = 100, 1162, 1600, 148
        self.add(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="6" fill="#f1e4c6" fill-opacity="0.93" stroke="#4a3523" stroke-width="1.9"/>')
        self.add(f'<rect x="{x+8}" y="{y+8}" width="{w-16}" height="{h-16}" rx="3" fill="none" stroke="#4a3523" stroke-width="0.8"/>')

        # ---- Powers row ----
        self.add(
            f'<text class="serif" x="124" y="1188" font-size="11.5" font-weight="700" letter-spacing="2.6" fill="#6a4e33">THE GREAT POWERS</text>'
        )
        self.add(f'<line x1="124" y1="1195" x2="1676" y2="1195" stroke="#6a4e33" stroke-width="0.7" opacity="0.55"/>')
        col_w = (1676 - 124) / max(1, len(self.v.powers))
        for i, power in enumerate(self.v.powers):
            px = 124 + i * col_w
            cy = 1221
            # Shield
            sx = px + 14
            self.add(
                f'<path d="M{sx-11},{cy-16} L{sx+11},{cy-16} L{sx+11},{cy-1} Q{sx+11},{cy+9} {sx},{cy+14} Q{sx-11},{cy+9} {sx-11},{cy-1} Z" '
                f'fill="{power.color}" stroke="#2e2015" stroke-width="0.9"/>'
            )
            self.add(
                f'<path d="M{sx-7},{cy-12} L{sx+7},{cy-12} L{sx+7},{cy-2} Q{sx+7},{cy+5} {sx},{cy+8} Q{sx-7},{cy+5} {sx-7},{cy-2} Z" '
                f'fill="none" stroke="#f0e2c2" stroke-width="0.7" opacity="0.75"/>'
            )
            name_fs = 12.8 if len(power.name) <= 11 else 11.2
            self.add(
                f'<text class="serif" x="{fmt(px+33)}" y="{cy-4}" font-size="{fmt(name_fs,1)}" font-weight="700" '
                f'letter-spacing="0.5" fill="#322214">{esc(power.name.upper())}</text>'
            )
            self.add(
                f'<text class="serif" x="{fmt(px+33)}" y="{cy+9}" font-size="9" font-style="italic" fill="#6a4e33">{esc(power.adjective)}</text>'
            )
            unit_bits = [f"{u.kind} {u.province}" for u in power.units]
            unit_text = " · ".join(unit_bits)
            ufs = 8.8
            if len(unit_text) * ufs * 0.58 > col_w - 40:
                ufs = max(7.4, (col_w - 40) / max(1, len(unit_text) * 0.58))
            self.add(
                f'<text class="serif" x="{fmt(px+33)}" y="{cy+23}" font-size="{fmt(ufs,1)}" fill="#4a3523">{esc(unit_text)}</text>'
            )

        # ---- Legend row ----
        ly = 1276
        self.add(
            f'<text class="serif" x="124" y="{ly}" font-size="10.5" font-weight="700" letter-spacing="2.4" fill="#6a4e33">LEGEND</text>'
        )
        items = []
        # Home and neutral stars
        items.append(
            f'<use href="#starShape" transform="translate(212,{ly-4}) scale(0.95)" fill="#8c3a35" stroke="#2e2015" stroke-width="0.8"/>'
            f'<text class="serif" x="224" y="{ly}" font-size="9.5" fill="#4a3523">Home supply centre</text>'
        )
        items.append(
            f'<use href="#starShape" transform="translate(378,{ly-4}) scale(0.95)" fill="#f0e2bf" stroke="#3a2919" stroke-width="0.8"/>'
            f'<text class="serif" x="390" y="{ly}" font-size="9.5" fill="#4a3523">Neutral supply centre</text>'
        )
        items.append(
            f'<use href="#crownShape" transform="translate(562,{ly-6}) scale(1.0)"/>'
            f'<text class="serif" x="575" y="{ly}" font-size="9.5" fill="#4a3523">Capital</text>'
        )
        items.append(
            f'<line x1="640" y1="{ly-4}" x2="676" y2="{ly-4}" stroke="{BORDER}" stroke-width="2" stroke-dasharray="7 3.2"/>'
            f'<text class="serif" x="684" y="{ly}" font-size="9.5" fill="#4a3523">Province border</text>'
        )
        items.append(
            f'<line x1="800" y1="{ly-4}" x2="836" y2="{ly-4}" stroke="{SEA_BORDER}" stroke-width="1.9" stroke-dasharray="7 4.5"/>'
            f'<text class="serif" x="844" y="{ly}" font-size="9.5" fill="#4a3523">Sea zone border</text>'
        )
        if self.political:
            items.append(
                '<rect x="958" y="%d" width="14" height="9" fill="#6d3b52" opacity="0.8" stroke="#2e2015" stroke-width="0.6"/>'
                '<rect x="976" y="%d" width="14" height="9" fill="#6d3b52" opacity="0.34" stroke="#2e2015" stroke-width="0.6"/>'
                f'<text class="serif" x="996" y="{ly}" font-size="9.5" fill="#4a3523">Home / sphere</text>' % (ly - 9, ly - 9)
            )
        else:
            items.append(
                f'<path d="M958,{ly-4} Q970,{ly-9} 982,{ly-4} T1006,{ly-4}" fill="none" stroke="#5f8288" stroke-width="1.5" stroke-linecap="round"/>'
                f'<text class="serif" x="1014" y="{ly}" font-size="9.5" fill="#4a3523">River</text>'
            )
        self.add("".join(items))

        # ---- Proportions plaque ----
        px, py, pw, ph = 1088, 1251, 588, 49
        self.add(f'<rect x="{px}" y="{py}" width="{pw}" height="{ph}" rx="5" fill="#e9d8b5" fill-opacity="0.76" stroke="#6a4e33" stroke-width="0.9"/>')
        self.add(
            f'<text class="serif" x="{px+14}" y="{py+13}" font-size="8.8" font-weight="700" letter-spacing="2" fill="#6a4e33">BOARD PROPORTIONS</text>'
        )
        st = self.v.stats
        sp = st.get("spaces", {})
        fr = st.get("fractions", {})
        sc = st.get("supply_centers", {})
        line = (
            f"{sp.get('total', 0)} spaces · {sp.get('sea', 0)} seas ({fr.get('sea', 0)*100:.1f}%) · "
            f"{sp.get('coastal', 0)} coasts ({fr.get('coastal', 0)*100:.1f}%) · "
            f"{sp.get('inland', 0)} inland ({fr.get('inland', 0)*100:.1f}%) · {sc.get('total', 0)} supply centres"
        )
        self.add(f'<text class="serif" x="{px+14}" y="{py+27}" font-size="10" font-weight="700" fill="#3a2819">{esc(line)}</text>')
        self.add(
            f'<text class="serif" x="{px+14}" y="{py+40}" font-size="8.6" font-style="italic" fill="#6a4e33">'
            f'Standard board reference: 75 spaces = 19 seas (25.3%) · 42 coasts (56.0%) · 14 inland (18.7%) · 34 centres</text>'
        )

        # ---- Footer ----
        year = 1600 + (self.cfg.seed % 400)
        self.add(
            f'<text class="serif" x="104" y="1320" font-size="8.6" fill="#6a4e33">'
            f'Polygon generation after Red Blob Games (Amit Patel) · Fictional fan variant · Not affiliated with Hasbro / Avalon Hill</text>'
        )
        self.add(
            f'<text class="serif" x="1696" y="1320" text-anchor="end" font-size="9" fill="#4a3523">'
            f'Seed {self.cfg.seed} · Anno {_roman(year)}</text>'
        )

    # ------------------------------------------------------------------
    # Map layers
    # ------------------------------------------------------------------
    def emit_map(self) -> None:
        self.add(
            f'<g transform="translate({fmt(self.ox,2)},{fmt(self.oy,2)}) scale({fmt(self.scale,4)})" '
            f'clip-path="url(#mapClip)">'
        )
        # Sea base and engraved lines.
        self.add(f'<rect x="0" y="0" width="{fmt(self.W,1)}" height="{fmt(self.H,1)}" fill="url(#seaGrad)"/>')
        self.add(f'<rect x="0" y="0" width="{fmt(self.W,1)}" height="{fmt(self.H,1)}" fill="url(#seaLines)" opacity="0.42"/>')

        self.emit_sea_depth()
        self.emit_sea_zone_fills()
        if self.political:
            self.emit_political_land()
        else:
            self.emit_land_and_biomes()
            self.emit_power_washes()
            self.emit_rivers()
            self.emit_terrain_glyphs()
        self.emit_borders()
        if self.political:
            self.emit_power_outlines()
        self.emit_decorations()
        self.emit_labels()
        self.emit_map_cover()
        self.add("</g>")

    def emit_sea_depth(self) -> None:
        """Three subtle depth bands from Red Blob's distance-from-land field."""
        mesh = self.v.mesh
        max_d = max(1, self.v.terrain.max_water_dist)
        bins: dict[int, list] = {0: [], 1: [], 2: []}
        for cell in mesh.cells:
            if not cell.is_water:
                continue
            frac = cell.dist_land / max_d
            b = 2 if frac > 0.66 else (1 if frac > 0.33 else 0)
            bins[b].append(cell.poly)
        colors = {0: "#a2bab3", 1: "#8da8a1", 2: "#7c9893"}
        for b in (2, 1, 0):
            if not bins[b]:
                continue
            geom = unary_union(bins[b])
            d = geom_to_path(geom, simplify=1.4, smooth=True)
            self.add(self.path(d, fill=colors[b], opacity=0.55 if b == 2 else 0.45, stroke="none"))

    def emit_sea_zone_fills(self) -> None:
        for p in sorted(self.seas, key=lambda q: q.id):
            d = geom_to_path(p.poly, simplify=1.1, smooth=True)
            tint = SEA_ZONE_TINTS[p.id % len(SEA_ZONE_TINTS)]
            self.add(self.path(d, fill=tint, opacity=0.13, stroke="none"))

    def emit_land_and_biomes(self) -> None:
        if self.land_union is None:
            return
        land_d = geom_to_path(self.land_union, simplify=1.25, smooth=True)
        # Soft shoreline: a wide translucent pale stroke under the land.
        self.add(self.path(land_d, fill="none", stroke="#ead9b5", stroke_width=7, opacity=0.28, stroke_linejoin="round"))
        self.add(self.path(land_d, fill="url(#landGrad)", stroke="none"))
        # Biome washes from unioned terrain cells.
        groups: dict[str, list] = {}
        for cell in self.v.mesh.cells:
            if cell.is_water:
                continue
            groups.setdefault(cell.biome, []).append(cell.poly)
        self.add("<g>")
        # Biome cells are land cells; the smoothing overshoot at the shore
        # is tiny and hidden under the coastline stroke.
        for biome in ("grassland", "tundra", "desert", "hills", "mountains", "forest", "marsh"):
            if biome not in groups:
                continue
            geom = unary_union(groups[biome])
            d = geom_to_path(geom, simplify=1.35, smooth=True)
            fill, op = BIOME_FILL.get(biome, ("#dccb96", 0.4))
            self.add(self.path(d, fill=fill, opacity=op, stroke="none"))
        self.add("</g>")

    def emit_political_land(self) -> None:
        """Flat land fill: strong colour on home provinces, light tint on the
        rest of each power's sphere, plain parchment for unclaimed land."""
        if self.land_union is None:
            return
        land_d = geom_to_path(self.land_union, simplify=1.25, smooth=True)
        self.add(self.path(land_d, fill="none", stroke="#ead9b5", stroke_width=7, opacity=0.28, stroke_linejoin="round"))
        self.add(self.path(land_d, fill="#e6d7b0", stroke="none"))
        colors = {pw.id: pw.color for pw in self.v.powers}
        homes = {pid for pw in self.v.powers for pid in pw.home_centers}
        for p in sorted(self.lands, key=lambda q: q.id):
            owner = self.sphere.get(p.id)
            if owner is None:
                continue
            d = geom_to_path(p.poly, simplify=1.0, smooth=True)
            op = 0.80 if p.id in homes else 0.34
            self.add(self.path(d, fill=colors[owner], opacity=op, stroke="none"))

    def emit_power_outlines(self) -> None:
        """Heavy outline around each power's whole sphere, drawn in its colour."""
        for power in self.v.powers:
            polys = [p.poly for p in self.lands if self.sphere.get(p.id) == power.id]
            if not polys:
                continue
            d = geom_to_path(unary_union(polys), simplify=1.0, smooth=True)
            self.add(self.path(d, fill="none", stroke="#2a1d12", stroke_width=5.2, opacity=0.55, stroke_linejoin="round"))
            self.add(self.path(d, fill="none", stroke=power.color, stroke_width=3.0, stroke_linejoin="round"))

    def emit_power_washes(self) -> None:
        for power in self.v.powers:
            for pid in power.home_centers:
                p = self.v.provinces[pid]
                d = geom_to_path(p.poly, simplify=1.0, smooth=True)
                op = 0.17 if pid == power.capital else 0.11
                self.add(self.path(d, fill=power.color, opacity=op, stroke="none"))

    def emit_rivers(self) -> None:
        cfg = self.cfg
        if cfg.num_rivers <= 0:
            return
        mesh = self.v.mesh
        # Underlay to lift rivers off the terrain, then the blue line.
        self.add('<g fill="none" stroke-linecap="round">')
        for i, j, flow in self.v.terrain.river_edges:
            a = mesh.cells[i]
            b = mesh.cells[j]
            w = 0.65 + 0.42 * math.sqrt(max(1.0, flow))
            self.add(
                f'<line x1="{fmt(a.cx,1)}" y1="{fmt(a.cy,1)}" x2="{fmt(b.cx,1)}" y2="{fmt(b.cy,1)}" '
                f'stroke="#efe1bf" stroke-width="{fmt(w+1.8,2)}" opacity="0.32"/>'
            )
        for i, j, flow in self.v.terrain.river_edges:
            a = mesh.cells[i]
            b = mesh.cells[j]
            w = 0.65 + 0.42 * math.sqrt(max(1.0, flow))
            self.add(
                f'<line x1="{fmt(a.cx,1)}" y1="{fmt(a.cy,1)}" x2="{fmt(b.cx,1)}" y2="{fmt(b.cy,1)}" '
                f'stroke="#5f8288" stroke-width="{fmt(w,2)}" opacity="0.78"/>'
            )
        self.add("</g>")

    # ------------------------------------------------------------------
    # Terrain glyphs
    # ------------------------------------------------------------------
    def _place_glyphs(
        self,
        candidates: list[tuple[float, float, float]],
        min_dist: float,
        max_count: int,
        seed: str,
        avoid: list[tuple[float, float, float]] | None = None,
    ) -> list[tuple[float, float, float]]:
        """Greedy spacing placement.  Candidates are (x, y, score)."""
        rng = rng_for(self.cfg.seed, seed)
        placed: list[tuple[float, float, float]] = []
        occupied = list(avoid or [])
        for x, y, score in sorted(candidates, key=lambda t: t[2], reverse=True):
            if len(placed) >= max_count:
                break
            ok = True
            for ox, oy, r in occupied:
                if (x - ox) ** 2 + (y - oy) ** 2 < (min_dist + r) ** 2:
                    ok = False
                    break
            if ok:
                for px, py, _ in placed:
                    if (x - px) ** 2 + (y - py) ** 2 < min_dist * min_dist:
                        ok = False
                        break
            if ok:
                placed.append((x, y, score))
                occupied.append((x, y, 0.0))
        return placed

    def emit_terrain_glyphs(self) -> None:
        mesh = self.v.mesh
        rng = rng_for(self.cfg.seed, "glyph-jitter")
        land_cells = [c for c in mesh.cells if not c.is_water]
        # Keep glyphs away from province label points.
        avoid = [(p.label_point[0], p.label_point[1], 12.0) for p in self.lands]

        def cell_xy(c):
            return c.cx + rng.uniform(-3.0, 3.0), c.cy + rng.uniform(-3.0, 3.0)

        # Mountains
        cand = []
        for c in land_cells:
            if c.biome == "mountains" or c.elevation > 0.65:
                x, y = cell_xy(c)
                cand.append((x, y, c.elevation + 0.35 * c.relief))
        mountains = self._place_glyphs(cand, 17.0, 78, "glyph-mountains", avoid)
        self.add('<g id="mountains">')
        for x, y, score in mountains:
            s = 0.72 + 0.45 * max(0.0, score - 0.55)
            self.add(self.use("mtn", x, y, s, rng.uniform(-9, 9)))
        self.add("</g>")

        # Hills
        cand = []
        for c in land_cells:
            if c.biome == "hills" and c.elevation <= 0.85:
                x, y = cell_xy(c)
                cand.append((x, y, 0.55 + 0.25 * c.relief + 0.2 * c.elevation))
        hills = self._place_glyphs(cand, 18.0, 96, "glyph-hills", avoid)
        self.add('<g id="hills">')
        for x, y, score in hills:
            self.add(self.use("hill", x, y, 0.78 + 0.25 * rng.random(), rng.uniform(-6, 6)))
        self.add("</g>")

        # Forests (conifer / deciduous mixed)
        cand = []
        for c in land_cells:
            if c.biome == "forest":
                x, y = cell_xy(c)
                cand.append((x, y, c.moisture + 0.18 * c.relief + rng.random() * 0.12))
        forests = self._place_glyphs(cand, 13.5, 190, "glyph-forest", avoid)
        self.add('<g id="forests">')
        for i, (x, y, score) in enumerate(forests):
            sym = "tree" if (i % 3) else "tree2"
            self.add(self.use(sym, x, y, 0.72 + 0.28 * rng.random(), rng.uniform(-5, 5)))
        self.add("</g>")

        # Marsh tufts
        cand = []
        for c in land_cells:
            if c.biome == "marsh":
                x, y = cell_xy(c)
                cand.append((x, y, 0.6 + rng.random() * 0.3))
        marsh = self._place_glyphs(cand, 15.0, 46, "glyph-marsh", avoid)
        self.add('<g id="marshes">')
        for x, y, score in marsh:
            self.add(self.use("marsh", x, y, 0.8 + 0.2 * rng.random(), rng.uniform(-5, 5)))
        self.add("</g>")

        # Desert stipple
        cand = []
        for c in land_cells:
            if c.biome == "desert":
                x, y = cell_xy(c)
                cand.append((x, y, rng.random()))
        desert = self._place_glyphs(cand, 19.0, 54, "glyph-desert", avoid)
        self.add('<g id="deserts">')
        for x, y, score in desert:
            self.add(self.use("desert", x, y, 0.8 + 0.25 * rng.random(), rng.uniform(-10, 10)))
        self.add("</g>")

    # ------------------------------------------------------------------
    # Borders
    # ------------------------------------------------------------------
    def emit_borders(self) -> None:
        # Sea-zone dotted borders.
        self.add(f'<g fill="none" stroke="{SEA_BORDER}" stroke-width="1.9" stroke-dasharray="7 4.5" stroke-linecap="round" opacity="0.9">')
        for p in sorted(self.seas, key=lambda q: q.id):
            d = geom_to_path(p.poly, simplify=1.1, smooth=True)
            self.add(self.path(d, stroke=SEA_BORDER))
        self.add("</g>")

        # Land province dashed borders (with a gentle hand-drawn wobble).
        self.add(f'<g fill="none" stroke="{BORDER}" stroke-width="2.1" stroke-dasharray="7 3.2" stroke-linecap="round" opacity="0.95">')
        for p in sorted(self.lands, key=lambda q: q.id):
            d = geom_to_path(p.poly, simplify=0.95, smooth=True)
            self.add(self.path(d))
        self.add("</g>")

        # Coastline on top: pale inner shore line, then dark ink line.
        if self.land_union is not None:
            land_d = geom_to_path(self.land_union, simplify=1.25, smooth=True)
            self.add(self.path(land_d, fill="none", stroke="#f2e4c3", stroke_width=4.6, opacity=0.45, stroke_linejoin="round"))
            self.add(self.path(land_d, fill="none", stroke="#3c2c1d", stroke_width=2.15, stroke_linejoin="round"))

    # ------------------------------------------------------------------
    # Decorations: graticule, rhumb lines, compass, scale, ship
    # ------------------------------------------------------------------
    def _find_sea_point_near(self, x: float, y: float, margin: float = 70.0) -> tuple[float, float, float] | None:
        """Find a sea-zone label point close to a preferred corner."""
        best = None
        for p in self.seas:
            lx, ly = p.label_point
            d = math.hypot(lx - x, ly - y) + (0 if p.poly.contains(SPoint(x, y)) else 300)
            if best is None or d < best[2]:
                best = (lx, ly, d, p)
        if best is not None and best[2] < 600:
            # Prefer the exact corner if it is in water and sufficiently far from the label.
            p = best[3]
            if p.poly.contains(SPoint(x, y)) and math.hypot(best[0] - x, best[1] - y) > margin:
                return x, y, best[2]
            return best[0], best[1], best[2]
        return None

    def emit_decorations(self) -> None:
        W, H = self.W, self.H
        # Faint graticule.
        if self.cfg.show_graticule:
            self.add('<g stroke="#3f2d1e" stroke-width="0.6" opacity="0.07" fill="none">')
            for i in range(1, 8):
                x = W * i / 8
                self.add(f'<line x1="{fmt(x)}" y1="0" x2="{fmt(x)}" y2="{fmt(H)}"/>')
            for j in range(1, 5):
                y = H * j / 5
                self.add(f'<line x1="0" y1="{fmt(y)}" x2="{fmt(W)}" y2="{fmt(y)}"/>')
            self.add("</g>")

        # Compass rose and rhumb lines.
        compass = None
        candidates = [(W - 125, 135), (W - 125, H - 135), (135, 135), (135, H - 135)]
        if self.cfg.show_compass:
            for cx, cy in candidates:
                found = self._find_sea_point_near(cx, cy)
                if found is not None:
                    compass = (found[0], found[1])
                    break
        if compass is not None and self.cfg.show_rhumb_lines:
            cx, cy = compass
            self.add('<g stroke="#3f2d1e" stroke-width="0.55" opacity="0.10" fill="none">')
            for k in range(16):
                ang = k * math.tau / 16
                x2 = cx + math.cos(ang) * 2600
                y2 = cy + math.sin(ang) * 2600
                self.add(f'<line x1="{fmt(cx)}" y1="{fmt(cy)}" x2="{fmt(x2)}" y2="{fmt(y2)}"/>')
            self.add("</g>")
        if compass is not None:
            self._draw_compass(compass[0], compass[1], 52.0)

        if self.cfg.show_sea_monster:
            self._draw_ship()

        self._draw_scale_bar()

    def _draw_compass(self, cx: float, cy: float, r: float) -> None:
        self.add(f'<g transform="translate({fmt(cx)},{fmt(cy)})" opacity="0.78">')
        self.add(f'<circle r="{fmt(r*1.04)}" fill="#f0e2c2" fill-opacity="0.42" stroke="#4a3523" stroke-width="1.3"/>')
        self.add(f'<circle r="{fmt(r*0.86)}" fill="none" stroke="#4a3523" stroke-width="0.8"/>')
        self.add(f'<circle r="{fmt(r*0.58)}" fill="none" stroke="#4a3523" stroke-width="0.6" stroke-dasharray="2 3"/>')
        # Minor 8 points
        for k in range(8):
            ang = (k + 0.5) * math.tau / 8
            x = math.cos(ang) * r * 0.72
            y = math.sin(ang) * r * 0.72
            self.add(f'<line x1="0" y1="0" x2="{fmt(x)}" y2="{fmt(y)}" stroke="#4a3523" stroke-width="1.0"/>')
        # Principal 8 points as two-tone kites.
        for k in range(8):
            ang = k * math.tau / 8 - math.pi / 2
            length = r * (0.96 if k % 2 == 0 else 0.66)
            half_w = 8.5 if k % 2 == 0 else 6.5
            tip = (math.cos(ang) * length, math.sin(ang) * length)
            left = (math.cos(ang + math.pi / 2) * half_w, math.sin(ang + math.pi / 2) * half_w)
            right = (math.cos(ang - math.pi / 2) * half_w, math.sin(ang - math.pi / 2) * half_w)
            center = (math.cos(ang) * 10, math.sin(ang) * 10)
            self.add(
                f'<path d="M0,0 L{fmt(left[0])},{fmt(left[1])} L{fmt(tip[0])},{fmt(tip[1])} Z" fill="#4a3523" stroke="#3a2919" stroke-width="0.6"/>'
            )
            self.add(
                f'<path d="M0,0 L{fmt(right[0])},{fmt(right[1])} L{fmt(tip[0])},{fmt(tip[1])} Z" fill="#ead9b5" stroke="#3a2919" stroke-width="0.6"/>'
            )
        self.add('<circle r="5" fill="#d6b06a" stroke="#3a2919" stroke-width="0.9"/>')
        for label, dx, dy in (("N", 0, -r * 1.18), ("E", r * 1.18, 0), ("S", 0, r * 1.25), ("W", -r * 1.18, 0)):
            self.add(
                f'<text class="serif" x="{fmt(dx)}" y="{fmt(dy)}" text-anchor="middle" font-size="14" font-weight="700" fill="#3a2919">{label}</text>'
            )
        self.add("</g>")

    def _draw_ship(self) -> None:
        """Place a small decorative ship in the loneliest open-water cell."""
        mesh = self.v.mesh
        best = None
        for c in mesh.cells:
            if not c.is_water or c.dist_land < 2:
                continue
            # Stay away from the frame/compass area and from sea labels.
            if c.x < 200 or c.x > self.W - 220 or c.y < 200 or c.y > self.H - 170:
                continue
            d = c.dist_land + 0.25 * c.relief
            for p in self.seas:
                if math.hypot(c.cx - p.label_point[0], c.cy - p.label_point[1]) < 75:
                    d -= 3.0
            if best is None or d > best[0]:
                best = (d, c)
        if best is None:
            return
        c = best[1]
        self.add('<g opacity="0.38">')
        self.add(self.use("ship", c.cx, c.cy, 0.9, -8))
        self.add("</g>")

    def _draw_scale_bar(self) -> None:
        W, H = self.W, self.H
        x, y = 124.0, H - 58.0
        seg = 62.0
        n = 4
        self.add(f'<rect x="{fmt(x-16)}" y="{fmt(y-29)}" width="{fmt(seg*n+34)}" height="47" rx="4" fill="#f0e2c2" fill-opacity="0.74" stroke="#4a3523" stroke-width="0.8"/>')
        for i in range(n):
            fill = "#3a2919" if i % 2 == 0 else "#e9d7b2"
            self.add(f'<rect x="{fmt(x+i*seg)}" y="{fmt(y-12)}" width="{fmt(seg)}" height="6" fill="{fill}" stroke="#3a2919" stroke-width="0.8"/>')
        for i in range(n + 1):
            tx = x + i * seg
            self.add(f'<line x1="{fmt(tx)}" y1="{fmt(y-15)}" x2="{fmt(tx)}" y2="{fmt(y-3)}" stroke="#3a2919" stroke-width="0.9"/>')
        for i in range(0, n + 1, 2):
            tx = x + i * seg
            self.add(f'<text class="serif" x="{fmt(tx)}" y="{fmt(y+9)}" text-anchor="middle" font-size="8.5" fill="#3a2919">{i*60}</text>')
        self.add(f'<text class="serif" x="{fmt(x+seg*n/2)}" y="{fmt(y-18)}" text-anchor="middle" font-size="8.2" letter-spacing="1.4" fill="#4a3523">LEAGUES</text>')

    # ------------------------------------------------------------------
    # Labels
    # ------------------------------------------------------------------
    def _fit_label(self, name: str, area: float, min_fs: float, max_fs: float, factor: float) -> tuple[list[str], float]:
        radius = math.sqrt(max(area, 1.0) / math.pi)
        fs = min(max_fs, max(min_fs, factor * radius))
        words = name.split()
        lines = [name]
        # Wrap into two lines when the name is long or the province is small.
        if len(words) >= 2 and (len(name) > 13 or len(name) * fs * 0.60 > 1.72 * radius):
            # Split at the word boundary closest to the middle.
            best_split = None
            for i in range(1, len(words)):
                a = " ".join(words[:i])
                b = " ".join(words[i:])
                score = max(len(a), len(b))
                if best_split is None or score < best_split[0]:
                    best_split = (score, [a, b])
            if best_split is not None:
                lines = best_split[1]
        longest = max(len(l) for l in lines)
        while fs > min_fs and longest * fs * 0.60 > 1.78 * radius:
            fs -= 0.4
        return lines, max(min_fs, fs)

    def emit_labels(self) -> None:
        rng = rng_for(self.cfg.seed, "labels")

        # ---- Sea labels first (under land labels) ----
        for p in sorted(self.seas, key=lambda q: q.id):
            x, y = p.label_point
            lines, fs = self._fit_label(p.name, p.area, 9.4, 15.5, 0.128)
            self.add('<g class="sea">')
            for s in self.text_pair(x, y, lines, fs, "sea-label", "sea-halo", line_height=1.05):
                self.add(s)
            self.add("</g>")

        # ---- Land labels, stars, capitals, coast codes ----
        for p in sorted(self.lands, key=lambda q: q.id):
            x, y = p.label_point
            lines, fs = self._fit_label(p.name, p.area, 8.4, 15.2, 0.20)
            line_height = 1.05
            block_h = len(lines) * fs * line_height
            # Star sits above the text block.
            star_y = y - block_h * 0.5 - fs * 0.62 - (fs * 0.22 if p.sc else 0.0)
            if not p.sc:
                star_y = y
            self.add(f'<g class="land-label-group">')
            if p.sc:
                if p.power and not self.political:
                    color = self.v.power_by_id(p.power).color
                else:
                    color = "#f2e4c2"
                star_scale = min(1.05, max(0.72, fs / 12.0))
                self.add(
                    self.use(
                        "starShape",
                        x,
                        star_y,
                        star_scale,
                        fill=color,
                        stroke="#2e2015",
                        stroke_width=0.85,
                    )
                )
                if p.capital:
                    self.add(self.use("crownShape", x, star_y - 8.8 * star_scale, star_scale * 1.05))
            # Text block is centred slightly lower when a star is present.
            text_cy = y + (fs * 0.46 if p.sc else 0.0)
            for s in self.text_pair(x, text_cy, lines, fs, "land-label", "land-halo", line_height=line_height):
                self.add(s)
            # Split-coast captions.
            for coast in p.coasts:
                cx, cy = coast.label_point
                cfs = 7.0
                for s in self.text_pair(cx, cy, [coast.code], cfs, "coast-label", "coast-halo"):
                    self.add(s)
            self.add("</g>")

    # ------------------------------------------------------------------
    # Map cover (for edge fading) and final aging
    # ------------------------------------------------------------------
    def emit_map_cover(self) -> None:
        # A barely-visible inner edge line on the map area.
        self.add(f'<rect x="0" y="0" width="{fmt(self.W,1)}" height="{fmt(self.H,1)}" fill="none" stroke="#4a3523" stroke-width="1.2" opacity="0.55"/>')

    def emit_aging(self) -> None:
        # Foxing spots (deterministic).
        rng = rng_for(self.cfg.seed, "foxing")
        self.add('<g id="foxing" filter="url(#softBlur)">')
        for _ in range(26):
            # Bias spots toward the page margins.
            edge = rng.random() < 0.65
            if edge:
                side = rng.randrange(4)
                if side == 0:
                    x, y = rng.uniform(0, PAGE_W), rng.uniform(0, 90)
                elif side == 1:
                    x, y = rng.uniform(0, PAGE_W), rng.uniform(PAGE_H - 90, PAGE_H)
                elif side == 2:
                    x, y = rng.uniform(0, 90), rng.uniform(0, PAGE_H)
                else:
                    x, y = rng.uniform(PAGE_W - 90, PAGE_W), rng.uniform(0, PAGE_H)
            else:
                x, y = rng.uniform(0, PAGE_W), rng.uniform(0, PAGE_H)
            r = rng.uniform(2.0, 11.0)
            op = rng.uniform(0.05, 0.14)
            self.add(f'<ellipse cx="{fmt(x)}" cy="{fmt(y)}" rx="{fmt(r)}" ry="{fmt(r*rng.uniform(0.65,1.0))}" fill="#7a4f2a" opacity="{fmt(op,3)}"/>')
        self.add("</g>")
        # Grain overlays.
        if self.cfg.grain:
            self.add(f'<rect x="0" y="0" width="{PAGE_W}" height="{PAGE_H}" filter="url(#grain)" opacity="0.52" style="mix-blend-mode:multiply" pointer-events="none"/>')
            self.add(f'<rect x="0" y="0" width="{PAGE_W}" height="{PAGE_H}" filter="url(#fibres)" opacity="0.24" style="mix-blend-mode:multiply" pointer-events="none"/>')
        # Vignette and edge darkening.
        self.add(f'<rect x="0" y="0" width="{PAGE_W}" height="{PAGE_H}" fill="url(#vignetteGrad)" pointer-events="none"/>')
        self.add(f'<rect x="0" y="0" width="{PAGE_W}" height="{PAGE_H}" fill="none" stroke="#4a3523" stroke-width="2" opacity="0.35" pointer-events="none"/>')


def render_svg(variant: Variant, style: str = "physical") -> str:
    """Render the map. ``style`` is "physical" (biomes, rivers) or "political"
    (power territories, no biomes)."""
    return SvgRenderer(variant, style).render()
