import type { Mark, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import { renewalPlan as plan, renewedHandle, sha256 } from "#shared/editor/renewal.ts";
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

// The handle and its plan live in shared/editor/renewal.ts, so the server reaches the handle the editor does. The tests and the browser tests import them from here.
export { renewedHandle, sha256 };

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
