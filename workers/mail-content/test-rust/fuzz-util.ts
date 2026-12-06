// Deterministic helpers for the differential fuzzers: a seeded PRNG, pickers and an escaper that makes
// every code unit (lone surrogates and NUL included) visible in an assertion message.

export type Rng = () => number;

/** mulberry32: a small seeded PRNG, so a failing case reproduces from its seed. */
export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const int = (rng: Rng, below: number): number => Math.floor(rng() * below);
export const pick = <T>(rng: Rng, items: readonly T[]): T => items[int(rng, items.length)];
export const chance = (rng: Rng, probability: number): boolean => rng() < probability;

/** Shows every code unit outside printable ASCII as \uXXXX, so a lone surrogate or NUL is visible. */
export function esc(value: string, max = 400): string {
  let out = '';
  for (let i = 0; i < value.length && out.length < max; i++) {
    const unit = value.charCodeAt(i);
    out += unit >= 0x20 && unit < 0x7f && unit !== 0x5c ? value[i] : `\\u${unit.toString(16).padStart(4, '0')}`;
  }
  return value.length > 0 && out.length >= max ? `${out}... (${value.length} units)` : out;
}

/** Applies one random edit: insert a piece, delete a unit, duplicate a slice, swap two units, or replace one. */
export function mutate(rng: Rng, value: string, pieces: readonly string[]): string {
  if (value.length === 0) return pick(rng, pieces);
  const at = int(rng, value.length + 1);
  switch (int(rng, 6)) {
    case 0: return value.slice(0, at) + pick(rng, pieces) + value.slice(at);
    case 1: return value.slice(0, Math.max(0, at - 1)) + value.slice(at);
    case 2: { const end = Math.min(value.length, at + 1 + int(rng, 8)); return value.slice(0, end) + value.slice(at, end) + value.slice(end); }
    case 3: { const other = int(rng, value.length); const chars = [...value]; [chars[at % chars.length], chars[other % chars.length]] = [chars[other % chars.length], chars[at % chars.length]]; return chars.join(''); }
    case 4: return value.slice(0, at) + pick(rng, pieces) + value.slice(Math.min(value.length, at + 1));
    default: return value.slice(0, at);
  }
}
