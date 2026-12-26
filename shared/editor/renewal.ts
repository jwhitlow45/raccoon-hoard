/*
 * The handle a later secret's copy of a shared handle takes, and the plan
 * that picks which copies renew (docs/design/m4-audiences.md, As built of
 * milestone 4c's commit 4's review fixes, M4C4-ASTRA-09, B4-FABLE-14).
 * The new handle is a function of the old one and its secret's ID, so the
 * editor's step, a save of a document that never met that step, every
 * resend, and the server's correction of a merge all reach one handle
 * (docs/design/m5-coediting.md, section 5.7).
 */

/** The first 64 primes, whose roots give SHA-256 its constants. */
const PRIMES = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71, 73, 79, 83, 89, 97, 101, 103, 107, 109, 113, 127, 131, 137, 139, 149, 151, 157, 163, 167, 173, 179, 181, 191, 193, 197, 199, 211, 223, 227, 229, 233, 239, 241, 251, 257, 263, 269, 271, 277, 281, 283, 293, 307, 311];
const fraction = (root: number) => Math.floor((root - Math.floor(root)) * 2 ** 32) >>> 0;
const K = PRIMES.map((p) => fraction(Math.cbrt(p)));
const START = PRIMES.slice(0, 8).map((p) => fraction(Math.sqrt(p)));

/**
 * SHA-256 of `bytes` (FIPS 180-4). The browser's own digest answers only
 * in a promise, and a step's rule must answer at once.
 */
export function sha256(bytes: Uint8Array): Uint8Array {
  const length = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(length);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(length - 8, Math.floor((bytes.length * 8) / 2 ** 32));
  view.setUint32(length - 4, (bytes.length * 8) >>> 0);
  const h = [...START];
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let block = 0; block < length; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!;
      const b = w[i - 2]!;
      w[i] = (w[i - 16]! + (rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3)) + w[i - 7]! + (rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10))) >>> 0;
    }
    let [a, b, c, d, e, f, g, k] = h as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i++) {
      const t1 = (k + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      k = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, k].forEach((x, i) => (h[i] = (h[i]! + x) >>> 0));
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  h.forEach((x, i) => outView.setUint32(i * 4, x));
  return out;
}

/**
 * The handle a later secret's copies of `old` take: the first 16 bytes of
 * SHA-256 of the secret's ID and the old handle, shaped as a version 4
 * UUID in lower case, the only form the check takes (Appendix C).
 */
export function renewedHandle(old: string, secret: string): string {
  const bytes = sha256(new TextEncoder().encode(`${secret} ${old}`)).slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * For each secret in the order the document holds them, by its ID, the
 * handles it must give up and what each becomes: a handle an earlier
 * secret holds, as a mention's or a page link's. A new handle an earlier
 * secret holds too is renewed again. Empty when no two secrets share one.
 * A secret's `other` handles, those the public body holds as another kind
 * than the secret does, a mention's where the secret's is a page link's or
 * the reverse, are given up too, since one handle is one row and one row
 * is one kind (docs/design/m5-coediting.md, section 5.7). The editor's
 * step passes none: its save checks the whole document, and only a merge
 * of edits meets one.
 *
 * Within one secret each walk from a handle to its first new handle keeps
 * where it ended for every handle on its way, and a later walk that meets
 * one of them goes straight to that end (EDIT-OPUS-29). The handles held
 * stay the same while one secret's handles are walked, so the end is the
 * one the walk would reach. Without it a sender could give two secrets
 * the same handles, each the renewal of the one before, and every handle
 * walked the whole chain after it anew: 2,000 handles cost 6.9 seconds.
 * Now each handle on a chain is walked once a secret. `look` runs at each
 * step, for an edit's clock on the server (ruling 77).
 */
export function renewalPlan(secrets: ReadonlyArray<{ id: string; handles: ReadonlySet<string>; other?: ReadonlySet<string> }>, look?: () => void): Map<string, Map<string, string>> {
  const held = new Set<string>();
  const out = new Map<string, Map<string, string>>();
  for (const { id, handles, other } of secrets) {
    const renew = new Map<string, string>();
    const ends = new Map<string, string>();
    for (const handle of handles) {
      look?.();
      if (!held.has(handle) && other?.has(handle) !== true) continue;
      const path = [handle];
      let next = renewedHandle(handle, id);
      while (held.has(next)) {
        look?.();
        const end = ends.get(next);
        if (end !== undefined) {
          next = end;
          break;
        }
        path.push(next);
        next = renewedHandle(next, id);
      }
      for (const walked of path) ends.set(walked, next);
      renew.set(handle, next);
    }
    for (const handle of handles) if (!renew.has(handle)) held.add(handle);
    for (const handle of renew.values()) held.add(handle);
    if (renew.size > 0) out.set(id, renew);
  }
  return out;
}
