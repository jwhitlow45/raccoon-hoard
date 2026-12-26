import assert from "node:assert/strict";
import { test } from "node:test";
import { Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { closeHistory, history, undo } from "@tiptap/pm/history";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { editorSchema } from "#shared/editor/schema.ts";
import { APART, joinLinks, linkRange, linkWords, selectLink, typedInLink } from "./linkRange.ts";

/*
 * A link reads as one over a name or a line break in it, which hold no
 * mark (D-261225-27): from the cursor in any of its words or beside such a
 * name, for **Remove link** and a new address, in a paste of its copy, and for
 * what is typed there.
 */

const A = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
const B = "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
const C = "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f";
const { pageLink, link } = { pageLink: editorSchema.marks.pageLink!, link: editorSchema.marks.link! };

const text = (t: string, handle?: string) => ({ type: "text", text: t, ...(handle === undefined ? {} : { marks: [{ type: "pageLink", attrs: { link: handle } }] }) });
const outside = (t: string, href: string) => ({ type: "text", text: t, marks: [{ type: "link", attrs: { href } }] });
const bold = (t: string, handle: string) => ({ type: "text", text: t, marks: [{ type: "bold" }, { type: "pageLink", attrs: { link: handle } }] });
const name = { type: "pageMention", attrs: { link: "a7b8c9d0-e1f2-4a3b-8c4d-5e6f7a8b9c0d", text: "Bree" } };
const br = { type: "hardBreak" };
const line = (...content: unknown[]) => editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content }] });
const words = (doc: ProseMirrorNode, range: { from: number; to: number } | null) => (range === null ? null : doc.textBetween(range.from, range.to, "\n", (leaf) => (leaf.type.name === "hardBreak" ? "/" : "Bree")));

/** The words of the link found with the cursor right after `before`, which is all the line's text up to there. */
function at(doc: ProseMirrorNode, before: string, type = pageLink): string | null {
  for (let pos = 1; pos < doc.content.size; pos++) if (words(doc, { from: 1, to: pos }) === before) return words(doc, linkRange(doc.resolve(pos), type));
  throw new Error(`no place after ${before}`);
}

test("a link at the cursor runs from its first words to its last, over each name and line break with more of it after", () => {
  const over = line(text("At "), text("the old ", A), name, bold(" gate", A), text(", at dusk"));
  for (const before of ["At the", "At the old Bree ga", "At ", "At the old Bree gate"]) assert.equal(at(over, before), "the old Bree gate", before);
  for (const before of ["A", "At the old Bree gate, at"]) assert.equal(at(over, before), null, before);
  const row = line(text("the", A), br, name, br, text("gate", A), br, name, text(" keeps"));
  for (const before of ["th", "the/Bree/ga"]) assert.equal(at(row, before), "the/Bree/gate", "not over what stands after its last words");
  for (const before of ["the/", "the/Bree"]) assert.equal(at(row, before), "the/Bree/gate", `with no word of it beside the cursor, after ${before}`);
  for (const before of ["the/Bree/gate/", "the/Bree/gate/Bree"]) assert.equal(at(row, before), null, `past its last words, after ${before}`);
  const two = line(text("the ", A), name, text(" gate", B), text(" and "), text("the docks", A));
  assert.equal(at(two, "th"), "the ", "not into another link");
  assert.equal(at(two, "the Bree ga"), " gate");
  assert.equal(at(two, "the Bree gate and the"), "the docks", "nor over other words to more of the same link");
  const web = line(outside("the ", "https://example.com/a"), name, outside(" gate", "https://example.com/a"), br, outside("docks", "https://example.com/b"));
  assert.equal(at(web, "the Bree g", link), "the Bree gate", "an outside link too, to one address");
  assert.equal(at(web, "th"), null, "and only a link of the kind asked for");
});

test("a body stored before names and line breaks lost their marks reads the same: one link, wherever the marks stand in it", () => {
  const own = { marks: [{ type: "pageLink", attrs: { link: A } }] };
  const marked = [{ ...name, ...own }, { ...br, ...own }];
  for (const [first, second] of [[name, br], [marked[0], br], [name, marked[1]], marked]) {
    const over = line(text("At "), text("the old ", A), first, text("gate", A), second, text("by the sea", A), text(", at dusk"));
    for (const before of ["At ", "At the", "At the old ", "At the old Bree", "At the old Breegate/", "At the old Breegate/by the sea"]) assert.equal(at(over, before), "the old Breegate/by the sea", before);
    for (const before of ["A", "At the old Breegate/by the sea, "]) assert.equal(at(over, before), null, before);
    const { tr } = EditorState.create({ doc: over, selection: TextSelection.create(over, 6) });
    selectLink(tr, pageLink);
    const bare = tr.removeMark(tr.selection.from, tr.selection.to, pageLink).doc;
    assert.equal(bare.rangeHasMark(0, bare.content.size, pageLink), false, "Remove leaves no part of it");
  }
  const over = [text("At "), text("the old ", A), marked[0], text(" gate", A)];
  assert.equal(typing(over, 12).type("xy"), "At [the old xy][Bree][ gate]", "typed before the name");
  assert.equal(typing(over, 13).type("xy"), "At [the old ][Bree][xy gate]", "and after it");
});

test("a link's words from any of them are all of its words, the names in it and a space for a line break", () => {
  const doc = line(text("At "), text("the old ", A), name, text(" gate", A), br, text("by the sea", A), text(", at dusk"));
  for (const pos of [5, 16, 24]) assert.equal(linkWords(doc.resolve(pos), pageLink), "the old Bree gate by the sea", String(pos));
  assert.equal(linkWords(doc.resolve(2), pageLink), "");
});

test("the whole link at the cursor is selected, and a selection that reaches past it stays", () => {
  const doc = line(text("At "), text("the old ", A), name, text(" gate", A), text(", at dusk"));
  const selected = (from: number, to: number) => {
    const { tr } = EditorState.create({ doc, selection: TextSelection.create(doc, from, to) });
    selectLink(tr, pageLink);
    return words(tr.doc, tr.selection);
  };
  assert.equal(selected(6, 6), "the old Bree gate");
  assert.equal(selected(6, 15), "the old Bree gate", "from a selection inside it, over the name");
  assert.equal(selected(2, 6), "t th", "a selection from before the link");
  assert.equal(selected(6, 20), "e old Bree gate, ", "and one that ends after it");
});

test("a pasted link whose words came as several texts takes one handle, and words, another page or a new paragraph between them keep links apart", () => {
  const pages = new Map([[A, "mira"], [B, "mira"], [C, "gate"]]);
  const pasted = (...content: unknown[]) => {
    const doc = editorSchema.nodeFromJSON({ type: "doc", content });
    const slice = joinLinks(new Slice(doc.content, 1, 1), (handle) => pages.get(handle) ?? null);
    assert.deepEqual([slice.openStart, slice.openEnd], [1, 1]);
    const out: string[] = [];
    slice.content.descendants((node) => {
      const handle = node.marks.find((m) => m.type === pageLink)?.attrs.link;
      if (node.isInline) out.push(`${node.text ?? node.type.name}:${handle === A ? "A" : handle === B ? "B" : handle === C ? "C" : "-"}${node.marks.length > 1 ? " bold" : ""}`);
      return true;
    });
    return out;
  };
  const p = (...content: unknown[]) => ({ type: "paragraph", content });
  assert.deepEqual(pasted(p(text("the old ", A), name, bold(" gate", B))), ["the old :A", "pageMention:-", " gate:A bold"]);
  assert.deepEqual(pasted(p(text("the", A), br, text("gate", B))), ["the:A", "hardBreak:-", "gate:A"]);
  assert.deepEqual(pasted(p(text("the", A), text(" and "), text("gate", B))), ["the:A", " and :-", "gate:B"]);
  assert.deepEqual(pasted(p(text("the ", A), name, text(" gate", C))), ["the :A", "pageMention:-", " gate:C"]);
  assert.deepEqual(pasted(p(text("the", A)), p(text("gate", B))), ["the:A", "gate:B"]);
});

/** Types into a line of its own, a letter at a time as the browser hands them over, and answers the line: `[a page link]`, `{an outside link}`, `*bold*`. */
function typing(content: unknown[], from: number, to = from) {
  const plugin = typedInLink();
  const doc = line(...content);
  let state = EditorState.create({ doc, selection: TextSelection.create(doc, from, to), plugins: [history(), plugin] });
  const view = {
    get state() {
      return state;
    },
    dispatch: (tr: Transaction) => void (state = state.apply(tr)),
  };
  const read = () => {
    let out = "";
    state.doc.firstChild!.forEach((node) => {
      const has = (mark: string) => node.marks.some((m) => m.type.name === mark);
      const plain = node.isText ? node.text! : node.type.name === "hardBreak" ? "/" : "Bree";
      const bolded = has("bold") ? `*${plain}*` : plain;
      out += has("pageLink") ? `[${bolded}]` : has("link") ? `{${bolded}}` : bolded;
    });
    return out;
  };
  return {
    type(letters: string, composition?: number) {
      for (const letter of letters) {
        const { from: at, to: end } = state.selection;
        const deflt = () => (composition === undefined ? state.tr : state.tr.setMeta("composition", composition)).insertText(letter, at, end);
        if (!plugin.props.handleTextInput!.call(plugin, view as unknown as EditorView, at, end, letter, deflt)) view.dispatch(deflt());
      }
      return read();
    },
    view,
    read,
  };
}

test("what is typed beside a name or a line break in a link belongs to the link, and outside its ends it does not", () => {
  const over = [text("At "), text("the old ", A), name, text(" gate", A), text(", at dusk")];
  assert.equal(typing(over, 12).type("xy "), "At [the old xy ]Bree[ gate], at dusk", "before the name");
  assert.equal(typing(over, 13).type("xy "), "At [the old ]Bree[xy  gate], at dusk", "after it");
  assert.equal(typing(over, 18).type("xy "), "At [the old ]Bree[ gate]xy , at dusk", "at the link's end");
  assert.equal(typing(over, 4).type("xy "), "At xy [the old ]Bree[ gate], at dusk", "before the link");
  const row = [text("the", A), br, name, text("gate", A), br, text("keeps")];
  assert.equal(typing(row, 5).type("xy"), "[the]/[xy]Bree[gate]/keeps", "between a line break and a name");
  assert.equal(typing(row, 10).type("xy"), "[the]/Bree[gate]xy/keeps", "at the link's end, with a line break after it");
  assert.equal(typing(row, 11).type("xy"), "[the]/Bree[gate]/xykeeps", "past that line break");
  assert.equal(typing([text("the ", A), name, text(" gate", B)], 5).type("xy"), "[the ]xyBree[ gate]", "between two links");
  assert.equal(typing(over, 10, 13).type("xy"), "At [the olxy gate], at dusk", "over the name and a letter of the link");
  assert.equal(typing(over, 16, 20).type("xy"), "At [the old ]Bree[ ga]xyat dusk", "over the link's last letters and what follows them");
  const web = [text("At "), outside("the old ", "https://example.com/a"), name, outside(" gate", "https://example.com/a")];
  assert.equal(typing(web, 12).type("xy"), "At {the old xy}Bree{ gate}", "an outside link, before the name");
  assert.equal(typing(web, 13).type("xy"), "At {the old }Bree{xy gate}", "and after it");
});

test("typing beside a name in a link keeps the bold set by hand, and is one step to undo", () => {
  const over = [text("At "), text("the old ", A), name, text(" gate", A)];
  const bolded = typing(over, 13);
  bolded.view.dispatch(bolded.view.state.tr.addStoredMark(editorSchema.marks.bold!.create()));
  assert.equal(bolded.type("xy"), "At [the old ]Bree[*xy*][ gate]");
  const typed = typing(over, 12);
  typed.type("one");
  typed.view.dispatch(closeHistory(typed.view.state.tr));
  assert.equal(typed.type("two"), "At [the old onetwo]Bree[ gate]");
  undo(typed.view.state, typed.view.dispatch);
  assert.equal(typed.read(), "At [the old one]Bree[ gate]", "the second word alone");
  undo(typed.view.state, typed.view.dispatch);
  assert.equal(typed.read(), "At [the old ]Bree[ gate]", "then the first, each whole");
});

test("a word an input method composes beside a name in a link joins the link, each of its steps marked as the word's own", () => {
  const over = [text("At "), text("the old ", A), name, text(" gate", A)];
  for (const [from, expected] of [[13, "At [the old ]Bree[か gate]"], [12, "At [the old か]Bree[ gate]"]] as const) {
    const composed = typing(over, from);
    const steps: unknown[] = [];
    const dispatch = composed.view.dispatch;
    composed.view.dispatch = (tr) => {
      steps.push(tr.getMeta("composition"));
      dispatch(tr);
    };
    assert.equal(composed.type("か", 1), expected);
    assert.deepEqual(steps, [1], "ProseMirror tells a word's own steps by this and leaves its letters in place");
  }
});

test("a word composed in place of plain words between two runs of one link stays plain, as a typed one does", () => {
  const between = [outside("here", "https://example.com/a"), text(" and "), outside("there", "https://example.com/a")];
  assert.equal(typing(between, 5, 11).type("か"), "{here}か{here}", "typed");
  const composed = typing(between, 5, 11);
  // As `typeOver()` takes the selection out first.
  composed.view.dispatch(composed.view.state.tr.deleteSelection().setStoredMarks([]).setMeta(APART, 5));
  assert.equal(composed.type("かな", 1), "{here}かな{here}");
});
