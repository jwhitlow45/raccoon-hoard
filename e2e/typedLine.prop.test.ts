import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { holds } from "#core/testing/property.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { typedInLink } from "../client/editor/linkRange.ts";
import { lines, nodeOf, spelled, step, steps, type Unit } from "./typedLine.ts";

/*
 * The plain line the browser's tests hold the editor to (e2e/typedLine.ts)
 * against the editor's own steps with no browser: ProseMirror's rule for
 * what typed text takes, and the editor's for a link with a name or a line
 * break in it. A fault only a browser makes is not here, so
 * e2e/composing.e2e.ts tries the same line in one.
 */

const HANDLES = { one: "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f", two: "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b", mira: "a7b8c9d0-e1f2-4a3b-8c4d-5e6f7a8b9c0d", port: "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f" };
const ADDRESS = "https://example.com/gate";

function unitsOf(doc: ProseMirrorNode): Unit[] {
  const out: Unit[] = [];
  doc.firstChild!.forEach((node) => {
    const mark = (name: string) => node.marks.find((m) => m.type.name === name)?.attrs;
    const [page, web] = [mark("pageLink")?.link as string | undefined, mark("link")?.href as string | undefined];
    const marks = { ...(page === undefined ? {} : { page }), ...(web === undefined ? {} : { web }), ...(mark("bold") ? { bold: true as const } : {}) };
    if (node.isText) out.push(...[...node.text!].map((is) => ({ is, ...marks })));
    else if (node.type.name === "hardBreak") out.push({ is: "\n", ...marks });
    else out.push({ is: String(node.attrs.link), name: true, ...marks });
  });
  return out;
}

test("the plain line gives what the editor's own steps give, for any run of typing and deleting over words, links, names and line breaks", () => {
  const plugin = typedInLink();
  holds(
    fc.property(lines(HANDLES, ADDRESS), steps(["type", "backspace", "delete"]), (line, run) => {
      let expected = line;
      let state = EditorState.create({ doc: editorSchema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: line.map((unit) => nodeOf(unit, () => "Bree")) }] }), plugins: [plugin] });
      const view = {
        get state() {
          return state;
        },
        dispatch: (tr: Transaction) => void (state = state.apply(tr)),
      };
      run.forEach((each, nth) => {
        const { from, to, text, back, after } = step(expected, each, nth);
        view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, from + 1, to + 1)));
        for (const letter of text) {
          const { from: at, to: end } = state.selection;
          const deflt = () => state.tr.insertText(letter, at, end);
          if (!plugin.props.handleTextInput!.call(plugin, view as unknown as EditorView, at, end, letter, deflt)) view.dispatch(deflt());
        }
        if (text === "" && expected.length > 0) view.dispatch(from < to ? state.tr.delete(from + 1, to + 1) : back ? state.tr.delete(from, from + 1) : state.tr.delete(from + 1, from + 2));
        assert.equal(spelled(unitsOf(state.doc)), spelled(after), `${JSON.stringify(each)} on ${spelled(expected)}`);
        expected = after;
      });
    }),
    300,
  );
});
