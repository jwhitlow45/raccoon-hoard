import assert from "node:assert/strict";
import { test } from "node:test";
import { Transform } from "@tiptap/pm/transform";
import { editorSchema, schemaShape } from "./schema.ts";

/*
 * The editor's schema pinned node by node, mark by mark and attribute by
 * attribute (docs/design/m3-pages.md, section 5.4, Appendix C), so a TipTap
 * update that adds a node, a mark or an attribute fails here until it is
 * bounded on purpose in check.ts. client/editor/schema.test.ts holds the
 * editor's own schema to the same shape.
 */

const block = { group: "block", inline: false, atom: false, marks: null, attrs: {} };
const plain = { group: "", inline: false, atom: false, marks: null, attrs: {} };

/** Appendix C's schema. */
const PINNED = {
  nodes: {
    // A DM's document holds its secrets at the top level alone (docs/design/m4-audiences.md, section 5.9).
    doc: { ...plain, content: "(block | secret)+" },
    paragraph: { ...block, content: "inline*" },
    blockquote: { ...block, content: "block+" },
    bulletList: { ...block, group: "block list", content: "listItem+" },
    orderedList: { ...block, group: "block list", content: "listItem+", attrs: { start: 1 } },
    listItem: { ...plain, content: "paragraph block*" },
    taskList: { ...block, group: "block list", content: "taskItem+" },
    taskItem: { ...plain, content: "paragraph block*", attrs: { checked: false } },
    heading: { ...block, content: "inline*", attrs: { level: 1 } },
    horizontalRule: { ...block, content: "" },
    hardBreak: { ...plain, group: "inline", inline: true, content: "" },
    text: { ...plain, group: "inline", content: "" },
    table: { ...block, content: "tableRow+" },
    tableRow: { ...plain, content: "(tableCell | tableHeader)*" },
    tableHeader: { ...plain, content: "block+", attrs: { colspan: 1, rowspan: 1, colwidth: null } },
    tableCell: { ...plain, content: "block+", attrs: { colspan: 1, rowspan: 1, colwidth: null } },
    pageMention: { ...plain, group: "inline", inline: true, atom: true, content: "", attrs: { link: null, text: null } },
    image: { ...block, atom: true, content: "", attrs: { asset: null, alt: "" } },
    secret: { ...plain, group: "secret", content: "block+", attrs: { id: null } },
  },
  marks: {
    bold: { excludes: null, attrs: {} },
    italic: { excludes: null, attrs: {} },
    link: { excludes: null, attrs: { href: null } },
    pageLink: { excludes: "link pageLink", attrs: { link: null } },
  },
};

test("the schema both sides build from shared/editor/extensions.ts is Appendix C's, node by node, mark by mark and attribute by attribute", () => {
  const shape = schemaShape(editorSchema);
  assert.deepEqual(Object.keys(shape.nodes).sort(), Object.keys(PINNED.nodes).sort());
  assert.deepEqual(Object.keys(shape.marks).sort(), Object.keys(PINNED.marks).sort());
  for (const [name, node] of Object.entries(PINNED.nodes)) assert.deepEqual(shape.nodes[name], node, name);
  for (const [name, mark] of Object.entries(PINNED.marks)) assert.deepEqual(shape.marks[name], mark, name);
});

test("a page link and an outside link never mark the same text, either way round (Appendix C)", () => {
  const text = (marks: unknown[]) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Mira", marks }] }] });
  const link = { type: "link", attrs: { href: "https://example.com/" } };
  const pageLink = { type: "pageLink", attrs: { link: "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f" } };
  for (const marks of [[link, pageLink], [pageLink, link]]) assert.throws(() => editorSchema.nodeFromJSON(text(marks)).check(), JSON.stringify(marks));
  assert.doesNotThrow(() => editorSchema.nodeFromJSON(text([pageLink])).check());
});

test("a page link set over linked words takes the old one's place, and undone gives it back", () => {
  const link = (handle: string) => editorSchema.marks.pageLink!.create({ link: handle });
  const [old, chosen] = [link("5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f"), link("0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b")];
  const words = editorSchema.node("doc", null, [editorSchema.node("paragraph", null, [editorSchema.text("docks", [old])])]);
  const tr = new Transform(words).addMark(1, 6, chosen);
  assert.deepEqual(tr.doc.nodeAt(1)?.marks, [chosen]);
  assert.ok(tr.steps[0]!.invert(words).apply(tr.doc).doc?.eq(words));
});

test("the server's schema reads no pasted mention, page link or picture, so only the client's, which makes each a new handle or an image to add, can", () => {
  assert.deepEqual(editorSchema.nodes.pageMention?.spec.parseDOM ?? [], []);
  assert.deepEqual(editorSchema.marks.pageLink?.spec.parseDOM ?? [], []);
  assert.deepEqual(editorSchema.nodes.image?.spec.parseDOM ?? [], []);
});

test("an image is a block a writer may drag, and its ID has no default, so a node made without one is refused (docs/design/m4b-images.md, section 1)", () => {
  const image = editorSchema.nodes.image!;
  assert.equal(image.spec.draggable, true);
  assert.equal(image.isBlock, true);
  assert.ok(image.spec.attrs?.asset && !("default" in image.spec.attrs.asset), "the ID is required");
  assert.throws(() => image.create({ alt: "x" }), /asset/);
  assert.doesNotThrow(() => editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph" }, { type: "image", attrs: { asset: "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f", alt: "" } }] }] }] }).check());
});

test("the schema loads with no DOM, as the server needs", () => {
  assert.equal(typeof (globalThis as { document?: unknown }).document, "undefined");
  assert.ok(editorSchema.nodes.doc);
});

/** The attributes a node's first parse rule reads from an element, as ProseMirror's parser asks for them when HTML is pasted. */
function parsed(node: string, attrs: Record<string, string>): unknown {
  const rule = editorSchema.nodes[node]?.spec.parseDOM?.at(-1);
  assert.ok(rule && "tag" in rule && rule.getAttrs, node);
  const element = { getAttribute: (name: string) => attrs[name] ?? null, hasAttribute: (name: string) => name in attrs, style: {}, closest: () => null, parentElement: null, children: [], textContent: "x" };
  return rule.getAttrs(element as never);
}

test("pasted HTML's attributes are read into their bounds, so a paste never makes a body the check refuses", () => {
  assert.deepEqual(parsed("orderedList", { start: "5", type: "a" }), { start: 5 });
  for (const start of ["100001", "-1", "1e3", "abc", ""]) assert.deepEqual(parsed("orderedList", { start }), { start: 1 }, start);
  // TipTap leaves out an attribute read as null, so the node takes its default.
  assert.deepEqual(parsed("tableCell", { colspan: "3", rowspan: "2", align: "right" }), { colspan: 3, rowspan: 2 });
  assert.deepEqual(parsed("tableHeader", { colspan: "21", rowspan: "101" }), { colspan: 1, rowspan: 1 });
  assert.deepEqual(parsed("tableCell", { colspan: "2", colwidth: "120,130" }), { colspan: 2, rowspan: 1, colwidth: [120, 130] });
  for (const colwidth of ["120", "120,abc", "19,30", "120,2001"]) assert.deepEqual(parsed("tableCell", { colspan: "2", colwidth }), { colspan: 2, rowspan: 1 }, colwidth);
});
