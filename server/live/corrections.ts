import { Fragment, type NodeType } from "@tiptap/pm/model";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { linkBlocks, type BlockLink } from "#shared/editor/handles.ts";
import { renewalPlan } from "#shared/editor/renewal.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { foldMarks } from "#shared/live/marks.ts";
import { LiveId } from "#shared/live/messages.ts";
import type { Queryable } from "../auth/tx.ts";
import { bodyImages, usableImages } from "../pages/images.ts";
import { labelsRead, linkRowsOf, readingTargets, readLabels, type LinkRow } from "../pages/links.ts";
import { labelTargets } from "../pages/project.ts";
import { ApplyClock, clocked, lookAtClock } from "./conflicts.ts";
import { ROOM_ORIGIN, type Scratch } from "./scratch.ts";

/*
 * The server's corrections of a part (docs/design/m5-coediting.md, section
 * 5.7, Appendix L step 5): a mention's label set to the server's, a
 * mention no row or target labels removed, a refused page link turned to
 * its typed words, an image the page's budget cannot use removed, and a
 * handle another part holds renewed. Each is decided on the part's JSON,
 * as a save decides it, and written into the scratch as the room's own by
 * `writeCorrected()`, so the difference the room takes carries it to every
 * device and the structure walk holds over it. No client's text ever
 * stands for a mention: a refused one goes whole, never as its words
 * (D-261206-46).
 */

/** What the corrections change in one part, each a set decided by the caller under the editor's scope. */
export type CorrectionPlan = {
  /**
   * The server's label of each handle, set on every mention of it. Where a
   * plan gives labels, a mention of a handle it neither labels nor drops
   * goes, so no client's text stands for it (EDIT-FABLE-7).
   */
  labels?: ReadonlyMap<string, string>;
  /** Handles whose mentions go. */
  dropMentions?: ReadonlySet<string>;
  /** Handles whose page link marks go, their words kept. */
  unlink?: ReadonlySet<string>;
  /** Image IDs whose images go. */
  dropImages?: ReadonlySet<string>;
  /** Handles renewed in this part, old to new, its mentions' and its page links' alike (`renewals()`). */
  renew?: ReadonlyMap<string, string>;
};

/**
 * A part corrected: its JSON, whether anything changed, the handles and
 * image IDs it removed, which the sender's `update` names, and the nodes
 * of the JSON before it that it removed, by identity, which
 * `writeCorrected()` reads. Every node it left as it was is the same
 * object in both.
 */
export type Corrected = { json: BodyJson; changed: boolean; removed: { handles: string[]; images: string[] }; dropped: ReadonlySet<object> };

type Node = { type?: unknown; attrs?: Record<string, unknown>; marks?: Array<{ type?: unknown; attrs?: Record<string, unknown> }>; content?: Node[]; text?: unknown };

/** The empty paragraph a body with no block holds (D-261222-156), and so does any other node that needs a block. */
const EMPTY_BLOCK: Node = { type: "paragraph" };

/** Whether a node of this type needs at least one block, as a body, a secret's top level, a quote and a table cell do. */
function needsBlock(type: unknown): boolean {
  const node: NodeType | undefined = typeof type === "string" ? editorSchema.nodes[type] : undefined;
  return node !== undefined && !node.validContent(Fragment.empty) && node.contentMatch.matchType(editorSchema.nodes.paragraph!) !== null;
}

/**
 * A part's JSON with a plan's corrections, each text's marks folded as
 * ProseMirror folds them, since two writers' honest edits can merge a link
 * and a page link onto one text, and then, in each node left
 * with no block where it needs one, the empty paragraph, since removing
 * the only image of a quote, a table cell or a secret's top level would
 * otherwise leave JSON the bounds refuse (EDIT-FABLE-6). The JSON passed
 * the walk, so it is at most 20 levels deep and the rewrite recurses. It
 * runs on `clock`, which it looks at for each node (ruling 77).
 */
export function correctJson(json: BodyJson, plan: CorrectionPlan, clock: ApplyClock | number | null): Corrected {
  return clocked(clock, () => correctionsOf(json, plan));
}

function correctionsOf(json: BodyJson, plan: CorrectionPlan): Corrected {
  const dropped = new Set<object>();
  const removedHandles = new Set<string>();
  const removedImages = new Set<string>();
  let changed = false;
  const relink = (mark: NonNullable<Node["marks"]>[number]): NonNullable<Node["marks"]>[number] | null => {
    if (mark.type !== "pageLink" || typeof mark.attrs?.link !== "string") return mark;
    const handle = mark.attrs.link;
    if (plan.unlink?.has(handle)) {
      changed = true;
      removedHandles.add(handle);
      return null;
    }
    const fresh = plan.renew?.get(handle);
    if (fresh === undefined) return mark;
    changed = true;
    return { ...mark, attrs: { ...mark.attrs, link: fresh } };
  };
  const rewrite = (node: Node): Node | null => {
    lookAtClock();
    if (node.type === "pageMention" && typeof node.attrs?.link === "string") {
      const handle = node.attrs.link;
      if (plan.dropMentions?.has(handle)) {
        changed = true;
        removedHandles.add(handle);
        dropped.add(node);
        return null;
      }
      // A renewed mention keeps the label of the row its new one copies.
      const fresh = plan.renew?.get(handle);
      const label = plan.labels?.get(handle);
      if (plan.labels !== undefined && label === undefined) {
        changed = true;
        removedHandles.add(handle);
        dropped.add(node);
        return null;
      }
      if (fresh === undefined && (label === undefined || label === node.attrs.text)) return node;
      changed = true;
      return { ...node, attrs: { ...node.attrs, link: fresh ?? handle, ...(label === undefined ? {} : { text: label }) } };
    }
    if (node.type === "image" && typeof node.attrs?.asset === "string" && plan.dropImages?.has(node.attrs.asset)) {
      changed = true;
      removedImages.add(node.attrs.asset);
      dropped.add(node);
      return null;
    }
    let out = node;
    if (Array.isArray(node.marks)) {
      const folded = foldMarks(node.marks);
      if (folded !== node.marks) changed = true;
      const marks = folded.map(relink).filter((m) => m !== null);
      if (marks.some((m, i) => m !== node.marks![i]) || marks.length !== node.marks.length) {
        out = { ...out, marks };
        if (marks.length === 0) delete out.marks;
      }
    }
    if (Array.isArray(node.content)) {
      const content = node.content.map(rewrite);
      if (content.some((c, i) => c !== node.content![i])) out = { ...out, content: content.filter((c) => c !== null) };
    }
    if ((out.content?.length ?? 0) === 0 && needsBlock(out.type)) {
      changed = true;
      out = { ...out, content: [EMPTY_BLOCK] };
    }
    return out;
  };
  const out = rewrite(json as Node) as BodyJson;
  return { json: out, changed, removed: { handles: [...removedHandles], images: [...removedImages] }, dropped };
}

/** A part an edit changed, as the corrections read it: `"body"` or a secret's ID, and its converted JSON. */
export type ChangedPart = { doc: string; json: BodyJson };

/** The kinds each handle of a part names, as `handleKinds()` reads them. */
export type HandleKinds = ReadonlyMap<string, ReadonlySet<BlockLink["kind"]>>;

/** A handle an accepted edit added or renewed that no store has written yet, which the room keeps until one does. */
export type UnstoredHandle = { label: string | null; secret: string | null };

/** What the room holds of the page's handles beside an edit's changed parts. */
export type PageHandles = {
  /** The body and every secret the page holds after the edit, in page order. */
  order: readonly string[];
  /** The handle kinds of each part the edit leaves unchanged, which the room keeps so no unchanged part's JSON is read. */
  unchanged: ReadonlyMap<string, HandleKinds>;
  /** Handles no store has written yet, each with its label, null for a page link's (EDIT-FABLE-4). */
  unstored: ReadonlyMap<string, UnstoredHandle>;
};

/**
 * Each changed part's corrections, read under the editor's scope in `tx`,
 * as a save reads them (`planLabels()` in server/pages/links.ts): a
 * mention whose handle has a row takes its row's label, one `links` names
 * takes `newLabel()` of its text and its target, which the editor reads,
 * and any other mention goes, a detached row with no label among them. A
 * handle an earlier edit added or renewed counts as a row until a store
 * writes it, so the next edit of its part keeps it (EDIT-FABLE-4). A page
 * link whose new target the editor cannot read, or whose handle is a
 * labeled mention's row, loses its mark. An image neither the page uses
 * nor the page's budget holds, `ownerId` null for the DMs', goes. Each
 * plan carries the part's renewals (`renewals()`), and a part the edit
 * left unchanged that a renewal lands in gets a plan of its own, which
 * the room writes through a scratch of that part, its mentions labeled
 * from their rows.
 *
 * An image ID that is not a v4 UUID answers `invalid` before any query
 * (LIVE-ASTRA-06): the bounds' check that refuses it runs after the
 * corrections, and the image query casts every ID to `uuid`, so one such
 * ID would fail the transaction. A handle reaches no cast: it is only a
 * key, and only a `links` entry, already a UUID, gives one a target. An
 * edit whose parts hold one handle as a mention and a page link answers
 * `invalid` before anything is planned, since the labels and the
 * refusals would then depend on which came first (EDIT-FABLE-8).
 *
 * It runs its own work on `clock`, which it looks at for each node,
 * handle and link it reads, in three spans between its reads of the
 * database, which never run on it (EDIT-OPUS-30, LIVE-ASTRA-17).
 */
export async function planCorrections(tx: Queryable, campaignId: string, pageId: string, ownerId: string | null, parts: readonly ChangedPart[], links: Readonly<Record<string, string>>, page: PageHandles, clock: ApplyClock | number | null): Promise<Map<string, CorrectionPlan> | "invalid"> {
  // Made once, so the three spans spend from one clock where a number would give each a clock of its own.
  const mine = typeof clock === "number" ? new ApplyClock(clock) : clock;
  const read = clocked(mine, () => {
    const images = [...new Set(parts.flatMap((part) => bodyImages(part.json, lookAtClock)))];
    if (!images.every((id) => LiveId.safeParse(id).success)) return null;
    const changedKinds = new Map(parts.map((part) => [part.doc, handleKinds(part.json)]));
    const editKinds = new Map<string, Set<string>>();
    for (const kinds of changedKinds.values()) {
      for (const [handle, kind] of kinds) {
        lookAtClock();
        for (const k of kind) editKinds.set(handle, (editKinds.get(handle) ?? new Set()).add(k));
      }
    }
    if ([...editKinds.values()].some((kind) => kind.size > 1)) return null;
    return { images, changedKinds };
  });
  if (read === null) return "invalid";
  const { images, changedKinds } = read;
  const stored = await linkRowsOf(tx, campaignId, pageId);
  const { rows, reading } = clocked(mine, () => {
    const storedHandles = new Set(stored.map((r) => r.id));
    const rows: LinkRow[] = [...stored];
    for (const [id, handle] of page.unstored) {
      lookAtClock();
      if (!storedHandles.has(id)) rows.push({ id, part: "body", secret: handle.secret, value: null, detachedAt: null, sentenceBytes: 0, label: handle.label, labelBytes: 0, marksBytes: 0 });
    }
    const sources = parts.map((part) => ({ secret: part.doc === "body" ? null : part.doc, doc: part.json }));
    return { rows, reading: readLabels(rows, sources, links, new Set(), new Map(), lookAtClock) };
  });
  const targets = await labelTargets(tx, campaignId, readingTargets(reading));
  const usable = await usableImages(tx, campaignId, pageId, ownerId, images);
  return clocked(mine, () => {
    const { labels, refused } = labelsRead(reading, targets, lookAtClock);
    const renew = renewals(page.order.map((doc) => ({ doc, kinds: changedKinds.get(doc) ?? page.unchanged.get(doc) ?? new Map() })), mine);
    const refusedSet = new Set(refused);
    const out = new Map<string, CorrectionPlan>();
    for (const part of parts) {
      const dropMentions = new Set<string>();
      const unlink = new Set<string>();
      for (const block of linkBlocks(part.json, lookAtClock)) for (const link of block.links) if (refusedSet.has(link.handle)) (link.kind === "mention" ? dropMentions : unlink).add(link.handle);
      const dropImages = new Set(bodyImages(part.json, lookAtClock).filter((id) => !usable.has(id)));
      out.set(part.doc, { labels, dropMentions, unlink, dropImages, ...(renew.has(part.doc) ? { renew: renew.get(part.doc)! } : {}) });
    }
    const byHandle = new Map(rows.map((r) => [r.id, r]));
    for (const [doc, renewed] of renew) {
      if (out.has(doc)) continue;
      const partLabels = new Map<string, string>();
      for (const [handle, kind] of page.unchanged.get(doc) ?? []) {
        lookAtClock();
        const label = byHandle.get(handle)?.label;
        if (kind.has("mention") && typeof label === "string") partLabels.set(handle, label);
      }
      out.set(doc, { labels: partLabels, renew: renewed });
    }
    return out;
  });
}

/** Thrown when a scratch's types do not stand where the JSON it converted to says, and the edit answers `invalid`. The walk refuses each shape known to cause it. */
export class ScratchMismatch extends Error {
  constructor() {
    super("the scratch does not hold the JSON it converted to");
  }
}

/** Each mark's format key, none set, so a text moved into another takes only its own marks. */
const NO_MARKS: Readonly<Record<string, null>> = Object.fromEntries(Object.keys(editorSchema.marks).map((name) => [name, null]));

/**
 * Writes a part's corrections into its scratch as the room's own change,
 * on `clock`, and answers how many nodes it compared (EDIT-FABLE-30,
 * EDIT-FABLE-32, ruling 86). It walks the scratch's fragment beside the
 * JSON the scratch converted to and the corrected JSON, child by child,
 * into changed nodes only, since `correctJson()` leaves every unchanged
 * node the same object, and writes each change itself: a label or a
 * renewed handle as the element's attribute, a text's changed marks as one
 * delta of retains over that text, a removed node as the deletion of that
 * very item, last first, and the empty paragraph as a new block. A text block's mentions
 * and texts are found by their offsets, since the conversion joins two
 * neighboring texts with the same marks into one. Where a removed mention
 * leaves texts side by side, the shorter ones go into the longest, so no
 * more words are written anew than y-prosemirror wrote, which joined them
 * into the first, and no tab's binding joins them later on its own, where
 * two tabs would write the same words twice.
 *
 * y-prosemirror's `updateYFragment()` over the whole fragment compared the
 * last changed block again for every unchanged block between two changes,
 * blocks times blocks, with no write in between for the clock to look at:
 * two wrong labels around 6,000 empty paragraphs cost 5.5 seconds. And two
 * removed blocks made it write every block between anew, each block's
 * text into the element before it, so a word another tab typed there
 * unseen landed in the next paragraph. The walk looks at the clock for
 * each node. A type that does not stand where the JSON says throws
 * `ScratchMismatch`.
 */
export function writeCorrected(scratch: Scratch, before: BodyJson, corrected: Corrected, clock: ApplyClock | number | null): number {
  if (corrected.json === before) return 0;
  return clocked(clock, () => {
    let compared = 0;
    scratch.ydoc.transact((transaction) => {
      const writer = new CorrectionWriter(transaction, corrected.dropped);
      writer.node(scratch.fragment, before as Node, corrected.json as Node);
      compared = writer.compared;
    }, ROOM_ORIGIN);
    return compared;
  });
}

/** An inline node's length in a text block: a text's UTF-16 units, as Yjs counts a text's, and 1 for any other. */
function inlineLength(node: Node): number {
  return node.type === "text" ? (typeof node.text === "string" ? node.text.length : 0) : 1;
}

/** A child's length in a text block, as `inlineLength()` counts the node it converted to. */
function childLength(child: Y.XmlElement | Y.XmlText): number {
  return child instanceof Y.XmlText ? child.length : 1;
}

/** The formats that turn a text's marks before into its marks after, null for a mark that goes, or null when they are the same. */
function markChanges(was: Node["marks"] = [], now: Node["marks"] = []): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  let any = false;
  const after = new Map(now.map((mark) => [String(mark.type), mark.attrs ?? {}]));
  const before = new Map(was.map((mark) => [String(mark.type), mark.attrs ?? {}]));
  for (const type of before.keys()) {
    if (!after.has(type)) {
      out[type] = null;
      any = true;
    }
  }
  for (const [type, attrs] of after) {
    const old = before.get(type);
    if (old === undefined || Object.keys({ ...old, ...attrs }).some((key) => old[key] !== attrs[key])) {
      out[type] = attrs;
      any = true;
    }
  }
  return any ? out : null;
}

/** Whether two values of a mark are the same: null, or attributes with the same keys and values. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  return Object.keys({ ...x, ...y }).every((key) => x[key] === y[key]);
}

/** One write of a part's corrections, in one transaction of the room's: the walk of `writeCorrected()`. */
class CorrectionWriter {
  compared = 0;
  readonly #transaction: Y.Transaction;
  readonly #dropped: ReadonlySet<object>;

  constructor(transaction: Y.Transaction, dropped: ReadonlySet<object>) {
    this.#transaction = transaction;
    this.#dropped = dropped;
  }

  /** A node the corrections changed, with the type the scratch holds it in. */
  node(type: Y.XmlFragment | Y.XmlElement, before: Node, after: Node): void {
    if (type instanceof Y.XmlElement) this.#attrs(type, before, after);
    const schemaType = typeof before.type === "string" ? editorSchema.nodes[before.type] : undefined;
    if (schemaType === undefined) throw new ScratchMismatch();
    if (before.content === after.content) return;
    if (schemaType.inlineContent && type instanceof Y.XmlElement) this.#inline(type, before.content ?? [], after.content ?? []);
    else this.#blocks(type, before.content ?? [], after.content ?? []);
  }

  #look(): void {
    this.compared++;
    lookAtClock();
  }

  /** Each attribute that differs, set on the element, or removed for null, as y-prosemirror keeps a null attribute. */
  #attrs(element: Y.XmlElement, before: Node, after: Node): void {
    if (before.attrs === after.attrs) return;
    const was = before.attrs ?? {};
    const now = after.attrs ?? {};
    for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
      const value = now[key] ?? null;
      if (value === (was[key] ?? null)) continue;
      if (value === null) element.removeAttribute(key);
      else element.setAttribute(key, value as string);
    }
  }

  /** A container's blocks, each one element of the scratch: the changed ones walked, the removed ones deleted, and the empty paragraph added. */
  #blocks(parent: Y.XmlFragment | Y.XmlElement, was: readonly Node[], now: readonly Node[]): void {
    const children = parent.toArray();
    if (children.length !== was.length) throw new ScratchMismatch();
    const gone: Y.XmlElement[] = [];
    let next = 0;
    for (let i = 0; i < was.length; i++) {
      this.#look();
      const node = was[i]!;
      const child = children[i];
      if (!(child instanceof Y.XmlElement) || child.nodeName !== node.type) throw new ScratchMismatch();
      if (this.#dropped.has(node)) {
        gone.push(child);
        continue;
      }
      const counterpart = now[next++];
      if (counterpart?.type !== node.type) throw new ScratchMismatch();
      if (counterpart !== node) this.node(child, node, counterpart);
    }
    for (let i = gone.length - 1; i >= 0; i--) gone[i]!._item!.delete(this.#transaction);
    for (; next < now.length; next++) {
      if (now[next] !== EMPTY_BLOCK) throw new ScratchMismatch();
      parent.insert(parent.length, [new Y.XmlElement("paragraph")]);
    }
  }

  /**
   * A text block's inline nodes against its children, texts and inline
   * elements, matched by offset: each changed text's marks formatted over
   * its range, each changed mention's attributes set, each removed mention
   * deleted, and the texts a removal leaves side by side joined.
   */
  #inline(element: Y.XmlElement, was: readonly Node[], now: readonly Node[]): void {
    const children = element.toArray() as Array<Y.XmlElement | Y.XmlText>;
    const starts: number[] = [];
    let total = 0;
    for (const child of children) {
      starts.push(total);
      total += childLength(child);
    }
    let length = 0;
    for (const node of was) length += inlineLength(node);
    if (length !== total) throw new ScratchMismatch();
    const gone = new Set<number>();
    // Each text child's formats in order of their offsets, written after the walk in one pass over that text.
    const formatsOf = new Map<Y.XmlText, Array<{ from: number; length: number; formats: Record<string, unknown> }>>();
    let offset = 0;
    let next = 0;
    let at = 0;
    for (const node of was) {
      this.#look();
      const size = inlineLength(node);
      if (node.type === "text") {
        const counterpart = now[next++];
        if (counterpart?.type !== "text" || counterpart.text !== node.text || this.#dropped.has(node)) throw new ScratchMismatch();
        const formats = counterpart === node ? null : markChanges(node.marks, counterpart.marks);
        // Each text child the range covers, a child that ends at its start passed over, an empty one among them.
        while (at < children.length && starts[at]! + childLength(children[at]!) <= offset && size > 0) at++;
        for (let k = at; k < children.length && starts[k]! < offset + size; k++) {
          const child = children[k]!;
          if (!(child instanceof Y.XmlText)) throw new ScratchMismatch();
          const from = Math.max(offset, starts[k]!);
          const to = Math.min(offset + size, starts[k]! + child.length);
          if (formats !== null && to > from) {
            const list = formatsOf.get(child) ?? [];
            list.push({ from: from - starts[k]!, length: to - from, formats });
            formatsOf.set(child, list);
          }
          at = k;
        }
      } else {
        while (at < children.length && (starts[at]! < offset || (children[at] instanceof Y.XmlText && starts[at] === offset))) at++;
        const child = children[at];
        if (!(child instanceof Y.XmlElement) || starts[at] !== offset || child.nodeName !== node.type || node.content !== undefined) throw new ScratchMismatch();
        if (this.#dropped.has(node)) gone.add(at);
        else {
          const counterpart = now[next++];
          if (counterpart?.type !== node.type) throw new ScratchMismatch();
          if (counterpart !== node) this.#attrs(child, node, counterpart);
        }
      }
      offset += size;
    }
    if (next !== now.length) throw new ScratchMismatch();
    for (const [text, list] of formatsOf) this.#format(text, list);
    if (gone.size === 0) return;
    for (const k of [...gone].sort((a, b) => b - a)) children[k]!._item!.delete(this.#transaction);
    // Runs of texts that a removal left side by side, each joined into its longest.
    let run: Y.XmlText[] = [];
    let split = false;
    let gap = false;
    const flush = () => {
      if (run.length > 1 && split) this.#join(run);
      run = [];
      split = false;
      gap = false;
    };
    for (let k = 0; k < children.length; k++) {
      const child = children[k]!;
      if (gone.has(k)) {
        if (run.length > 0) gap = true;
      } else if (child instanceof Y.XmlText) {
        if (gap) split = true;
        gap = false;
        run.push(child);
      } else flush();
    }
    flush();
  }

  /**
   * A text's formats, in order of their offsets, as one delta of retains
   * for each mark they change, which Yjs writes in one walk from the
   * text's start. `format()` for each range walked from the start again, so
   * a text's corrected runs cost runs times the structs before them
   * (LIVE-ASTRA-20). A mark's neighboring ranges of one value are one
   * retain: a retain ends with the mark's old value written back, which
   * the next one would write over at once, where `format()` starting
   * before that write took it away. No retain reaches past the text's end,
   * where Yjs would write line breaks.
   */
  #format(text: Y.XmlText, list: ReadonlyArray<{ from: number; length: number; formats: Record<string, unknown> }>): void {
    const last = list[list.length - 1];
    if (last !== undefined && last.from + last.length > text.length) throw new ScratchMismatch();
    for (const key of new Set(list.flatMap((range) => Object.keys(range.formats)))) {
      const delta: Array<{ retain: number; attributes?: Record<string, unknown> }> = [];
      let end = 0;
      let open: { retain: number; attributes: Record<string, unknown> } | null = null;
      for (const { from, length, formats } of list) {
        this.#look();
        if (!(key in formats)) continue;
        const value = formats[key];
        if (open !== null && from === end && sameValue(open.attributes[key], value)) {
          open.retain += length;
        } else {
          if (from > end) delta.push({ retain: from - end });
          open = { retain: length, attributes: { [key]: value } };
          delta.push(open);
        }
        end = from + length;
      }
      text.applyDelta(delta);
    }
  }

  /**
   * Texts side by side joined into the longest: the others' words and
   * marks written into it in order, as one delta of the words before it, a
   * retain of its own length and the words after, and the others deleted.
   * An `insert()` for each run walked the longest text from its start
   * again, so many short texts around one removed mention cost texts times
   * texts (EDIT-OPUS-35).
   */
  #join(run: readonly Y.XmlText[]): void {
    let keepAt = 0;
    for (let i = 1; i < run.length; i++) if (run[i]!.length > run[keepAt]!.length) keepAt = i;
    const keep = run[keepAt]!;
    const wordsOf = (texts: readonly Y.XmlText[]) =>
      texts.flatMap((text) =>
        (text.toDelta() as Array<{ insert: string; attributes?: Record<string, unknown> }>).map((op) => {
          this.#look();
          return { insert: op.insert, attributes: { ...NO_MARKS, ...op.attributes } };
        }),
      );
    keep.applyDelta([...wordsOf(run.slice(0, keepAt)), { retain: keep.length }, ...wordsOf(run.slice(keepAt + 1))]);
    for (const text of run) if (text !== keep) text._item!.delete(this.#transaction);
  }
}

/** A part as the renewal reads it, in page order: `"body"` or a secret's ID, and the kinds its handles name. */
export type RenewalSource = { doc: string; kinds: HandleKinds };

/**
 * The handles each secret renews after a merge (section 5.7), by the plan
 * the editor's step runs, so both ends reach one handle: a handle a secret
 * before it in page order holds too, and a handle the public body holds as
 * the other kind. The body keeps its handles, since it owns a row while it
 * holds it. A part holding one handle as both kinds keeps it, and the
 * whole document's bounds refuse it as `invalid`, as a save does. A
 * renewed handle has no row of its own: its target and its label are its
 * old handle's. It runs on `clock`, which the plan looks at at each step
 * (ruling 77).
 */
export function renewals(sources: readonly RenewalSource[], clock: ApplyClock | number | null): Map<string, Map<string, string>> {
  return clocked(clock, () => renewalsOf(sources));
}

function renewalsOf(sources: readonly RenewalSource[]): Map<string, Map<string, string>> {
  const bodyKinds: HandleKinds = sources.find((s) => s.doc === "body")?.kinds ?? new Map();
  const secrets = sources
    .filter((s) => s.doc !== "body")
    .map((s) => {
      const other = [...s.kinds].filter(([h, k]) => [...(bodyKinds.get(h) ?? [])].some((b) => !k.has(b))).map(([h]) => h);
      return { id: s.doc, handles: new Set(s.kinds.keys()), other: new Set(other) };
    });
  return renewalPlan(secrets, lookAtClock);
}

/** The kinds, `"mention"` or `"pageLink"`, each handle of a part names, all a renewal reads of it. */
export function handleKinds(json: unknown): Map<string, Set<BlockLink["kind"]>> {
  const kinds = new Map<string, Set<BlockLink["kind"]>>();
  for (const block of linkBlocks(json, lookAtClock)) for (const link of block.links) kinds.set(link.handle, (kinds.get(link.handle) ?? new Set()).add(link.kind));
  return kinds;
}
