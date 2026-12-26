import { updateYFragment } from "y-prosemirror";
import type { BodyJson } from "#shared/editor/check.ts";
import { linkBlocks } from "#shared/editor/handles.ts";
import { renewalPlan } from "#shared/editor/renewal.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { LiveId } from "#shared/live/messages.ts";
import type { Queryable } from "../auth/tx.ts";
import { bodyImages, usableImages } from "../pages/images.ts";
import { linkRowsOf, planLabels } from "../pages/links.ts";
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
  /** The server's label of each handle, set on every mention of it. */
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

/** The empty paragraph a body with no block holds (D-261222-156). */
const EMPTY_BLOCK: Node = { type: "paragraph" };

/**
 * A part's JSON with a plan's corrections, and then, for a body left with
 * no block, the empty paragraph. The JSON passed the walk, so it is at
 * most 20 levels deep and the rewrite recurses.
 */
export function correctJson(json: BodyJson, plan: CorrectionPlan, body: boolean): Corrected {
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
      const marks = node.marks.map(relink).filter((m) => m !== null);
      if (marks.some((m, i) => m !== node.marks![i]) || marks.length !== node.marks.length) {
        out = { ...out, marks };
        if (marks.length === 0) delete out.marks;
      }
    }
    if (Array.isArray(node.content)) {
      const content = node.content.map(rewrite);
      if (content.some((c, i) => c !== node.content![i])) out = { ...out, content: content.filter((c) => c !== null) };
    }
    return out;
  };
  let out = rewrite(json as Node) as BodyJson;
  if (body && (out.content?.length ?? 0) === 0) {
    changed = true;
    out = { ...out, content: [EMPTY_BLOCK] };
  }
  return { json: out, changed, removed: { handles: [...removedHandles], images: [...removedImages] } };
}

/** A part an edit changed, as the corrections read it: `"body"` or a secret's ID, and its converted JSON. */
export type ChangedPart = { doc: string; json: BodyJson };

/**
 * Each changed part's corrections, read under the editor's scope in `tx`,
 * as a save reads them (`planLabels()` in server/pages/links.ts): a
 * mention whose handle has a row takes its row's label, one `links` names
 * takes `newLabel()` of its text and its target, which the editor reads,
 * and any other mention goes, a detached row with no label among them. A
 * page link whose new target the editor cannot read, or whose handle is a
 * labeled mention's row, loses its mark. An image neither the page uses
 * nor the page's budget holds, `ownerId` null for the DMs', goes.
 *
 * An image ID that is not a v4 UUID answers `invalid` before any query
 * (LIVE-ASTRA-06): the bounds' check that refuses it runs after the
 * corrections, and the image query casts every ID to `uuid`, so one such
 * ID would fail the transaction. A handle reaches no cast: it is only a
 * key, and only a `links` entry, already a UUID, gives one a target.
 */
export async function planCorrections(tx: Queryable, campaignId: string, pageId: string, ownerId: string | null, parts: readonly ChangedPart[], links: Readonly<Record<string, string>>): Promise<Map<string, CorrectionPlan> | "invalid"> {
  const images = [...new Set(parts.flatMap((part) => bodyImages(part.json)))];
  if (!images.every((id) => LiveId.safeParse(id).success)) return "invalid";
  const rows = await linkRowsOf(tx, campaignId, pageId);
  const { labels, refused } = await planLabels(
    tx,
    campaignId,
    rows,
    parts.map((part) => ({ secret: part.doc === "body" ? null : part.doc, doc: part.json })),
    links,
    new Set(),
  );
  const usable = await usableImages(tx, campaignId, pageId, ownerId, images);
  const refusedSet = new Set(refused);
  const out = new Map<string, CorrectionPlan>();
  for (const part of parts) {
    const dropMentions = new Set<string>();
    const unlink = new Set<string>();
    for (const block of linkBlocks(part.json)) for (const link of block.links) if (refusedSet.has(link.handle)) (link.kind === "mention" ? dropMentions : unlink).add(link.handle);
    const dropImages = new Set(bodyImages(part.json).filter((id) => !usable.has(id)));
    out.set(part.doc, { labels, dropMentions, unlink, dropImages });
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

/** A part as the renewal reads it, in page order: `"body"` or a secret's ID, and its JSON. */
export type RenewalSource = { doc: string; json: unknown };

/**
 * The handles each secret renews after a merge (section 5.7), by the plan
 * the editor's step runs, so both ends reach one handle: a handle a secret
 * before it in page order holds too, and a handle the public body holds as
 * the other kind. The body keeps its handles, since it owns a row while it
 * holds it. A part holding one handle as both kinds keeps it, and the
 * whole document's bounds refuse it as `invalid`, as a save does. A
 * renewed handle has no row of its own: its target and its label are its
 * old handle's.
 */
export function renewals(sources: readonly RenewalSource[]): Map<string, Map<string, string>> {
  const body = sources.find((s) => s.doc === "body");
  const bodyKinds = body === undefined ? new Map<string, Set<string>>() : kindsOf(body.json);
  const secrets = sources
    .filter((s) => s.doc !== "body")
    .map((s) => {
      const kinds = kindsOf(s.json);
      const other = [...kinds].filter(([h, k]) => [...(bodyKinds.get(h) ?? [])].some((b) => !k.has(b))).map(([h]) => h);
      return { id: s.doc, handles: new Set(kinds.keys()), other: new Set(other) };
    });
  return renewalPlan(secrets);
}

/** The kinds, `"mention"` or `"pageLink"`, each handle of a part names. */
function kindsOf(json: unknown): Map<string, Set<string>> {
  const kinds = new Map<string, Set<string>>();
  for (const block of linkBlocks(json)) for (const link of block.links) kinds.set(link.handle, (kinds.get(link.handle) ?? new Set()).add(link.kind));
  return kinds;
}
