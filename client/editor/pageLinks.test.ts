import assert from "node:assert/strict";
import { test } from "node:test";
import { getSchema, type Editor } from "@tiptap/core";
import { DOMParser } from "@tiptap/pm/model";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { editorExtensions, HoardImage } from "#shared/editor/extensions.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { bodyElements } from "../components/bodyElements.ts";
import { WORD_MS } from "./composing.ts";
import { LinkView } from "./linkView.ts";
import { decorate, DrawnLinks, linkExtensions, MentionMenuStore, pageParser, storeLabels } from "./pageLinks.ts";

/*
 * Where a page link's Status mark stands (docs/design/m3-pages.md, section
 * 5.7): once, after its last words, in the editor and in the body drawn
 * before it alike. A name or a line break in the link holds no mark
 * (D-261225-27), so the link's words are texts of their own on either side.
 * Below it, how the editor finds a link again in its own page.
 */

const A = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
const B = "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
const DEAD = "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f";
const target = { pageId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", title: "Mira Vell", type: "person" as const, status: "dead", cover: null, part: "body" };
const LINKS = { [A]: target, [B]: target };

const p = (...content: unknown[]) => ({ type: "paragraph", content });
const text = (t: string, link?: string) => ({ type: "text", text: t, ...(link === undefined ? {} : { marks: [{ type: "pageLink", attrs: { link } }] }) });
const bold = (t: string, link: string) => ({ type: "text", text: t, marks: [{ type: "bold" }, { type: "pageLink", attrs: { link } }] });
const name = (marks?: unknown[]) => ({ type: "pageMention", attrs: { link: DEAD, text: "Bree" }, ...(marks === undefined ? {} : { marks }) });
const br = { type: "hardBreak" };

/** A body's words as the editor draws them, a slash for a line break and a dagger where a Status mark stands. */
function inEditor(content: unknown[]): string {
  const doc = editorSchema.nodeFromJSON({ type: "doc", content });
  const marks = decorate(doc, new LinkView(LINKS, (id) => id))
    .find()
    .filter((d) => d.from === d.to)
    .map((d) => d.from);
  let out = "";
  let from = 0;
  const words = (to: number) => doc.textBetween(from, to, "\n", (leaf) => (leaf.type.name === "hardBreak" ? "/" : String(leaf.attrs.text)));
  for (const at of marks.sort((a, b) => a - b)) {
    out += `${words(at)}†`;
    from = at;
  }
  return out + words(doc.content.size);
}

/** The same words as the body drawn before the editor holds them, less the line break it adds after a last item that is no text. */
function inBody(content: unknown[]): string {
  return renderToStaticMarkup(createElement("div", null, bodyElements({ type: "doc", content }, { links: LINKS, campaignId: "camp" })))
    .replace(/<span class="hoard-link-mark">.*?<\/svg><span class="hoard-sr">[^<]*<\/span><\/span>/g, "†")
    .replace(/<br\/><\/p>/g, "</p>")
    .replace(/<\/p><p>/g, "\n")
    .replace(/<br\/>/g, "/")
    .replace(/<[^>]+>/g, "");
}

test("a page link's Status mark stands once, after its last words, over a name or a line break in it, in the editor and in the body drawn before it alike", () => {
  const cases: Array<[string, unknown[], string]> = [
    ["over a name", [p(text("At "), text("the old ", A), name(), text(" gate", A), text(", at dusk"))], "At the old Bree gate†, at dusk"],
    ["over a line break", [p(text("the old", A), br, text("gate", A))], "the old/gate†"],
    ["over names and line breaks in a row, into bold", [p(text("the old ", A), name(), br, name(), bold(" gate", A), text("."))], "the old Bree/Bree gate†."],
    ["over two names apart", [p(text("the ", A), name(), text(" and ", A), name(), text(" gate", A))], "the Bree and Bree gate†"],
    ["not over a name after its last words", [p(text("the gate ", A), name(), text(" keeps"))], "the gate †Bree keeps"],
    ["not over a line break at the line's end", [p(text("the gate", A), br, name())], "the gate†/Bree"],
    ["not over other words", [p(text("the old", A), text(" and "), text("gate", A))], "the old† and gate†"],
    ["not into another link", [p(text("the old ", A), name(), text(" gate", B))], "the old †Bree gate†"],
    ["not into the next paragraph", [p(text("the old", A), br), p(name(), text(" gate", A))], "the old†/\nBree gate†"],
    ["over a name stored with the link's mark", [p(text("the old ", A), name([{ type: "pageLink", attrs: { link: A } }]), text(" gate", A))], "the old Bree gate†"],
  ];
  for (const [what, content, expected] of cases) {
    assert.equal(inEditor(content), expected, `${what}, in the editor`);
    assert.equal(inBody(content), expected, `${what}, in the body`);
  }
});

test("the editor reads its own page back with none of the rules that make a link, a name or a picture of a paste", () => {
  const view = new LinkView(LINKS, (id) => id);
  const schema = getSchema([
    ...editorExtensions.filter((e) => e.name !== "pageMention" && e.name !== "pageLink" && e.name !== "image"),
    ...linkExtensions({ store: new MentionMenuStore(), view, calls: {} as never, canCreate: false, audience: "dms", actions: { open: () => undefined, previews: null } }),
    HoardImage.extend({ parseHTML: () => [{ tag: "img" }] }),
  ]);
  const names = new Set(["pageLink", "pageMention", "image"]);
  const makes = (parser: DOMParser) => parser.rules.flatMap((rule) => [rule.mark, "node" in rule ? rule.node : undefined]).filter((name) => name !== undefined && names.has(name));
  assert.deepEqual(makes(DOMParser.fromSchema(schema)).sort(), ["image", "pageLink", "pageMention"], "a paste has a rule for each");
  assert.deepEqual(makes(pageParser(schema, new DrawnLinks())), []);
});

test("an element's sign finds the link it was drawn for in its own editor alone, and says nothing of the link's handle", () => {
  const element = () => {
    const attributes = new Map<string, string>();
    return { attributes, setAttribute: (name: string, value: string) => void attributes.set(name, value), getAttribute: (name: string) => attributes.get(name) ?? null };
  };
  const [one, copy, other, foreign] = [element(), element(), element(), element()];
  const drawn = new DrawnLinks();
  drawn.sign(one, A);
  drawn.sign(copy, A);
  drawn.sign(other, B);
  assert.deepEqual([one, copy, other, foreign].map((el) => drawn.handleOf(el)), [A, A, B, undefined]);
  assert.ok(![...one.attributes.values()].some((value) => value.includes(A)));
  foreign.setAttribute("data-drawn", A);
  assert.equal(drawn.handleOf(foreign), undefined);
  assert.equal(new DrawnLinks().handleOf(one), undefined);
});

test("a stored label waits for the word being put together, and the newest one is set then", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = new LinkView(LINKS, (id) => id);
  let state = EditorState.create({ doc: editorSchema.nodeFromJSON({ type: "doc", content: [p(text("Ask "), name())] }) });
  const pm = { composing: true, isDestroyed: false, dom: new EventTarget(), dispatch: (tr: Transaction) => void (state = state.apply(tr)) };
  const editor = {
    isDestroyed: false,
    view: pm,
    get state() {
      return state;
    },
  } as unknown as Editor;
  const label = () => String(state.doc.firstChild!.lastChild!.attrs.text);
  view.setLabels({ [DEAD]: "Bree Tanner" });
  storeLabels(editor, view);
  view.setLabels({ [DEAD]: "The Harbormaster" });
  storeLabels(editor, view);
  assert.equal(label(), "Bree");
  pm.composing = false;
  view.setLabels({ [DEAD]: "Corin" });
  storeLabels(editor, view);
  assert.equal(label(), "Corin", "at once when no word is being put together");
  t.mock.timers.tick(WORD_MS);
  assert.equal(label(), "Corin", "and one that waited never puts an older label back");
});
