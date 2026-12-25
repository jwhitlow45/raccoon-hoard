import type { Editor, JSONContent, Range } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { BodyJson } from "#shared/editor/check.ts";
import { firstPageLinks } from "#shared/editor/handles.ts";

/*
 * Every TipTap content call in the app, and each takes JSON
 * (docs/design/m3-pages.md, section 5.4, OPUS-11). TipTap reads a string
 * as HTML through `DOMParser`, the empty string included, and Trusted
 * Types refuses that under the Content Security Policy, so a string here
 * would break the editor on every page and is a type error instead: each
 * function takes an object. client/editor/contentSource.test.ts checks that
 * no other file makes a content call.
 */

/** The body an editor starts from, as its `content` option. Never left out, since TipTap's default is the empty string. */
export function startingContent(body: BodyJson): JSONContent {
  return firstPageLinks(body) as JSONContent;
}

/** Writes an address as a link at the cursor, for a link made with nothing selected. */
export function insertLinkedAddress(editor: Editor, href: string): boolean {
  const node: JSONContent = { type: "text", text: href, marks: [{ type: "link", attrs: { href } }] };
  return editor.chain().focus().insertContent(node).run();
}

/** A page's title at the cursor as a page link with a new handle, from the link field with nothing selected (section 5.7). */
export function insertLinkedPage(editor: Editor, title: string, link: string): boolean {
  const node: JSONContent = { type: "text", text: title, marks: [{ type: "pageLink", attrs: { link } }] };
  return editor.chain().focus().insertContent(node).run();
}

/**
 * A mention over the trigger and the text typed after it, then a space,
 * as TipTap's own mention inserts one, a space already there taken in
 * (section 5.7).
 */
export function insertMention(editor: Editor, range: Range, attrs: { link: string; text: string }, opts: { late?: boolean } = {}): boolean {
  const to = editor.state.doc.resolve(range.to).nodeAfter?.text?.startsWith(" ") ? range.to + 1 : range.to;
  const content: JSONContent[] = [
    { type: "pageMention", attrs },
    { type: "text", text: " " },
  ];
  // A mention that lands after the writer typed on, as a page made from the create row does, leaves the cursor where they are.
  if (opts.late) return editor.chain().insertContentAt({ from: range.from, to }, content, { updateSelection: false }).run();
  return editor.chain().focus().insertContentAt({ from: range.from, to }, content).run();
}

/**
 * A range of the document followed through every change made after it,
 * for an answer that comes late, as a page made from the create row: it
 * answers where that text is now, or null once the text itself changed,
 * so the answer lands on the trigger it was asked for and never on what
 * was typed since (M3E-ASTRA-04).
 */
export function followRange(editor: Editor, range: Range): { now: () => Range | null; stop: () => void } {
  const text = editor.state.doc.textBetween(range.from, range.to, "\n", "\ufffc");
  let from = range.from;
  let to = range.to;
  let gone = false;
  const follow = ({ transaction }: { transaction: { mapping: { mapResult: (pos: number, assoc?: number) => { pos: number; deleted: boolean } } } }) => {
    // Text typed right after the range stays out of it, and text typed right before it moves it on.
    const start = transaction.mapping.mapResult(from, 1);
    const end = transaction.mapping.mapResult(to, -1);
    gone ||= start.deleted || end.deleted;
    from = start.pos;
    to = end.pos;
  };
  editor.on("transaction", follow);
  return {
    now: () => (gone || from > to || editor.state.doc.textBetween(from, to, "\n", "\ufffc") !== text ? null : { from, to }),
    stop: () => editor.off("transaction", follow),
  };
}

/**
 * **Remove image**, for a save held because the page cannot use an image
 * (docs/design/m4b-images.md, section 5.7): every image of the given IDs
 * goes from the body in one change, which the next save carries.
 */
export function removeImages(editor: Editor, ids: ReadonlySet<string>): boolean {
  const { state } = editor;
  const found: Array<[number, number]> = [];
  state.doc.descendants((node, pos) => {
    if (node.type.name !== "image") return !node.isTextblock;
    if (ids.has(String(node.attrs.asset))) found.push([pos, pos + node.nodeSize]);
    return false;
  });
  if (found.length === 0) return false;
  const tr = state.tr;
  for (const [from, to] of found.reverse()) tr.delete(from, to);
  editor.view.dispatch(tr);
  return true;
}

/**
 * The handles of `handles` that a mention in `doc` holds: the refused
 * links the editor holds the save for, since no client turns a mention
 * into text (docs/design/m4-audiences.md, section 5.11, D-261206-46).
 */
export function mentionsOf(doc: ProseMirrorNode, handles: readonly string[]): Set<string> {
  const wanted = new Set(handles);
  const found = new Set<string>();
  doc.descendants((node) => {
    if (node.type.name === "pageMention" && wanted.has(String(node.attrs.link))) found.add(String(node.attrs.link));
    return !node.isLeaf;
  });
  return found;
}

/** The handles a `400 link_refused` names. */
export function refusedHandles(detail: Readonly<Record<string, unknown>>): string[] {
  return Array.isArray(detail.links) ? detail.links.filter((h): h is string => typeof h === "string") : [];
}

/** **Remove link**: deletes each mention of the refused handles, which the next save then leaves out. */
export function removeMentions(editor: Editor, handles: ReadonlySet<string>): boolean {
  const { state } = editor;
  const found: Array<[number, number]> = [];
  state.doc.descendants((node, pos) => {
    if (node.type.name === "pageMention" && handles.has(String(node.attrs.link))) found.push([pos, pos + node.nodeSize]);
    return !node.isLeaf;
  });
  if (found.length === 0) return false;
  const tr = state.tr;
  for (const [from, to] of found.reverse()) tr.delete(from, to);
  editor.view.dispatch(tr);
  return true;
}

/** Whether the top-level block is an empty line, which waits for whatever comes next. */
export function isEmptyLine(node: ProseMirrorNode | null | undefined): boolean {
  return node?.type.name === "paragraph" && node.content.size === 0;
}

/** Whether the body ends in text of the page's own, which a letter typed at its end goes on with. */
export function endsInText(doc: ProseMirrorNode): boolean {
  const last = doc.lastChild;
  return last !== null && !last.isAtom && last.type.name !== "secret" && last.type.name !== "table";
}

/** **Add text**: an empty paragraph at the end of the body, with the cursor in it. One that stands there already is used, or a new page would begin with an empty line. */
export function addTextAtEnd(editor: Editor): boolean {
  const { doc } = editor.state;
  const waits = isEmptyLine(doc.lastChild);
  const end = doc.content.size - (waits ? doc.lastChild!.nodeSize : 0);
  const paragraph: JSONContent = { type: "paragraph" };
  const chain = editor.chain();
  const done = (waits ? chain : chain.insertContentAt(end, paragraph))
    .focus(end + 1)
    .scrollIntoView()
    .run();
  // TipTap focuses on the next frame. The button took the focus, so the editor takes it back now, and typing that follows lands there.
  if (done) editor.view.focus();
  return done;
}
