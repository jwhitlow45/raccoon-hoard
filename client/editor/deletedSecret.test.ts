import assert from "node:assert/strict";
import { test } from "node:test";
import { editorSchema } from "#shared/editor/schema.ts";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { DecorationSet } from "@tiptap/pm/view";
import { deletedIndex, deletedSecretPlugin, forgetDeleted, markDeleted } from "./deletedSecret.ts";
import { deleteSecret, restoreSecret, secretsIn } from "./secrets.ts";

/*
 * Where "Secret deleted." and its **Undo** stand (docs/design/m4-audiences.md,
 * section 5.9, D-261224-4): between the blocks the secret stood between,
 * through every later edit, so the secret comes back there.
 */

const S1 = "11111111-1111-4111-8111-111111111111";
const NEW = "99999999-9999-4999-8999-999999999999";

const p = (text = "") => ({ type: "paragraph", ...(text === "" ? {} : { content: [{ type: "text", text }] }) });
const secret = { type: "secret", attrs: { id: S1 }, content: [p("hidden")] };

/** The element the page fills with the line. A state holds it and never looks at it. */
const HOST = {} as HTMLElement;

/** The text around a secret, once the secret is deleted. */
function deleted(...content: unknown[]) {
  const plugin = deletedSecretPlugin();
  let state = EditorState.create({ doc: editorSchema.nodeFromJSON({ type: "doc", content }), plugins: [plugin] });
  const step = deleteSecret(state, S1)!;
  state = state.apply(markDeleted(step.tr, step.removed.index, HOST));
  return {
    removed: step.removed,
    get state() {
      return state;
    },
    apply(tr: Transaction) {
      state = state.apply(tr);
    },
    /** What the line stands after, or null when there is no line. */
    after(): string | null {
      const lines = (plugin.props.decorations!.call(plugin, state) as DecorationSet).find();
      if (lines.length === 0) return null;
      const place = state.doc.resolve(lines[0]!.from);
      assert.equal(place.depth, 0, "the line stands between two blocks");
      return place.nodeBefore?.textContent ?? "";
    },
  };
}

test("the line stands where the secret did, first, between two blocks, last or alone", () => {
  const first = deleted(secret, p("one"));
  assert.deepEqual([first.after(), deletedIndex(first.state)], ["", 0]);
  const between = deleted(p("one"), secret, p("two"));
  assert.deepEqual([between.after(), deletedIndex(between.state)], ["one", 1]);
  const last = deleted(p("one"), p("two"), secret);
  assert.deepEqual([last.after(), deletedIndex(last.state)], ["two", 2]);
  // A page is never without a block, so an empty line takes the place of its only one, and the secret comes back before it.
  const alone = deleted(secret);
  assert.deepEqual([alone.after(), deletedIndex(alone.state)], ["", 0]);
});

test("the place follows the text, and the secret comes back there", () => {
  const page = deleted(p("one"), secret, p("two"));
  page.apply(page.state.tr.insert(0, editorSchema.nodeFromJSON(p("new"))));
  assert.deepEqual([page.after(), deletedIndex(page.state)], ["one", 2]);
  // Typed at the end of the line above, the words stay above.
  const endOfOne = "new".length + 2 + 1 + "one".length;
  page.apply(page.state.tr.insertText(" more", endOfOne));
  assert.deepEqual([page.after(), deletedIndex(page.state)], ["one more", 2]);
  const back = restoreSecret(page.state, { ...page.removed, index: deletedIndex(page.state)! }, NEW)!;
  page.apply(back.tr);
  assert.deepEqual(page.state.doc.content.content.map((n) => n.textContent), ["new", "one more", "hidden", "two"]);
  assert.deepEqual(secretsIn(page.state.doc), [NEW]);
});

test("a cut across the place leaves the line between two blocks", () => {
  const page = deleted(p("one"), secret, p("two"), p("three"));
  const cut = TextSelection.create(page.state.doc, 2, "one".length + 2 + 2);
  page.apply(page.state.tr.setSelection(cut).deleteSelection());
  assert.deepEqual(page.state.doc.content.content.map((n) => n.textContent), ["owo", "three"]);
  // `after()` checks that it stands inside no block.
  assert.ok(["", "owo"].includes(page.after()!));
  assert.ok([0, 1].includes(deletedIndex(page.state)!));
});

test("the line goes with its place, in a step that no save and no undo sees", () => {
  const page = deleted(p("one"), secret);
  const gone = forgetDeleted(page.state)!;
  assert.deepEqual([gone.docChanged, gone.getMeta("addToHistory")], [false, false]);
  page.apply(gone);
  assert.deepEqual([page.after(), deletedIndex(page.state), forgetDeleted(page.state)], [null, null, null]);
});
