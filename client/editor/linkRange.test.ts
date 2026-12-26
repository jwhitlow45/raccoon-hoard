import assert from "node:assert/strict";
import { test } from "node:test";
import { Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { editorSchema } from "#shared/editor/schema.ts";
import { joinLinks, linkRange, linkWords, selectLink } from "./linkRange.ts";

/*
 * A link reads as one over a name or a line break in it, which hold no
 * mark (D-261225-27): from the cursor in any of its words, for **Remove**
 * and a new address, and in a paste of its copy.
 */

const A = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
const B = "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
const C = "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f";
const { pageLink, link } = { pageLink: editorSchema.marks.pageLink!, link: editorSchema.marks.link! };

const text = (t: string, handle?: string) => ({ type: "text", text: t, ...(handle === undefined ? {} : { marks: [{ type: "pageLink", attrs: { link: handle } }] }) });
const outside = (t: string, href: string) => ({ type: "text", text: t, marks: [{ type: "link", attrs: { href } }] });
const bold = (t: string, handle: string) => ({ type: "text", text: t, marks: [{ type: "bold" }, { type: "pageLink", attrs: { link: handle } }] });
const name = { type: "pageMention", attrs: { link: "a7b8c9d0-e1f2-4a3b-8c4d-5e6f7a8b9c0d", text: "Bree" } };
const br = { type: "hardBreak" };
const line = (...content: unknown[]) => editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content }] });
const words = (doc: ProseMirrorNode, range: { from: number; to: number } | null) => (range === null ? null : doc.textBetween(range.from, range.to, "\n", (leaf) => (leaf.type.name === "hardBreak" ? "/" : "Bree")));

/** The words of the link found with the cursor right after `before`, which is all the line's text up to there. */
function at(doc: ProseMirrorNode, before: string, type = pageLink): string | null {
  for (let pos = 1; pos < doc.content.size; pos++) if (words(doc, { from: 1, to: pos }) === before) return words(doc, linkRange(doc.resolve(pos), type));
  throw new Error(`no place after ${before}`);
}

test("a link at the cursor runs from its first words to its last, over each name and line break with more of it after", () => {
  const over = line(text("At "), text("the old ", A), name, bold(" gate", A), text(", at dusk"));
  for (const before of ["At the", "At the old Bree ga", "At ", "At the old Bree gate"]) assert.equal(at(over, before), "the old Bree gate", before);
  for (const before of ["A", "At the old Bree gate, at"]) assert.equal(at(over, before), null, before);
  const row = line(text("the", A), br, name, br, text("gate", A), br, name, text(" keeps"));
  for (const before of ["th", "the/Bree/ga"]) assert.equal(at(row, before), "the/Bree/gate", "not over what stands after its last words");
  const two = line(text("the ", A), name, text(" gate", B), text(" and "), text("the docks", A));
  assert.equal(at(two, "th"), "the ", "not into another link");
  assert.equal(at(two, "the Bree ga"), " gate");
  assert.equal(at(two, "the Bree gate and the"), "the docks", "nor over other words to more of the same link");
  const web = line(outside("the ", "https://example.com/a"), name, outside(" gate", "https://example.com/a"), br, outside("docks", "https://example.com/b"));
  assert.equal(at(web, "the Bree g", link), "the Bree gate", "an outside link too, to one address");
  assert.equal(at(web, "th"), null, "and only a link of the kind asked for");
});

test("a link's words from any of them are all of its words, the names in it and a space for a line break", () => {
  const doc = line(text("At "), text("the old ", A), name, text(" gate", A), br, text("by the sea", A), text(", at dusk"));
  for (const pos of [5, 16, 24]) assert.equal(linkWords(doc.resolve(pos), pageLink), "the old Bree gate by the sea", String(pos));
  assert.equal(linkWords(doc.resolve(2), pageLink), "");
});

test("the whole link at the cursor is selected, and a selection that reaches past it stays", () => {
  const doc = line(text("At "), text("the old ", A), name, text(" gate", A), text(", at dusk"));
  const selected = (from: number, to: number) => {
    const { tr } = EditorState.create({ doc, selection: TextSelection.create(doc, from, to) });
    selectLink(tr, pageLink);
    return words(tr.doc, tr.selection);
  };
  assert.equal(selected(6, 6), "the old Bree gate");
  assert.equal(selected(6, 15), "the old Bree gate", "from a selection inside it, over the name");
  assert.equal(selected(2, 6), "t th", "a selection from before the link");
  assert.equal(selected(6, 20), "e old Bree gate, ", "and one that ends after it");
});

test("a pasted link whose words came as several texts takes one handle, and words, another page or a new paragraph between them keep links apart", () => {
  const pages = new Map([[A, "mira"], [B, "mira"], [C, "gate"]]);
  const pasted = (...content: unknown[]) => {
    const doc = editorSchema.nodeFromJSON({ type: "doc", content });
    const slice = joinLinks(new Slice(doc.content, 1, 1), (handle) => pages.get(handle) ?? null);
    assert.deepEqual([slice.openStart, slice.openEnd], [1, 1]);
    const out: string[] = [];
    slice.content.descendants((node) => {
      const handle = node.marks.find((m) => m.type === pageLink)?.attrs.link;
      if (node.isInline) out.push(`${node.text ?? node.type.name}:${handle === A ? "A" : handle === B ? "B" : handle === C ? "C" : "-"}${node.marks.length > 1 ? " bold" : ""}`);
      return true;
    });
    return out;
  };
  const p = (...content: unknown[]) => ({ type: "paragraph", content });
  assert.deepEqual(pasted(p(text("the old ", A), name, bold(" gate", B))), ["the old :A", "pageMention:-", " gate:A bold"]);
  assert.deepEqual(pasted(p(text("the", A), br, text("gate", B))), ["the:A", "hardBreak:-", "gate:A"]);
  assert.deepEqual(pasted(p(text("the", A), text(" and "), text("gate", B))), ["the:A", " and :-", "gate:B"]);
  assert.deepEqual(pasted(p(text("the ", A), name, text(" gate", C))), ["the :A", "pageMention:-", " gate:C"]);
  assert.deepEqual(pasted(p(text("the", A)), p(text("gate", B))), ["the:A", "gate:B"]);
});
