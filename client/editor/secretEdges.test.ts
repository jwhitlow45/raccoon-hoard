import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Editor } from "@tiptap/core";
import { baseKeymap, splitBlock } from "@tiptap/pm/commands";
import { Fragment, type Node as ProseMirrorNode, Slice } from "@tiptap/pm/model";
import { GapCursor } from "@tiptap/pm/gapcursor";
import { undo } from "@tiptap/pm/history";
import { deleteTable } from "@tiptap/pm/tables";
import { type Command, EditorState, NodeSelection, type Plugin, type Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { editorExtensions } from "#shared/editor/extensions.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { EDITOR_WORDS } from "../lib/editorWords.ts";
import { SECRET_WORDS } from "../lib/secretWords.ts";
import { HoardEditor, pastePlugin, TypedInLink } from "./plugins.ts";
import { SecretEdgeKeys } from "./secretEdges.ts";
import { addSecret, deleteSecret, makeSecret, SecretRules, secretsIn } from "./secrets.ts";

/*
 * What takes text away over a secret's edge (docs/design/m4-audiences.md,
 * D-261225-55): every way a person has to do so changes nothing and says
 * why, and whole blocks still move.
 */

const [A, B, C] = ["a0000000-0000-4000-8000-000000000001", "b0000000-0000-4000-8000-000000000002", "c0000000-0000-4000-8000-000000000004"] as const;
const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const image = { type: "image", attrs: { asset: "c0000000-0000-4000-8000-000000000003" } };
const secret = (id: string, ...content: object[]) => ({ type: "secret", attrs: { id }, content });

/** A page with a list, a secret of two lines, one that begins with a picture, and one of a single line, with lines of the page's own around them. */
const page = editorSchema.nodeFromJSON({
  type: "doc",
  content: [p("Harbor"), { type: "bulletList", content: [{ type: "listItem", content: [p("Mill")] }] }, secret(A, p("Vault"), p("Coin")), secret(B, image, p("Key")), p("Ferry"), p("Town"), secret(C, p("Ring")), p("Well")],
});
/** The place just before the text `word`, or before the block that holds it, `up` levels up. */
function at(word: string, up = 0): number {
  let found = -1;
  page.descendants((node, pos) => void (node.isText && node.text === word && (found = pos)));
  const $pos = page.resolve(found);
  return up === 0 ? found : $pos.before($pos.depth - up + 1);
}
type Range = { from: number; to: number };
const block = (word: string, up = 1): Range => ({ from: at(word, up), to: at(word, up) + page.nodeAt(at(word, up))!.nodeSize });
const words = (word: string): Range => ({ from: at(word), to: at(word) + word.length });

const named = (plugins: readonly Plugin[], name: string): Plugin => plugins.find((plugin) => (plugin as unknown as { key: string }).key.startsWith(name))!;

/** The place after some letters of a text in a page. */
function placeIn(doc: ProseMirrorNode, text: string, letters: number): number {
  let found = -1;
  doc.descendants((node, pos) => void (node.text === text && (found = pos + letters)));
  return found;
}

/** A page in a state with every rule of the editor, where `from` to `to` is selected, and what the rules said. */
function selecting({ from, to }: Range, doc: ProseMirrorNode = page) {
  const said: string[] = [];
  const say = (line: string | null) => void (line !== null && said.push(line));
  const { plugins } = new Editor({ element: null, content: page.toJSON() as object, extensions: [...editorExtensions, HoardEditor.configure({ onNote: say }), SecretRules.configure({ refused: say }), TypedInLink] }).extensionManager;
  const on = {
    said,
    state: EditorState.create({ doc, selection: TextSelection.create(doc, from, to), plugins }),
    dispatch: (tr: Transaction) => void (on.state = on.state.apply(tr)),
    run: (command: Command) => void command(on.state, on.dispatch),
    /** Pastes text as the editor's own plugin does, and then, where that leaves it to ProseMirror, as that does. */
    paste: (text: string) => {
      const slice = new Slice(Fragment.from(on.state.schema.nodes.paragraph!.create(null, on.state.schema.text(text))), 1, 1);
      const clipboardData = { files: [], getData: (type: string) => (type === "text/plain" ? text : "") };
      const plugin = named(plugins, "hoardPaste");
      if (plugin.props.handlePaste!.call(plugin, view({}), { clipboardData } as unknown as ClipboardEvent, slice) !== true) on.dispatch(on.state.tr.replaceSelection(slice).setMeta("paste", true).setMeta("uiEvent", "paste"));
    },
    /** Begins a word an input method puts together over what is selected, in a browser that shows the same as selected. */
    compose: (word: number) => {
      const { selection } = on.state;
      const range = { startContainer: null, startOffset: selection.from, endContainer: null, endOffset: selection.to, collapsed: selection.empty };
      const dom = { contains: () => true, ownerDocument: { getSelection: () => ({ rangeCount: 1, getRangeAt: () => range }) } };
      const plugin = named(plugins, "hoardTypeOver");
      const shown = view({ dom, posAtDOM: (_in: null, pos: number) => pos, editable: true, composing: false, domObserver: { flushingSoon: -1, flush: () => undefined }, input: { compositionID: word } });
      plugin.props.handleDOMEvents!.compositionstart!.call(plugin, shown, null!);
    },
  };
  /** The editor's view as a rule asks it, which reads the state anew after each step it makes. */
  const view = (more: object) => Object.defineProperty({ ...more, dispatch: on.dispatch }, "state", { get: () => on.state }) as EditorView;
  return on;
}
type On = ReturnType<typeof selecting>;

/** Everything a person does that takes what is selected away. */
const TAKES: Record<string, (on: On) => void> = {
  "a delete key": (on) => on.run(baseKeymap.Backspace!),
  "a cut": (on) => on.dispatch(on.state.tr.deleteSelection().setMeta("uiEvent", "cut")),
  "a letter": (on) => on.dispatch(on.state.tr.insertText("x")),
  "Enter": (on) => on.run(splitBlock),
  "a line break": (on) => on.dispatch(on.state.tr.replaceSelectionWith(on.state.schema.nodes.hardBreak!.create())),
  "a divider": (on) => on.dispatch(on.state.tr.replaceSelectionWith(on.state.schema.nodes.horizontalRule!.create())),
  "a paste": (on) => on.paste("pasted"),
  "a composed word": (on) => {
    on.compose(1);
    for (const letter of "wo") on.dispatch(on.state.tr.insertText(letter).setMeta("composition", 1));
  },
  "what the browser left": (on) => on.dispatch(on.state.tr.delete(on.state.selection.from, on.state.selection.to)),
  "a change of two steps": (on) => on.dispatch(on.state.tr.insertText("x", at("Well")).delete(on.state.selection.from, on.state.selection.to)),
};

test("nothing takes text away over a secret's edge, and a line says so", () => {
  const across: Record<string, Range> = {
    "from a line before a secret into it": { from: at("Mill") + 1, to: at("Vault") + 2 },
    "from a line before a secret to its end": { from: at("Mill") + 1, to: at("Coin") + 4 },
    "from a secret into the line after it": { from: at("Key") + 1, to: at("Ferry") + 2 },
    "from a secret's start through a whole line after it": { from: at("Key"), to: at("Ferry") + 5 },
    "from a secret into the next": { from: at("Coin") + 2, to: at("Key") + 1 },
    "from the end of a secret to the start of the next": { from: at("Coin") + 4, to: at("Key") },
    "from a secret past the next": { from: at("Coin") + 2, to: at("Ferry") + 2 },
    "from a line into a secret of one line": { from: at("Town") + 2, to: at("Ring") + 2 },
    "from a secret of one line into the line after it": { from: at("Ring") + 2, to: at("Well") + 2 },
  };
  for (const [where, range] of Object.entries(across)) {
    for (const [what, take] of Object.entries(TAKES)) {
      const on = selecting(range);
      take(on);
      const { doc, selection } = on.state;
      assert.equal(doc.toString(), page.toString(), `${what}, ${where}`);
      assert.deepEqual([selection.from, selection.to], [range.from, range.to], `${what}, ${where}: what was selected stays selected`);
      // ProseMirror gives a block the place of a secret that is selected to its end.
      const whole = what === "a divider" && range.to === at("Coin") + 4;
      assert.deepEqual(on.said, [whole ? EDITOR_WORDS.secretStays : SECRET_WORDS.acrossEdge], `${what}, ${where}`);
    }
  }
});

test("the letters of a composed word that was refused say nothing more, whatever the browser makes of them", async () => {
  const on = selecting({ from: at("Harbor") + 1, to: at("Ferry") + 1 });
  on.compose(1);
  assert.deepEqual(on.said, [EDITOR_WORDS.secretStays]);
  await null;
  // In WebKit what such a letter changed can end in a secret's line, where the selection went on past it.
  const letters = (word: string) => on.state.tr.insertText(word, at("Harbor") + 1, at("Coin") + 2);
  for (const word of ["w", "wo"]) on.dispatch(letters(word).setMeta("composition", 1));
  assert.deepEqual(on.said, [EDITOR_WORDS.secretStays]);
  assert.equal(on.state.doc.toString(), page.toString());
  on.dispatch(letters("x").setMeta("composition", 2));
  assert.deepEqual(on.said, [EDITOR_WORDS.secretStays, SECRET_WORDS.acrossEdge], "the next word is asked anew");
});

test("what takes text away within the page or within a secret goes on, and so does all that moves whole blocks or takes none", () => {
  for (const [where, range] of Object.entries({
    "over two lines of the page": { from: at("Harbor") + 2, to: at("Mill") + 2 },
    "over a line after the secrets": { from: at("Ferry") + 1, to: at("Town") + 1 },
    "in a secret's own line": { from: at("Vault") + 1, to: at("Vault") + 3 },
    "over two lines of a secret": { from: at("Vault") + 1, to: at("Coin") + 2 },
    "over all of a secret's line": words("Ring"),
  })) {
    for (const [what, take] of Object.entries(TAKES)) {
      const on = selecting(range);
      take(on);
      assert.notEqual(on.state.doc.toString(), page.toString(), `${what}, ${where}`);
      assert.deepEqual(on.said, [], `${what}, ${where}`);
    }
  }
  const moved = ({ from, to }: Range, place: number) => ({ state }: On) => {
    const { tr, doc } = state;
    tr.delete(from, to);
    return tr.insert(tr.mapping.map(place), doc.slice(from, to).content).setMeta("uiEvent", "drop");
  };
  const whole: Record<string, [Range, (on: On) => Transaction | null]> = {
    "a block into a secret": [words("Ferry"), moved(block("Ferry"), at("Vault", 1))],
    "a block out of a secret": [words("Key"), moved(block("Key"), at("Ferry", 1))],
    "a secret to elsewhere": [words("Vault"), moved(block("Vault", 2), at("Town", 1))],
    "Make secret": [{ from: at("Ferry") + 1, to: at("Town") + 1 }, ({ state }) => makeSecret(state, "c0000000-0000-4000-8000-000000000009")],
    "Delete secret": [words("Vault"), ({ state }) => deleteSecret(state, A)!.tr],
    "bold text over an edge": [{ from: at("Mill") + 1, to: at("Vault") + 2 }, ({ state }) => state.tr.addMark(at("Mill") + 1, at("Vault") + 2, state.schema.marks.bold!.create())],
  };
  for (const [what, [range, change]] of Object.entries(whole)) {
    const on = selecting(range);
    on.dispatch(change(on)!);
    assert.notEqual(on.state.doc.toString(), page.toString(), what);
    assert.deepEqual(on.said, [], what);
  }
});

test("an edit wholly inside one secret goes on, whatever blocks ProseMirror takes apart for it", () => {
  const item = (...content: object[]) => ({ type: "listItem", content });
  const list = (...items: object[]) => ({ type: "bulletList", content: items });
  const quote = (...content: object[]) => ({ type: "blockquote", content });
  const rows: Array<[what: string, content: object[], from: [string, number], to: [string, number], left: string]> = [
    ["its first line, by Shift+Down from its start", [p("Vault"), p("Coin"), p("Key")], ["Vault", 0], ["Coin", 0], "Coin|Key"],
    ["a list and the line after it", [list(item(p("Vault")), item(p("Coin"))), p("Key")], ["Vault", 0], ["Key", 3], ""],
    ["from a list's item into the line after it", [list(item(p("Vault")), item(p("Coin"))), p("Key")], ["Vault", 2], ["Key", 2], "Vay"],
    ["from a quote into the line after it", [quote(p("Vault")), p("Key")], ["Vault", 2], ["Key", 2], "Vay"],
    ["a line and the list after it", [p("Key"), list(item(p("Vault")), item(p("Coin")))], ["Key", 0], ["Coin", 4], ""],
    ["a list with a list in it", [list(item(p("Vault")), item(p("Coin"), list(item(p("Key")))))], ["Vault", 0], ["Key", 3], ""],
  ];
  for (const [what, content, from, to, left] of rows) {
    const doc = editorSchema.nodeFromJSON({ type: "doc", content: [p("Harbor"), secret(A, ...content), p("Well")] });
    const range = { from: placeIn(doc, ...from), to: placeIn(doc, ...to) };
    for (const [how, take] of Object.entries(TAKES)) {
      if (how === "a change of two steps") continue;
      const on = selecting(range, doc);
      take(on);
      const now = on.state.doc;
      // **Enter** over all of a secret that is a list leaves the new line after the secret, as it does after any list.
      const own = now.children.flatMap((node) => (node.type.name === "secret" || node.textContent === "" ? [] : [node.textContent]));
      assert.deepEqual([now.eq(doc), own, secretsIn(now), on.said], [false, ["Harbor", "Well"], [A], []], `${how}, ${what}`);
      if (how === "a delete key") assert.equal(now.child(1).textBetween(0, now.child(1).content.size, "|").replace(/^\|+|\|+$/g, ""), left, what);
    }
  }
});

test("what is typed after all of a secret's list went stays in the secret", () => {
  const list = { type: "bulletList", content: [{ type: "listItem", content: [p("Vault")] }, { type: "listItem", content: [p("Coin")] }] };
  const doc = editorSchema.nodeFromJSON({ type: "doc", content: [p("Harbor"), secret(A, list), p("Well")] });
  for (const how of ["a delete key", "a cut", "Enter"]) {
    const on = selecting({ from: placeIn(doc, "Vault", 0), to: placeIn(doc, "Coin", 4) }, doc);
    TAKES[how]!(on);
    on.dispatch(on.state.tr.insertText("New"));
    const secretText = on.state.doc.children.find((node) => node.type.name === "secret")!.textContent;
    assert.deepEqual([secretText, on.state.doc.lastChild!.textContent], ["New", "Well"], how);
  }
  // Whatever takes nothing selected away leaves the cursor where it puts it, as **Add a secret** and **Add text** do.
  for (const { from, to } of [{ from: at("Vault") + 2, to: at("Vault") + 2 }, words("Vault")]) {
    const added = selecting({ from, to });
    added.dispatch(addSecret(added.state, 3, "c0000000-0000-4000-8000-000000000009")!);
    added.dispatch(added.state.tr.insertText("New"));
    assert.equal(added.state.doc.child(3).textContent, "New");
    const under = selecting({ from, to });
    const line = under.state.tr.insert(page.content.size, editorSchema.nodes.paragraph!.create());
    under.dispatch(line.setSelection(TextSelection.atEnd(line.doc)).insertText("New"));
    assert.deepEqual([under.state.doc.lastChild!.textContent, under.state.selection.to], ["New", under.state.doc.content.size - 1]);
  }
  // So does `/secret`, which takes what was typed of it away.
  const slash = selecting({ from: at("Vault") + 5, to: at("Vault") + 5 });
  slash.dispatch(addSecret(slash.state, 3, "c0000000-0000-4000-8000-000000000009")!.delete(at("Vault") + 3, at("Vault") + 5));
  slash.dispatch(slash.state.tr.insertText("New"));
  assert.deepEqual([slash.state.doc.child(2).textContent, slash.state.doc.child(3).textContent], ["VauCoin", "New"]);
  // An undo goes to what it undid, as to words in the page that were dragged into the secret.
  const dropped = selecting(words("Ferry"));
  const drag = dropped.state.tr.deleteSelection().insertText("Ferry", at("Vault"));
  dropped.dispatch(drag.setSelection(TextSelection.create(drag.doc, at("Vault"), at("Vault") + 5)).setMeta("uiEvent", "drop"));
  dropped.run(undo);
  assert.deepEqual([dropped.state.doc.toString(), dropped.state.selection.from], [page.toString(), at("Ferry")]);
  // A drop's selection goes where the text goes.
  const on = selecting({ from: placeIn(doc, "Vault", 0), to: placeIn(doc, "Coin", 4) }, doc);
  const { tr } = on.state;
  tr.deleteSelection();
  const end = tr.doc.content.size;
  tr.insert(end, editorSchema.nodeFromJSON(p("Moved")));
  on.dispatch(tr.setSelection(TextSelection.create(tr.doc, end + 1, end + 6)).setMeta("uiEvent", "drop"));
  assert.equal(on.state.selection.from, end + 1);
});

test("the next letter stays in the secret where a block at its end went or a paste ends it, and never takes a picture's place", () => {
  const list = { type: "bulletList", content: ["Vault", "Coin"].map((text) => ({ type: "listItem", content: [p(text)] })) };
  const table = { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [p("Cell")] }] }] };
  const empty = { type: "paragraph" };
  const pastes = (...content: object[]) => (on: On) => on.dispatch(on.state.tr.replaceSelection(new Slice(Fragment.from(content.map((one) => on.state.schema.nodeFromJSON(one))), 0, 0)).setMeta("paste", true).setMeta("uiEvent", "paste"));
  const picture = (on: On) => on.dispatch(on.state.tr.setSelection(NodeSelection.create(on.state.doc, on.state.doc.child(0).nodeSize + on.state.doc.child(1).nodeSize - 2)));
  // As TipTap's **Delete** takes the line the cursor is in.
  const emptyLine = (on: On) => {
    on.dispatch(on.state.tr.setSelection(TextSelection.create(on.state.doc, on.state.selection.from + 2)));
    const { $from } = on.state.selection;
    on.dispatch(on.state.tr.delete($from.before(), $from.after()));
  };
  const rows: Array<[what: string, content: object[], from: [string, number], to: [string, number], change: (on: On) => void, left: string[]]> = [
    ["a list after a line", [p("Key"), list], ["Vault", 0], ["Coin", 4], TAKES["a delete key"]!, ["KeyNew"]],
    ["a list after a picture", [image, list], ["Vault", 0], ["Coin", 4], TAKES["a delete key"]!, ["image", "New"]],
    ["a picture after a line", [p("Key"), image], ["Key", 0], ["Key", 0], (on) => (picture(on), TAKES["a delete key"]!(on)), ["KeyNew"]],
    ["a picture after a picture", [p("Key"), image, image], ["Key", 0], ["Key", 0], (on) => (picture(on), TAKES["a delete key"]!(on)), ["KeyNew", "image"]],
    ["an empty line, by Delete", [p("Key"), empty], ["Key", 3], ["Key", 3], emptyLine, ["KeyNew"]],
    ["a table", [p("Key"), table], ["Cell", 1], ["Cell", 1], (on) => on.run(deleteTable), ["KeyNew"]],
    ["a pasted table", [p("Key")], ["Key", 3], ["Key", 3], pastes(table), ["Key", "Cell", "New"]],
    ["a pasted picture", [p("Key")], ["Key", 3], ["Key", 3], pastes(image), ["Key", "image", "New"]],
    ["a pasted divider", [p("Key")], ["Key", 3], ["Key", 3], pastes({ type: "horizontalRule" }), ["Key", "horizontalRule", "New"]],
  ];
  for (const [what, content, from, to, change, left] of rows) {
    const doc = editorSchema.nodeFromJSON({ type: "doc", content: [p("Harbor"), secret(A, ...content), p("Well")] });
    const on = selecting({ from: placeIn(doc, ...from), to: placeIn(doc, ...to) }, doc);
    change(on);
    assert.ok(!on.state.doc.eq(doc), what);
    const changed = on.state;
    on.dispatch(on.state.tr.insertText("New"));
    assert.deepEqual(on.state.doc.children.map((node) => node.textContent), ["Harbor", left.filter((one) => one !== "image" && one !== "horizontalRule").join(""), "Well"], what);
    assert.deepEqual(on.state.doc.child(1).children.map((node) => node.textContent || node.type.name), left, what);
    on.state = changed;
    on.run(undo);
    assert.equal(on.state.doc.toString(), doc.toString(), `${what}: one Undo takes back the change and the line it brought`);
  }
});

test("a whole line of the page goes that is selected up to a secret's first place, and a letter over it doesn't", () => {
  const range = { from: at("Town"), to: at("Ring") };
  const on = selecting(range);
  TAKES["a delete key"]!(on);
  assert.deepEqual(on.state.doc.children.map((node) => node.textContent), ["Harbor", "Mill", "VaultCoin", "Key", "Ferry", "Ring", "Well"]);
  assert.deepEqual(on.said, []);
  for (const how of ["a letter", "a paste", "a composed word"]) {
    const over = selecting(range);
    TAKES[how]!(over);
    assert.deepEqual([over.state.doc.toString(), over.said], [page.toString(), [SECRET_WORDS.acrossEdge]], how);
  }
});

test("once a word over such a line is refused, ProseMirror's own deletion of it doesn't happen either, and the next word is asked anew", async () => {
  const on = selecting({ from: at("Town"), to: at("Ring") });
  on.compose(1);
  on.dispatch(on.state.tr.deleteSelection());
  assert.deepEqual([on.state.doc.toString(), on.said], [page.toString(), [SECRET_WORDS.acrossEdge]]);
  await null;
  on.dispatch(on.state.tr.insertText("x", at("Well")).setMeta("composition", 2));
  assert.equal(on.state.doc.lastChild!.textContent, "xWell");
});

test("a selection from the end of a secret through the empty line after it stays refused", () => {
  const doc = editorSchema.nodeFromJSON({ type: "doc", content: [p("Harbor"), secret(A, p("Vault")), { type: "paragraph" }] });
  const on = selecting({ from: placeIn(doc, "Vault", 1), to: doc.content.size - 1 }, doc);
  TAKES["a delete key"]!(on);
  assert.deepEqual([on.state.doc.toString(), on.said], [doc.toString(), [SECRET_WORDS.acrossEdge]]);
});

test("over a whole secret the editor still says that a secret stays", () => {
  for (const [what, take] of Object.entries(TAKES)) {
    const on = selecting({ from: at("Harbor") + 1, to: at("Ferry") + 1 });
    take(on);
    assert.equal(on.state.doc.toString(), page.toString(), what);
    assert.deepEqual(on.said, [EDITOR_WORDS.secretStays], what);
  }
});

/** The plugin of the keys at a secret's edge, and a page in it, with the cursor at a place or what is selected. */
function atRules(doc: ProseMirrorNode, from: number | Selection, to = Number(from), editable = true) {
  const said: string[] = [];
  const { plugins } = new Editor({ element: null, content: page.toJSON() as object, extensions: [...editorExtensions, SecretEdgeKeys.configure({ said: (line) => said.push(line) })] }).extensionManager;
  const plugin = named(plugins, "hoardSecretEdgeKeys");
  const selection = typeof from === "number" ? TextSelection.create(doc, from, to) : from;
  const view = { state: EditorState.create({ doc, selection }), editable } as unknown as EditorView;
  /** Whether the rules took a key from the browser, and what they said. */
  const press = (key: string, more: object = {}) => [plugin.props.handleKeyDown!.call(plugin, view, { key, ctrlKey: false, ...more } as KeyboardEvent), said.splice(0)];
  return { plugin, view, said, press };
}

/**
 * An event of the browser's over what the editor holds selected: whether
 * the rules took it, whether the browser still does what it does, what they
 * said, and the keys they gave the editor instead. The browser shows the
 * same selected, or what `shown` says, and has told of it or, with `late`,
 * tells of it once it is read.
 */
function fire(type: "beforeinput" | "cut" | "keypress", event: object, doc: ProseMirrorNode, from: number | Selection, to?: number, { editable = true, composing = false, shown, late }: { editable?: boolean; composing?: boolean; shown?: Range; late?: Range } = {}) {
  const { plugin, view, said } = atRules(doc, from, to, editable);
  const keys: string[] = [];
  const seen = () => shown ?? late ?? view.state.selection;
  const range = () => ({ startContainer: null, startOffset: seen().from, endContainer: null, endOffset: seen().to, collapsed: seen().from === seen().to });
  Object.assign(view, {
    composing,
    dom: { contains: () => true, ownerDocument: { getSelection: () => ({ rangeCount: 1, getRangeAt: range }) } },
    posAtDOM: (_in: null, pos: number) => pos,
    domObserver: { flushingSoon: -1, flush: () => void (late !== undefined && Object.assign(view, { state: view.state.apply(view.state.tr.setSelection(TextSelection.create(doc, late.from, late.to))) })) },
    someProp: (_name: string, run: (press: unknown) => unknown) => run((_view: unknown, { type: kind, key, shiftKey }: KeyboardEvent) => keys.push(`${kind} ${shiftKey ? "Shift+" : ""}${key}`)),
  });
  let prevented = false;
  const taken = plugin.props.handleDOMEvents![type]!.call(plugin, view, { cancelable: true, preventDefault: () => (prevented = true), ...event } as never);
  return [taken, prevented, said, keys];
}
const [REFUSED, LEFT] = [[true, true, [SECRET_WORDS.acrossEdge], []], [false, false, [], []]];
/** The editor is given this key instead. */
const given = (key: string) => [true, true, [], [`keydown ${key}`]];

/** Node has no keyboard. */
before(() => {
  const made = class {
    constructor(type: string, init: object) {
      Object.assign(this, { type }, init);
    }
  };
  Object.defineProperty(globalThis, "KeyboardEvent", { value: made, configurable: true });
});
after(() => void Reflect.deleteProperty(globalThis, "KeyboardEvent"));

test("Backspace at a secret's first place and Delete at its last do nothing, and a line says why", () => {
  const { acrossEdge } = SECRET_WORDS;
  const [taken, left] = [[true, [acrossEdge]], [false, []]];
  const first = at("Vault");
  const last = at("Coin") + 4;
  const rows: Array<[string, number, unknown, unknown]> = [
    ["a secret's first place", first, taken, left],
    ["a secret's last place", last, left, taken],
    ["a letter into a secret", first + 1, left, left],
    ["the end of its first line", first + 5, left, left],
    ["the start of its last line", at("Coin"), left, left],
    ["a secret's own line after a picture", at("Key"), left, left],
    ["the only line of a secret, at its start", at("Ring"), taken, left],
    ["the only line of a secret, at its end", at("Ring") + 4, left, taken],
    ["the page's start", at("Harbor"), left, left],
    ["the page's end", at("Well") + 4, left, left],
    // The editor selects the whole secret there, which comes first.
    ["a line before a secret", at("Town") + 4, left, taken],
    ["a line after a secret", at("Well"), taken, left],
  ];
  for (const [where, pos, back, forward] of rows) {
    const { press } = atRules(page, pos);
    assert.deepEqual(press("Backspace"), back, `Backspace at ${where}`);
    assert.deepEqual(press("Delete"), forward, `Delete at ${where}`);
    assert.deepEqual(press("Enter"), left, `Enter at ${where}`);
  }
  // With nothing of the page past the edge there is nothing these keys would take.
  const alone = editorSchema.nodeFromJSON({ type: "doc", content: [secret(A, p("Vault"))] });
  assert.deepEqual(atRules(alone, 2).press("Backspace"), left);
  assert.deepEqual(atRules(alone, 7).press("Delete"), left);
  // Something selected is the rule for secrets' to keep, and a page that only reads has no keys.
  assert.deepEqual(atRules(page, first, first + 2).press("Backspace"), left);
  assert.deepEqual(atRules(page, first, first, false).press("Backspace"), left);
});

test("at the page's very start and end, where no block holds the cursor, the keys and a phone's keyboard are left to the editor", () => {
  const divider = { type: "horizontalRule" };
  const pages: Record<string, object[]> = {
    secrets: [secret(A, p("Vault")), p("Harbor"), secret(B, p("Coin"))],
    "secrets of a picture alone": [secret(A, image), p("Harbor"), secret(B, image)],
    "one secret and nothing else": [secret(A, p("Vault"))],
    dividers: [divider, p("Harbor"), divider],
    pictures: [image, p("Harbor"), image],
  };
  for (const [what, content] of Object.entries(pages)) {
    const doc = editorSchema.nodeFromJSON({ type: "doc", content });
    for (const pos of [0, doc.content.size]) {
      const cursor = new GapCursor(doc.resolve(pos));
      for (const key of ["Backspace", "Delete"]) assert.deepEqual(atRules(doc, cursor).press(key), [false, []], `${key} at ${pos}, ${what}`);
      for (const inputType of ["deleteContentBackward", "deleteContentForward"]) assert.deepEqual(fire("beforeinput", { inputType }, doc, cursor), LEFT, `${inputType} at ${pos}, ${what}`);
    }
  }
});

test("a Mac's Control+H and Control+D are Backspace and Delete at a secret's edge too, and other systems' are not", (t) => {
  const { acrossEdge } = SECRET_WORDS;
  const pressed = (platform: string) => {
    t.mock.getter(globalThis, "navigator", () => ({ platform, userAgent: "" }));
    return [atRules(page, at("Vault")).press("h", { ctrlKey: true }), atRules(page, at("Coin") + 4).press("d", { ctrlKey: true }), atRules(page, at("Vault")).press("h")];
  };
  assert.deepEqual(pressed("MacIntel"), [[true, [acrossEdge]], [true, [acrossEdge]], [false, []]]);
  assert.deepEqual(pressed("Win32"), [[false, []], [false, []], [false, []]]);
});

test("what a phone's keyboard deletes at a secret's first or last place is a key of the editor's", () => {
  const [first, last] = [at("Vault"), at("Coin") + 4];
  const input = (inputType: string, pos: number, { cancelable = true, ...more }: { cancelable?: boolean; composing?: boolean; editable?: boolean } = {}) => fire("beforeinput", { inputType, cancelable }, page, pos, pos, more);
  for (const [key, here, there, kinds] of [
    ["Backspace", first, last, ["deleteContentBackward", "deleteWordBackward", "deleteSoftLineBackward"]],
    ["Delete", last, first, ["deleteContentForward", "deleteWordForward"]],
  ] as const) {
    for (const kind of kinds) {
      assert.deepEqual(input(kind, here), given(key), kind);
      assert.deepEqual(input(kind, there), LEFT, `${kind} at the other end`);
      for (const pos of [at("Harbor"), at("Ferry") + 1, at("Town") + 1, at("Well") + 4]) assert.deepEqual(input(kind, pos), LEFT, `${kind} in the page's own text`);
      for (const why of [{ cancelable: false }, { composing: true }, { editable: false }]) assert.deepEqual(input(kind, here, why), LEFT, `${kind}, ${JSON.stringify(why)}`);
    }
  }
  for (const kind of ["insertText", "insertParagraph"]) for (const pos of [first, last]) assert.deepEqual(input(kind, pos), LEFT, kind);
});

test("a cut that is refused leaves the clipboard as it was, and any other is ProseMirror's to do", () => {
  const cut = (from: number, to: number, more = {}) => fire("cut", {}, page, from, to, more);
  assert.deepEqual(cut(at("Mill") + 1, at("Vault") + 2), REFUSED);
  assert.deepEqual(cut(at("Coin") + 1, at("Key") + 2), REFUSED);
  assert.deepEqual(cut(at("Harbor") + 1, at("Ferry") + 2), [true, true, [EDITOR_WORDS.secretStays], []], "over whole secrets, which stay");
  assert.deepEqual(cut(at("Vault") + 1, at("Coin") + 2), LEFT, "within a secret");
  assert.deepEqual(cut(at("Vault"), at("Coin")), LEFT, "a secret's whole first line");
  assert.deepEqual(cut(at("Town"), at("Ring")), LEFT, "a whole line up to a secret's first place");
  assert.deepEqual(cut(at("Mill"), at("Mill")), LEFT, "a cursor");
  assert.deepEqual(cut(at("Mill") + 1, at("Vault") + 2, { editable: false }), LEFT, "on a page that only reads");
});

test("what a browser would do by itself over a secret's edge is a key of the editor's, so what is selected stays selected where that is refused", () => {
  const input = (inputType: string, from: number, to: number, { cancelable = true, ...more }: { cancelable?: boolean; composing?: boolean; editable?: boolean } = {}) => fire("beforeinput", { inputType, cancelable }, page, from, to, more);
  const over = [at("Mill") + 1, at("Vault") + 2] as const;
  for (const [kind, key] of Object.entries({ deleteContentBackward: "Backspace", deleteContentForward: "Delete", deleteContent: "Backspace", insertParagraph: "Enter", insertLineBreak: "Shift+Enter" })) {
    assert.deepEqual(input(kind, ...over), given(key), kind);
    assert.deepEqual(input(kind, at("Town"), at("Ring")), given(key), `${kind}, a whole line up to a secret's first place`);
    assert.deepEqual(input(kind, at("Vault") + 1, at("Coin") + 2), LEFT, `${kind}, within a secret`);
    for (const why of [{ cancelable: false }, { composing: true }, { editable: false }]) assert.deepEqual(input(kind, ...over, why), LEFT, `${kind}, ${JSON.stringify(why)}`);
  }
  // None of these takes what is selected away but a letter, which the editor types itself.
  for (const kind of ["insertText", "formatBold", "historyUndo", "insertFromDrop", "insertReplacementText"]) assert.deepEqual(input(kind, ...over), LEFT, kind);
});

test("where the browser shows other words selected than the editor holds, what it does is its own", () => {
  const over = [at("Mill") + 1, at("Vault") + 2] as const;
  const cursor = { from: at("Ferry") + 2, to: at("Ferry") + 2 };
  for (const inputType of ["deleteContentBackward", "insertParagraph"]) {
    assert.deepEqual(fire("beforeinput", { inputType }, page, ...over, { shown: cursor }), LEFT, `${inputType}, a move ProseMirror holds back`);
    assert.deepEqual(fire("beforeinput", { inputType }, page, ...over, { late: cursor }), LEFT, `${inputType}, a move not read yet`);
    assert.deepEqual(fire("beforeinput", { inputType }, page, cursor.from, cursor.to, { late: { from: over[0], to: over[1] } }), given(inputType === "insertParagraph" ? "Enter" : "Backspace"), `${inputType}, a move over an edge not read yet`);
  }
});

test("Enter over a secret's edge is the editor's where ProseMirror does nothing of it, as on Android", () => {
  const entered = (from: number, to: number, { key = "Enter", shiftKey = false, ...more }: { key?: string; shiftKey?: boolean; editable?: boolean } = {}) => fire("keypress", { key, shiftKey }, page, from, to, more);
  const over = [at("Mill") + 1, at("Vault") + 2] as const;
  assert.deepEqual(entered(...over), given("Enter"));
  assert.deepEqual(entered(...over, { shiftKey: true }), given("Shift+Enter"));
  assert.deepEqual(entered(...over, { key: "x" }), LEFT, "a letter goes the way of every step");
  assert.deepEqual(entered(...over, { editable: false }), LEFT);
  assert.deepEqual(entered(at("Vault") + 1, at("Coin") + 2), LEFT);
});

test("a drag of text over a secret's edge drops nothing and says why, moved or copied, and a copy of a whole secret or of words in one says nothing", () => {
  const { acrossEdge } = SECRET_WORDS;
  const over = { from: at("Mill") + 1, to: at("Vault") + 2 };
  const on = selecting(over);
  const { tr } = on.state;
  on.dispatch(tr.deleteSelection().insert(0, on.state.selection.content().content).setMeta("uiEvent", "drop"));
  assert.equal(on.state.doc.toString(), page.toString());
  assert.deepEqual(on.said, [acrossEdge]);
  // Between two blocks ProseMirror puts the secret around the words once more, which no page holds.
  const between = selecting({ from: at("Vault") + 1, to: at("Vault") + 3 });
  const taken = between.state.selection.content();
  const gone = between.state.tr.deleteSelection();
  between.dispatch(gone.replaceRange(gone.mapping.map(at("Ferry", 1)), gone.mapping.map(at("Ferry", 1)), taken).setMeta("uiEvent", "drop"));
  assert.deepEqual([between.state.doc.toString(), between.said], [page.toString(), []]);
  /** The copying drag of what is selected, which takes the secrets around it along, and what the page says as it is dropped. */
  const copied = (selection: Selection) => {
    const said: Array<string | null> = [];
    const plugin = pastePlugin((words) => said.push(words), editorSchema, null);
    const view = { state: EditorState.create({ doc: page, selection }), dispatch: () => assert.fail("nothing goes in") } as unknown as EditorView;
    return [plugin.props.handleDrop!.call(plugin, view, { clientX: 0, clientY: 0 } as DragEvent, selection.content(), false), said];
  };
  const text = (from: number, to: number) => TextSelection.create(page, from, to);
  assert.deepEqual(copied(text(over.from, over.to)), [true, [acrossEdge]]);
  assert.deepEqual(copied(text(at("Key") + 1, at("Ferry") + 2)), [true, [acrossEdge]]);
  assert.deepEqual(copied(text(at("Coin") + 1, at("Key") + 2)), [true, [acrossEdge]]);
  assert.deepEqual(copied(text(at("Harbor") + 1, at("Ferry") + 2)), [true, []], "two whole secrets, and lines cut before and after them");
  assert.deepEqual(copied(NodeSelection.create(page, at("Ring", 2))), [true, []], "one whole secret");
  assert.deepEqual(copied(text(at("Vault") + 1, at("Vault") + 3)), [true, []], "a word of one secret");
  assert.deepEqual(copied(text(at("Vault") + 1, at("Coin") + 2)), [true, []], "two lines of one secret");
});
