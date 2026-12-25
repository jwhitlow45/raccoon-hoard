import assert from "node:assert/strict";
import { test } from "node:test";
import { editorSchema } from "#shared/editor/schema.ts";
import { EditorState } from "@tiptap/pm/state";
import type { DecorationSet } from "@tiptap/pm/view";
import { clearSpots, goesOn, nameShownPlugin, nameSpots, nextSpot, ringSpots, shownSpot } from "./nameSpots.ts";

/*
 * Where a page's text says a real name that an alias stands in for
 * (docs/design/m4-audiences.md, section 5.10, D-261225-20), and the rings
 * that **Show** puts around them all, the thicker one going from each
 * place to the next.
 */

const SHARED = "11111111-1111-4111-8111-111111111111";
const DMS = "22222222-2222-4222-8222-222222222222";
const MAREN = { name: "Maren", alias: "" };

const p = (...content: unknown[]) => ({ type: "paragraph", content: content.map((one) => (typeof one === "string" ? { type: "text", text: one } : one)) });
const secret = (id: string, text: string) => ({ type: "secret", attrs: { id }, content: [p(text)] });
const doc = (...content: unknown[]) => editorSchema.nodeFromJSON({ type: "doc", content });
const shared = (id: string) => id === SHARED;

test("the page's own text and the secrets a player reads count, and a secret only the DMs read may say the name", () => {
  const text = doc(p("Maren runs the docks."), secret(DMS, "Maren is a spy."), secret(SHARED, "Maren owes Bree."), { type: "bulletList", content: [{ type: "listItem", content: [p("Ask Maren.")] }] });
  const spots = nameSpots(text, MAREN, shared);
  assert.deepEqual(spots.map(({ from, to }) => text.textBetween(from, to)), ["Maren", "Maren", "Maren"]);
  assert.deepEqual(spots.map(({ from }) => text.resolve(from).parent.textContent), ["Maren runs the docks.", "Maren owes Bree.", "Ask Maren."]);
});

test("a place after a line break stands where the document has it, words in two looks are one name, and a mention isn't text", () => {
  const text = doc(p("First", { type: "hardBreak" }, { type: "text", text: "Mar", marks: [{ type: "bold" }] }, "en waits for ", { type: "pageMention", attrs: { link: SHARED, text: "Maren" } }, "."));
  const spots = nameSpots(text, MAREN, shared);
  assert.deepEqual(spots.map(({ from, to }) => text.textBetween(from, to)), ["Maren"]);
});

/** An editor's state with the rings, and what **Show** does to it. */
function shown(...lines: string[]) {
  const plugin = nameShownPlugin();
  let state = EditorState.create({ doc: doc(...lines.map((line) => p(line))), plugins: [plugin] });
  const rings = () =>
    (plugin.props.decorations!.call(plugin, state) as DecorationSet).find().map((ring) => {
      const { class: looks } = (ring as unknown as { type: { attrs: { class: string } } }).type.attrs;
      return `${looks.includes("hoard-name-here") ? "*" : ""}${state.doc.resolve(ring.from).parent.textContent}`;
    });
  return {
    rings,
    places: () => nameSpots(state.doc, MAREN, shared),
    apply: (step: (state: EditorState) => EditorState["tr"]) => void (state = state.apply(step(state))),
    show() {
      const at = nextSpot(state, this.places())!;
      this.apply((s) => ringSpots(s, this.places(), this.places()[at]!));
      return rings();
    },
    goesOn: () => goesOn(state),
    /** Which place has the thicker ring. */
    at: () => shownSpot(state, nameSpots(state.doc, MAREN, shared)),
  };
}

test("Show rings every place and goes to the first, then to the next each time, and from the last to the first", () => {
  const it = shown("Maren one", "Maren two", "Maren three");
  assert.deepEqual([it.rings(), it.goesOn()], [[], false]);
  assert.deepEqual([it.show(), it.show(), it.show(), it.show()], [
    ["*Maren one", "Maren two", "Maren three"],
    ["Maren one", "*Maren two", "Maren three"],
    ["Maren one", "Maren two", "*Maren three"],
    ["*Maren one", "Maren two", "Maren three"],
  ]);
  assert.equal(it.goesOn(), true);
  it.show();
  assert.equal(it.at(), 1);
  it.apply(clearSpots);
  assert.deepEqual([it.rings(), it.goesOn()], [[], false]);
});

test("a place that is rewritten loses its ring and the others keep theirs, wherever the text before them moves them, and Show goes on after it", () => {
  const it = shown("Maren one", "Maren two", "Maren three");
  it.show();
  const first = it.places()[0]!;
  it.apply((s) => s.tr.insertText("She who", first.from, first.to));
  assert.deepEqual([it.rings(), it.at()], [["Maren two", "Maren three"], null]);
  assert.deepEqual(it.show(), ["*Maren two", "Maren three"]);
  // As many letters, so nothing after them moves.
  const second = it.places()[0]!;
  it.apply((s) => s.tr.insertText("Edric", second.from, second.to));
  assert.deepEqual(it.rings(), ["Maren three"]);
});

test("a place written after Show was pressed is ringed as the text is looked through again, and one whose word ran on isn't", () => {
  const it = shown("Maren one", "Maren two", "Bree three");
  it.show();
  it.apply((s) => s.tr.insertText("ka", it.places()[1]!.to));
  it.apply((s) => s.tr.insertText("Maren and ", s.doc.content.size - 11));
  it.apply((s) => ringSpots(s, it.places()));
  assert.deepEqual(it.rings(), ["*Maren one", "Maren and Bree three"]);
});

test("the place shown keeps its number while the text around it changes, counted among the places there are then", () => {
  const it = shown("Bree one", "Maren two", "Maren three");
  assert.equal(it.at(), null);
  it.show();
  assert.equal(it.at(), 0);
  it.apply((s) => s.tr.insertText(" slowly", s.doc.content.size - 1));
  assert.equal(it.at(), 0);
  it.apply((s) => s.tr.insertText("Maren and ", 1));
  assert.equal(it.at(), 1, "another now stands in front of it");
});

test("no place, no next one", () => {
  const state = EditorState.create({ doc: doc(p("Nobody here.")), plugins: [nameShownPlugin()] });
  assert.equal(nextSpot(state, []), null);
});
