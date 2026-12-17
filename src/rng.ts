/** Deterministic, named random-number streams (seed + stream name -> independent generator). */

function xmur3(str: string): () => number {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return (h ^= h >>> 16) >>> 0;
  };
}

export class Rng {
  private a: number;
  private b: number;
  private c: number;
  private d: number;

  constructor(label: string) {
    const s = xmur3(label);
    this.a = s();
    this.b = s();
    this.c = s();
    this.d = s();
    for (let i = 0; i < 12; i++) this.next();
  }

  /** sfc32: uint32 step. */
  private next(): number {
    this.a >>>= 0; this.b >>>= 0; this.c >>>= 0; this.d >>>= 0;
    const t = (this.a + this.b) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.d = (this.d + 1) | 0;
    const r = (t + this.d) | 0;
    this.c = (this.c + r) | 0;
    return r >>> 0;
  }

  /** Uniform float in [0, 1). */
  random(): number {
    return this.next() / 4294967296;
  }

  /** Uniform float in [a, b]. */
  uniform(a: number, b: number): number {
    return a + (b - a) * this.random();
  }

  /** Integer in [0, n). */
  randrange(n: number): number {
    return Math.floor(this.random() * n);
  }

  /** Integer in [a, b] inclusive. */
  randint(a: number, b: number): number {
    return a + this.randrange(b - a + 1);
  }

  choice<T>(items: readonly T[]): T {
    return items[this.randrange(items.length)];
  }

  /** Weighted choice with replacement; returns k items. */
  choices<T>(items: readonly T[], weights: readonly number[], k = 1): T[] {
    let total = 0;
    for (const w of weights) total += w;
    const out: T[] = [];
    for (let n = 0; n < k; n++) {
      let r = this.random() * total;
      let picked = items[items.length - 1];
      for (let i = 0; i < items.length; i++) {
        r -= weights[i];
        if (r < 0) { picked = items[i]; break; }
      }
      out.push(picked);
    }
    return out;
  }

  /** In-place Fisher-Yates shuffle. */
  shuffle<T>(arr: T[]): T[] {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = this.randrange(i + 1);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }
}

/** Independent generator for a named stage of the pipeline. */
export function rngFor(seed: number, stream: string): Rng {
  return new Rng(`${seed}:${stream}`);
}
