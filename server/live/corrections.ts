import { Fragment, type NodeType } from "@tiptap/pm/model";
import { updateYFragment } from "y-prosemirror";
import type { BodyJson } from "#shared/editor/check.ts";
import { linkBlocks, type BlockLink } from "#shared/editor/handles.ts";
import { renewalPlan } from "#shared/editor/renewal.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { foldMarks } from "#shared/live/marks.ts";
import { LiveId } from "#shared/live/messages.ts";
import type { Queryable } from "../auth/tx.ts";
import { bodyImages, usableImages } from "../pages/images.ts";
import { linkRowsOf, planLabels, type LinkRow } from "../pages/links.ts";
import { type ApplyClock, clocked, lookAtClock } from "./conflicts.ts";
import { ROOM_ORIGIN, type Scratch } from "./scratch.ts";

/*
 * The server's corrections of a part (docs/design/m5-coediting.md, section
 * 5.7, Appendix L step 5): a mention's label set to the server's, a
 * mention no row or target labels removed, a refused page link turned to
 * its typed words, an image the page's budget cannot use removed, and a
 * handle another part holds renewed. Each is decided on the part's JSON,
 * as a save decides it, and written into the scratch as the room's own,
 * through y-prosemirror's `updateYFragment()` as the binding writes a
 * change, so the difference the room takes carries it to every device and
 * the structure walk holds over it. No client's text ever stands for a
 * mention: a refused one goes whole, never as its words (D-261206-46).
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

/** A part corrected: its JSON, whether anything changed, and the handles and image IDs it removed, which the sender's `update` names. */
export type Corrected = { json: BodyJson; changed: boolean; removed: { handles: string[]; images: string[] } };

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
 * the walk, so it is at most 20 levels deep and the rewrite recurses.
 */
export function correctJson(json: BodyJson, plan: CorrectionPlan): Corrected {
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
    if (node.type === "pageMention" && typeof node.attrs?.link === "string") {
      const handle = node.attrs.link;
      if (plan.dropMentions?.has(handle)) {
        changed = true;
        removedHandles.add(handle);
        return null;
      }
      // A renewed mention keeps the label of the row its new one copies.
      const fresh = plan.renew?.get(handle);
      const label = plan.labels?.get(handle);
      if (plan.labels !== undefined && label === undefined) {
        changed = true;
        removedHandles.add(handle);
        return null;
      }
      if (fresh === undefined && (label === undefined || label === node.attrs.text)) return node;
      changed = true;
      return { ...node, attrs: { ...node.attrs, link: fresh ?? handle, ...(label === undefined ? {} : { text: label }) } };
    }
    if (node.type === "image" && typeof node.attrs?.asset === "string" && plan.dropImages?.has(node.attrs.asset)) {
      changed = true;
      removedImages.add(node.attrs.asset);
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
  return { json: out, changed, removed: { handles: [...removedHandles], images: [...removedImages] } };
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
 */
export async function planCorrections(tx: Queryable, campaignId: string, pageId: string, ownerId: string | null, parts: readonly ChangedPart[], links: Readonly<Record<string, string>>, page: PageHandles): Promise<Map<string, CorrectionPlan> | "invalid"> {
  const images = [...new Set(parts.flatMap((part) => bodyImages(part.json)))];
  if (!images.every((id) => LiveId.safeParse(id).success)) return "invalid";
  const changedKinds = new Map(parts.map((part) => [part.doc, handleKinds(part.json)]));
  const editKinds = new Map<string, Set<string>>();
  for (const kinds of changedKinds.values()) for (const [handle, kind] of kinds) for (const k of kind) editKinds.set(handle, (editKinds.get(handle) ?? new Set()).add(k));
  if ([...editKinds.values()].some((kind) => kind.size > 1)) return "invalid";
  const stored = await linkRowsOf(tx, campaignId, pageId);
  const storedHandles = new Set(stored.map((r) => r.id));
  const rows: LinkRow[] = [...stored];
  for (const [id, handle] of page.unstored) {
    if (!storedHandles.has(id)) rows.push({ id, part: "body", secret: handle.secret, value: null, detachedAt: null, sentenceBytes: 0, label: handle.label, labelBytes: 0, marksBytes: 0 });
  }
  const { labels, refused } = await planLabels(
    tx,
    campaignId,
    rows,
    parts.map((part) => ({ secret: part.doc === "body" ? null : part.doc, doc: part.json })),
    links,
    new Set(),
  );
  const usable = await usableImages(tx, campaignId, pageId, ownerId, images);
  const renew = renewals(page.order.map((doc) => ({ doc, kinds: changedKinds.get(doc) ?? page.unchanged.get(doc) ?? new Map() })), null);
  const refusedSet = new Set(refused);
  const out = new Map<string, CorrectionPlan>();
  for (const part of parts) {
    const dropMentions = new Set<string>();
    const unlink = new Set<string>();
    for (const block of linkBlocks(part.json)) for (const link of block.links) if (refusedSet.has(link.handle)) (link.kind === "mention" ? dropMentions : unlink).add(link.handle);
    const dropImages = new Set(bodyImages(part.json).filter((id) => !usable.has(id)));
    out.set(part.doc, { labels, dropMentions, unlink, dropImages, ...(renew.has(part.doc) ? { renew: renew.get(part.doc)! } : {}) });
  }
  const byHandle = new Map(rows.map((r) => [r.id, r]));
  for (const [doc, renewed] of renew) {
    if (out.has(doc)) continue;
    const partLabels = new Map<string, string>();
    for (const [handle, kind] of page.unchanged.get(doc) ?? []) {
      const label = byHandle.get(handle)?.label;
      if (kind.has("mention") && typeof label === "string") partLabels.set(handle, label);
    }
    out.set(doc, { labels: partLabels, renew: renewed });
  }
  return out;
}

/**
 * Writes a corrected part into its scratch as the room's own change, with
 * `meta`, y-prosemirror's map of the scratch's types to the nodes its
 * conversion made, so only what differs is written.
 */
export function writeCorrected(scratch: Scratch, meta: Parameters<typeof updateYFragment>[3], json: BodyJson): void {
  const node = editorSchema.nodeFromJSON(json);
  scratch.ydoc.transact(() => updateYFragment(scratch.ydoc, scratch.fragment, node, meta), ROOM_ORIGIN);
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
  for (const block of linkBlocks(json)) for (const link of block.links) kinds.set(link.handle, (kinds.get(link.handle) ?? new Set()).add(link.kind));
  return kinds;
}
