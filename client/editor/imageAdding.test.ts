import assert from "node:assert/strict";
import { test } from "node:test";
import { history, undo, undoDepth } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, NodeSelection, TextSelection, type Transaction } from "@tiptap/pm/state";
import { editorSchema } from "#shared/editor/schema.ts";
import { addingIds, dropAdding, imageAddingPlugin, imagesIn, isPlacement, placeAdded, placeAt, placeAtCursor, withAdding } from "./imageAdding.ts";

/*
 * Where images on their way stand and land, at the level of the editor's
 * state (docs/design/m4b-images.md, section 5.6, D-261211-25, and the
 * review's M4B3-FABLE-01 to 03, M4B3-OPUS-01 and M4B3-ASTRA-05): before an
 * empty line, which stays with the cursor in it, after the line otherwise,
 * at a drop's nearest place between blocks, never dropped by an edit or an
 * undo, and each landing a step of the undo history of its own.
 */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const p = (text = "") => ({ type: "paragraph", ...(text === "" ? {} : { content: [{ type: "text", text }] }) });
const img = (n: number) => ({ type: "image", attrs: { asset: ID(n), alt: "" } });

/** A stand-in for the editor's view: its state, a dispatch that applies, and whether it has the focus. */
function viewOf(content: unknown[], cursor: (doc: ProseMirrorNode) => number | "node") {
  const doc = editorSchema.nodeFromJSON({ type: "doc", content });
  let state = EditorState.create({ schema: editorSchema, doc, plugins: [imageAddingPlugin(), history()] });
  const at = cursor(state.doc);
  state = state.apply(state.tr.setSelection(at === "node" ? NodeSelection.create(state.doc, 0) : TextSelection.create(state.doc, at)));
  const view = {
    focused: true,
    get state() {
      return state;
    },
    dispatch(tr: Transaction) {
      state = state.apply(tr);
    },
    hasFocus() {
      return view.focused;
    },
  };
  return view;
}

type View = ReturnType<typeof viewOf>;

/** Adds image `id`'s adding state for the cursor, as a pick does. */
function pick(view: View, id: number, focus = false): void {
  view.dispatch(withAdding(view.state.tr, [{ place: placeAtCursor(view.state), adding: { id, picture: null, cancel: () => undefined }, focus }]));
}

const land = (view: View, id: number, ask?: (focus: boolean) => void) => placeAdded(view, id, { id: ID(id), alt: "" }, ask);
const types = (view: View) => view.state.doc.content.content.map((n) => (n.type.name === "image" ? `image ${n.attrs.asset.slice(-1)}` : `${n.type.name}${n.textContent === "" ? "" : ` ${n.textContent}`}`));
const type = (view: View, text: string) => view.dispatch(view.state.tr.insertText(text));

test("three images at one empty line each land, in order, before it, and the line stays with the cursor, so typing keeps them", () => {
  const view = viewOf([p("Before"), p()], (doc) => doc.content.size - 1);
  for (const id of [1, 2, 3]) pick(view, id);
  for (const id of [1, 2, 3]) assert.deepEqual(land(view, id), { kind: "placed", focus: false });
  assert.deepEqual(types(view), ["paragraph Before", "image 1", "image 2", "image 3", "paragraph"]);
  assert.ok(view.state.selection instanceof TextSelection);
  type(view, "x");
  assert.deepEqual(types(view), ["paragraph Before", "image 1", "image 2", "image 3", "paragraph x"]);
});

test("on an empty page, an empty last line and an empty line between two blocks, the image goes before the line and the next key types there", () => {
  const cases: Array<[string, unknown[], (doc: ProseMirrorNode) => number, string[]]> = [
    ["an empty page", [p()], () => 1, ["image 1", "paragraph x"]],
    ["an empty last line", [p("One"), p()], (doc) => doc.content.size - 1, ["paragraph One", "image 1", "paragraph x"]],
    ["an empty line between two", [p("One"), p(), p("Two")], () => 6, ["paragraph One", "image 1", "paragraph x", "paragraph Two"]],
  ];
  for (const [what, content, cursor, after] of cases) {
    const view = viewOf(content, cursor);
    pick(view, 1);
    land(view, 1);
    type(view, "x");
    assert.deepEqual(types(view), after, what);
  }
});

test("Choose a picture twice before the first answer lands both, in the order picked", () => {
  const view = viewOf([p()], () => 1);
  pick(view, 1);
  pick(view, 2);
  land(view, 1);
  land(view, 2);
  assert.deepEqual(types(view), ["image 1", "image 2", "paragraph"]);
});

test("after a line, its place follows the edits around it, and an edit across it leaves the image a place to land", () => {
  // Backspace on the empty line after the adding state joins it away, across the adding state's place.
  const backspace = viewOf([p("One"), p()], (doc) => doc.content.size - 1);
  pick(backspace, 1);
  backspace.dispatch(backspace.state.tr.delete(5, 7));
  assert.deepEqual(addingIds(backspace.state), [1], "Backspace keeps the adding state");
  assert.equal(land(backspace, 1).kind, "placed");
  assert.deepEqual(types(backspace), ["paragraph One", "image 1"]);

  // A selection from inside the line before to inside the line after, deleted, puts the place inside the joined line.
  const across = viewOf([p("Abc"), p("Def")], () => 2);
  pick(across, 1);
  across.dispatch(across.state.tr.delete(3, 8));
  assert.deepEqual(addingIds(across.state), [1]);
  assert.equal(land(across, 1).kind, "placed");
  assert.deepEqual(types(across), ["paragraph Abf", "image 1"], "moved out of the line it would have split");
});

test("an undo of the paste that brought an image leaves its adding state, and the image lands as its own step", () => {
  const view = viewOf([p("One")], () => 4);
  // The paste: its text goes in and the picture's adding state stands after it, in one transaction.
  const tr = view.state.tr.insert(5, editorSchema.nodeFromJSON(p("Pasted")));
  view.dispatch(withAdding(tr, [{ place: { pos: 13 }, adding: { id: 1, picture: null, cancel: () => undefined } }]));
  undo(view.state, (t) => view.dispatch(t));
  assert.deepEqual(types(view), ["paragraph One"]);
  assert.deepEqual(addingIds(view.state), [1], "the undo kept the adding state");
  assert.equal(land(view, 1).kind, "placed");
  assert.deepEqual(types(view), ["paragraph One", "image 1"]);
  undo(view.state, (t) => view.dispatch(t));
  assert.deepEqual(types(view), ["paragraph One"], "the landing is one step");
});

test("two images landing 100 ms apart are two steps of the undo history", () => {
  const view = viewOf([p("One")], () => 4);
  pick(view, 1);
  pick(view, 2);
  land(view, 1);
  const real = Date.now;
  Date.now = () => real() + 100;
  try {
    land(view, 2);
  } finally {
    Date.now = real;
  }
  assert.equal(undoDepth(view.state), 2);
  undo(view.state, (t) => view.dispatch(t));
  assert.deepEqual(types(view), ["paragraph One", "image 1"]);
});

test("a drop inside a line lands at the nearest place between blocks, never the document's end, and a pick on a selected mention after its line", () => {
  const doc = editorSchema.nodeFromJSON({ type: "doc", content: [p("First line."), p("Second line."), p("Third.")] });
  const image = editorSchema.nodes.image!;
  for (let pos = 1; pos <= 12; pos++) assert.ok([0, 13].includes(placeAt(doc, pos, image).pos), `a drop at ${pos} lands at ${placeAt(doc, pos, image).pos}`);
  assert.ok([13, 27].includes(placeAt(doc, 20, image).pos));
  // In a list item, after its first paragraph.
  const list = editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "bulletList", content: [{ type: "listItem", content: [p("item")] }] }, p("after")] });
  const inItem = placeAt(list, 4, image).pos;
  assert.ok(list.resolve(inItem).parent.canReplaceWith(list.resolve(inItem).index(), list.resolve(inItem).index(), image));

  const mention = { type: "pageMention", attrs: { link: ID(9), text: "Mira" } };
  const view = viewOf([{ type: "paragraph", content: [{ type: "text", text: "Ask " }, mention, { type: "text", text: " at the docks at dusk, by the long road." }] }, p("Then.")], () => 1);
  view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 5)));
  assert.equal(placeAtCursor(view.state).pos, view.state.doc.child(0).nodeSize, "after the mention's line, not before it or at the end");
  // A selected image is the block holding the cursor.
  const selected = viewOf([img(1), p("x")], () => "node");
  assert.equal(placeAtCursor(selected.state).pos, 1);
});

test("an image whose answer would take the body past 100 images is not placed, and a dropped adding state places nothing", () => {
  const full = viewOf([...Array.from({ length: 100 }, (_, i) => img(i)), p()], (doc) => doc.content.size - 1);
  pick(full, 1);
  assert.deepEqual(land(full, 1), { kind: "full" });
  assert.equal(imagesIn(full.state.doc), 100);
  assert.deepEqual(addingIds(full.state), []);

  const view = viewOf([p()], () => 1);
  pick(view, 1);
  dropAdding(view, 1);
  assert.deepEqual(land(view, 1), { kind: "gone" });
  assert.deepEqual(types(view), ["paragraph"]);
});

test("a picked image's description takes the focus only while the editor has it and the writer has not moved on (D-261211-22)", () => {
  const still = viewOf([p("One")], () => 4);
  pick(still, 1, true);
  pick(still, 2, true);
  const asked: boolean[] = [];
  assert.deepEqual(land(still, 1, (f) => asked.push(f)), { kind: "placed", focus: true });
  assert.deepEqual(land(still, 2), { kind: "placed", focus: true }, "another image landing is no move of the writer's");
  assert.deepEqual(asked, [true], "the ask comes before the image goes in");

  const typed = viewOf([p("One")], () => 4);
  pick(typed, 1, true);
  type(typed, "x");
  assert.deepEqual(land(typed, 1), { kind: "placed", focus: false }, "typing after the pick");

  const moved = viewOf([p("One"), p("Two")], () => 4);
  pick(moved, 1, true);
  moved.dispatch(moved.state.tr.setSelection(TextSelection.create(moved.state.doc, 7)));
  assert.deepEqual(land(moved, 1), { kind: "placed", focus: false }, "the cursor moved after the pick");

  const away = viewOf([p("One")], () => 4);
  pick(away, 1, true);
  away.focused = false;
  assert.deepEqual(land(away, 1), { kind: "placed", focus: false }, "the editor lost the focus");

  const pasted = viewOf([p("One")], () => 4);
  pick(pasted, 1, false);
  assert.deepEqual(land(pasted, 1), { kind: "placed", focus: false }, "a pasted image never takes it");
});

test("a landing is marked as one, so the status line keeps its words through it", () => {
  const view = viewOf([p("One")], () => 4);
  pick(view, 1);
  let seen: Transaction | null = null;
  placeAdded({ state: view.state, dispatch: (tr) => (seen = tr), hasFocus: () => true }, 1, { id: ID(1), alt: "" });
  assert.ok(seen !== null && isPlacement(seen));
  assert.equal(isPlacement(view.state.tr.insertText("x")), false);
});
