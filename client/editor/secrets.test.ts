import assert from "node:assert/strict";
import { test } from "node:test";
import { checkDocument } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, NodeSelection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import type { LinkMap } from "#shared/pages.ts";
import { EDITOR_WORDS } from "../lib/editorWords.ts";
import { SECRET_WORDS } from "../lib/secretWords.ts";
import { LinkView, type ShownTarget } from "./linkView.ts";
import { pastePlugin, withinBounds } from "./plugins.ts";
import { SecretFacts } from "./secretFacts.ts";
import { history, isHistoryTransaction, redo, redoDepth, undo, undoDepth } from "@tiptap/pm/history";
import { Fragment } from "@tiptap/pm/model";
import { addSecret, afterCursor, DeletedLinks, DELETES_SECRET, deleteSecret, linkHandles, makeSecret, makeSecretOff, renewLinks, renewReturnedSecrets, restoreSecret, roomForSecret, secretRulesPlugin, secretsIn, showKept, touchedBlocks, type Returned } from "./secrets.ts";
import type { Transaction } from "@tiptap/pm/state";

/*
 * Secrets in a DM's editor (docs/design/m4-audiences.md, section 5.9,
 * section 12's Secrets row): **Add a secret**, `/secret` and **Make
 * secret** with a whole list or table moved (D-261206-41), **Delete
 * secret** and its **Undo** under a new ID with its links renewed
 * (D-261206-31, OPUS-19), and the editor refusing any step that removes a
 * secret but **Delete secret**, or that holds one ID twice. None of these
 * steps goes into the undo history.
 */

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const NEW = "99999999-9999-4999-8999-999999999999";
const H1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const list = (...items: string[]) => ({ type: "bulletList", content: items.map((t) => ({ type: "listItem", content: [p(t)] })) });
const secret = (id: string, ...content: unknown[]) => ({ type: "secret", attrs: { id }, content });
const doc = (...content: unknown[]) => editorSchema.nodeFromJSON({ type: "doc", content });

/** An editor state with the rule for secrets. */
function state(node: ProseMirrorNode): EditorState {
  return EditorState.create({ doc: node, plugins: [secretRulesPlugin()] });
}

/** Whether the rule lets a step happen. */
const happens = (s: EditorState, tr: Transaction): boolean => s.applyTransaction(tr).transactions.length > 0;

/** The position just inside the text of the top-level block at `index`, past `depth` opening tokens. */
function inside(node: ProseMirrorNode, index: number, depth = 1): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += node.child(i).nodeSize;
  return pos + depth;
}

test("a step that removes a secret does not happen, but Delete secret's, which names it", () => {
  const s = state(doc(p("a"), secret(S1, p("hidden")), p("b")));
  const typedOver = s.tr.replaceWith(0, s.doc.content.size, editorSchema.nodes.paragraph!.create());
  assert.equal(happens(s, typedOver), false);
  const deleted = deleteSecret(s, S1)!;
  assert.deepEqual(deleted.tr.getMeta(DELETES_SECRET), [S1]);
  assert.equal(happens(s, deleted.tr), true);
  assert.deepEqual(secretsIn(s.applyTransaction(deleted.tr).state.doc), []);
  // A step naming another secret removes none it does not name.
  assert.equal(happens(s, typedOver.setMeta(DELETES_SECRET, [S2])), false);
});

test("Ctrl+Z never sticks: after a paste whose middle block was made a secret, each undo does something, the paste's undo keeping the secret, the typed edit before it undone next, and then nothing is left", () => {
  let s = EditorState.create({ doc: doc(p("start")), plugins: [history(), secretRulesPlugin()] });
  const apply = (tr: import("@tiptap/pm/state").Transaction) => (s = s.apply(tr));
  const run = (command: typeof undo) => command(s, (tr) => apply(tr));
  const blocks = () => s.doc.toJSON().content.map((n: { type: string; attrs?: { id?: string }; content?: Array<{ content?: Array<{ text?: string }> }> }) => (n.type === "secret" ? `secret ${n.attrs?.id}: ${n.content?.[0]?.content?.[0]?.text ?? ""}` : (n.content?.[0] as { text?: string } | undefined)?.text ?? ""));
  // An edit of its own, then a paste of three blocks a while later, each one event.
  apply(s.tr.insertText(" one", 6).setTime(1_000));
  const end = s.doc.content.size;
  apply(s.tr.replace(end, end, new Slice(Fragment.from([editorSchema.nodeFromJSON(p("A")), editorSchema.nodeFromJSON(p("B")), editorSchema.nodeFromJSON(p("C"))]), 0, 0)).setTime(5_000));
  assert.equal(undoDepth(s), 2);
  // Make secret on B, which no history holds.
  const b = inside(s.doc, 2);
  apply(s.tr.setSelection(TextSelection.create(s.doc, b, b + 1)));
  apply(makeSecret(s, S1)!);
  assert.deepEqual(blocks(), ["start one", "A", `secret ${S1}: B`, "C"]);
  assert.equal(undoDepth(s), 2);
  assert.equal(run(undo), true);
  assert.deepEqual(blocks(), ["start one", `secret ${S1}: B`], "the paste is undone but its secret, which stays where it stood");
  assert.equal(undoDepth(s), 1);
  assert.equal(run(undo), true);
  assert.deepEqual(blocks(), ["start", `secret ${S1}: B`], "the edit before the paste is undone");
  assert.equal(undoDepth(s), 0);
  assert.equal(undo(s), false, "nothing is left, so the bar's Undo is off");
  assert.equal(run(undo), false);
  // Redo brings the edit back, and the paste's redo, which would take the secret away again, keeps it too.
  assert.equal(run(redo), true);
  assert.equal(run(redo), true);
  assert.deepEqual(secretsIn(s.doc), [S1]);
  assert.equal(redoDepth(s), 0);
  assert.equal(undoDepth(s), 2);
});

test("an undo that took away several secrets puts each back in its order, after the block its place now falls inside", () => {
  let s = EditorState.create({ doc: doc(p("Helloworld")), plugins: [history(), secretRulesPlugin()] });
  const apply = (tr: import("@tiptap/pm/state").Transaction) => (s = s.apply(tr));
  // Four blocks pasted into the middle of a paragraph, which splits it around them.
  apply(s.tr.replace(6, 6, new Slice(Fragment.from(["A", "B", "C", "D"].map((t) => editorSchema.nodeFromJSON(p(t)))), 0, 0)).setTime(5_000));
  assert.deepEqual(s.doc.content.content.map((n) => n.textContent), ["Hello", "A", "B", "C", "D", "world"]);
  for (const [index, id] of [[2, S1], [4, S2]] as const) {
    const at = inside(s.doc, index);
    apply(s.tr.setSelection(TextSelection.create(s.doc, at, at + 1)));
    apply(makeSecret(s, id)!);
  }
  assert.equal(undo(s, (tr) => apply(tr)), true);
  assert.deepEqual(
    s.doc.content.content.map((n) => (n.type.name === "secret" ? `${String(n.attrs.id)} ${n.textContent}` : n.textContent)),
    ["Helloworld", `${S1} B`, `${S2} D`],
    "the paragraph joined again, and both secrets after it in their order",
  );
});

test("an undo that would hold a secret's ID twice does not happen, and a step that is no undo still may not take one away", () => {
  const s = EditorState.create({ doc: doc(p("a"), secret(S1, p("hidden"))), plugins: [history(), secretRulesPlugin()] });
  const typedOver = s.tr.replaceWith(0, s.doc.content.size, editorSchema.nodes.paragraph!.create());
  assert.equal(s.applyTransaction(typedOver).transactions.length, 0);
  // An undo's step carries the history's meta, under its plugin key's name.
  const twice = s.tr.insert(0, s.doc.child(1)).setMeta("history$", { redo: false });
  assert.equal(isHistoryTransaction(twice), true);
  assert.equal(s.applyTransaction(twice).transactions.length, 0, "an undo's step holding the ID twice is refused");
});

test("an undo that would hold an ID twice says why where it takes a secret away or text over an edge as well, and nothing where it does neither", () => {
  const said: string[] = [];
  const s = EditorState.create({ doc: doc(p("start"), secret(S1, p("hidden"), p("more")), secret(S2, p("other"))), plugins: [history(), secretRulesPlugin({ refused: (words) => said.push(words) })] });
  const [first, second] = [s.doc.child(1), s.doc.child(2)];
  /** An undo's step that puts the first secret in once more, after what `change` does. */
  const undone = (change: (tr: Transaction) => Transaction) => change(s.tr).insert(0, first).setMeta("history$", { redo: false });
  const rows: Array<[string, Transaction, string[]]> = [
    ["an ID twice alone", undone((tr) => tr), []],
    ["the other secret gone", undone((tr) => tr.delete(s.doc.content.size - second.nodeSize, s.doc.content.size)), [EDITOR_WORDS.secretStays]],
    ["text over an edge gone", undone((tr) => tr.delete(3, inside(s.doc, 1, 2) + 2)), [SECRET_WORDS.acrossEdge]],
  ];
  for (const [what, tr, words] of rows) {
    assert.equal(happens(s, tr), false, what);
    assert.deepEqual(said.splice(0), words, what);
  }
});

test("an undo goes on over a secret's edge, where no other step takes text away", () => {
  let s = EditorState.create({ doc: doc(p("start")), plugins: [history(), secretRulesPlugin()] });
  const apply = (tr: import("@tiptap/pm/state").Transaction) => (s = s.apply(tr));
  apply(s.tr.replace(4, 4, new Slice(Fragment.from(["ne", "two"].map((t) => editorSchema.nodeFromJSON(p(t)))), 1, 1)));
  for (const [i, id] of [S1, S2].entries()) {
    apply(s.tr.setSelection(TextSelection.create(s.doc, inside(s.doc, i))));
    apply(makeSecret(s, id)!);
  }
  assert.deepEqual(s.doc.children.map((n) => n.textContent), ["stane", "twort"]);
  assert.equal(s.applyTransaction(s.tr.delete(inside(s.doc, 0) + 3, inside(s.doc, 1) + 3)).transactions.length, 0);
  assert.equal(undo(s, apply), true);
  assert.equal(undoDepth(s), 0, "or the next Ctrl+Z would meet the same step for good");
  assert.deepEqual(s.doc.children.map((n) => `${String(n.attrs.id)} ${n.textContent}`), [`${S1} start`, `${S2} twort`]);
});

test("a step the rule refuses for taking a secret away says so once, as typing over a selection that holds one or Ctrl+A then Delete, while Delete secret, an undo and a step holding an ID twice say nothing", () => {
  let refused = 0;
  const s = EditorState.create({ doc: doc(p("a"), secret(S1, p("hidden")), p("b")), plugins: [history(), secretRulesPlugin({ refused: () => refused++ })] });
  const typedOver = s.tr.insertText("x", 1, s.doc.content.size - 1);
  assert.equal(s.applyTransaction(typedOver).transactions.length, 0);
  assert.equal(refused, 1, "typing over it");
  assert.equal(s.applyTransaction(s.tr.delete(0, s.doc.content.size)).transactions.length, 0);
  assert.equal(refused, 2, "Ctrl+A then Delete");
  s.applyTransaction(deleteSecret(s, S1)!.tr);
  s.applyTransaction(s.tr.insert(0, s.doc.child(1)));
  assert.equal(refused, 2, "Delete secret, and a step that holds an ID twice, which no paste or drop makes");
  assert.equal(EDITOR_WORDS.secretStays.includes("Delete secret"), true, "the words name Delete secret");
});

test("a secret moved within the page keeps its ID, and one held twice does not happen", () => {
  const s = state(doc(secret(S1, p("hidden")), p("a"), p("b")));
  const node = s.doc.child(0);
  const moved = s.tr.delete(0, node.nodeSize);
  moved.insert(moved.doc.content.size, node);
  assert.equal(happens(s, moved), true);
  const twice = s.tr.insert(s.doc.content.size, node);
  assert.equal(happens(s, twice), false);
});

test("Add a secret puts an empty one at the end with the cursor in it, /secret after the cursor's top-level block, and neither goes into the history", () => {
  const start = state(doc(p("a"), list("x", "y"), p("b")));
  const atEnd = addSecret(start, start.doc.childCount, NEW)!;
  assert.equal(atEnd.getMeta("addToHistory"), false);
  const ended = start.apply(atEnd);
  assert.deepEqual(secretsIn(ended.doc), [NEW]);
  assert.equal(ended.doc.lastChild?.type.name, "secret");
  assert.equal(ended.selection.$from.node(1).type.name, "secret", "the cursor is in the secret");
  assert.equal(ended.selection.$from.parent.type.name, "paragraph");
  // The cursor in the list's second item: the secret goes after the whole list, never inside it.
  const inList = start.apply(start.tr.setSelection(TextSelection.create(start.doc, inside(start.doc, 1, 3) + start.doc.child(1).child(0).nodeSize)));
  assert.equal(afterCursor(inList), 2);
  const after = inList.apply(addSecret(inList, afterCursor(inList), NEW)!);
  assert.deepEqual(after.doc.content.content.map((n) => n.type.name), ["paragraph", "bulletList", "secret", "paragraph"]);
  assert.equal(checkDocument(after.doc.toJSON()).ok, true);
});

test("an empty line right before a new secret gives it its place, so none stays above it as a gap, and a line with text stays", () => {
  const empty = { type: "paragraph" };
  const types = (s: EditorState) => s.doc.content.content.map((n) => n.type.name);
  const add = (s: EditorState, index: number) => s.apply(addSecret(s, index, NEW)!);
  const alone = add(state(doc(empty)), 1);
  assert.deepEqual(types(alone), ["secret"], "a page without text");
  assert.equal(alone.selection.$from.node(1).type.name, "secret");
  const bare = alone.apply(deleteSecret(alone, NEW)!.tr);
  assert.deepEqual(types(bare), ["paragraph"], "and deleted again, the empty line is back");
  assert.deepEqual(types(add(state(doc(p("a"), empty)), 2)), ["paragraph", "secret"], "at the end");
  const between = add(state(doc(p("a"), empty, p("b"))), 2);
  assert.deepEqual(types(between), ["paragraph", "secret", "paragraph"], "/secret on an empty line");
  assert.equal(between.selection.$from.node(1).type.name, "secret");
  assert.deepEqual(types(add(state(doc(empty, p("a"))), 2)), ["paragraph", "paragraph", "secret"], "an empty line elsewhere is the writer's");
});

test("Make secret moves the top-level blocks the selection touches whole, a list or a table included, and none from inside a secret", () => {
  const start = state(doc(p("before"), list("one", "two", "three"), p("after")));
  // From the list's second item into the paragraph after: the whole list moves, and the paragraph.
  const from = inside(start.doc, 1, 3) + start.doc.child(1).child(0).nodeSize;
  const to = inside(start.doc, 2) + 2;
  const selected = start.apply(start.tr.setSelection(TextSelection.create(start.doc, from, to)));
  assert.deepEqual(touchedBlocks(selected), { first: 1, last: 2 });
  assert.equal(makeSecretOff(selected), null);
  const tr = makeSecret(selected, NEW)!;
  assert.equal(tr.getMeta("addToHistory"), false);
  const made = selected.apply(tr);
  assert.deepEqual(made.doc.content.content.map((n) => n.type.name), ["paragraph", "secret"]);
  assert.deepEqual(made.doc.child(1).content.content.map((n) => n.type.name), ["bulletList", "paragraph"]);
  assert.equal(made.doc.child(1).child(0).childCount, 3, "the list moved whole");
  assert.equal(made.selection.from, from + 1, "the selection follows the blocks inside");
  assert.equal(checkDocument(made.doc.toJSON()).ok, true);
  // A selection inside the new secret, or one that touches it, makes none.
  const within = made.apply(made.tr.setSelection(TextSelection.create(made.doc, made.selection.from, made.selection.from + 2)));
  assert.equal(makeSecretOff(within), "inside");
  assert.equal(makeSecretOff(made.apply(made.tr.setSelection(TextSelection.create(made.doc, made.selection.from)))), "inside", "also with nothing selected there");
  assert.equal(makeSecret(within, S2), null);
  // An empty selection is no text selected.
  assert.equal(makeSecretOff(start), "unselected");
  // A selection that ends just before a block, between two top-level nodes, does not touch it, as a block selected by its node.
  const upTo = start.apply(start.tr.setSelection(NodeSelection.create(start.doc, 0)));
  assert.equal(upTo.selection.to, start.doc.child(0).nodeSize);
  assert.deepEqual(touchedBlocks(upTo), { first: 0, last: 0 });
  assert.equal(makeSecretOff(upTo), "unselected", "a node selected alone, as an image with its own bar, is no text selected");
});

test("a table selected by its node moves whole into a secret", () => {
  const table = { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [p("cell")] }] }] };
  const start = state(doc(p("a"), table));
  const selected = start.apply(start.tr.setSelection(NodeSelection.create(start.doc, start.doc.child(0).nodeSize)));
  const made = selected.apply(makeSecret(selected, NEW)!);
  assert.deepEqual(made.doc.child(1).content.content.map((n) => n.type.name), ["table"]);
});

test("a page holds 100 secrets at most, and no step adds a 101st", () => {
  const full = state(doc(...Array.from({ length: 100 }, (_, i) => secret(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, p("s"))), p("a")));
  assert.equal(roomForSecret(full.doc), false);
  assert.equal(addSecret(full, 0, NEW), null);
  const selected = full.apply(full.tr.setSelection(TextSelection.create(full.doc, full.doc.content.size - 2, full.doc.content.size - 1)));
  assert.equal(makeSecret(selected, NEW), null);
  assert.equal(makeSecretOff(selected), "full");
  assert.equal(restoreSecret(full, { index: 0, content: [p("x")] }, NEW), null);
  assert.equal(roomForSecret(doc(...Array.from({ length: 99 }, (_, i) => secret(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, p("s"))), p("a"))), true);
});

test("Delete secret leaves an empty paragraph when it was the page's only block, and Undo brings it back under a new ID with new handles", () => {
  // A mention and a page link, each under a handle of its own, as no handle is both (M4C3-ASTRA-11).
  const H3 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const mention = { type: "pageMention", attrs: { link: H1, text: "Mira" } };
  const only = state(doc(secret(S1, { type: "paragraph", content: [mention, { type: "text", text: " knows", marks: [{ type: "pageLink", attrs: { link: H3 } }] }] })));
  const deleted = deleteSecret(only, S1)!;
  const left = only.apply(deleted.tr);
  assert.deepEqual(left.doc.toJSON(), { type: "doc", content: [{ type: "paragraph" }] });
  assert.equal(deleted.removed.index, 0);
  let n = 0;
  const back = restoreSecret(left, deleted.removed, NEW, () => `bbbbbbbb-bbbb-4bbb-8bbb-${String(++n).padStart(12, "0")}`)!;
  assert.equal(back.tr.getMeta("addToHistory"), false);
  const restored = left.apply(back.tr);
  assert.deepEqual(secretsIn(restored.doc), [NEW]);
  assert.deepEqual([...back.renewed], [
    [H1, "bbbbbbbb-bbbb-4bbb-8bbb-000000000001"],
    [H3, "bbbbbbbb-bbbb-4bbb-8bbb-000000000002"],
  ]);
  const json = JSON.stringify(restored.doc.toJSON());
  assert.ok(!json.includes(H1) && !json.includes(H3), "no old handle comes back");
  assert.equal(restored.doc.child(0).type.name, "secret", "at its place");
  assert.equal(checkDocument(restored.doc.toJSON()).ok, true);
  assert.equal(deleteSecret(only, S2), null);
});

test("Undo of Delete secret brings a mention whose target the editor cannot name back as its text, and a page link beside it stays a link (B2-FABLE-12)", () => {
  const H2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  // The page link's own handle, as no handle is a mention's and a page link's both (M4C3-ASTRA-11).
  const H3 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const bold = [{ type: "bold" }];
  const blocks = [
    {
      type: "paragraph",
      content: [
        { type: "pageMention", attrs: { link: H1, text: "Mira" } },
        { type: "text", text: " met " },
        { type: "pageMention", attrs: { link: H2, text: "Gone" }, marks: bold },
        { type: "text", text: " here", marks: [{ type: "pageLink", attrs: { link: H3 } }] },
      ],
    },
  ];
  const left = state(doc(p("a")));
  let n = 0;
  const back = restoreSecret(left, { index: 1, content: blocks }, NEW, () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, (old) => old === H1)!;
  const restored = left.apply(back.tr);
  const [h1, h2, h3] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003"];
  assert.deepEqual([...back.renewed], [
    [H1, h1],
    [H2, h2],
    [H3, h3],
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(restored.doc.child(1).toJSON())), {
    type: "secret",
    attrs: { id: NEW },
    content: [
      {
        type: "paragraph",
        content: [
          { type: "pageMention", attrs: { link: h1, text: "Mira" } },
          { type: "text", text: " met " },
          { type: "text", text: "Gone", marks: bold },
          { type: "text", text: " here", marks: [{ type: "pageLink", attrs: { link: h3 } }] },
        ],
      },
    ],
  }, "the mention of a page it can name keeps a new handle, the other is its words with their marks, and the page link stays");
  assert.equal(checkDocument(restored.doc.toJSON()).ok, true);
});

test("an undo that brings back two secrets puts each in its own place when the first one's dead mention turns into longer text", () => {
  const H2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const before = state(doc(p("a")));
  const dead = { type: "paragraph", content: [{ type: "pageMention", attrs: { link: H1, text: "Gone for good" } }] };
  const live = { type: "paragraph", content: [mentionOf(H2), { type: "text", text: " stays" }] };
  const nodes = [secret(S1, dead), secret(S2, live)].map((n) => editorSchema.nodeFromJSON(n));
  // As the history plugin marks its own steps, so the rule takes this one for an undo.
  const tr = before.tr.insert(before.doc.content.size, Fragment.from(nodes)).setMeta("history$", { redo: false });
  assert.equal(isHistoryTransaction(tr), true);
  let n = 0;
  const back = renewReturnedSecrets([tr], before, tr, () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, (handle) => handle === H2)!;
  assert.deepEqual([...back.ids.keys()], [S1, S2]);
  assert.deepEqual(
    tr.doc.content.content.map((node) => [node.type.name, node.textContent]),
    [
      ["paragraph", "a"],
      ["secret", "Gone for good"],
      ["secret", " stays"],
    ],
  );
  assert.equal(linkHandles(tr.doc.child(2).toJSON()).length, 1);
  assert.notEqual(linkHandles(tr.doc.child(2).toJSON())[0], H2);
  assert.equal(checkDocument(tr.doc.toJSON()).ok, true);
});

test("renewing links gives each handle one new handle, however often it shows", () => {
  let n = 0;
  const renewed = new Map<string, string>();
  const out = renewLinks([{ attrs: { link: H1 } }, { marks: [{ attrs: { link: H1 } }] }, { attrs: { href: "https://example.com/" } }], renewed, () => `new-${++n}`);
  assert.deepEqual(out, [{ attrs: { link: "new-1" } }, { marks: [{ attrs: { link: "new-1" } }] }, { attrs: { href: "https://example.com/" } }]);
});

test("a secret's blocks count their depth as a body's do, so the editor's bounds match the check's", () => {
  const nested = (levels: number) => {
    let node: unknown = p("x");
    for (let i = 0; i < levels; i++) node = { type: "blockquote", content: [node] };
    return node;
  };
  assert.equal(withinBounds(doc(secret(S1, nested(18)))), true);
  assert.equal(checkDocument(doc(secret(S1, nested(18))).toJSON()).ok, true);
  assert.equal(withinBounds(doc(secret(S1, nested(19)))), false);
});

test("a secret's facts follow the page's answer, and a view hears each change once", () => {
  const facts = new SecretFacts([{ id: S1, at: 0, body: {}, updatedAt: "", audience: "dms", readers: [] }], { kind: "dms", readers: [] });
  let heard = 0;
  facts.subscribe(() => heard++);
  facts.set([{ id: S1, at: 3, body: { changed: true }, updatedAt: "later", audience: "dms", readers: [] }], { kind: "dms", readers: [] });
  assert.equal(heard, 0, "a body or a place moving changes no label");
  facts.set([{ id: S1, at: 0, body: {}, updatedAt: "", audience: "party", readers: [] }], { kind: "dms", readers: [] });
  assert.equal(heard, 1);
  assert.equal(facts.get(S1)?.audience, "party");
  assert.equal(facts.get(S2), undefined);
  facts.set([], { kind: "party", readers: [] });
  assert.equal(heard, 2);
  assert.equal(facts.page().kind, "party");
});

test("a drag that copies a secret drops nothing and says nothing, and one that moves it is ProseMirror's to move", () => {
  const node = doc(p("a"), secret(S1, p("hidden")), p("b"));
  const said: Array<string | null> = [];
  const plugin = pastePlugin((words) => said.push(words), editorSchema, null);
  const view = { state: state(node) } as unknown as EditorView;
  const drop = (slice: Slice, moved: boolean) => plugin.props.handleDrop!.call(plugin, view, { clientX: 0, clientY: 0 } as unknown as DragEvent, slice, moved);
  const withSecret = node.slice(0, node.child(0).nodeSize + node.child(1).nodeSize);
  assert.equal(drop(withSecret, false), true, "the copy is handled, so nothing drops");
  assert.equal(drop(withSecret, true), false, "a move is ProseMirror's");
  assert.equal(drop(node.slice(1, 2), false), false, "text alone drops as ever");
  assert.deepEqual(said, []);
});

test("a drag that copies links within the page drops them under new handles, each the next save names in newLinks with its target, a dead mention dropping as its text, and a move keeps its own", () => {
  const H2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const PAGE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const mention = (link: string) => ({ type: "pageMention", attrs: { link, text: "Saltmere" } });
  const map: LinkMap = { [H1]: { pageId: PAGE, title: "Saltmere", type: "place", status: null, part: "body", cover: null } };
  const links = new LinkView(map, (id) => id);
  // H1 links Saltmere, and H2 is a dead link the editor knows no target for.
  const node = doc({ type: "paragraph", content: [{ type: "text", text: "Met at " }, mention(H1)] }, { type: "paragraph", content: [mention(H2)] }, p("end"));
  let current = state(node);
  const view = {
    get state() {
      return current;
    },
    dispatch: (tr: import("@tiptap/pm/state").Transaction) => (current = current.apply(tr)),
    posAtCoords: () => ({ pos: current.doc.content.size, inside: -1 }),
    focus: () => undefined,
  } as unknown as EditorView;
  const plugin = pastePlugin(() => undefined, editorSchema, null, links);
  const drop = (slice: Slice, moved: boolean) => plugin.props.handleDrop!.call(plugin, view, { clientX: 0, clientY: 0 } as unknown as DragEvent, slice, moved);
  const slice = node.slice(0, node.child(0).nodeSize + node.child(1).nodeSize);
  assert.equal(drop(slice, true), false, "a move is ProseMirror's, its handles its own");
  assert.equal(drop(slice, false), true, "the copy drops here");
  const handles: string[] = [];
  current.doc.descendants((n) => {
    if (n.type.name === "pageMention") handles.push(String(n.attrs.link));
  });
  // The dead mention drops as its text: under a new handle with no target it is no link the server takes, and would hold
  // the save with link_refused (docs/design/m4-audiences.md, section 5.11).
  assert.equal(handles.length, 3);
  assert.deepEqual(handles.slice(0, 2), [H1, H2], "the original keeps its handles");
  const [copied] = handles.slice(2) as [string];
  assert.ok(![H1, H2].includes(copied), "the copy holds a new handle");
  assert.equal(current.doc.child(current.doc.childCount - 1).textContent, "Saltmere", "the dead mention's copy is its text");
  assert.deepEqual(links.newLinks(current.doc.toJSON()), { [copied]: PAGE }, "the next save names the copy's target, and none for the dead link");
  assert.equal(links.resolve(copied)?.title, "Saltmere", "the copy shows its target at once");
  // The same through the editor's image-aware drop, which checks the page's bounds first.
  const images = { pasted: { source: () => null }, add: () => undefined, pending: () => 0, online: () => true, fetches: () => false } as unknown as Parameters<typeof pastePlugin>[2];
  const withImages = pastePlugin(() => undefined, editorSchema, images, links);
  assert.equal(withImages.props.handleDrop!.call(withImages, view, { clientX: 0, clientY: 0 } as unknown as DragEvent, slice, false), true);
  const again: string[] = [];
  current.doc.descendants((n) => {
    if (n.type.name === "pageMention") again.push(String(n.attrs.link));
  });
  assert.equal(new Set(again).size, 4, "a second copy, under a handle of its own");
});

test("a deleted secret names each link handle it held once, in order, wherever it stands, for its Undo to link again", () => {
  const H2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const mention = (link: string) => ({ type: "pageMention", attrs: { link, text: "Saltmere" } });
  const content = [{ type: "paragraph", content: [mention(H1), { type: "text", text: " and " }, mention(H2)] }, list("x"), { type: "paragraph", content: [mention(H1)] }];
  assert.deepEqual(linkHandles(content), [H1, H2]);
  assert.deepEqual(linkHandles([p("no links")]), []);
});

/** A history-keeping editor state under the rule, whose new IDs count up, and the secrets it brought back with their handles renewed. */
function withHistory(node: ProseMirrorNode) {
  let n = 0;
  const returned: Returned[] = [];
  let s = EditorState.create({ doc: node, plugins: [history(), secretRulesPlugin({ fresh: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, returned: (back) => returned.push(back) })] });
  const apply = (tr: Transaction) => (s = s.apply(tr));
  return { state: () => s, apply, run: (command: typeof undo) => command(s, apply), returned };
}

const mentionOf = (link: string) => ({ type: "pageMention", attrs: { link, text: "Saltmere" } });

/** Pressing on, either way, never brings the deleted ID back, never holds an ID twice, and never sticks. */
function pressesOn(h: ReturnType<typeof withHistory>, deleted: string): void {
  for (const command of [undo, undo, redo, redo, undo, redo]) {
    const depth = command === undo ? undoDepth : redoDepth;
    const was = depth(h.state());
    if (command(h.state(), h.apply)) assert.ok(depth(h.state()) < was, "a press moves past its step");
    const ids = secretsIn(h.state().doc);
    assert.ok(!ids.includes(deleted), "the old ID stays deleted");
    assert.equal(new Set(ids).size, ids.length);
  }
}

test("a redo that brings back a secret Delete secret took since brings it back as a new secret, only you, under a new ID with its links under new handles, as its own Undo would (B2-FABLE-10, first case)", () => {
  const h = withHistory(doc(p("start")));
  // A paste of three blocks, the middle one holding a link. Make secret on it, then Ctrl+Z keeps the secret alone.
  const end = h.state().doc.content.size;
  const pasted = [p("A"), { type: "paragraph", content: [{ type: "text", text: "B " }, mentionOf(H1)] }, p("C")].map((b) => editorSchema.nodeFromJSON(b));
  h.apply(h.state().tr.replace(end, end, new Slice(Fragment.from(pasted), 0, 0)).setTime(5_000));
  const b = inside(h.state().doc, 2);
  h.apply(h.state().tr.setSelection(TextSelection.create(h.state().doc, b, b + 1)));
  h.apply(makeSecret(h.state(), S1)!);
  assert.equal(h.run(undo), true);
  assert.deepEqual(secretsIn(h.state().doc), [S1]);
  // Delete secret, then redo: the paste comes back, and with it the secret's blocks, under a new ID.
  h.apply(deleteSecret(h.state(), S1)!.tr);
  assert.deepEqual(secretsIn(h.state().doc), []);
  assert.equal(h.run(redo), true);
  const back = secretsIn(h.state().doc);
  assert.equal(back.length, 1);
  assert.notEqual(back[0], S1, "the old ID, which a save may have deleted, never comes back");
  const node = h.state().doc.content.content.find((n) => n.type.name === "secret")!;
  assert.equal(node.textContent, "B ", "the block's text, its mention beside it");
  const handles = linkHandles(node.content.toJSON());
  assert.equal(handles.length, 1);
  assert.notEqual(handles[0], H1);
  assert.deepEqual(h.returned, [{ ids: new Map([[S1, back[0]!]]), renewed: new Map([[H1, handles[0]!]]) }], "the editor hears the new ID and handle, to name the link's target and drop the deleted line");
  assert.equal(checkDocument(h.state().doc.toJSON()).ok, true);
  pressesOn(h, S1);
});

test("an undo of a drag that moved a secret, after Delete secret took it, brings it back as a new secret too, and an undo that brings none back renews nothing (B2-FABLE-10, second case)", () => {
  const h = withHistory(doc(secret(S1, { type: "paragraph", content: [mentionOf(H1)] }), p("a"), p("b")));
  const node = h.state().doc.child(0);
  const moved = h.state().tr.delete(0, node.nodeSize);
  moved.insert(moved.doc.content.size, node);
  h.apply(moved.setTime(5_000));
  assert.deepEqual(secretsIn(h.state().doc), [S1]);
  h.apply(deleteSecret(h.state(), S1)!.tr);
  assert.equal(h.run(undo), true);
  const back = secretsIn(h.state().doc);
  assert.equal(back.length, 1);
  assert.notEqual(back[0], S1);
  assert.deepEqual([...(h.returned[0]?.ids ?? [])], [[S1, back[0]]]);
  assert.notEqual(linkHandles(h.state().doc.toJSON())[0], H1);
  pressesOn(h, S1);
  // An undo and a redo of plain text bring back no secret, and renew none.
  const plain = withHistory(doc(p("a"), secret(S1, p("x"))));
  plain.apply(plain.state().tr.insertText("b", 2).setTime(1_000));
  assert.equal(plain.run(undo), true);
  assert.equal(plain.run(redo), true);
  assert.deepEqual(secretsIn(plain.state().doc), [S1]);
  assert.deepEqual(plain.returned, []);
});

test("a paste over a selection that holds a secret says the secret stays, once, not that the paste is too much, and the rule says nothing while the paste is only checked (B2-FABLE-11)", () => {
  const said: Array<string | null> = [];
  let refused = 0;
  let s = EditorState.create({ doc: doc(p("a"), secret(S1, p("hidden")), p("b")), plugins: [secretRulesPlugin({ refused: () => refused++ })] });
  s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, 1, s.doc.content.size - 1)));
  const plugin = pastePlugin((words) => said.push(words), editorSchema, null);
  const view = { state: s, dispatch: (tr: Transaction) => (s = s.apply(tr)) } as unknown as EditorView;
  const slice = new Slice(Fragment.from(editorSchema.nodeFromJSON(p("pasted"))), 0, 0);
  const clipboardData = { files: [], getData: (type: string) => (type === "text/plain" ? "pasted" : "") };
  assert.equal(plugin.props.handlePaste!.call(plugin, view, { clipboardData } as unknown as ClipboardEvent, slice), true);
  assert.deepEqual(said, [EDITOR_WORDS.secretStays]);
  assert.equal(refused, 0, "the checks of the paste and of its text say nothing");
  assert.deepEqual(secretsIn(s.doc), [S1]);
  // A paste too big for the page, with no secret in its way, still says so.
  const plain = EditorState.create({ doc: doc(p("a")), plugins: [secretRulesPlugin({ refused: () => refused++ })] });
  const big = new Slice(Fragment.from(Array.from({ length: 30 }, () => editorSchema.nodeFromJSON(p("x".repeat(10_000))))), 0, 0);
  said.length = 0;
  const html = { files: [], getData: (type: string) => (type === "text/html" ? "<p>x</p>" : "") };
  plugin.props.handlePaste!.call(plugin, { state: plain, dispatch: () => undefined } as unknown as EditorView, { clipboardData: html } as unknown as ClipboardEvent, big);
  assert.deepEqual(said, [EDITOR_WORDS.tooMuch]);
});

test("a secret history brings back after its deletion was stored and another secret was deleted gets its links' targets from its own deletion's record, so its new handles go in newLinks rather than turning dead (M4C2-ASTRA-07)", () => {
  const H2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const [PA, PB] = ["33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"];
  const target = (pageId: string) => ({ pageId, title: "Saltmere", type: "place" as const, status: null, cover: null, part: "body" });
  const view = new LinkView({ [H1]: target(PA), [H2]: target(PB) } satisfies LinkMap, (id) => id);
  const deletedLinks = new DeletedLinks<{ pageId: string; target: ShownTarget | null }>();
  const h = withHistory(doc(secret(S1, { type: "paragraph", content: [mentionOf(H1)] }), secret(S2, { type: "paragraph", content: [mentionOf(H2)] }), p("a"), p("b")));
  /** Delete secret as the editor runs it: each link's target as it is now, recorded with the secret's ID. */
  const remove = (id: string) => {
    let node: ProseMirrorNode | null = null;
    h.state().doc.forEach((child) => {
      if (child.type.name === "secret" && child.attrs.id === id) node = child;
    });
    const targets = new Map<string, { pageId: string; target: ShownTarget | null }>();
    for (const handle of linkHandles((node as ProseMirrorNode | null)?.content.toJSON())) {
      const pageId = view.pageOf(handle);
      if (pageId !== null) targets.set(handle, { pageId, target: view.resolve(handle) });
    }
    deletedLinks.took(id, targets);
    h.apply(deleteSecret(h.state(), id)!.tr);
  };
  // Drag S1 to the end, Delete secret on it, and its save is stored: the page's map no longer holds its link.
  const node = h.state().doc.child(0);
  const moved = h.state().tr.delete(0, node.nodeSize);
  moved.insert(moved.doc.content.size, node);
  h.apply(moved.setTime(5_000));
  remove(S1);
  view.acknowledged({}, { [H2]: target(PB) });
  assert.equal(view.pageOf(H1), null);
  // Then Delete secret on S2, whose "Secret deleted." line now offers Undo, and Ctrl+Z undoes the drag.
  remove(S2);
  assert.equal(h.run(undo), true);
  const back = h.returned.at(-1)!;
  assert.deepEqual([...back.ids.keys()], [S1], "S1 comes back under a new ID");
  const handle = back.renewed.get(H1)!;
  for (const [made, was] of deletedLinks.targets(back, (old) => {
    const pageId = view.pageOf(old);
    return pageId === null ? null : { pageId, target: view.resolve(old) };
  }))
    view.made(made, was.pageId, was.target);
  assert.deepEqual(view.newLinks(h.state().doc.toJSON()), { [handle]: PA }, "the next save names its link's target");
  assert.equal(view.resolve(handle)?.pageId, PA, "and the link shows live meanwhile");
  // A handle the page's map still names takes its target from there, and one neither knows stays dead.
  const live = new DeletedLinks<string>();
  assert.deepEqual(live.targets({ ids: new Map([[S1, NEW]]), renewed: new Map([[H1, "new-1"], [H2, "new-2"]]) }, (old) => (old === H2 ? PB : null)), [["new-2", PB]]);
});

test("a save's kept secrets come back at their index among the public blocks, after the secrets there, outside the history, and never twice (M4C2-SEC-06)", () => {
  const S3 = "33333333-3333-4333-8333-333333333333";
  const s = EditorState.create({ doc: doc(p("a"), secret(S1, p("one")), p("b"), p("c")), plugins: [history(), secretRulesPlugin()] });
  const tr = showKept(s, [
    { id: S2, at: 1, body: { type: "doc", content: [p("two")] } },
    { id: S3, at: 3, body: { type: "doc", content: [p("three")] } },
    { id: S1, at: 0, body: { type: "doc", content: [p("held already")] } },
  ])!;
  assert.equal(tr.getMeta("addToHistory"), false);
  const after = s.apply(tr);
  assert.deepEqual(
    after.doc.toJSON().content.map((n: { type: string; attrs?: { id: string } }) => (n.type === "secret" ? n.attrs!.id : n.type)),
    ["paragraph", S1, S2, "paragraph", "paragraph", S3],
  );
  assert.equal(undoDepth(after), 0, "nothing for Ctrl+Z to take away");
  assert.equal(showKept(after, [{ id: S2, at: 1, body: { type: "doc", content: [p("two")] } }]), null, "a secret the document holds is never added twice");
});
