import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import * as Y from "yjs";
import { holds } from "#core/testing/property.ts";
import { checkBody } from "#shared/editor/check.ts";
import { documents } from "#shared/editor/generated.ts";
import { BODY_FRAGMENT, buildAnchors, buildDocument, documentHolds } from "./secrets.ts";
import { buildBound, structCount } from "./structs.ts";

/*
 * Struct counts (docs/design/m5-coediting.md, section 1, D-261222-40): the
 * count read from a state's bytes is the decoded document's, deletions and
 * edits by other clients included, the schema's bound holds every build
 * of the editor's generated documents, and every such build holds its JSON.
 */

/** The structs a document holds once decoded, counted in its store. */
function decodedCount(state: Uint8Array): number {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  let count = 0;
  for (const structs of doc.store.clients.values()) count += structs.length;
  doc.destroy();
  return count;
}

/** The stored, checked form of a generated document, as a build reads it. */
function stored(doc: unknown): unknown {
  const r = checkBody(doc);
  assert.ok(r.ok, r.ok ? "" : r.problem);
  return r.doc;
}

/** The first text inside a fragment, depth first, where a client types. */
function firstText(parent: Y.XmlFragment | Y.XmlElement): Y.XmlText | null {
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlText) return child;
    if (child instanceof Y.XmlElement) {
      const found = firstText(child);
      if (found !== null) return found;
    }
  }
  return null;
}

const typing = fc.array(fc.tuple(fc.nat(), fc.string({ minLength: 1, maxLength: 3 })), { maxLength: 12 });

test("a state's count read from its bytes is the decoded document's, built, typed, cut and merged from two clients", () => {
  holds(
    fc.property(documents, fc.array(fc.tuple(fc.nat(), fc.nat({ max: 3 })), { maxLength: 4 }), typing, typing, (doc, cuts, typedA, typedB) => {
      const built = buildAnchors(stored(doc) as Parameters<typeof buildAnchors>[0], []).state;
      assert.equal(structCount(built), decodedCount(built));
      const [a, b] = [new Y.Doc(), new Y.Doc()];
      a.clientID = 7;
      b.clientID = 8;
      Y.applyUpdate(a, built);
      Y.applyUpdate(b, built);
      // One client cuts top-level blocks, so deleted content is collected, and types a run at a time into a new text.
      const fragment = a.getXmlFragment(BODY_FRAGMENT);
      for (const [at, length] of cuts) {
        if (fragment.length === 0) break;
        const from = at % fragment.length;
        fragment.delete(from, Math.min(length, fragment.length - from));
      }
      const added = new Y.XmlText("");
      fragment.insert(0, [added]);
      for (const [at, run] of typedA) added.insert(at % (added.length + 1), run);
      // The other types into the stored text meanwhile, unseen, and the two merge.
      const text = firstText(b.getXmlFragment(BODY_FRAGMENT));
      if (text !== null) for (const [at, run] of typedB) text.insert(at % (text.length + 1), run);
      Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
      const typed = Y.encodeStateAsUpdate(a);
      assert.equal(structCount(typed), decodedCount(typed));
      a.destroy();
      b.destroy();
    }),
    200,
  );
});

test("a build from JSON makes no more structs than the schema's bound: 2 a node, 2 a mark on a text node, 1 an attribute value", () => {
  holds(
    fc.property(documents, (doc) => {
      const json = stored(doc);
      const count = structCount(buildAnchors(json as Parameters<typeof buildAnchors>[0], []).state);
      assert.ok(count <= buildBound(json), `${count} structs past the bound ${buildBound(json)}`);
    }),
    300,
  );
});

test("every build of a generated document holds its own JSON, so a room takes the state it stored as stored (ROOMS-OPUS-1)", () => {
  holds(
    fc.property(documents, fc.integer({ min: 1, max: 2 ** 32 - 1 }), (doc, client) => {
      const json = stored(doc) as Parameters<typeof buildDocument>[0];
      const built = buildDocument(json, client);
      try {
        assert.ok(documentHolds(built, json));
      } finally {
        built.destroy();
      }
    }),
    300,
  );
});

test("the bound counts a text node's marks and a node's attributes, its defaults among them", () => {
  const text = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "a", marks: [{ type: "bold" }, { type: "italic" }] }] }] };
  // doc, paragraph and text are 2 each, and the text's two marks 2 each.
  assert.equal(buildBound(text), 3 * 2 + 2 * 2);
  const heading = { type: "doc", content: [{ type: "heading", attrs: { level: 2 } }] };
  assert.equal(buildBound(heading), 2 * 2 + 1);
});
