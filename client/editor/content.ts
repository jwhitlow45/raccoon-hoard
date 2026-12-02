import type { Editor, JSONContent } from "@tiptap/core";
import type { BodyJson } from "#shared/editor/check.ts";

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
  return body as JSONContent;
}

/** Writes an address as a link at the cursor, for a link made with nothing selected. */
export function insertLinkedAddress(editor: Editor, href: string): boolean {
  const node: JSONContent = { type: "text", text: href, marks: [{ type: "link", attrs: { href } }] };
  return editor.chain().focus().insertContent(node).run();
}

/** **Add text**: an empty paragraph at the end of the body, with the cursor in it. */
export function addTextAtEnd(editor: Editor): boolean {
  const end = editor.state.doc.content.size;
  const paragraph: JSONContent = { type: "paragraph" };
  const done = editor
    .chain()
    .insertContentAt(end, paragraph)
    .focus(end + 1)
    .scrollIntoView()
    .run();
  // TipTap focuses on the next frame. The button took the focus, so the editor takes it back now, and typing that follows lands there.
  if (done) editor.view.focus();
  return done;
}
