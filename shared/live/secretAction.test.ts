import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { prosemirrorJSONToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import { editorSchema } from "../editor/schema.ts";
import { type ActionPart, type DeleteSet, secretAction } from "./secretAction.ts";

/** The secret-action test (docs/design/m5-coediting.md, section 5.5, Appendix L step 6, D-261222-29). */

const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

/** A document of the blocks given, keeping what it deletes, as a scratch does. */
function docOf(...texts: string[]): Y.Doc {
  const ydoc = new Y.Doc({ gc: false });
  prosemirrorJSONToYXmlFragment(editorSchema, { type: "doc", content: texts.map(p) }, ydoc.getXmlFragment("prosemirror"));
  return ydoc;
}

/** A part after a change made in one transaction: the change's own deletions, and whether it wrote a struct. */
function partAfter(doc: string, ydoc: Y.Doc, change: (fragment: Y.XmlFragment) => void): ActionPart {
  let deletions: DeleteSet | undefined;
  let gains = false;
  const seen = (tr: Y.Transaction) => {
    deletions = tr.deleteSet;
    gains = [...tr.afterState].some(([client, clock]) => (tr.beforeState.get(client) ?? 0) < clock);
  };
  ydoc.on("afterTransaction", seen);
  ydoc.transact(() => change(ydoc.getXmlFragment("prosemirror")));
  ydoc.off("afterTransaction", seen);
  return { doc, fragment: ydoc.getXmlFragment("prosemirror"), deletions: deletions!, gains };
}

const untouched = (doc: string, ydoc: Y.Doc): ActionPart => ({ doc, fragment: ydoc.getXmlFragment("prosemirror"), deletions: Y.createDeleteSet(), gains: false });

/** Each taken block's index among its fragment's items, deleted ones included, by document. */
function taken(action: ReturnType<typeof secretAction>): Record<string, number[]> {
  assert.ok(action !== null, "an action");
  const indexOf = (item: Y.Item) => {
    let n = 0;
    for (let at = item.left; at !== null; at = at.left) n++;
    return n;
  };
  return Object.fromEntries([...action.takes].map(([doc, items]) => [doc, items.map(indexOf)]));
}

const moveBlock = (from: Y.XmlFragment, at: number) => from.delete(at, 1);
const gainBlock = (text: string) => (to: Y.XmlFragment) => {
  const block = new Y.XmlElement("paragraph");
  block.insert(0, [new Y.XmlText(text)]);
  to.insert(to.length, [block]);
};

describe("a secret action", () => {
  test("Make secret: the body loses a whole block while the edit adds a secret, and takes that block", () => {
    const body = docOf("one", "two", "three");
    const secret = randomUUID();
    const action = secretAction([partAfter("body", body, (f) => moveBlock(f, 1))], [secret], []);
    assert.deepEqual(taken(action), { body: [1] });
    assert.deepEqual(action?.deletes, []);
  });

  test("a drag of whole blocks out of the body into a secret, between secrets, and back into the body", () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const pairs: Array<[string, Y.Doc, string, Y.Doc]> = [
      ["body", docOf("one", "two"), a, docOf("hidden")],
      [a, docOf("hidden", "more"), b, docOf("other")],
      [a, docOf("hidden", "more"), "body", docOf("one")],
    ];
    for (const [from, fromDoc, to, toDoc] of pairs) {
      const action = secretAction([partAfter(from, fromDoc, (f) => moveBlock(f, 1)), partAfter(to, toDoc, gainBlock("moved"))], [], []);
      assert.deepEqual(Object.keys(taken(action)), [from], `${from} to ${to}`);
    }
  });

  test("is no action: typing, a block's type changed or a block deleted in one document alone, and a secret added with no block taken", () => {
    const body = docOf("one", "two");
    assert.equal(secretAction([partAfter("body", body, (f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(1, "x"))], [], []), null);
    const retyped = partAfter("body", body, (f) => {
      f.delete(0, 1);
      f.insert(0, [new Y.XmlElement("heading")]);
    });
    assert.equal(secretAction([retyped, untouched(randomUUID(), docOf("hidden"))], [], []), null, "the heading is written in the document that lost the paragraph");
    assert.equal(secretAction([partAfter("body", docOf("one", "two"), (f) => f.delete(1, 1))], [], []), null);
    assert.equal(secretAction([], [randomUUID()], []), null, "Add a secret");
  });

  test("reads a whole block deleted beside typing in a secret as an action, which a tab never sends together", () => {
    const secret = randomUUID();
    const action = secretAction([partAfter("body", docOf("one", "two"), (f) => f.delete(0, 1)), partAfter(secret, docOf("hidden"), (f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "x"))], [], []);
    assert.deepEqual(Object.keys(taken(action)), ["body"]);
  });

  test("Delete secret is an action that takes no block", () => {
    const secret = randomUUID();
    assert.deepEqual(secretAction([], [], [secret]), { takes: new Map(), deletes: [secret] });
  });

  test("reads a long history of blocks against a delete set of many ranges in time, each item's ranges found by a binary search", () => {
    const body = new Y.Doc({ gc: false });
    const fragment = body.getXmlFragment("prosemirror");
    fragment.insert(0, Array.from({ length: 20_000 }, () => new Y.XmlElement("paragraph")));
    // Every other block's ID, so no two of the 10,000 ranges touch, in a delete set read as an update's is.
    const bytes: number[] = [];
    const uint = (n: number) => {
      while (n > 0x7f) {
        bytes.push((n & 0x7f) | 0x80);
        n = Math.floor(n / 128);
      }
      bytes.push(n);
    };
    uint(1);
    uint(body.clientID);
    uint(10_000);
    for (let i = 0; i < 10_000; i++) {
      uint(2 * i + 1);
      uint(1);
    }
    uint(0);
    const deletions = Y.decodeSnapshot(Uint8Array.from(bytes)).ds;
    const started = performance.now();
    const action = secretAction([{ doc: "body", fragment, deletions, gains: false }], [randomUUID()], []);
    const took = performance.now() - started;
    assert.equal(action?.takes.get("body")?.length, 10_000);
    assert.ok(took < 500, `${Math.round(took)} ms for 20,000 blocks and 10,000 ranges`);
  });

  test("finds a block a collected document merged with its deleted neighbor", () => {
    const body = new Y.Doc({ gc: true });
    const fragment = body.getXmlFragment("prosemirror");
    // Blocks written one after another, with nothing between their IDs, merge once deleted and collected.
    fragment.insert(0, [new Y.XmlElement("paragraph"), new Y.XmlElement("paragraph"), new Y.XmlElement("paragraph")]);
    fragment.delete(0, 1);
    const part = partAfter("body", body, (f) => f.delete(0, 1));
    const action = secretAction([part], [randomUUID()], []);
    assert.ok(action !== null);
    const items = action.takes.get("body") ?? [];
    assert.ok(items.length === 1 && items[0]!.deleted && items[0]!.length === 2, "the merged item, whose first ID is the block deleted before");
  });
});
