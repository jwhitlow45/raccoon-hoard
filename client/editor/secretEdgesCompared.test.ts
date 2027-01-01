import assert from "node:assert/strict";
import { test } from "node:test";
import { Editor, Extension } from "@tiptap/core";
import { GapCursor } from "@tiptap/pm/gapcursor";
import { Fragment, type Node as ProseMirrorNode, Slice } from "@tiptap/pm/model";
import { AllSelection, EditorState, NodeSelection, Plugin, Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import { dropPoint } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { editorExtensions } from "#shared/editor/extensions.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { HoardEditor, TypedInLink } from "./plugins.ts";
import { SecretEdgeKeys } from "./secretEdges.ts";
import { SecretRules } from "./secrets.ts";

/*
 * The rule for a secret's edge against the editor without it (docs/design/
 * m4-audiences.md, D-261225-55), over every selection of some small pages
 * and everything a person does to one. The rule may stop a change only
 * where a letter would end on another side of an edge, or letters of both
 * sides would go, and everything else comes out as it does without it. Who
 * owns a letter is told here by the letters themselves, each of which
 * stands once on its page, and not by anything the rule goes by.
 */

const [A, B] = ["a0000000-0000-4000-8000-000000000001", "b0000000-0000-4000-8000-000000000002"];
type Json = { type: string; attrs?: object; content?: Json[]; text?: string; marks?: Json[] };
const text = (words: string, ...marks: Json[]): Json => ({ type: "text", text: words, ...(marks.length > 0 ? { marks } : {}) });
const p = (words: string): Json => ({ type: "paragraph", ...(words === "" ? {} : { content: [text(words)] }) });
const link = (words: string): Json => ({ type: "paragraph", content: [text(words[0]!, { type: "pageLink", attrs: { link: "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f" } }), text(words.slice(1))] });
const head = (words: string): Json => ({ type: "heading", attrs: { level: 2 }, content: [text(words)] });
const item = (...content: Json[]): Json => ({ type: "listItem", content });
const list = (...content: Json[]): Json => ({ type: "bulletList", content });
const tasks = (...content: Json[]): Json => ({ type: "taskList", content: content.map((one) => ({ type: "taskItem", attrs: { checked: false }, content: [one] })) });
const quote = (...content: Json[]): Json => ({ type: "blockquote", content });
const table = (...cells: Json[]): Json => ({ type: "table", content: [{ type: "tableRow", content: cells.map((one) => ({ type: "tableCell", content: [one] })) }] });
const divider: Json = { type: "horizontalRule" };
const image: Json = { type: "image", attrs: { asset: "c0000000-0000-4000-8000-000000000003" } };
const secret = (id: string, ...content: Json[]): Json => ({ type: "secret", attrs: { id }, content });
const pageOf = (...content: Json[]): ProseMirrorNode => editorSchema.nodeFromJSON({ type: "doc", content });

const PAGES: Record<string, ProseMirrorNode> = {
  lines: pageOf(p("ab"), secret(A, p("KL"), p("MN")), p("cd")),
  "two secrets in a row": pageOf(p("ab"), secret(A, p("KL")), secret(B, p("UV")), p("cd")),
  lists: pageOf(list(item(p("a")), item(p("b"))), secret(A, list(item(p("K")), item(p("L"), list(item(p("M")))))), list(item(p("c")))),
  "lists and lines": pageOf(p("a"), secret(A, list(item(p("KL")), item(p("M"))), p("NO")), p("b"), secret(B, p("U"), list(item(p("VW")))), p("c")),
  tasks: pageOf(tasks(p("a")), secret(A, tasks(p("K"), p("L"))), tasks(p("b")), secret(B, tasks(p("U")))),
  quotes: pageOf(quote(p("a")), secret(A, quote(p("K"), p("L")), p("M")), quote(p("b"))),
  tables: pageOf(p("a"), secret(A, p("K"), table(p("L"), p("M")), p("N")), p("b")),
  "dividers and pictures": pageOf(divider, secret(A, image, p("K"), divider), image, p("a"), secret(B, divider)),
  "empty lines": pageOf(p("a"), p(""), secret(A, p(""), p("K")), p(""), secret(B, p(""), p("U"), p("")), p("b")),
  "headings and links": pageOf(head("a"), secret(A, head("K"), link("LM")), link("bc")),
  "a secret alone": pageOf(secret(A, list(item(p("KL"))), p("M"))),
};

/** An editor without a browser, and what its rules say. */
class Held {
  state: EditorState;
  said: string[] = [];
  readonly editor: Editor;
  readonly view: EditorView;
  readonly #pages = new Map<ProseMirrorNode, ProseMirrorNode>();

  constructor(ruled: boolean) {
    const say = (line: string | null) => void (line !== null && this.said.push(line));
    // Without the rule a secret still can't go or stand twice.
    const bare = Extension.create({ name: "bare", addProseMirrorPlugins: () => [new Plugin({ filterTransaction: (tr) => idsOf(tr.doc) === idsOf(tr.before) })] });
    this.editor = new Editor({ element: null, content: PAGES.lines!.toJSON() as object, enablePasteRules: false, extensions: [...editorExtensions, ...(ruled ? [SecretRules.configure({ refused: say }), SecretEdgeKeys.configure({ said: say })] : [bare]), HoardEditor.configure({ onNote: say }), TypedInLink] });
    this.state = EditorState.create({ doc: PAGES.lines!, plugins: this.editor.extensionManager.plugins });
    const atEnd = (dir: string) => ({ $head }: Selection) => $head.parentOffset === (["backward", "left", "up"].includes(dir) ? 0 : $head.parent.content.size);
    const view = {
      dispatch: (tr: Transaction) => void (this.state = this.state.apply(tr)),
      updateState: (state: EditorState) => void (this.state = state),
      composing: false,
      editable: true,
      isDestroyed: false,
      dragging: null,
      focus: () => undefined,
      hasFocus: () => true,
      dom: { ownerDocument: {}, contains: () => true },
      endOfTextblock: (dir: string, state = this.state) => atEnd(dir)(state.selection),
      someProp: (name: string, run: (prop: unknown) => unknown) => {
        for (const plugin of this.state.plugins) {
          const prop = (plugin.props as Record<string, unknown>)[name];
          const answer = prop === undefined ? undefined : run(typeof prop === "function" ? prop.bind(plugin) : prop);
          if (answer) return answer;
        }
        return undefined;
      },
    };
    this.view = Object.defineProperty(view, "state", { get: () => this.state }) as unknown as EditorView;
    // The editor's own commands go through its view, which a page without a browser has none of.
    (this.editor as unknown as { editorView: EditorView }).editorView = this.view;
  }

  /** A page as this editor holds it. Each editor has a schema of its own, and its commands put nothing into a page of another's. */
  own(doc: ProseMirrorNode): ProseMirrorNode {
    const page = this.#pages.get(doc) ?? this.editor.schema.nodeFromJSON(doc.toJSON());
    this.#pages.set(doc, page);
    return page;
  }

  /** What becomes of a page where this is selected, or null where something throws, as a button does over a place between two blocks. */
  does(selection: Selection, what: (held: Held) => void): ProseMirrorNode | null {
    const doc = this.own(selection.$from.doc);
    this.state = EditorState.create({ doc, selection: selection.getBookmark().resolve(doc), plugins: this.state.plugins });
    this.said = [];
    try {
      what(this);
    } catch {
      return null;
    }
    return this.state.doc;
  }

  key(key: string, more: object = {}): void {
    const keyCode = { Backspace: 8, Delete: 46, Enter: 13, Tab: 9 }[key];
    const event = { type: "keydown", key, code: key, keyCode, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, preventDefault: () => undefined, ...more } as unknown as KeyboardEvent;
    this.view.someProp("handleKeyDown", (press) => press(this.view, event));
  }

  types(letter: string): void {
    const { from, to } = this.state.selection;
    const typed = () => this.state.tr.insertText(letter, from, to);
    if (this.view.someProp("handleTextInput", (handle) => handle(this.view, from, to, letter, typed)) !== true) this.view.dispatch(typed());
  }

  pastes(open: number, ...content: Json[]): void {
    const slice = new Slice(Fragment.from(content.map((one) => this.editor.schema.nodeFromJSON(one))), open, open);
    const clipboardData = { files: [], getData: (type: string) => (type === "text/html" ? "x" : "") };
    if (this.view.someProp("handlePaste", (handle) => handle(this.view, { clipboardData } as unknown as ClipboardEvent, slice)) !== true) this.view.dispatch(this.state.tr.replaceSelection(slice).setMeta("paste", true).setMeta("uiEvent", "paste"));
  }

  /** Drags what is selected to a place, as ProseMirror drops it. */
  drags(to: number): void {
    const { selection, doc, tr } = this.state;
    const slice = selection.content();
    const at = dropPoint(doc, to, slice) ?? to;
    if (selection instanceof NodeSelection) selection.replace(tr);
    else tr.deleteSelection();
    const pos = tr.mapping.map(at);
    const only = slice.openStart === 0 && slice.openEnd === 0 && slice.content.childCount === 1 ? slice.content.firstChild : null;
    if (only !== null) tr.replaceRangeWith(pos, pos, only);
    else tr.replaceRange(pos, pos, slice);
    this.view.dispatch(tr.setMeta("uiEvent", "drop"));
  }
}

const DOES: Record<string, (held: Held) => void> = {
  Backspace: (held) => held.key("Backspace"),
  Delete: (held) => held.key("Delete"),
  "a cut": (held) => held.view.dispatch(held.state.tr.deleteSelection().setMeta("uiEvent", "cut")),
  "a letter": (held) => held.types("1"),
  Enter: (held) => held.key("Enter"),
  "Shift+Enter": (held) => held.key("Enter", { shiftKey: true }),
  Tab: (held) => held.key("Tab"),
  "Shift+Tab": (held) => held.key("Tab", { shiftKey: true }),
  "a pasted word": (held) => held.pastes(1, p("1")),
  "two pasted lines": (held) => held.pastes(1, p("1"), p("2")),
  "a pasted list": (held) => held.pastes(3, list(item(p("1")))),
  "a pasted heading": (held) => held.pastes(0, head("1")),
  "a pasted table": (held) => held.pastes(0, table(p("1"))),
  "the divider's button": (held) => void held.editor.commands.setHorizontalRule(),
  "the list's button": (held) => void held.editor.commands.toggleBulletList(),
  "the quote's button": (held) => void held.editor.commands.toggleBlockquote(),
  "the heading's button": (held) => void held.editor.commands.toggleHeading({ level: 2 }),
};

const idsOf = (doc: ProseMirrorNode) => doc.children.flatMap((node) => (node.type.name === "secret" ? [String(node.attrs.id)] : [])).sort().join();

/** Each letter of a page by the secret it stands in, or the page, and how many pictures and dividers stand in each. */
function ownersOf(doc: ProseMirrorNode): { letters: Map<string, string>; others: Map<string, number> } {
  const [letters, others] = [new Map<string, string>(), new Map<string, number>()];
  for (const node of doc.children) {
    const owner = node.type.name === "secret" ? String(node.attrs.id) : "page";
    const look = (inner: ProseMirrorNode) => {
      for (const letter of inner.text ?? "") letters.set(letter, owner);
      if (inner.isLeaf && !inner.isInline) others.set(owner, (others.get(owner) ?? 0) + 1);
      inner.forEach(look);
    };
    look(node);
  }
  return { letters, others };
}

/** Whether a letter of `was` stands on another side in `is`, and the sides something went from. `dragged` go where they are put. */
function crossed(was: ReturnType<typeof ownersOf>, is: ReturnType<typeof ownersOf>, dragged: ReadonlySet<string> = new Set()): { moved: boolean; took: Set<string> } {
  const moved = [...was.letters].some(([letter, owner]) => !dragged.has(letter) && is.letters.has(letter) && is.letters.get(letter) !== owner);
  const took = new Set([...was.letters].flatMap(([letter, owner]) => (is.letters.has(letter) ? [] : [owner])));
  for (const [owner, count] of was.others) if ((is.others.get(owner) ?? 0) < count) took.add(owner);
  return { moved, took };
}

/** Every selection of a page: each two places in its text, each thing that can be selected alone, each place between blocks, and all of it. */
function selectionsOf(doc: ProseMirrorNode): Selection[] {
  const [places, out]: [number[], Selection[]] = [[], [new AllSelection(doc)]];
  for (let pos = 0; pos <= doc.content.size; pos++) {
    const $pos = doc.resolve(pos);
    if ($pos.parent.isTextblock) places.push(pos);
    else if ((GapCursor as unknown as { valid($pos: unknown): boolean }).valid($pos)) out.push(new GapCursor($pos));
    const { nodeAfter } = $pos;
    if (nodeAfter !== null && !nodeAfter.isText && NodeSelection.isSelectable(nodeAfter)) out.push(NodeSelection.create(doc, pos));
  }
  return [...out, ...places.flatMap((from) => places.filter((to) => to >= from).map((to) => TextSelection.create(doc, from, to)))];
}

/** A page's blocks without the handles of its links, which a secret's copy has anew. */
const shape = (doc: ProseMirrorNode) => JSON.stringify(doc.toJSON()).replace(/"link":"[^"]*"/g, '"link":""');

/** Whether a page is another with one empty line more in a secret, which the cursor stands in, as where no text is left in it. */
function withLine(held: Held, free: ProseMirrorNode): boolean {
  const { doc, selection, tr } = held.state;
  const { $from } = selection;
  return selection.empty && $from.depth === 2 && $from.parent.content.size === 0 && ownerAt(doc, selection.from) !== "page" && shape(tr.delete($from.before(), $from.after()).doc) === shape(free);
}

test("the rule for a secret's edge stops what would leave a letter on another side or take letters of both, and nothing else", () => {
  const [ruled, bare] = [new Held(true), new Held(false)];
  const counts = { compared: 0, stopped: 0, cautious: 0, lines: 0 };
  for (const [where, doc] of Object.entries(PAGES)) {
    const was = ownersOf(doc);
    for (const selection of selectionsOf(doc)) {
      for (const [what, does] of Object.entries(DOES)) {
        const when = `${what} over ${selection.from} to ${selection.to}, ${where}`;
        const free = bare.does(selection, does);
        const held = ruled.does(selection, does);
        if (free === null || held === null) {
          assert.ok(held === null && free === null, `${when}: it throws with the rule alone, or without it alone`);
          continue;
        }
        const { moved, took } = crossed(was, ownersOf(free));
        counts.compared++;
        assert.equal(crossed(was, ownersOf(held)).moved, false, `${when}: a letter stands on another side`);
        if (shape(held) === shape(free)) {
          assert.ok(took.size < 2, `${when}: letters of both sides went`);
          continue;
        }
        if (withLine(ruled, free)) {
          counts.lines++;
          continue;
        }
        assert.ok(shape(held) === shape(doc), `${when}: it came out otherwise than without the rule, and not as it was`);
        assert.equal(ruled.said.length, 1, `${when}: one line says why`);
        if (moved || took.size > 1) counts.stopped++;
        else {
          // It joins a line of one side with one of the other, though no letter is left in one of them to cross.
          assert.notEqual(ownerAt(doc, selection.from), ownerAt(doc, selection.to), `${when}: nothing crosses there`);
          counts.cautious++;
        }
      }
    }
  }
  // The refusals nobody needs are few, and a change of the rule that adds to them is to be looked at.
  assert.deepEqual(counts, { compared: 15_550, stopped: 1_771, cautious: 263, lines: 285 });
});

test("each editor of the comparison puts a line break and a divider into a line", () => {
  const doc = PAGES.lines!;
  for (const ruled of [true, false]) {
    for (const [what, put] of [["Shift+Enter", "hardBreak"], ["the divider's button", "horizontalRule"]] as const) assert.match(String(new Held(ruled).does(TextSelection.create(doc, 2), DOES[what]!)), new RegExp(put), what);
  }
});

/** The secret a place stands in, or the page, by the tops of the page alone. */
function ownerAt(doc: ProseMirrorNode, pos: number): string {
  let start = 0;
  for (const node of doc.children) {
    if (node.type.name === "secret" && pos > start && pos < start + node.nodeSize) return String(node.attrs.id);
    start += node.nodeSize;
  }
  return "page";
}

test("a drag within the page leaves every letter that isn't dragged on its side, and goes where nothing would cross", () => {
  const [ruled, bare] = [new Held(true), new Held(false)];
  const counts = { compared: 0, stopped: 0, cautious: 0 };
  for (const where of ["lines", "two secrets in a row", "lists and lines", "quotes", "dividers and pictures"]) {
    const doc = PAGES[where]!;
    const was = ownersOf(doc);
    for (const selection of selectionsOf(doc)) {
      if (selection.empty || selection instanceof AllSelection) continue;
      const dragged = new Set(doc.textBetween(selection.from, selection.to));
      for (let to = 0; to <= doc.content.size; to++) {
        if (to >= selection.from && to <= selection.to) continue;
        const when = `${selection.from} to ${selection.to} dragged to ${to}, ${where}`;
        const free = bare.does(selection, (held) => held.drags(to));
        const held = ruled.does(selection, (one) => one.drags(to));
        if (free === null || held === null) {
          assert.ok(held === null && free === null, `${when}: it throws with the rule alone, or without it alone`);
          continue;
        }
        counts.compared++;
        assert.equal(crossed(was, ownersOf(held), dragged).moved, false, `${when}: a letter stands on another side`);
        if (shape(held) === shape(free)) continue;
        assert.ok(shape(held) === shape(doc), `${when}: it came out otherwise than without the rule, and not as it was`);
        if (crossed(was, ownersOf(free), dragged).moved || ownerAt(doc, selection.from) !== ownerAt(doc, selection.to)) counts.stopped++;
        else counts.cautious++;
      }
    }
  }
  assert.deepEqual(counts, { compared: 7_854, stopped: 614, cautious: 8 });
});
