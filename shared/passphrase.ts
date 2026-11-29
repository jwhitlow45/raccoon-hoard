// From raccoon-vtt d2768be0258d shared/passphrase.ts. The suggestion has
// five different words where RaccoonVTT's has three that may repeat
// (docs/design/m1-accounts.md, Appendix E).

import { WORDS } from "./words.ts";

/** Fills the array with cryptographically random values, like crypto.getRandomValues. */
export type RandomSource = (buffer: Uint32Array<ArrayBuffer>) => Uint32Array<ArrayBuffer>;

const webCrypto: RandomSource = (buffer) => crypto.getRandomValues(buffer);

/**
 * A uniformly random integer in [0, n).
 *
 * `x % n` alone favors small results whenever n does not divide 2^32, so draws
 * from the uneven tail above the largest multiple of n are thrown away and
 * redrawn. With n around 1,200 that tail is under one draw in a million.
 */
export function randomIndex(n: number, random: RandomSource = webCrypto): number {
  if (!Number.isInteger(n) || n < 1 || n > 2 ** 32) throw new RangeError(`randomIndex: bad range ${n}`);
  const limit = 2 ** 32 - (2 ** 32 % n);
  const buffer = new Uint32Array(1);
  for (;;) {
    const x = random(buffer)[0]!;
    if (x < limit) return x % n;
  }
}

/**
 * The suggested account password: five different words joined by hyphens,
 * such as `otter-lantern-maple-harbor-kettle` (docs/design/m1-accounts.md,
 * section 7). The shortest word has three letters, so the result always has
 * at least 19 characters, past the 15 the password rules ask for.
 *
 * The words differ so that the suggestion never falls to the rule against
 * short repeats: joined by hyphens, words of three or more letters repeat
 * with a period of 4 or less only as one three-letter word five times.
 * Ruling out repeats costs well under a tenth of a bit of the 51.
 */
export function generatePassphrase(
  options: { words?: readonly string[]; count?: number; random?: RandomSource } = {},
): string {
  const words = options.words ?? WORDS;
  const count = options.count ?? 5;
  const different = new Set(words).size;
  if (!Number.isInteger(count) || count < 1 || count > different) throw new RangeError(`generatePassphrase: cannot pick ${count} different words from ${different}`);
  const picked = new Set<string>();
  // Redrawing a word already picked keeps every ordered choice of different words equally likely.
  while (picked.size < count) picked.add(words[randomIndex(words.length, options.random)]!);
  return [...picked].join("-");
}
