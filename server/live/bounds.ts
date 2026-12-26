import { initProseMirrorDoc } from "y-prosemirror";
import { BODY_MAX_BYTES, BODY_MAX_HANDLES, BODY_MAX_IMAGES, BODY_MAX_NODES, byteLength, checkBody, DOCUMENT_MAX_BYTES, jsonBytes, SECRET_MAX_BYTES, SECRETS_MAX, type BodyJson } from "#shared/editor/check.ts";
import { linkBlocks } from "#shared/editor/handles.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { type ApplyClock, ApplyPastClock, clocked, lookAtClock } from "./conflicts.ts";
import { ROOM_ORIGIN, type Scratch } from "./scratch.ts";

/*
 * The conversion of an edit's scratches and milestone 4c's bounds on what
 * they hold (docs/design/m5-coediting.md, section 5.5 step 5 and Appendix
 * L step 7). Each part converts on its own and keeps only the few numbers
 * and handles the whole document's bounds read, so one document's JSON is
 * held at a time. Each converted part is weighed before the corrections
 * read it (`weighPart()`), and every step here runs on the edit's clock
 * and looks at it in each loop of its own (ruling 77).
 */

/** A part converted: its ProseMirror JSON. */
export type Converted = { json: BodyJson };

/**
 * A part's ProseMirror JSON, or null when the conversion throws, which
 * answers `invalid`. y-prosemirror deletes, inside the scratch, a node the
 * schema refuses. The empty paragraph of a body with no block is a
 * correction (`correctJson()`), written as the room's own.
 *
 * The conversion runs in one transaction of the room's. y-prosemirror
 * deletes each refused node in a transaction of its own, and each copies
 * the document's state vector twice, so 5,000 empty lists from as many
 * clients cost 3.5 seconds and 20,000 cost 57, inside every other bound
 * (EDIT-OPUS-22). In one transaction 40,000 took 112 ms, and a property
 * test holds the JSON and the items it leaves to those of y-prosemirror's
 * own transactions.
 *
 * It runs on `clock`, with no default, which each deletion looks at, and
 * gives the clock's `ApplyPastClock` on: a spent clock is no part that
 * cannot convert, and answering `invalid` for it would tell the tab its
 * edit was wrong (EDIT-FABLE-43).
 */
export function convertPart(scratch: Scratch, clock: ApplyClock | number | null): Converted | null {
  return clocked(clock, () => {
    try {
      const { doc } = scratch.ydoc.transact(() => initProseMirrorDoc(scratch.fragment, editorSchema), ROOM_ORIGIN);
      return { json: doc.toJSON() as BodyJson };
    } catch (err) {
      if (err instanceof ApplyPastClock) throw err;
      return null;
    }
  });
}

/**
 * What the whole document's bounds read of one checked part: its canonical
 * JSON's bytes, its reach, the handles its mentions and its page links
 * hold, and its images.
 */
export type PartFacts = { bytes: number; reach: number; mentions: ReadonlySet<string>; pageLinks: ReadonlySet<string>; images: number };

/** The most nodes a part's converted JSON may hold before the corrections, twice a part's bound, as its bytes may be twice theirs. */
export const WEIGH_NODES_MAX = 2 * BODY_MAX_NODES;
/**
 * The most handles an edit's parts may hold together before the
 * corrections, each counted once in each part it stands in (ruling 126).
 * Each side of a merge is a document its editor kept inside 500 handles
 * and 100 images, and the body may share a handle with one secret, though
 * no two secrets share one, so each side holds at most 1,000 places, and
 * the room's text and an honest edit together twice that (EDIT-OPUS-42,
 * EDIT-FABLE-56), as two tabs' merge of 251 handles each in the body and
 * a secret makes. No second bound counts distinct handles: the renewal's
 * work goes by these places and the targets' reading by distinct handles,
 * so 2,000 places hold both, and `checkWhole()` still answers for a
 * document's 500 after the corrections (LIVE-ASTRA-23).
 */
export const WEIGH_HANDLES_MAX = 2_000;
/** The most images an edit's parts may hold together before the corrections, twice a body's bound (EDIT-FABLE-40, ruling 126). */
export const WEIGH_IMAGES_MAX = 2 * BODY_MAX_IMAGES;

/** What an edit's parts weighed so far have counted: one count for the whole edit, each part added to it (ruling 126). */
export type EditCount = { handles: number; images: number };

/** The count an edit's first part starts from. */
export function editCount(): EditCount {
  return { handles: 0, images: 0 };
}

/**
 * A part's converted JSON weighed before the corrections read it
 * (EDIT-OPUS-27, ruling 78): its nodes, its distinct handles, its images
 * and its bytes, each count stopping at its limit, so the JSON is never written
 * out. ProseMirror's JSON holds a mark's attributes for every text under
 * it, so a JSON of a few hundred KB of objects can write out to hundreds
 * of MB, which the corrections, then `checkPart()`, would read whole. The
 * limits are twice a part's own bounds, the bytes twice `before`'s for a
 * part already past its bound. Its handles and images go into `count`,
 * the edit's own, which the caller gives each part of the edit in turn,
 * with no default: 2,000 handles and 200 images for the whole edit, each
 * handle counted once in each part it stands in. A renewal that reaches
 * every secret then reads 2,000 handles at most, where a count of each
 * part alone let 101 parts bring 101,000 (EDIT-FABLE-40, ruling 126). An
 * honest edit the corrections would bring back inside its bounds is never
 * stopped here. Past a limit it answers what `checkPart()` answers past the bound:
 * `too_big` for the bytes, naming the count where it stopped, and
 * `invalid` for nodes, handles or images. Null passes. It runs on `clock` and
 * looks at it for each node and each object it counts.
 */
export function weighPart(json: BodyJson, body: boolean, before: Measured | null, count: EditCount, clock: ApplyClock | number | null): BoundsRefusal | null {
  const max = body ? BODY_MAX_BYTES : SECRET_MAX_BYTES;
  return clocked(clock, (): BoundsRefusal | null => {
    let nodes = 0;
    const handles = new Set<string>();
    // A handle counts once in this part, however often it stands in it.
    const add = (handle: string | null): boolean => {
      if (handle === null || handles.has(handle)) return true;
      handles.add(handle);
      return ++count.handles <= WEIGH_HANDLES_MAX;
    };
    const stack: unknown[] = [json];
    while (stack.length > 0) {
      lookAtClock();
      const node = stack.pop();
      if (typeof node !== "object" || node === null) continue;
      if (++nodes > WEIGH_NODES_MAX) return { ok: false, why: "invalid" };
      const { type, attrs, marks, content } = node as { type?: unknown; attrs?: unknown; marks?: unknown; content?: unknown };
      if (type === "image" && ++count.images > WEIGH_IMAGES_MAX) return { ok: false, why: "invalid" };
      if (!add(linkOf(attrs))) return { ok: false, why: "invalid" };
      if (Array.isArray(marks)) {
        for (const mark of marks) {
          if (!add(typeof mark === "object" && mark !== null ? linkOf((mark as { attrs?: unknown }).attrs) : null)) return { ok: false, why: "invalid" };
        }
      }
      if (Array.isArray(content)) for (const child of content) stack.push(child);
    }
    const limit = 2 * Math.max(max, before?.bytes ?? 0);
    const bytes = jsonBytes(json, limit, lookAtClock);
    return bytes > limit ? { ok: false, why: "too_big", part: body ? "body" : "secret", bytes, max } : null;
  });
}

/** A node's or a mark's handle, its attributes' `link`, as `checkBody()` counts handles. */
function linkOf(attrs: unknown): string | null {
  const link = typeof attrs === "object" && attrs !== null ? (attrs as { link?: unknown }).link : undefined;
  return typeof link === "string" ? link : null;
}

/** The most bytes a label takes in JSON: 80 code points of 4 bytes, and a title holds no character JSON writes longer but a quotation mark and a backslash. */
const LABEL_REACH = 320;

/** What a part, or the whole document, measured before an edit: its JSON's bytes and its reach. */
export type Measured = { bytes: number; reach: number };

/** A refusal of the bounds, as an edit's `refused` carries it (Appendix B). */
export type BoundsRefusal = { ok: false; why: "invalid" | "too_many_secrets" } | { ok: false; why: "too_big"; part: "body" | "secret" | "document"; bytes: number; max: number };

/**
 * One part's own bounds, `checkBody()` on the body and a secret's 64 KiB
 * on a secret, with its canonical JSON, the form a store writes, and its
 * facts. A part past its size bound is refused only when the edit raised
 * its JSON or its reach above what `before` measured, as milestone 6's
 * rule has it (D-261225-28): a hide's rewrite can leave a part past its
 * bound by longer labels alone, and an edit that only cuts it, or moves
 * nothing, is not refused for that, while an edit that adds a mention
 * there raises the reach, so no turn of aliases and mentions grows a part
 * without end (M4C-ALIAS-CYCLE). It runs on `clock`, which `checkBody()`
 * and the facts' loops look at, and throws `ApplyPastClock` once it is
 * spent.
 */
export function checkPart(json: unknown, body: boolean, before: Measured | null, clock: ApplyClock | number | null): { ok: true; json: BodyJson; facts: PartFacts } | BoundsRefusal {
  return clocked(clock, (): { ok: true; json: BodyJson; facts: PartFacts } | BoundsRefusal => {
    const max = body ? BODY_MAX_BYTES : SECRET_MAX_BYTES;
    const checked = checkBody(json, { maxBytes: before === null ? max : Math.max(max, before.bytes), look: lookAtClock });
    if (!checked.ok) return checked.problem === "too_big" ? { ok: false, why: "too_big", part: body ? "body" : "secret", bytes: checked.bytes, max } : { ok: false, why: "invalid" };
    const facts = factsOf(checked.doc, checked.bytes);
    if (facts.bytes > max && (before === null || facts.reach > before.reach)) return { ok: false, why: "too_big", part: body ? "body" : "secret", bytes: facts.bytes, max };
    return { ok: true, json: checked.doc, facts };
  });
}

function factsOf(doc: BodyJson, bytes: number): PartFacts {
  const mentions = new Set<string>();
  const pageLinks = new Set<string>();
  for (const block of linkBlocks(doc, lookAtClock)) for (const link of block.links) (link.kind === "mention" ? mentions : pageLinks).add(link.handle);
  return { bytes, reach: bytes + mentionReach(doc), mentions, pageLinks, images: imagesIn(doc) };
}

/**
 * What a part's mentions add to its reach: for each, 320 bytes less its
 * label's as the JSON holds it, escapes counted and quotation marks not,
 * never less than zero. A label an alias lengthens takes the same reach,
 * so a hide's rewrite never raises it.
 */
function mentionReach(doc: BodyJson): number {
  let reach = 0;
  const stack: unknown[] = [doc];
  while (stack.length > 0) {
    lookAtClock();
    const node = stack.pop() as { type?: unknown; attrs?: { text?: unknown }; content?: unknown };
    if (node.type === "pageMention") reach += Math.max(0, LABEL_REACH - (byteLength(JSON.stringify(typeof node.attrs?.text === "string" ? node.attrs.text : "")) - 2));
    if (Array.isArray(node.content)) stack.push(...node.content);
  }
  return reach;
}

/** The image nodes a checked body holds, in a loop, as `checkBody()` counts them. */
function imagesIn(doc: BodyJson): number {
  let n = 0;
  const stack: unknown[] = [doc];
  while (stack.length > 0) {
    lookAtClock();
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

/** The whole document's bytes, the body's and each secret's with its wrapping, and its reach, which the wrapping adds to as it adds to the bytes. */
export function measureWhole(body: PartFacts, secrets: readonly PartFacts[]): Measured {
  let bytes = body.bytes;
  let reach = body.reach;
  for (const s of secrets) {
    bytes += s.bytes + SECRET_WRAP_BYTES;
    reach += s.reach + SECRET_WRAP_BYTES;
  }
  return { bytes, reach };
}

/**
 * The whole document's bounds (section 7), as `checkState()` holds a save
 * to them: 512 KiB, 100 secrets, past which it answers `too_many_secrets`
 * as a save does (EDIT-FABLE-13), 500 handles and 100 images, no handle
 * both a mention's and a page link's, and none two secrets', which the
 * corrections renew before this runs. The whole document's size is the
 * body's and each secret's with its wrapping, the bytes of the document a
 * DM's next read gives. A document past 512 KiB is refused only when the
 * edit raised its bytes or its reach above `before`, as a part is. It
 * runs on `clock` and looks at it for each part.
 */
export function checkWhole(body: PartFacts, secrets: readonly PartFacts[], before: Measured | null, clock: ApplyClock | number | null): { ok: true } | BoundsRefusal {
  return clocked(clock, () => wholeBounds(body, secrets, before));
}

function wholeBounds(body: PartFacts, secrets: readonly PartFacts[], before: Measured | null): { ok: true } | BoundsRefusal {
  const whole = measureWhole(body, secrets);
  if (whole.bytes > DOCUMENT_MAX_BYTES && (before === null || whole.bytes > Math.max(DOCUMENT_MAX_BYTES, before.bytes) || whole.reach > before.reach)) return { ok: false, why: "too_big", part: "document", bytes: whole.bytes, max: DOCUMENT_MAX_BYTES };
  if (secrets.length > SECRETS_MAX) return { ok: false, why: "too_many_secrets" };
  const mentions = new Set(body.mentions);
  const pageLinks = new Set(body.pageLinks);
  const inSecrets = new Set<string>();
  let images = body.images;
  for (const s of secrets) {
    lookAtClock();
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
