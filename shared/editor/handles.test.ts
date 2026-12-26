import assert from "node:assert/strict";
import { test } from "node:test";
import { checkBody } from "./check.ts";
import { bodyHandles, linkBlocks, unlinkHandles } from "./handles.ts";

/*
 * A body's links read in document order (docs/design/m3-pages.md, section
 * 5.7): each mention as its stored text, each page link over its words
 * however many text nodes hold them, wherever the block sits, and the
 * links a save refused turned into plain text.
 */

const A = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
const B = "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
const C = "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f";
const D = "6c1f8f3d-2e4b-4d9f-8a32-8b7c6d5e4f30";
const doc = (...content: unknown[]) => ({ type: "doc", content });
const p = (...content: unknown[]) => ({ type: "paragraph", content });
const text = (t: string, ...marks: unknown[]) => (marks.length > 0 ? { type: "text", text: t, marks } : { type: "text", text: t });
const mention = (link: string, t: string, marks?: unknown[]) => ({ type: "pageMention", attrs: { link, text: t }, ...(marks ? { marks } : {}) });
const pageLink = (link: string) => ({ type: "pageLink", attrs: { link } });

test("a block reads its mentions as their text and its line breaks as spaces, each link at its words", () => {
  const blocks = linkBlocks(doc(p(text("Ask "), mention(A, "Mira Vell"), { type: "hardBreak" }, text("at "), text("the old", pageLink(B)), text(" docks", pageLink(B), { type: "bold" }), text("."))));
  assert.deepEqual(blocks, [
    {
      text: "Ask Mira Vell at the old docks.",
      links: [
        { handle: A, kind: "mention", from: 4, to: 13 },
        { handle: B, kind: "pageLink", from: 17, to: 30 },
      ],
    },
  ]);
});

test("blocks come in document order from lists, check items, quotes and table cells, and a block without a link is left out", () => {
  const body = doc(
    p(text("nothing here")),
    { type: "bulletList", content: [{ type: "listItem", content: [p(mention(A, "first"))] }] },
    { type: "taskList", content: [{ type: "taskItem", attrs: { checked: false }, content: [p(text("second", pageLink(B)))] }] },
    { type: "blockquote", content: [{ type: "heading", attrs: { level: 2 }, content: [mention(C, "third")] }] },
    { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [p(mention(A, "again"))] }] }] },
  );
  assert.deepEqual(
    linkBlocks(body).map((b) => b.text),
    ["first", "second", "third", "again"],
  );
  assert.deepEqual(bodyHandles(body), [A, B, C], "each handle once, where it first appears");
});

test("a page link goes on over a mention or a line break to more words of its own, and ends at the last of them (D-261225-27)", () => {
  const br = { type: "hardBreak" };
  const links = (...content: unknown[]) =>
    linkBlocks(doc(p(...content)))
      .flatMap((b) => b.links.map((l) => [l.handle, b.text.slice(l.from, l.to)]))
      .filter(([handle]) => handle !== C);
  assert.deepEqual(links(text("At "), text("the old ", pageLink(A)), mention(C, "Bree"), text(" gate", pageLink(A)), text(".")), [[A, "the old Bree gate"]]);
  assert.deepEqual(links(text("the ", pageLink(A)), mention(C, "Bree"), br, mention(C, "Mira"), text("gate", pageLink(A), { type: "bold" }), br, mention(C, "Bree")), [[A, "the Bree Miragate"]], "over several, and not over what stands after its last words");
  assert.deepEqual(links(text("the ", pageLink(A)), mention(C, "Bree"), text(" keeps")), [[A, "the "]]);
  assert.deepEqual(links(text("the ", pageLink(A)), mention(C, "Bree"), text(" gate", pageLink(B))), [[A, "the "], [B, " gate"]], "not into another link");
  // The line for a refused link names all of its words.
  assert.deepEqual(unlinkHandles(doc(p(text("the old ", pageLink(A)), mention(C, "Bree"), text(" gate", pageLink(A)))), new Set([A])).words, ["the old Bree gate"]);
});

test("the same page link split by another link is two links, and a page link on a mention is its own link beside the mention's", () => {
  const blocks = linkBlocks(doc(p(text("a", pageLink(A)), text("b"), text("c", pageLink(A)), mention(B, "Mira", [pageLink(C)]))));
  assert.deepEqual(blocks[0]?.links, [
    { handle: A, kind: "pageLink", from: 0, to: 1 },
    { handle: A, kind: "pageLink", from: 2, to: 3 },
    { handle: C, kind: "pageLink", from: 3, to: 7 },
    { handle: B, kind: "mention", from: 3, to: 7 },
  ]);
});

test("refused links become plain text with their other marks, the line names each once, and the body still passes the check", () => {
  const body = doc(p(text("Ask "), mention(A, "Mira Vell", [{ type: "bold" }]), text(" at "), text("the docks", pageLink(B), { type: "italic" }), text(" and "), mention(C, "Corin"), text(" and "), mention(A, "Mira Vell"), text(" of "), text("Saltmere", pageLink(D))));
  const { doc: after, words } = unlinkHandles(body, new Set([A, B]));
  assert.deepEqual(words, ["Mira Vell", "the docks"]);
  assert.deepEqual(after, doc(p(text("Ask "), text("Mira Vell", { type: "bold" }), text(" at "), text("the docks", { type: "italic" }), text(" and "), mention(C, "Corin"), text(" and "), text("Mira Vell"), text(" of "), text("Saltmere", pageLink(D)))));
  const checked = checkBody(after);
  assert.ok(checked.ok);
  assert.deepEqual(bodyHandles(checked.doc), [C, D]);
  // Nothing refused, nothing changed.
  assert.deepEqual(unlinkHandles(body, new Set()), { doc: body, words: [] });
});

test("anything that is no body reads as no links, and never throws", () => {
  for (const value of [null, 7, "doc", [], { type: "doc", content: "x" }, { type: "doc", content: [{ type: "paragraph", content: [null, 3, { type: "pageMention" }] }] }]) {
    assert.doesNotThrow(() => linkBlocks(value));
    assert.doesNotThrow(() => unlinkHandles(value, new Set([A])));
  }
  assert.deepEqual(bodyHandles(null), []);
});
