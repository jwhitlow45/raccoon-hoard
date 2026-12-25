import * as Y from "yjs";
import { yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import { BODY_MAX_BYTES, BODY_MAX_HANDLES, BODY_MAX_IMAGES, checkBody, DOCUMENT_MAX_BYTES, SECRET_MAX_BYTES, SECRETS_MAX, type BodyJson } from "#shared/editor/check.ts";
import { linkBlocks } from "#shared/editor/handles.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { ROOM_ORIGIN, type Scratch } from "./scratch.ts";

/*
 * The conversion of an edit's scratches and milestone 4c's bounds on what
 * they hold (docs/design/m5-coediting.md, section 5.5 step 5 and Appendix
 * L step 7). Each part converts on its own and keeps only the few numbers
 * and handles the whole document's bounds read, so one document's JSON is
 * held at a time.
 */

/**
 * A part's ProseMirror JSON, or null when the conversion throws, which
 * answers `invalid`. y-prosemirror deletes, inside the scratch, a node the
 * schema refuses, and then a body left with no block gets the empty
 * paragraph 4c stores (D-261222-156), written as the room's own, so the
 * difference the room takes carries both to every device.
 */
export function convertPart(scratch: Scratch, body: boolean): BodyJson | null {
  let json: BodyJson;
  try {
    json = yXmlFragmentToProseMirrorRootNode(scratch.fragment, editorSchema).toJSON() as BodyJson;
  } catch {
    return null;
  }
  if (body && (json.content?.length ?? 0) === 0) {
    scratch.ydoc.transact(() => scratch.fragment.insert(0, [new Y.XmlElement("paragraph")]), ROOM_ORIGIN);
    json = { type: "doc", content: [{ type: "paragraph" }] };
  }
  return json;
}

/** What the whole document's bounds read of one checked part: its canonical JSON's bytes, the handles its mentions and its page links hold, and its images. */
export type PartFacts = { bytes: number; mentions: ReadonlySet<string>; pageLinks: ReadonlySet<string>; images: number };

/** A refusal of the bounds, as an edit's `refused` carries it (Appendix B). */
export type BoundsRefusal = { ok: false; why: "invalid" } | { ok: false; why: "too_big"; part: "body" | "secret" | "document"; bytes: number; max: number };

/**
 * One part's own bounds, `checkBody()` on the body and a secret's 64 KiB
 * on a secret, with its canonical JSON, the form a store writes, and its
 * facts.
 */
export function checkPart(json: unknown, body: boolean): { ok: true; json: BodyJson; facts: PartFacts } | BoundsRefusal {
  const checked = checkBody(json, body ? {} : { maxBytes: SECRET_MAX_BYTES });
  if (!checked.ok) return checked.problem === "too_big" ? { ok: false, why: "too_big", part: body ? "body" : "secret", bytes: checked.bytes, max: body ? BODY_MAX_BYTES : SECRET_MAX_BYTES } : { ok: false, why: "invalid" };
  return { ok: true, json: checked.doc, facts: factsOf(checked.doc, checked.bytes) };
}

function factsOf(doc: BodyJson, bytes: number): PartFacts {
  const mentions = new Set<string>();
  const pageLinks = new Set<string>();
  for (const block of linkBlocks(doc)) for (const link of block.links) (link.kind === "mention" ? mentions : pageLinks).add(link.handle);
  return { bytes, mentions, pageLinks, images: imagesIn(doc) };
}

/** The image nodes a checked body holds, in a loop, as `checkBody()` counts them. */
function imagesIn(doc: BodyJson): number {
  let n = 0;
  const stack: unknown[] = [doc];
  while (stack.length > 0) {
    const node = stack.pop() as { type?: unknown; content?: unknown };
    if (node.type === "image") n++;
    if (Array.isArray(node.content)) stack.push(...node.content);
  }
  return n;
}

/**
 * The bytes a secret's node adds to the whole document's JSON beside its
 * own body's: `{"type":"secret","attrs":{"id":"…"},"content":[` and `]}`
 * in place of `{"type":"doc","content":[` and `]}`, its 36-character ID,
 * and the comma before it. The body's JSON holds the rest, since splicing
 * a secret in only adds an item to its top-level list.
 */
const SECRET_WRAP_BYTES = 32 + 36 + 14 + 2 - (25 + 2) + 1;

/**
 * The whole document's bounds (section 7), as `checkState()` holds a save
 * to them: 512 KiB, 100 secrets, 500 handles and 100 images, no handle
 * both a mention's and a page link's, and none two secrets', which the
 * corrections renew before this runs. The whole document's size is the
 * body's and each secret's with its wrapping, the bytes of the document a
 * DM's next read gives.
 */
export function checkWhole(body: PartFacts, secrets: readonly PartFacts[]): { ok: true } | BoundsRefusal {
  let bytes = body.bytes;
  for (const s of secrets) bytes += s.bytes + SECRET_WRAP_BYTES;
  if (bytes > DOCUMENT_MAX_BYTES) return { ok: false, why: "too_big", part: "document", bytes, max: DOCUMENT_MAX_BYTES };
  if (secrets.length > SECRETS_MAX) return { ok: false, why: "invalid" };
  const mentions = new Set(body.mentions);
  const pageLinks = new Set(body.pageLinks);
  const inSecrets = new Set<string>();
  let images = body.images;
  for (const s of secrets) {
    const own = new Set([...s.mentions, ...s.pageLinks]);
    for (const h of own) {
      if (inSecrets.has(h)) return { ok: false, why: "invalid" };
      inSecrets.add(h);
    }
    for (const h of s.mentions) mentions.add(h);
    for (const h of s.pageLinks) pageLinks.add(h);
    images += s.images;
  }
  const handles = new Set([...mentions, ...pageLinks]);
  if (handles.size > BODY_MAX_HANDLES || images > BODY_MAX_IMAGES) return { ok: false, why: "invalid" };
  for (const h of mentions) if (pageLinks.has(h)) return { ok: false, why: "invalid" };
  return { ok: true };
}
