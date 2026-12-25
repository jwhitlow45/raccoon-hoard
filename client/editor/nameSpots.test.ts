import assert from "node:assert/strict";
import { test } from "node:test";
import { editorSchema } from "#shared/editor/schema.ts";
import { EditorState } from "@tiptap/pm/state";
import type { DecorationSet } from "@tiptap/pm/view";
import { nameShownPlugin, nameSpots, nextSpot, ringSpot } from "./nameSpots.ts";

/*
 * Where a page's text says a real name that an alias stands in for
 * (docs/design/m4-audiences.md, section 5.10, D-261225-20), and the ring
 * that **Show** moves from one place to the next.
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

test("Show goes to the next place each time, from the last to the first, and past the one just rewritten", () => {
  const plugin = nameShownPlugin();
  let state = EditorState.create({ doc: doc(p("Maren one"), p("Maren two"), p("Maren three")), plugins: [plugin] });
  const places = () => nameSpots(state.doc, MAREN, shared);
  const ringed = () => (plugin.props.decorations!.call(plugin, state) as DecorationSet).find().map(({ from }) => state.doc.resolve(from).parent.textContent);
  const show = () => {
    const at = nextSpot(state, places())!;
    state = state.apply(ringSpot(state, places()[at]!));
    return ringed();
  };
  assert.deepEqual(ringed(), []);
  assert.deepEqual([show(), show(), show(), show()], [["Maren one"], ["Maren two"], ["Maren three"], ["Maren one"]]);
  const first = places()[0]!;
  state = state.apply(state.tr.insertText("She", first.from, first.to));
  assert.deepEqual(ringed(), [], "the ring goes with the first change");
  assert.deepEqual(show(), ["Maren two"]);
  state = state.apply(ringSpot(state, null));
  assert.deepEqual(ringed(), []);
  assert.equal(nextSpot(state, []), null);
});
