import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { editorSchema } from "#shared/editor/schema.ts";
import { bodyElements } from "../components/bodyElements.ts";
import { LinkView } from "./linkView.ts";
import { decorate } from "./pageLinks.ts";

/*
 * Where a page link's Status mark stands (docs/design/m3-pages.md, section
 * 5.7): once, after its last words, in the editor and in the body drawn
 * before it alike. A name or a line break in the link holds no mark
 * (D-261225-27), so the link's words are texts of their own on either side.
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
