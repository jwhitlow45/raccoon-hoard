import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { initProseMirrorDoc, prosemirrorJSONToYXmlFragment, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import { holds } from "#core/testing/property.ts";
import { documents } from "#shared/editor/generated.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { checkPart, convertPart } from "./bounds.ts";
import { countUpdate } from "./preflight.ts";
import { collect, heldStructs, makeScratch, type Scratch } from "./scratch.ts";
import { walkPasses } from "./walk.ts";

/**
 * Every document the editor writes passes the walk, and so does every
 * change between two of them as the binding writes it, deleted structs
 * included, and the scratch converts to the document the tab holds
 * (docs/design/m5-coediting.md, Appendix L steps 3, 4 and 7). The scratch
 * holds no more structs than the preflight's bound: the room's, and 3 for
 * each incoming struct and 2 for each range (Appendix L step 2).
 */
test("the editor's documents and the changes between them pass the walk and convert to what the tab holds", () => {
  holds(
    fc.property(documents, fc.array(documents, { minLength: 1, maxLength: 3 }), (first, later) => {
      const room = new Y.Doc();
      room.clientID = 2 ** 29;
      prosemirrorJSONToYXmlFragment(editorSchema, first, room.getXmlFragment(BODY_FRAGMENT));
      assert.ok(walkPasses(room, null));
      const tab = new Y.Doc({ gc: false });
      tab.clientID = 41;
      Y.applyUpdate(tab, Y.encodeStateAsUpdate(room));
      const fragment = tab.getXmlFragment(BODY_FRAGMENT);
      const { meta } = initProseMirrorDoc(fragment, editorSchema);
      for (const json of later) {
        const next = editorSchema.nodeFromJSON(json);
        tab.transact(() => updateYFragment(tab, fragment, next, meta));
      }
      const update = Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room));
      const counted = countUpdate(update, Number.MAX_SAFE_INTEGER);
      assert.ok(counted.ok);
      const made = makeScratch(Y.encodeStateAsUpdate(room), update, 2 ** 30);
      assert.ok(made.ok);
      assert.ok(heldStructs(made.scratch.ydoc) <= heldStructs(room) + 3 * counted.structs + 2 * counted.ranges, "within the preflight's bound");
      assert.ok(walkPasses(made.scratch.ydoc, null), "before it is collected");
      collect(made.scratch);
      assert.ok(walkPasses(made.scratch.ydoc, null), "collected");
      const [converted, held] = [checkPart(convertPart(made.scratch, null)?.json, true, null, null), checkPart(later.at(-1), true, null, null)];
      assert.ok(converted.ok && held.ok);
      assert.deepEqual(converted.json, held.json);
    }),
    100,
  );
});

/** A node of a generated document, written by the room's client or another, which may be one the schema refuses where it stands. */
type Written = { kind: "element"; name: string; level: number | null; by: number; children: Written[] } | { kind: "text"; text: string; mark: string | null; by: number };

const NAMES = ["paragraph", "heading", "bulletList", "orderedList", "listItem", "blockquote", "table", "tableRow", "tableCell", "horizontalRule", "hardBreak", "image", "secret", "unknown"];
const ROOM = 2 ** 30;
const by = fc.integer({ min: 0, max: 3 });
const { element } = fc.letrec<{ written: Written; element: Written; text: Written }>((tie) => ({
  written: fc.oneof({ depthSize: "small" }, tie("text"), tie("element")),
  text: fc.record({ kind: fc.constant("text" as const), text: fc.constantFrom("ab", "c", "de"), mark: fc.option(fc.constantFrom("bold", "italic", "link", "pageLink"), { nil: null }), by }),
  element: fc.record({ kind: fc.constant("element" as const), name: fc.constantFrom(...NAMES), level: fc.option(fc.integer({ min: 0, max: 8 }), { nil: null }), by, children: fc.array(tie("written"), { maxLength: 3 }) }),
}));

function write(doc: Y.Doc, parent: Y.XmlFragment | Y.XmlElement, node: Written): void {
  doc.clientID = node.by === 0 ? ROOM : 4 + node.by;
  if (node.kind === "text") {
    const text = new Y.XmlText();
    parent.insert(parent.length, [text]);
    text.insert(0, node.text);
    if (node.mark !== null) text.format(0, 1, { [node.mark]: {} });
    return;
  }
  const element = new Y.XmlElement(node.name);
  parent.insert(parent.length, [element]);
  if (node.level !== null) element.setAttribute("level", node.level as unknown as string);
  for (const child of node.children) write(doc, element, child);
}

/** Each top-level text's delta, the texts y-prosemirror may join or delete as it converts. */
const texts = (scratch: Scratch) => JSON.stringify(scratch.fragment.toArray().map((e) => (e instanceof Y.XmlElement ? e.toArray().map((t) => (t instanceof Y.XmlText ? t.toDelta() : t.toString())) : null)));

test("the conversion in one transaction gives the JSON, the texts and the items of y-prosemirror's own transactions (EDIT-OPUS-22)", () => {
  holds(
    fc.property(fc.array(element, { maxLength: 5 }), (blocks) => {
      const source = new Y.Doc();
      const fragment = source.getXmlFragment(BODY_FRAGMENT);
      for (const block of blocks) write(source, fragment, block);
      const state = Y.encodeStateAsUpdate(source);
      const [own, once] = [makeScratch(state, new Uint8Array([0, 0]), ROOM), makeScratch(state, new Uint8Array([0, 0]), ROOM)];
      assert.ok(own.ok && once.ok);
      let ownJson: unknown = null;
      try {
        ownJson = initProseMirrorDoc(own.scratch.fragment, editorSchema).doc.toJSON();
      } catch {
        ownJson = null;
      }
      assert.deepEqual(convertPart(once.scratch, null)?.json ?? null, ownJson);
      assert.equal(texts(once.scratch), texts(own.scratch));
      assert.ok(Y.equalSnapshots(Y.snapshot(once.scratch.ydoc), Y.snapshot(own.scratch.ydoc)), "the same items left and deleted");
    }),
    500,
  );
});
