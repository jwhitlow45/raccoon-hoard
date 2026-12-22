import type { Mark, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import { editorSchema } from "#shared/editor/schema.ts";

/*
 * No two secrets of a DM's document hold one handle
 * (docs/design/m4-audiences.md, As built of milestone 4c's commit 4's
 * review fixes, M4C4-ASTRA-09, B4-FABLE-14). A handle is one link row,
 * which one source owns, and a save whose two secrets hold one is refused
 * (`SHARED_SECRET_HANDLE` in shared/editor/check.ts). Ordinary steps still
 * make one: Enter inside a page link leaves its handle on both halves, so
 * does **Link** over a selection that spans two blocks, and **Make
 * secret** on each half then puts one handle in two secrets. So after
 * every step (the rule for secrets in client/editor/secrets.ts), and once
 * more on the document each save sends (`prepareDocument()` in
 * client/editor/session.ts), the first secret in the document that holds
 * a handle keeps it, as the server gives that secret the row, and every
 * copy in a later secret takes a handle of its own. The public body is
 * never renewed: it owns its row, and every reader of a secret reads it.
 *
 * The new handle is a function of the old one and its secret's ID, so the
 * editor's step, a save of a document that never met that step, and every
 * resend all send one handle, and the page never makes a row at each save.
 */

/** What the editor knows of a link by its handle: the page it names, or null when it cannot name one, and its stored text. */
export type HandleTargets = {
  pageOf(handle: string): string | null;
  storedText(handle: string, text: string): string;
};

/**
 * A handle a later secret's copies took in place of `old`, with the page
 * the link names, which the next save sends in `newLinks`, or null when
 * the editor was given no way to name one.
 */
export type Renewed = { old: string; handle: string; pageId: string | null };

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
 */
function plan(secrets: ReadonlyArray<{ id: string; handles: ReadonlySet<string> }>): Map<string, Map<string, string>> {
  const held = new Set<string>();
  const out = new Map<string, Map<string, string>>();
  for (const { id, handles } of secrets) {
    const renew = new Map<string, string>();
    for (const handle of handles) {
      if (!held.has(handle)) continue;
      let next = renewedHandle(handle, id);
      while (held.has(next)) next = renewedHandle(next, id);
      renew.set(handle, next);
    }
    for (const handle of handles) if (!renew.has(handle)) held.add(handle);
    for (const handle of renew.values()) held.add(handle);
    if (renew.size > 0) out.set(id, renew);
  }
  return out;
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The handles a value of JSON holds, as `checkDocument()` finds them: any node's or mark's `attrs.link`. */
function handlesInJson(value: unknown, into: Set<string>): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) handlesInJson(item, into);
  } else if (isPlain(value)) {
    if (isPlain(value.attrs) && typeof value.attrs.link === "string") into.add(value.attrs.link);
    for (const [key, item] of Object.entries(value)) if (key !== "attrs") handlesInJson(item, into);
  }
  return into;
}

/** The handles a node holds, on itself, its descendants and their marks. */
function handlesIn(node: ProseMirrorNode): Set<string> {
  const into = new Set<string>();
  const add = (n: ProseMirrorNode) => {
    if (typeof n.attrs.link === "string") into.add(n.attrs.link);
    for (const mark of n.marks) if (typeof mark.attrs.link === "string") into.add(mark.attrs.link);
  };
  node.descendants((n) => add(n));
  return into;
}

/**
 * Renews, in `tr`, every handle a secret holds that an earlier secret
 * holds too, and answers each one renewed. A mention whose page `targets`
 * cannot name becomes its stored text, and a page link with no page loses
 * its mark and keeps its words, as a drag copy's links do
 * (`renewDropped()` in client/editor/plugins.ts), since a new handle with
 * no target is no link the server takes. Without `targets`, every link
 * keeps its kind under its new handle. Text keeps its place, so the
 * selection and the cursor stay where they were.
 */
export function renewSharedHandles(tr: Transform, targets?: HandleTargets): Renewed[] {
  const secrets: Array<{ id: string; pos: number; node: ProseMirrorNode; handles: Set<string> }> = [];
  tr.doc.forEach((node, pos) => {
    if (node.type.name === "secret") secrets.push({ id: String(node.attrs.id), pos, node, handles: handlesIn(node) });
  });
  if (secrets.length < 2) return [];
  const renewing = plan(secrets);
  if (renewing.size === 0) return [];
  const renewed: Renewed[] = [];
  const pageOf = new Map<string, string | null>();
  for (const secret of secrets) {
    for (const [old, handle] of renewing.get(secret.id) ?? []) {
      const pageId = targets === undefined ? null : targets.pageOf(old);
      pageOf.set(old, pageId);
      if (targets === undefined || pageId !== null) renewed.push({ old, handle, pageId });
    }
  }
  const linked = (old: string) => targets === undefined || pageOf.get(old) !== null;
  // Each inline node to change, in document order, then changed from the last, so a mention turned into longer text
  // leaves the places of those before it alone.
  const changes: Array<{ pos: number; node: ProseMirrorNode; renew: Map<string, string> }> = [];
  for (const secret of secrets) {
    const renew = renewing.get(secret.id);
    if (renew === undefined) continue;
    secret.node.descendants((node, offset) => {
      const touched = (typeof node.attrs.link === "string" && renew.has(node.attrs.link)) || node.marks.some((m) => typeof m.attrs.link === "string" && renew.has(m.attrs.link));
      if (touched) changes.push({ pos: secret.pos + 1 + offset, node, renew });
    });
  }
  const schema = tr.doc.type.schema;
  for (const { pos, node, renew } of changes.reverse()) {
    const marks: Mark[] = [];
    for (const mark of node.marks) {
      const old = typeof mark.attrs.link === "string" ? mark.attrs.link : null;
      if (old === null || !renew.has(old)) marks.push(mark);
      else if (linked(old)) marks.push(mark.type.create({ ...mark.attrs, link: renew.get(old) }));
    }
    const old = typeof node.attrs.link === "string" && renew.has(node.attrs.link) ? node.attrs.link : null;
    if (old === null) {
      // Text, or another inline node under a renewed page link: its marks change in place, so nothing moves.
      for (const mark of node.marks) if (!marks.includes(mark)) tr.removeMark(pos, pos + node.nodeSize, mark);
      for (const mark of marks) if (!node.marks.includes(mark)) tr.addMark(pos, pos + node.nodeSize, mark);
    } else if (linked(old)) {
      tr.replaceWith(pos, pos + node.nodeSize, node.type.create({ ...node.attrs, link: renew.get(old) }, null, marks));
    } else {
      const text = targets!.storedText(old, typeof node.attrs.text === "string" ? node.attrs.text : "");
      if (text === "") tr.delete(pos, pos + node.nodeSize);
      else tr.replaceWith(pos, pos + node.nodeSize, schema.text(text, marks));
    }
  }
  return renewed;
}

/**
 * A DM's document as JSON with every handle a later secret shares with an
 * earlier one renewed, as the editor's step renews it, and the targets of
 * the handles renewed, for the save's `newLinks`. The same JSON when no
 * two secrets share one, which a walk of the JSON finds before any node is
 * built, or when it is no document the schema reads, which the check
 * then refuses.
 */
export function renewSharedInJson(json: unknown, targets?: HandleTargets): { doc: unknown; newLinks: Record<string, string> } {
  const unchanged = { doc: json, newLinks: {} };
  if (!isPlain(json) || !Array.isArray(json.content)) return unchanged;
  const secrets: Array<{ id: string; handles: Set<string> }> = [];
  for (const node of json.content) {
    if (isPlain(node) && node.type === "secret" && isPlain(node.attrs) && typeof node.attrs.id === "string") secrets.push({ id: node.attrs.id, handles: handlesInJson(node.content, new Set()) });
  }
  if (plan(secrets).size === 0) return unchanged;
  let tr: Transform;
  try {
    tr = new Transform(editorSchema.nodeFromJSON(json));
  } catch {
    return unchanged;
  }
  const newLinks: Record<string, string> = {};
  for (const { handle, pageId } of renewSharedHandles(tr, targets)) if (pageId !== null) newLinks[handle] = pageId;
  return { doc: tr.doc.toJSON(), newLinks };
}
