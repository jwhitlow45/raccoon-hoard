import assert from "node:assert/strict";
import { test } from "node:test";
import { editorSchema } from "#shared/editor/schema.ts";
import { EditorState } from "@tiptap/pm/state";
import { tidyPlugin, withinBounds } from "./plugins.ts";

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

/*
 * Marks on text alone (D-261225-27): the shared document a room keeps
 * holds no mark on a mention or a line break, so the editor puts none
 * there either, whatever made the change.
 */

function tidyState(json: unknown): EditorState {
  return EditorState.create({ schema: editorSchema, doc: editorSchema.nodeFromJSON(json), plugins: [tidyPlugin()] });
}

const mention = (text: string) => ({ type: "pageMention", attrs: { link: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e", text } });

test("a mark over a line with a name and a line break marks the text alone, and comes off again", () => {
  let state = tidyState({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, mention("Mira"), { type: "hardBreak" }, { type: "text", text: "at dusk" }] }] });
  const bold = editorSchema.marks.bold!;
  state = state.apply(state.tr.addMark(1, state.doc.content.size - 1, bold.create()));
  const line = state.doc.firstChild!;
  assert.deepEqual(line.content.content.map((n) => [n.type.name, n.marks.map((m) => m.type.name)]), [["text", ["bold"]], ["pageMention", []], ["hardBreak", []], ["text", ["bold"]]]);
  state = state.apply(state.tr.removeMark(1, state.doc.content.size - 1, bold));
  assert.equal(state.doc.firstChild!.content.content.some((n) => n.marks.length > 0), false);
});

test("a page link over a line break stays on the text either side, and a paste of marked names loses only their marks", () => {
  let state = tidyState({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Harbor" }, { type: "hardBreak" }, { type: "text", text: "lights" }] }] });
  const link = editorSchema.marks.pageLink!.create({ link: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f" });
  state = state.apply(state.tr.addMark(1, state.doc.content.size - 1, link));
  assert.deepEqual(state.doc.firstChild!.content.content.map((n) => [n.textContent || n.type.name, n.marks.map((m) => m.type.name)]), [["Harbor", ["pageLink"]], ["hardBreak", []], ["lights", ["pageLink"]]]);

  const pasted = editorSchema.nodeFromJSON({ type: "paragraph", content: [{ type: "text", text: "Seen ", marks: [{ type: "italic" }] }, { ...mention("Vex"), marks: [{ type: "italic" }, { type: "bold" }] }] });
  state = state.apply(state.tr.replaceSelectionWith(pasted, false));
  const names = [] as Array<[string, string[]]>;
  state.doc.descendants((n) => {
    if (n.type.name === "pageMention" || n.text === "Seen ") names.push([n.type.name, n.marks.map((m) => m.type.name)]);
  });
  assert.deepEqual(names, [["text", ["italic"]], ["pageMention", []]], "the name stays, without its marks, and the text keeps its own");
});
