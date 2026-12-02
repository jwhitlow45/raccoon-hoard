import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { editorSchema } from "#shared/editor/schema.ts";
import { bodyElements, DRAWN_NODES, MARK_ORDER } from "./bodyElements.ts";

/*
 * The read-only body drawn as the editor draws it (M3C-OWNER-1,
 * D-261202-35): every node and mark of the schema, hard breaks included,
 * as the editor's DOM holds them. e2e/editor.e2e.ts holds the drawing to
 * the live editor's, element by element and box by box.
 */

const html = (body: unknown) => renderToStaticMarkup(createElement("div", null, bodyElements(body)));
const doc = (...content: unknown[]) => ({ type: "doc", content });
const p = (...content: unknown[]) => ({ type: "paragraph", content });
const text = (t: string, ...marks: unknown[]) => (marks.length > 0 ? { type: "text", text: t, marks } : { type: "text", text: t });
const link = (href: string) => ({ type: "link", attrs: { href } });

test("it draws every node and mark the schema holds, the marks in the schema's order", () => {
  assert.deepEqual([...DRAWN_NODES].sort(), Object.keys(editorSchema.nodes).sort());
  assert.deepEqual([...MARK_ORDER], Object.keys(editorSchema.marks));
});

test("a hard break draws as a line break, and a line that is empty or ends in one keeps the break ProseMirror adds after it", () => {
  assert.equal(html(doc(p(text("the docks"), { type: "hardBreak" }, text("then the road")))), "<div><p>the docks<br/>then the road</p></div>");
  assert.equal(html(doc(p(text("last"), { type: "hardBreak" }))), "<div><p>last<br/><br/></p></div>");
  assert.equal(html(doc({ type: "paragraph" }, { type: "heading", attrs: { level: 2 } })), "<div><p><br/></p><h2><br/></h2></div>");
});

test("marks nest as ProseMirror's serializer nests them, a run opened once, a link outermost", () => {
  const body = doc(p(text("a ", { type: "bold" }), text("b", { type: "italic" }, { type: "bold" }), text(" c", { type: "italic" }), text("see ", link("https://example.com/m")), text("Mira", { type: "bold" }, link("https://example.com/m")), { type: "hardBreak", marks: [{ type: "italic" }] }, text("end")));
  assert.equal(
    html(body),
    '<div><p><strong>a <em>b</em></strong><em> c</em><a href="https://example.com/m" target="_blank" rel="noopener noreferrer">see <strong>Mira</strong></a><em><br/></em>end</p></div>',
  );
});

test("every block draws as the editor's DOM holds it: headings, lists, a numbered list's start, checklists, a quote, a rule and a table", () => {
  const body = doc(
    { type: "heading", attrs: { level: 1 }, content: [text("One")] },
    { type: "heading", attrs: { level: 3 }, content: [text("Three")] },
    { type: "bulletList", content: [{ type: "listItem", content: [p(text("a")), { type: "orderedList", attrs: { start: 3 }, content: [{ type: "listItem", content: [p(text("b"))] }] }] }] },
    { type: "orderedList", attrs: { start: 1 }, content: [{ type: "listItem", content: [p(text("c"))] }] },
    { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [p(text("done"), { type: "hardBreak" }, text("twice"))] }, { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph" }] }] },
    { type: "blockquote", content: [p(text("quoted"))] },
    { type: "horizontalRule" },
  );
  assert.equal(
    html(body),
    "<div><h1>One</h1><h3>Three</h3>" +
      '<ul><li><p>a</p><ol start="3"><li><p>b</p></li></ol></li></ul><ol><li><p>c</p></li></ol>' +
      '<ul data-type="taskList"><li data-checked="true"><label><input type="checkbox" disabled="" aria-label="Task item checkbox for donetwice" checked=""/></label><div><p>done<br/>twice</p></div></li>' +
      '<li data-checked="false"><label><input type="checkbox" disabled="" aria-label="Task item checkbox for empty task item"/></label><div><p><br/></p></div></li></ul>' +
      "<blockquote><p>quoted</p></blockquote><hr/></div>",
  );
});

test("a table draws as TipTap's table view does, its columns' widths from its first row, spans kept", () => {
  const cell = (type: string, t: string, attrs: Record<string, unknown> = {}) => ({ type, attrs: { colspan: 1, rowspan: 1, colwidth: null, ...attrs }, content: [p(text(t))] });
  const fixed = doc({ type: "table", content: [{ type: "tableRow", content: [cell("tableHeader", "Wide", { colspan: 2, colwidth: [120, 90] }), cell("tableHeader", "Third", { colwidth: [150] })] }, { type: "tableRow", content: [cell("tableCell", "Tall", { rowspan: 2 }), cell("tableCell", "b"), cell("tableCell", "c")] }, { type: "tableRow", content: [cell("tableCell", "e"), cell("tableCell", "f")] }] });
  assert.equal(
    html(fixed),
    '<div><div class="tableWrapper"><table style="width:360px"><colgroup><col style="width:120px"/><col style="width:90px"/><col style="width:150px"/></colgroup><tbody>' +
      '<tr><th colSpan="2" rowSpan="1"><p>Wide</p></th><th colSpan="1" rowSpan="1"><p>Third</p></th></tr>' +
      '<tr><td colSpan="1" rowSpan="2"><p>Tall</p></td><td colSpan="1" rowSpan="1"><p>b</p></td><td colSpan="1" rowSpan="1"><p>c</p></td></tr>' +
      '<tr><td colSpan="1" rowSpan="1"><p>e</p></td><td colSpan="1" rowSpan="1"><p>f</p></td></tr></tbody></table></div></div>',
  );
  const loose = doc({ type: "table", content: [{ type: "tableRow", content: [cell("tableCell", "a", { colwidth: [80] }), cell("tableCell", "b")] }] });
  assert.match(html(loose), /<table style="min-width:105px"><colgroup><col style="width:80px"\/><col style="min-width:25px"\/><\/colgroup>/);
});

test("what the schema does not hold draws nothing, and a link that may not open draws as its text", () => {
  assert.equal(html(null), "<div></div>");
  assert.equal(html({ type: "paragraph", content: [text("x")] }), "<div></div>");
  assert.equal(html(doc({ type: "script", content: [text("alert(1)")] }, p(text("kept")))), "<div><p>kept</p></div>");
  assert.equal(html(doc(p({ type: "image", attrs: { src: "https://example.com/x.png" } }, text("y", { type: "underline" }, { type: "bold" })))), "<div><p><strong>y</strong></p></div>");
  for (const href of ["javascript:alert(1)", "http://example.com/", "https://Example.com", 7]) {
    assert.equal(html(doc(p(text("go", { type: "link", attrs: { href } })))), "<div><p>go</p></div>", String(href));
  }
  assert.equal(html(doc({ type: "orderedList", attrs: { start: -2 }, content: [{ type: "listItem", content: [p(text("n"))] }] })), "<div><ol><li><p>n</p></li></ol></div>");
  assert.equal(html(doc({ type: "heading", attrs: { level: 9 }, content: [text("h")] })), "<div><h1>h</h1></div>");
  // A body nested past any the check takes stops drawing rather than recursing on.
  let deep: unknown = p(text("bottom"));
  for (let i = 0; i < 5_000; i++) deep = { type: "blockquote", content: [deep] };
  assert.doesNotMatch(html(doc(deep)), /bottom/);
});
