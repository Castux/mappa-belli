/** Deterministic, geography-aware place and realm names. Every name and three-letter code is unique within a map. */
import { Rng, rngFor } from "./rng";

export const ROOTS = [
  "Ald", "Bran", "Cor", "Dun", "Eber", "Fen", "Gal", "Hal", "Ith", "Kar",
  "Lor", "Mar", "Nor", "Ost", "Pel", "Quen", "Rav", "Sel", "Tor", "Ul",
  "Val", "Wes", "Yar", "Zel", "Amber", "Beld", "Cald", "Dorn", "Elm",
  "Frost", "Glen", "Harrow", "Iron", "Jor", "Kest", "Lark", "Mist",
  "Nettle", "Orin", "Pine", "Quill", "Rook", "Stone", "Thorn", "Umber",
  "Wold", "Yew", "Ash", "Briar", "Cinder", "Dusk", "Ember", "Flint",
  "Gale", "Hazel", "Isen", "Juniper", "Kelp", "Linden", "Moss", "Nyx",
  "Oak", "Pyre", "Quartz", "Reed", "Sable", "Talon", "Ursa", "Viper",
  "Willow", "Yarrow", "Zephyr",
];

export const GENERIC_SUFFIXES = [
  "ia", "mark", "land", "burg", "ford", "vale", "reach", "stead", "holm",
  "wick", "shire", "gard", "esse", "ora", "ath", "mere", "crest",
  "fall", "moor", "gate", "wyn", "mar", "thas", "dorn", "reth", "lorn",
  "gast", "helm", "haven",
];

export const TERRAIN_SUFFIXES: Record<string, string[]> = {
  coastal: ["port", "haven", "mouth", "strand", "ness", "holm", "wick", "cove", "bay"],
  mountains: ["crag", "fell", "ridge", "peak", "tor", "crest", "spire"],
  hills: ["down", "bank", "ridge", "crest", "tor"],
  forest: ["wood", "holt", "shaw", "frith", "mere", "glen"],
  marsh: ["moss", "fen", "mire", "wash"],
  desert: ["sand", "dune", "waste", "reach"],
  tundra: ["fell", "frost", "moor", "reach"],
  grassland: ["field", "mead", "lea", "worth"],
};

export const POWER_ROOTS = [
  "Val", "Kar", "Eber", "Sol", "Nor", "Aur", "Tess", "Mor", "Rav", "Hal",
  "Ith", "Oren", "Bren", "Cas", "Dun", "Fen", "Gal", "Lor", "Mar", "Pel",
  "Quen", "Sel", "Tor", "Ul", "Wes", "Yar", "Zel", "Amber", "Cald", "Dorn",
  "Elm", "Frost", "Glen", "Iron", "Jor", "Kest", "Lark", "Mist", "Orin",
  "Stone", "Thorn", "Umber", "Vale", "Wold",
];

export const POWER_SUFFIXES = [
  "ia", "mark", "land", "gard", "heim", "ora", "esse", "wyn", "ath", "mar",
  "doria", "vale", "reach", "holm", "ond", "ara", "avia", "esse",
];

const SEA_PATTERNS_LARGE = ["Sea of {root}", "{root} Sea", "The {root} Deep", "{root} Ocean", "{root} Deep"];
const SEA_PATTERNS_SMALL = ["Gulf of {root}", "{root} Bay", "Strait of {root}", "{root} Sound", "{root} Reach", "Bay of {root}"];
const SEA_PATTERNS_MEDIUM = [
  "Sea of {root}", "{root} Sea", "{root} Reach", "{root} Bay", "Gulf of {root}",
  "Strait of {root}", "{root} Sound", "The {root} Deep",
];

const SEA_WORDS = new Set(["sea", "ocean", "gulf", "bay", "strait", "reach", "deep", "sound", "channel"]);
const VOWELS = new Set("aeiou");
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

const capitalize = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
const isAlpha = (ch: string): boolean => /^[A-Za-z]$/.test(ch);

const ALL_SUFFIXES_BY_LEN: string[] = [
  ...Object.values(TERRAIN_SUFFIXES).flat().map(s => s.toLowerCase()),
  ...GENERIC_SUFFIXES.map(s => s.toLowerCase()),
].sort((a, b) => b.length - a.length);

export class NameGenerator {
  rng: Rng;
  used = new Set<string>();
  usedCodes = new Set<string>();
  powerRoots = new Set<string>();
  usedSeaStems = new Set<string>();

  constructor(seed: number, stream = "names") {
    this.rng = rngFor(seed, stream);
  }

  /** Reject hard-to-pronounce consonant pile-ups at the morpheme seam. */
  static awkwardJoin(root: string, suffix: string): boolean {
    if (!root || !suffix) return false;
    const r = root.toLowerCase();
    const s = suffix.toLowerCase();
    const cons = (ch: string) => isAlpha(ch) && !"aeiouy".includes(ch);
    if (cons(r[r.length - 1]) && cons(s[0])) {
      if (r.length >= 2 && cons(r[r.length - 2])) return true;
      if (s.length >= 2 && cons(s[1])) return true;
    }
    return false;
  }

  private join(root: string, link: string, suffix: string): string | null {
    const base = root + link;
    if (NameGenerator.awkwardJoin(base, suffix)) return null;
    if (link && VOWELS.has(root[root.length - 1].toLowerCase()) && VOWELS.has(link[0])) return null;
    if (base && VOWELS.has(base[base.length - 1].toLowerCase()) && VOWELS.has(suffix[0].toLowerCase())) return null;
    if (base && "wy".includes(base[base.length - 1].toLowerCase()) && "oa".includes(suffix[0].toLowerCase())) return null;
    return capitalize(base + suffix);
  }

  landName(biome: string, coastal: boolean): string {
    let terrainPool: string[] = [];
    if (coastal && this.rng.random() < 0.55) terrainPool = TERRAIN_SUFFIXES.coastal;
    if (Object.prototype.hasOwnProperty.call(TERRAIN_SUFFIXES, biome) && this.rng.random() < 0.42) {
      terrainPool = TERRAIN_SUFFIXES[biome];
    }
    for (let n = 0; n < 400; n++) {
      const root = this.rng.choice(ROOTS);
      const suffix = terrainPool.length > 0 && this.rng.random() < 0.62
        ? this.rng.choice(terrainPool)
        : this.rng.choice(GENERIC_SUFFIXES);
      const name = this.join(root, "", suffix);
      if (name === null) continue;
      if (name.length >= 4 && name.length <= 11 && this.claim(name)) return name;
    }
    for (let i = 0; i < 1000; i++) {
      const name = `${this.rng.choice(ROOTS)}${this.rng.choice(GENERIC_SUFFIXES)}${i}`;
      if (this.claim(name)) return name;
    }
    throw new Error("Could not generate a unique land name");
  }

  static stem(name: string): string {
    const low = name.toLowerCase();
    for (const suffix of ALL_SUFFIXES_BY_LEN) {
      if (low.endsWith(suffix) && name.length - suffix.length >= 3) {
        return name.slice(0, name.length - suffix.length);
      }
    }
    return "";
  }

  static tidySeaRoot(root: string): string {
    root = root.trim();
    const low = root.toLowerCase();
    if (root.length > 4 && (low.endsWith("we") || low.endsWith("ye"))) root = root.slice(0, -1);
    return root;
  }

  seaName(adjacentLandNames: string[], areaRatio: number): string {
    const patterns = areaRatio > 1.25 ? SEA_PATTERNS_LARGE : areaRatio < 0.65 ? SEA_PATTERNS_SMALL : SEA_PATTERNS_MEDIUM;
    for (let n = 0; n < 500; n++) {
      let root: string;
      if (adjacentLandNames.length > 0 && this.rng.random() < 0.72) {
        const base = this.rng.choice(adjacentLandNames);
        const stem = NameGenerator.stem(base);
        if (stem.length < 3) continue;
        root = NameGenerator.tidySeaRoot(stem);
        if (this.usedSeaStems.has(root.toLowerCase())) continue;
      } else {
        root = this.rng.choice(ROOTS);
        if (this.usedSeaStems.has(root.toLowerCase())) continue;
      }
      const pattern = this.rng.choice(patterns);
      const name = pattern.replace("{root}", root);
      if (this.claim(name)) {
        this.usedSeaStems.add(root.toLowerCase());
        return name;
      }
    }
    for (let i = 0; i < 1000; i++) {
      const name = `Sea of ${this.rng.choice(ROOTS)}${i}`;
      if (this.claim(name)) return name;
    }
    throw new Error("Could not generate a unique sea name");
  }

  powerName(): string {
    for (let n = 0; n < 500; n++) {
      const root = this.rng.choice(POWER_ROOTS);
      if (this.powerRoots.has(root)) continue;
      const suffix = this.rng.choice(POWER_SUFFIXES);
      const rl = root[root.length - 1].toLowerCase();
      if (rl === suffix[0].toLowerCase()) continue;
      if (VOWELS.has(rl) && VOWELS.has(suffix[0].toLowerCase())) continue;
      if (NameGenerator.awkwardJoin(root, suffix)) continue;
      const name = capitalize(root + suffix);
      if (name.length >= 4 && name.length <= 11 && this.claim(name)) {
        this.powerRoots.add(root);
        return name;
      }
    }
    for (let i = 0; i < 1000; i++) {
      const name = `${this.rng.choice(POWER_ROOTS)}${this.rng.choice(POWER_SUFFIXES)}${i}`;
      if (this.claim(name)) return name;
    }
    throw new Error("Could not generate a unique power name");
  }

  static adjective(name: string): string {
    const low = name.toLowerCase();
    if (low.endsWith("ia")) return name.slice(0, -2) + "ian";
    if (low.endsWith("a")) return name + "n";
    if (low.endsWith("mark")) return name + "ish";
    if (low.endsWith("land") || low.endsWith("heim") || low.endsWith("holm")) return name + "er";
    if (low.endsWith("gard")) return name + "ian";
    if (low.endsWith("ath")) return name + "ian";
    if (low.endsWith("wyn")) return name + "ian";
    if (low.endsWith("ond")) return name.slice(0, -1) + "ian";
    if (low.endsWith("e")) return name.slice(0, -1) + "ian";
    return name + "ian";
  }

  static codeStem(name: string): string {
    let s = name.trim().replace(/^(the|sea of|gulf of|bay of|strait of|ocean of)\s+/i, "");
    const words = s.split(/\s+/).filter(w => w.length > 0);
    if (words.length > 0) s = words[0];
    if ((SEA_WORDS.has(s.toLowerCase()) || s.toLowerCase() === "the") && words.length > 1) s = words[1];
    return s.replace(/[^A-Za-z]/g, "").toUpperCase();
  }

  /** Plausible three-letter codes, best first, for a place name. */
  static codeCandidates(name: string): string[] {
    const words = name.match(/[A-Za-z]+/g) ?? [];
    if (words.length === 0) return [];
    const lower = words.map(w => w.toLowerCase());
    let prefix = "";
    let suffixLetter = "";
    let root: string = words[0] as string;
    let start = 0;
    if (lower[0] === "the" && words.length > 1) start = 1;
    const lead = start < lower.length ? lower[start] : "";
    if (["sea", "gulf", "bay", "strait", "ocean", "cape"].includes(lead)) {
      prefix = lead[0].toUpperCase();
      const rest = words.slice(start + 1).filter(w => !["of", "the"].includes(w.toLowerCase()));
      root = rest.length > 0 ? rest[0] : words[words.length - 1];
    } else {
      const trail = lower[lower.length - 1];
      if (SEA_WORDS.has(trail)) {
        suffixLetter = trail[0].toUpperCase();
        const rest = words.slice(start, -1).filter(w => !["of", "the"].includes(w.toLowerCase()));
        root = rest.length > 0 ? rest[0] : words[0] as string;
      } else {
        root = start < words.length ? words[start] : words[0] as string;
      }
    }
    root = root.replace(/[^A-Za-z]/g, "").toUpperCase();
    if (root.length < 3) root = (root + "XXX").slice(0, 3);
    const cands: string[] = [];
    const last2 = root.slice(-2);
    if (!prefix && !suffixLetter) {
      cands.push(root.slice(0, 3), root.slice(0, 2) + root[root.length - 1], root[0] + last2, root[0] + root[1] + root[root.length - 1]);
    } else {
      const marker = prefix || suffixLetter;
      cands.push(root.slice(0, 3), root.slice(0, 2) + root[root.length - 1], root[0] + last2);
      if (!(prefix && root[0] === prefix)) cands.push(marker + root.slice(0, 2));
      if (!(suffixLetter && root[0] === suffixLetter)) cands.push(root.slice(0, 2) + marker);
      cands.push(root[0] + marker + root[1]);
      cands.push(root[0] + root[1] + marker);
      cands.push(marker + root[0] + root[root.length - 1]);
      if (root.length >= 4) {
        cands.push(marker + root[0] + root[2]);
        cands.push(root[0] + root[2] + marker);
      }
    }
    const out: string[] = [];
    for (let c of cands) {
      c = c.slice(0, 3);
      if (c.length === 3 && /^[A-Za-z]{3}$/.test(c) && new Set(c).size > 1 && c[0] !== c[1] && c[1] !== c[2] && !out.includes(c)) {
        out.push(c);
      }
    }
    return out;
  }

  /** Assign unique three-letter codes to a list of space names (names must be unique). */
  assignCodes(names: string[]): Map<string, string> {
    const result = new Map<string, string>();
    const taken = new Set<string>();
    const free = (c: string) => !this.usedCodes.has(c) && !taken.has(c);
    const pending: string[] = [];
    for (const name of names) {
      let code: string | null = null;
      for (const cand of NameGenerator.codeCandidates(name)) {
        if (free(cand)) { code = cand; break; }
      }
      if (code === null) pending.push(name);
      else {
        result.set(name, code);
        taken.add(code);
        this.usedCodes.add(code);
      }
    }
    for (const name of pending) {
      const stem = (NameGenerator.codeStem(name) || "XYZ").toUpperCase();
      const letters = [...new Set(stem)].sort();
      while (letters.length < 3) {
        letters.push(this.rng.choice([...ALPHABET].filter(c => !letters.includes(c))));
      }
      let found: string | null = null;
      outer:
      for (const a of letters) {
        for (const b of letters) {
          for (const c of "AEIOURSTLN") {
            for (const cand of [a + b + c, a + c + b, c + a + b]) {
              if (free(cand)) { found = cand; break outer; }
            }
          }
        }
      }
      if (found === null) {
        for (;;) {
          const cand = Array.from({ length: 3 }, () => this.rng.choice([...ALPHABET])).join("");
          if (new Set(cand).size > 1 && free(cand)) { found = cand; break; }
        }
      }
      result.set(name, found);
      taken.add(found);
      this.usedCodes.add(found);
    }
    return result;
  }

  private claim(name: string): boolean {
    const key = name.trim().toLowerCase();
    if (!key || this.used.has(key)) return false;
    this.used.add(key);
    return true;
  }
}
