import assert from "node:assert/strict";
import { test } from "node:test";
import { editorSchema } from "#shared/editor/schema.ts";
import { withinBounds } from "./plugins.ts";

/*
 * The editor's bounds (docs/design/m3-pages.md, section 5.4, Appendix C),
 * the only check a drop or a table command passes through before autosave:
 * 20 levels of nesting, and tables of at most 100 rows and 20 columns, a
 * row span carried down counted (M3C-ASTRA-07). Careless spans pass, for
 * prosemirror-tables to mend (M3C-OPUS-13).
 */

const cell = (colspan: number, rowspan: number) => ({ type: "tableCell", attrs: { colspan, rowspan, colwidth: null }, content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }] });
const table = (...rows: unknown[][]) => editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "table", content: rows.map((content) => ({ type: "tableRow", content })) }] });

test("a table past 20 columns is out of bounds, a row span carried into the rows below counted", () => {
  assert.equal(withinBounds(table([cell(20, 2)], [cell(20, 1)])), false, "20 columns carried into a row of 20 more");
  assert.equal(withinBounds(table([cell(19, 2)], [cell(2, 1)])), false, "19 carried and 2 more");
  assert.equal(withinBounds(table([cell(19, 2)], [cell(1, 1)])), true, "19 carried and 1 more");
  assert.equal(withinBounds(table([cell(20, 1)], [cell(20, 1)])), true, "20 in each row");
  assert.equal(withinBounds(table([cell(21, 1)])), false);
  assert.equal(withinBounds(table(...Array.from({ length: 101 }, () => [cell(1, 1)]))), false, "101 rows");
  assert.equal(withinBounds(table(...Array.from({ length: 100 }, () => [cell(1, 1)]))), true, "100 rows");
});

test("a row span past the last row and cells that overlap stay in bounds, for prosemirror-tables to mend", () => {
  assert.equal(withinBounds(table([cell(1, 3), cell(1, 1)])), true, "a row span past the last row");
  assert.equal(withinBounds(table([cell(1, 1), cell(1, 2)], [cell(2, 1)])), true, "a cell over one spanning down");
});

test("blocks nested past 20 levels are out of bounds", () => {
  const nested = (levels: number) => {
    let node: unknown = { type: "paragraph", content: [{ type: "text", text: "x" }] };
    for (let i = 0; i < levels; i++) node = { type: "blockquote", content: [node] };
    return editorSchema.nodeFromJSON({ type: "doc", content: [node] });
  };
  // The document is depth 0 and the text depth n + 2, as checkBody() counts.
  assert.equal(withinBounds(nested(18)), true);
  assert.equal(withinBounds(nested(19)), false);
});
