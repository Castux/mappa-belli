"""Deterministic, geography-aware place and realm names.

The generator uses a small curated syllable/suffix vocabulary so names sound
like plausible old-world provinces instead of random letter strings.  Every
name and three-letter code is unique within a map.
"""

from __future__ import annotations

import re
import random

from .rng import rng_for


ROOTS = [
    "Ald", "Bran", "Cor", "Dun", "Eber", "Fen", "Gal", "Hal", "Ith", "Kar",
    "Lor", "Mar", "Nor", "Ost", "Pel", "Quen", "Rav", "Sel", "Tor", "Ul",
    "Val", "Wes", "Yar", "Zel", "Amber", "Beld", "Cald", "Dorn", "Elm",
    "Frost", "Glen", "Harrow", "Iron", "Jor", "Kest", "Lark", "Mist",
    "Nettle", "Orin", "Pine", "Quill", "Rook", "Stone", "Thorn", "Umber",
    "Wold", "Yew", "Ash", "Briar", "Cinder", "Dusk", "Ember", "Flint",
    "Gale", "Hazel", "Isen", "Juniper", "Kelp", "Linden", "Moss", "Nyx",
    "Oak", "Pyre", "Quartz", "Reed", "Sable", "Talon", "Ursa", "Viper",
    "Willow", "Yarrow", "Zephyr",
]

GENERIC_SUFFIXES = [
    "ia", "mark", "land", "burg", "ford", "vale", "reach", "stead", "holm",
    "wick", "shire", "gard", "esse", "ora", "ath", "mere", "crest",
    "fall", "moor", "gate", "wyn", "mar", "thas", "dorn", "reth", "lorn",
    "gast", "helm", "haven",
]

TERRAIN_SUFFIXES = {
    "coastal": ["port", "haven", "mouth", "strand", "ness", "holm", "wick", "cove", "bay"],
    "mountains": ["crag", "fell", "ridge", "peak", "tor", "crest", "spire"],
    "hills": ["down", "bank", "ridge", "crest", "tor"],
    "forest": ["wood", "holt", "shaw", "frith", "mere", "glen"],
    "marsh": ["moss", "fen", "mire", "wash"],
    "desert": ["sand", "dune", "waste", "reach"],
    "tundra": ["fell", "frost", "moor", "reach"],
    "grassland": ["field", "mead", "lea", "worth"],
}

LINK_SYLLABLES = ["a", "e", "i", "o"]

POWER_ROOTS = [
    "Val", "Kar", "Eber", "Sol", "Nor", "Aur", "Tess", "Mor", "Rav", "Hal",
    "Ith", "Oren", "Bren", "Cas", "Dun", "Fen", "Gal", "Lor", "Mar", "Pel",
    "Quen", "Sel", "Tor", "Ul", "Wes", "Yar", "Zel", "Amber", "Cald", "Dorn",
    "Elm", "Frost", "Glen", "Iron", "Jor", "Kest", "Lark", "Mist", "Orin",
    "Stone", "Thorn", "Umber", "Vale", "Wold",
]

POWER_SUFFIXES = [
    "ia", "mark", "land", "gard", "heim", "ora", "esse", "wyn", "ath", "mar",
    "doria", "vale", "reach", "holm", "ond", "ara", "avia", "esse",
]

SEA_PATTERNS_LARGE = [
    "Sea of {root}", "{root} Sea", "The {root} Deep", "{root} Ocean", "{root} Deep",
]
SEA_PATTERNS_SMALL = [
    "Gulf of {root}", "{root} Bay", "Strait of {root}", "{root} Sound", "{root} Reach",
    "Bay of {root}",
]
SEA_PATTERNS_MEDIUM = [
    "Sea of {root}", "{root} Sea", "{root} Reach", "{root} Bay", "Gulf of {root}",
    "Strait of {root}", "{root} Sound", "The {root} Deep",
]

SEA_WORDS = {
    "sea", "ocean", "gulf", "bay", "strait", "reach", "deep", "sound", "channel",
}


VOWELS = set("aeiou")


class NameGenerator:
    def __init__(self, seed: int, stream: str = "names") -> None:
        self.rng = rng_for(seed, stream)
        self.used: set[str] = set()
        self.used_codes: set[str] = set()
        self.power_roots: set[str] = set()
        self.used_sea_stems: set[str] = set()

    @staticmethod
    def _awkward_join(root: str, suffix: str) -> bool:
        """Reject hard-to-pronounce consonant pile-ups at the morpheme seam."""
        if not root or not suffix:
            return False
        r = root.lower()
        s = suffix.lower()
        # Treat y as a vowel for pronounceability.
        def cons(ch: str) -> bool:
            return ch.isalpha() and ch not in "aeiouy"

        if cons(r[-1]) and cons(s[0]):
            # Two consonants at the seam are fine (Branburg, Norhelm);
            # three in a row are not (Halarfrith, Mistethglen).
            if len(r) >= 2 and cons(r[-2]):
                return True
            if len(s) >= 2 and cons(s[1]):
                return True
        return False

    def _join(self, root: str, link: str, suffix: str) -> str | None:
        base = root + link
        if self._awkward_join(base, suffix):
            return None
        if link and root[-1].lower() in VOWELS and link[0] in VOWELS:
            return None
        if base and base[-1].lower() in VOWELS and suffix[0].lower() in VOWELS:
            # Vowel + vowel across the seam reads badly (Galeesse, Corovia
            # is fine if the root ends in a consonant, which is the common
            # case); skip this combination.
            return None
        if base and base[-1].lower() in "wy" and suffix[0].lower() in "oa":
            # Yarrow + ora, Willow + ath: a vowel suffix after a w/y glide
            # is a tongue-twister.
            return None
        return (base + suffix).capitalize()

    # ------------------------------------------------------------------
    # Land
    # ------------------------------------------------------------------
    def land_name(self, biome: str, coastal: bool) -> str:
        terrain_pool: list[str] = []
        if coastal and self.rng.random() < 0.55:
            terrain_pool = TERRAIN_SUFFIXES["coastal"]
        if biome in TERRAIN_SUFFIXES and self.rng.random() < 0.42:
            terrain_pool = TERRAIN_SUFFIXES[biome]
        for _ in range(400):
            root = self.rng.choice(ROOTS)
            if terrain_pool and self.rng.random() < 0.62:
                suffix = self.rng.choice(terrain_pool)
            else:
                suffix = self.rng.choice(GENERIC_SUFFIXES)
            name = self._join(root, "", suffix)
            if name is None:
                continue
            if 4 <= len(name) <= 11 and self._claim(name):
                return name
        # Extremely unlikely fallback.
        for i in range(1000):
            name = f"{self.rng.choice(ROOTS)}{self.rng.choice(GENERIC_SUFFIXES)}{i}"
            if self._claim(name):
                return name
        raise RuntimeError("Could not generate a unique land name")

    # ------------------------------------------------------------------
    # Sea
    # ------------------------------------------------------------------
    @staticmethod
    def _stem(name: str) -> str:
        low = name.lower()
        for suffix in sorted(
            [s.lower() for pool in TERRAIN_SUFFIXES.values() for s in pool]
            + [s.lower() for s in GENERIC_SUFFIXES],
            key=len,
            reverse=True,
        ):
            if low.endswith(suffix) and len(name) - len(suffix) >= 3:
                return name[: -len(suffix)]
        # No clean short stem: let the caller pick a different land name.
        return ""

    @staticmethod
    def _tidy_sea_root(root: str) -> str:
        root = root.strip()
        low = root.lower()
        # Drop a trailing -e after a w/y glide ("Yewe" -> "Yew",
        # "Willowe" -> "Willow") but keep it after consonants ("Stone",
        # "Sable", "Nettle" all read better unchanged before Sea/Bay/Deep).
        if len(root) > 4 and (low.endswith("we") or low.endswith("ye")):
            root = root[:-1]
        return root

    def sea_name(self, adjacent_land_names: list[str], area_ratio: float) -> str:
        if area_ratio > 1.25:
            patterns = SEA_PATTERNS_LARGE
        elif area_ratio < 0.65:
            patterns = SEA_PATTERNS_SMALL
        else:
            patterns = SEA_PATTERNS_MEDIUM
        for _ in range(500):
            if adjacent_land_names and self.rng.random() < 0.72:
                base = self.rng.choice(adjacent_land_names)
                stem = self._stem(base)
                if len(stem) < 3:
                    continue
                root = self._tidy_sea_root(stem)
                if root.lower() in self.used_sea_stems:
                    continue
            else:
                root = self.rng.choice(ROOTS)
                if root.lower() in self.used_sea_stems:
                    continue
            pattern = self.rng.choice(patterns)
            name = pattern.format(root=root)
            if self._claim(name):
                self.used_sea_stems.add(root.lower())
                return name
        for i in range(1000):
            name = f"Sea of {self.rng.choice(ROOTS)}{i}"
            if self._claim(name):
                return name
        raise RuntimeError("Could not generate a unique sea name")

    # ------------------------------------------------------------------
    # Powers
    # ------------------------------------------------------------------
    def power_name(self) -> str:
        for _ in range(500):
            root = self.rng.choice(POWER_ROOTS)
            if root in self.power_roots:
                continue
            suffix = self.rng.choice(POWER_SUFFIXES)
            if root[-1].lower() == suffix[0].lower():
                continue
            if root[-1].lower() in VOWELS and suffix[0].lower() in VOWELS:
                continue
            if self._awkward_join(root, suffix):
                continue
            name = (root + suffix).capitalize()
            if 4 <= len(name) <= 11 and self._claim(name):
                self.power_roots.add(root)
                return name
        for i in range(1000):
            name = f"{self.rng.choice(POWER_ROOTS)}{self.rng.choice(POWER_SUFFIXES)}{i}"
            if self._claim(name):
                return name
        raise RuntimeError("Could not generate a unique power name")

    @staticmethod
    def adjective(name: str) -> str:
        low = name.lower()
        if low.endswith("ia"):
            return name[:-2] + "ian"
        if low.endswith("a"):
            return name + "n"
        if low.endswith("mark"):
            return name + "ish"
        if low.endswith("land") or low.endswith("heim") or low.endswith("holm"):
            return name + "er"
        if low.endswith("gard"):
            return name + "ian"
        if low.endswith("ath"):
            return name + "ian"
        if low.endswith("wyn"):
            return name + "ian"
        if low.endswith("ond"):
            return name[:-1] + "ian"
        if low.endswith("e"):
            return name[:-1] + "ian"
        return name + "ian"

    # ------------------------------------------------------------------
    # Codes
    # ------------------------------------------------------------------
    @staticmethod
    def _code_stem(name: str) -> str:
        s = name.strip()
        s = re.sub(r"^(the|sea of|gulf of|bay of|strait of|ocean of)\s+", "", s, flags=re.I)
        words = s.split()
        if words:
            s = words[0]
        # If the first word is a generic sea word (e.g. "Sea of ..." already
        # handled), prefer the following word.
        if s.lower() in SEA_WORDS | {"the"} and len(words) > 1:
            s = words[1]
        return re.sub(r"[^A-Za-z]", "", s).upper()

    @staticmethod
    def _code_candidates(name: str) -> list[str]:
        """Plausible three-letter codes, best first, for a place name."""
        words = re.findall(r"[A-Za-z]+", name)
        if not words:
            return []
        lower = [w.lower() for w in words]
        prefix = ""
        suffix_letter = ""
        root = words[0]
        # Leading generic sea word: "Sea of X", "Gulf of X", "The X Deep" ...
        start = 0
        if lower[0] == "the" and len(words) > 1:
            start = 1
        lead = lower[start] if start < len(lower) else ""
        if lead in {"sea", "gulf", "bay", "strait", "ocean", "cape"}:
            prefix = lead[0].upper()
            rest = [w for w in words[start + 1 :] if w.lower() not in {"of", "the"}]
            root = rest[0] if rest else words[-1]
        else:
            # Trailing generic sea word: "X Bay", "X Reach", "The X Deep" ...
            trail = lower[-1]
            if trail in SEA_WORDS:
                suffix_letter = trail[0].upper()
                rest = [w for w in words[start:-1] if w.lower() not in {"of", "the"}]
                root = rest[0] if rest else words[0]
            else:
                root = words[start] if start < len(words) else words[0]
        root = re.sub(r"[^A-Za-z]", "", root).upper()
        if len(root) < 3:
            root = (root + "XXX")[:3]
        cands: list[str] = []
        if not prefix and not suffix_letter:
            cands += [root[:3], root[:2] + root[-1], root[0] + root[-2:], root[:1] + root[1:2] + root[-1]]
        else:
            marker = prefix or suffix_letter
            cands += [root[:3], root[:2] + root[-1], root[0] + root[-2:]]
            if marker:
                if not (prefix and root[0] == prefix):
                    cands.append(marker + root[:2])
                if not (suffix_letter and root[0] == suffix_letter):
                    cands.append(root[:2] + marker)
                cands.append(root[0] + marker + root[1])
                cands.append(root[0] + root[1] + marker)
                cands.append(marker + root[0] + root[-1])
                if len(root) >= 4:
                    cands.append(marker + root[0] + root[2])
                    cands.append(root[0] + root[2] + marker)
        out: list[str] = []
        for c in cands:
            c = c[:3]
            if (
                len(c) == 3
                and c.isalpha()
                and len(set(c)) > 1
                and c[0] != c[1]
                and c[1] != c[2]
                and c not in out
            ):
                out.append(c)
        return out

    def assign_codes(self, names: list[str]) -> dict[str, str]:
        """Assign unique three-letter codes to a list of space names."""
        result: dict[str, str] = {}
        pending: list[str] = []
        for name in names:
            code = None
            for candidate in self._code_candidates(name):
                if candidate not in self.used_codes and candidate not in result.values():
                    code = candidate
                    break
            if code is None:
                pending.append(name)
            else:
                result[name] = code
                self.used_codes.add(code)
        for name in pending:
            stem = (self._code_stem(name) or "XYZ").upper()
            letters = sorted(set(stem)) or ["X", "Y", "Z"]
            while len(letters) < 3:
                letters.append(self.rng.choice([c for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ" if c not in letters]))
            found = None
            # Try two letters from the stem plus one marker letter.
            for a in letters:
                for b in letters:
                    for c in "AEIOURSTLN":
                        for cand in (a + b + c, a + c + b, c + a + b):
                            if cand not in self.used_codes and cand not in result.values():
                                found = cand
                                break
                        if found:
                            break
                    if found:
                        break
                if found:
                    break
            if found is None:
                while True:
                    cand = "".join(self.rng.choice("ABCDEFGHIJKLMNOPQRSTUVWXYZ") for _ in range(3))
                    if len(set(cand)) > 1 and cand not in self.used_codes and cand not in result.values():
                        found = cand
                        break
            result[name] = found
            self.used_codes.add(found)
        return result

    def _claim(self, name: str) -> bool:
        key = name.strip().lower()
        if not key or key in self.used:
            return False
        self.used.add(key)
        return True
