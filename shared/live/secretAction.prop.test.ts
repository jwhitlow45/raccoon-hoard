import assert from "node:assert/strict";
import { test } from "node:test";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import fc from "fast-check";
import { initProseMirrorDoc, prosemirrorJSONToYXmlFragment, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import { holds } from "#core/testing/property.ts";
import { documents, inline, mark, textString } from "../editor/generated.ts";
import { editorSchema } from "../editor/schema.ts";
import { type DeleteSet, secretAction } from "./secretAction.ts";

/**
 * An edit of part of a block, written through y-prosemirror's
 * `updateYFragment` as the binding writes one, never deletes a top-level
 * element, so typing, a cut, a paste and a mark inside blocks are never a
 * secret action, even beside another document's change
 * (docs/design/m5-coediting.md, section 5.5, D-261222-29).
 */

/** An edit inside one textblock: where, by the textblock's index and two offsets into its content, and what. */
type Inside =
  | { kind: "type"; block: number; at: number; text: string }
  | { kind: "cut"; block: number; at: number; to: number }
  | { kind: "paste"; block: number; at: number; to: number; content: unknown[] }
  | { kind: "mark"; block: number; at: number; to: number; mark: { type: string; attrs?: Record<string, unknown> }; off: boolean };

const where = { block: fc.nat(), at: fc.nat(), to: fc.nat() };
const inside: fc.Arbitrary<Inside> = fc.oneof(
  fc.record({ kind: fc.constant("type" as const), block: where.block, at: where.at, text: textString }),
  fc.record({ kind: fc.constant("cut" as const), ...where }),
  fc.record({ kind: fc.constant("paste" as const), ...where, content: inline }),
  fc.record({ kind: fc.constant("mark" as const), ...where, mark, off: fc.boolean() }),
);

/** The edit applied to a document, its offsets taken modulo the textblock it names, or the document unchanged when it holds no textblock. */
function applied(doc: ProseMirrorNode, edit: Inside): ProseMirrorNode {
  const blocks: Array<{ start: number; size: number }> = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock) blocks.push({ start: pos + 1, size: node.content.size });
    return !node.isTextblock;
  });
  if (blocks.length === 0) return doc;
  const { start, size } = blocks[edit.block % blocks.length]!;
  const [a, b] = [edit.at % (size + 1), "to" in edit ? edit.to % (size + 1) : 0];
  const [from, to] = [start + Math.min(a, b), start + Math.max(a, b)];
  const tr = new Transform(doc);
  switch (edit.kind) {
    case "type":
      tr.insert(start + a, editorSchema.text(edit.text));
      break;
    case "cut":
      tr.delete(from, to);
      break;
    case "paste":
      tr.replaceWith(from, to, edit.content.map((n) => editorSchema.nodeFromJSON(n)));
      break;
    case "mark": {
      const m = editorSchema.mark(edit.mark.type, edit.mark.attrs);
      if (edit.off) tr.removeMark(from, to, m);
      else tr.addMark(from, to, m);
      break;
    }
  }
  return tr.doc;
}

test("an edit of part of a block deletes no top-level element and is no secret action, beside another document's change", () => {
  holds(
    fc.property(documents, fc.array(inside, { minLength: 1, maxLength: 6 }), (json, edits) => {
      const ydoc = new Y.Doc({ gc: false });
      const fragment = ydoc.getXmlFragment("prosemirror");
      prosemirrorJSONToYXmlFragment(editorSchema, json, fragment);
      const { doc, meta } = initProseMirrorDoc(fragment, editorSchema);
      let next = doc;
      for (const edit of edits) {
        next = applied(next, edit);
        let deletions: DeleteSet = Y.createDeleteSet();
        const seen = (tr: Y.Transaction) => {
          deletions = tr.deleteSet;
        };
        ydoc.on("afterTransaction", seen);
        ydoc.transact(() => updateYFragment(ydoc, fragment, next, meta));
        ydoc.off("afterTransaction", seen);
        for (let item = fragment._start; item !== null; item = item.right) assert.equal(Y.isDeleted(deletions, item.id), false, `a top-level element deleted by ${edit.kind}`);
        const other = new Y.Doc().getXmlFragment("prosemirror");
        assert.equal(secretAction([{ doc: "body", fragment, deletions, gains: true }, { doc: "secret", fragment: other, deletions: Y.createDeleteSet(), gains: true }], [], []), null);
      }
    }),
    100,
  );
});
