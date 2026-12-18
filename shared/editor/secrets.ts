import type { BodyJson } from "./check.ts";

/*
 * A DM's document and the parts it is stored as
 * (docs/design/m4-audiences.md, sections 1 and 5.9, D-261206-18 to
 * D-261206-21). A DM edits a page and its secrets in one document, each
 * secret a `secret` node at its top level. The server splits that document
 * into the public body, the page's own blocks, and each secret with its
 * own body and its place: `at`, how many public blocks come before it, and
 * `place`, its order among the secrets at that index. A reader's device,
 * and the DM's, splices the secrets it receives back in at their indexes.
 * `at` counts public blocks alone, so a reader who receives some secrets
 * and not others meets no gap, no index left out and no count, and never
 * receives `place`.
 */

/** A secret of a split document: its ID, its place, and its own body. */
export type SplitSecret = { id: string; at: number; place: number; body: BodyJson };

/** A secret as a page answer carries it, enough to splice it in: its ID, its index, and its body. */
export type SplicedSecret = { id: string; at: number; body: unknown };

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The body a document with no public block left stores: one empty paragraph, since a body holds at least one block. */
const EMPTY_BODY_BLOCK = { type: "paragraph" };

/**
 * Splits a checked DM document in one walk of its top level: each block
 * goes to the public body, an empty paragraph when none is left, and each
 * secret records its `at` and its `place` with its own body. The document
 * passed `checkDocument()`'s first steps, so every secret is at the top
 * level with an ID and blocks.
 */
export function splitDocument(doc: BodyJson): { body: BodyJson; secrets: SplitSecret[] } {
  const blocks: unknown[] = [];
  const secrets: SplitSecret[] = [];
  let atIndex = -1;
  let place = 0;
  for (const node of doc.content ?? []) {
    if (!isPlain(node) || node.type !== "secret") {
      blocks.push(node);
      continue;
    }
    const at = blocks.length;
    place = at === atIndex ? place + 1 : 0;
    atIndex = at;
    const id = isPlain(node.attrs) && typeof node.attrs.id === "string" ? node.attrs.id : "";
    secrets.push({ id, at, place, body: { type: "doc", content: Array.isArray(node.content) ? node.content : [] } });
  }
  return { body: { type: "doc", content: blocks.length > 0 ? blocks : [EMPTY_BODY_BLOCK] }, secrets };
}

/**
 * Splices secrets into a body at their indexes, in the order given among
 * those at one index, as the answer orders them, by `at` and then `place`.
 * A secret whose index is past the body's last block goes at its end. A
 * secret's node holds its ID and its body's blocks, never its audience,
 * which the page answer carries beside it.
 */
export function spliceDocument(body: unknown, secrets: readonly SplicedSecret[]): BodyJson {
  const blocks = isPlain(body) && Array.isArray(body.content) ? body.content : [];
  const sorted = secrets.map((secret, i) => ({ secret, i })).sort((a, b) => Math.min(a.secret.at, blocks.length) - Math.min(b.secret.at, blocks.length) || a.i - b.i);
  const content: unknown[] = [];
  let next = 0;
  for (let index = 0; index <= blocks.length; index++) {
    while (next < sorted.length && Math.min(sorted[next]!.secret.at, blocks.length) === index) {
      const { secret } = sorted[next]!;
      const inner = isPlain(secret.body) && Array.isArray(secret.body.content) ? secret.body.content : [];
      content.push({ type: "secret", attrs: { id: secret.id }, content: inner });
      next++;
    }
    if (index < blocks.length) content.push(blocks[index]);
  }
  return { type: "doc", content };
}

/** The secrets' IDs a document holds at its top level, in document order. */
export function secretIds(doc: unknown): string[] {
  const content = isPlain(doc) && Array.isArray(doc.content) ? doc.content : [];
  const ids: string[] = [];
  for (const node of content) if (isPlain(node) && node.type === "secret" && isPlain(node.attrs) && typeof node.attrs.id === "string") ids.push(node.attrs.id);
  return ids;
}
