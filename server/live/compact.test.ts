import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import fc from "fast-check";
import { initProseMirrorDoc, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { holds } from "#core/testing/property.ts";
import { liveDoc } from "#shared/live/liveDoc.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument, documentHolds, indexIn } from "../pages/secrets.ts";
import { structCount } from "../pages/structs.ts";
import { checkPart, convertPart } from "./bounds.ts";
import { buildAgain, byteBound, compactedAnchors, exactCount, jsonBytesOf, pastBound, SHRINK_SLACK_STRUCTS, shrinks, structBound, type HistoryRead, type Weighed } from "./compact.ts";
import { heldStructs, makeScratch } from "./scratch.ts";

/**
 * Compaction's bound and build (docs/design/m5-coediting.md, section 7,
 * Appendix J, D-261222-149, D-261222-40): the structs a room counts at
 * each edit are its document's exact count, the bound is 2 times the build
 * count plus 128 structs and 4 times the JSON plus 16 KiB, and a document
 * past it by an exact read is built again from its own JSON under a new
 * history and a drawn client, every secret's anchor at its index.
 */

const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const docOf = (...texts: string[]): BodyJson => ({ type: "doc", content: texts.map(paragraph) });

/** A deterministic draw, so a run can be repeated from its seed. */
function seeded(seed: number): (n: number) => number {
  let s = seed;
  return (n) => {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    return s % n;
  };
}

function jsonOf(ydoc: Y.Doc): BodyJson {
  const converted = convertPart({ ydoc, fragment: ydoc.getXmlFragment(BODY_FRAGMENT) }, null);
  assert.ok(converted !== null);
  return converted.json;
}

/** Three tabs typing into one body, each change merged into the room's document, as a room's history grows. */
function typedHistory(json: BodyJson, edits: number, seed: number): Y.Doc {
  const rnd = seeded(seed);
  const room = buildDocument(json, 2 ** 28 + 1);
  const tabs = [0, 1, 2].map((i) => {
    const tab = liveDoc({ gc: true });
    tab.clientID = 1000 + i;
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(room));
    return tab;
  });
  for (let i = 0; i < edits; i++) {
    const tab = tabs[rnd(3)]!;
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(room, Y.encodeStateVector(tab)));
    const fragment = tab.getXmlFragment(BODY_FRAGMENT);
    const block = fragment.get(rnd(fragment.length)) as Y.XmlElement;
    const text = block.get(0) as Y.XmlText | undefined;
    if (text === undefined) continue;
    if (text.length > 6 && rnd(2) === 0) text.delete(rnd(text.length), 1);
    else text.insert(rnd(text.length + 1), "ab"[rnd(2)]!);
    Y.applyUpdate(room, Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room)));
  }
  for (const tab of tabs) tab.destroy();
  return room;
}

describe("a document's struct count", () => {
  test("read from its struct store equals the count read from its encoded state, through typing, deletions, marks, removed blocks and merges from three clients", () => {
    for (let run = 0; run < 12; run++) {
      const rnd = seeded(run + 1);
      const docs = [0, 1, 2].map((i) => {
        const d = liveDoc({ gc: true });
        d.clientID = 100 + 10 * run + i;
        return d;
      });
      for (let step = 0; step < 200; step++) {
        const d = docs[rnd(3)]!;
        const fragment = d.getXmlFragment(BODY_FRAGMENT);
        if (fragment.length === 0 || rnd(6) === 0) {
          const p = new Y.XmlElement("paragraph");
          p.insert(0, [new Y.XmlText("abc")]);
          fragment.insert(rnd(fragment.length + 1), [p]);
        } else {
          const text = (fragment.get(rnd(fragment.length)) as Y.XmlElement).get(0) as Y.XmlText | undefined;
          if (text !== undefined && rnd(3) === 0 && text.length > 0) text.delete(rnd(text.length), 1 + rnd(Math.min(3, text.length)));
          else if (text !== undefined && rnd(7) === 0) text.format(0, Math.max(1, text.length >> 1), { bold: true });
          else if (text !== undefined) text.insert(rnd(text.length + 1), "xy");
          if (rnd(20) === 0) fragment.delete(rnd(fragment.length), 1);
        }
        if (rnd(4) === 0) {
          const [a, b] = [docs[rnd(3)]!, docs[rnd(3)]!];
          Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
        }
        for (const x of docs) assert.equal(heldStructs(x), structCount(Y.encodeStateAsUpdate(x)), `run ${run}, step ${step}`);
      }
      for (const d of docs) d.destroy();
    }
  });
});

describe("the history bound", () => {
  test("is 2 times the build count plus 128 structs and 4 times the JSON plus 16 KiB, a document past it only above either", () => {
    assert.deepEqual([structBound(0), structBound(1_000), byteBound(0), byteBound(1_000)], [128, 2_128, 16_384, 20_384]);
    const ydoc = typedHistory(docOf("Harbor lights", "The tide"), 800, 3);
    // One more letter at a block's start, from a client of its own, adds exactly one struct, so the count can sit right
    // at a bound.
    for (let client = 5_000; (heldStructs(ydoc) - 128) % 2 !== 0; client++) {
      ydoc.clientID = client;
      ((ydoc.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "c");
    }
    const structs = heldStructs(ydoc);
    assert.ok(structs > 200, `${structs} structs`);
    const at = (structs - 128) / 2;
    const count = (build: number, json: number, bytes: number): HistoryRead => ({ build, json, bytes });
    assert.equal(pastBound(ydoc, count(at, 1_000, 0)), false, "at 2 times the build count plus 128");
    assert.equal(pastBound(ydoc, count(at - 1, 1_000, 0)), true, "one struct past");
    assert.equal(pastBound(ydoc, count(structs, 1_000, byteBound(1_000))), false, "at 4 times the JSON plus 16 KiB");
    assert.equal(pastBound(ydoc, count(structs, 1_000, byteBound(1_000) + 1)), true, "one byte past");
    ydoc.destroy();
  });
});

describe("an edit that makes a document's text smaller (D-261225-58)", () => {
  const UNBOUNDED = { bytes: Number.MAX_SAFE_INTEGER, reach: Number.MAX_SAFE_INTEGER };
  const weigh = (ydoc: Y.Doc): Weighed => {
    const checked = checkPart(convertPart({ ydoc, fragment: ydoc.getXmlFragment(BODY_FRAGMENT) }, null)!.json, true, UNBOUNDED, null);
    assert.ok(checked.ok);
    return { reach: checked.facts.reach, structs: heldStructs(ydoc) };
  };
  /** What the tab's writer sends to turn `room` into what `change` makes of it, as the editor's transaction would. */
  const writerOf = (room: Y.Doc, change: (doc: ProseMirrorNode) => ProseMirrorNode, client: number): Uint8Array => {
    const tab = new Y.Doc();
    tab.clientID = client;
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(room));
    const fragment = tab.getXmlFragment(BODY_FRAGMENT);
    const { doc, meta } = initProseMirrorDoc(fragment, editorSchema);
    const sv = Y.encodeStateVector(tab);
    updateYFragment(tab, fragment, change(doc), meta);
    const update = Y.encodeStateAsUpdate(tab, sv);
    tab.destroy();
    return update;
  };

  test("is one whose reach falls and that adds at most twice the reach it cuts in structs and two for each kind of mark the schema has", () => {
    assert.equal(SHRINK_SLACK_STRUCTS, 2 * Object.keys(editorSchema.marks).length);
    assert.equal(shrinks({ reach: 100, structs: 50 }, { reach: 99, structs: 52 + SHRINK_SLACK_STRUCTS }), true, "a letter beside a gap between marks");
    assert.equal(shrinks({ reach: 100, structs: 50 }, { reach: 99, structs: 53 + SHRINK_SLACK_STRUCTS }), false);
    assert.equal(shrinks({ reach: 100, structs: 50 }, { reach: 100, structs: 40 }), false, "nothing cut");
    assert.equal(shrinks({ reach: 100, structs: 50 }, { reach: 60, structs: 20 }), true, "fewer structs");
  });

  test("takes every deletion inside one block, or of whole blocks, through y-prosemirror's writer, over pages a build wrote and pages with typed history, of bold and italic", () => {
    // Bold and italic alone: y-prosemirror's `updateYFragment()` writes a line's marks anew with each change, and with
    // links and page links among them a line whose marks change often can add more than it cuts, the limit section 5.8
    // names, which fixed tests in rooms.test.ts hold. The writer by offset (`writeBlocks()`), which real tabs send,
    // writes only what changed, and the property takes every mark through it once it lands.
    const run = fc.record({ words: fc.stringMatching(/^[a-z ]{1,8}$/), bold: fc.boolean(), italic: fc.boolean() }).map((r) => ({ words: r.words, marks: [...(r.bold ? [{ type: "bold" }] : []), ...(r.italic ? [{ type: "italic" }] : [])] }));
    const block = fc.record({ heading: fc.boolean(), runs: fc.array(run, { minLength: 1, maxLength: 6 }) });
    const typed = fc.array(fc.record({ at: fc.nat(), words: fc.stringMatching(/^[a-z]{1,5}$/) }), { maxLength: 4 });
    const cut = fc.record({ whole: fc.boolean(), a: fc.nat(), b: fc.nat(), c: fc.nat() });
    holds(
      fc.property(fc.array(block, { minLength: 2, maxLength: 5 }), typed, cut, (blocks, typing, del) => {
        const json = {
          type: "doc",
          content: blocks.map((b) => ({ type: b.heading ? "heading" : "paragraph", ...(b.heading ? { attrs: { level: 2 } } : {}), content: b.runs.map((r) => ({ type: "text", text: r.words, ...(r.marks.length > 0 ? { marks: r.marks } : {}) })) })),
        } as BodyJson;
        const room = buildDocument(json, 2 ** 28 + 1);
        // Words typed first by other tabs, so the deletion meets split runs of several clients.
        const inBlock = (doc: ProseMirrorNode, index: number): number => {
          let start = 1;
          for (let i = 0; i < index; i++) start += doc.child(i).nodeSize;
          return start;
        };
        for (const [i, t] of typing.entries()) {
          const type = (doc: ProseMirrorNode) => {
            const index = t.at % doc.childCount;
            return new Transform(doc).insert(inBlock(doc, index) + ((t.at >> 3) % (doc.child(index).content.size + 1)), editorSchema.text(t.words)).doc;
          };
          Y.applyUpdate(room, writerOf(room, type, 300 + i));
        }
        const cutOf = (doc: ProseMirrorNode): ProseMirrorNode => {
          if (del.whole) {
            // Whole blocks, at least one kept, as the schema needs.
            const first = del.a % (doc.childCount - 1);
            const last = first + (del.b % (doc.childCount - 1 - first));
            let from = 0;
            for (let i = 0; i < first; i++) from += doc.child(i).nodeSize;
            let to = from;
            for (let i = first; i <= last; i++) to += doc.child(i).nodeSize;
            return new Transform(doc).delete(from, to).doc;
          }
          const index = del.a % doc.childCount;
          const start = inBlock(doc, index);
          const size = doc.child(index).content.size;
          const from = del.b % size;
          const to = from + 1 + (del.c % (size - from));
          return new Transform(doc).delete(start + from, start + to).doc;
        };
        const made = makeScratch(Y.encodeStateAsUpdate(room), writerOf(room, cutOf, 400), 2 ** 30);
        assert.ok(made.ok);
        const w = { room: weigh(room), edit: weigh(made.scratch.ydoc) };
        made.scratch.ydoc.destroy();
        room.destroy();
        assert.ok(shrinks(w.room, w.edit), JSON.stringify(w));
      }),
      1_000,
    );
  });
});

describe("a compaction", () => {
  test("builds a document past its struct bound again from its own JSON under a new history and a drawn client, its build count its new state's, far under its new bound, and leaves the old document as it was", () => {
    const json = docOf("Harbor lights over the water", "The tide comes in at dawn", "Nobody saw the boat");
    const build = structCount(Y.encodeStateAsUpdate(buildDocument(json, 7)));
    const ydoc = typedHistory(json, 2_000, 11);
    const before = heldStructs(ydoc);
    assert.ok(before > structBound(build), `${before} structs against a bound of ${structBound(build)}`);
    const text = jsonOf(ydoc);
    const drawn: number[] = [];
    const draw = () => {
      drawn.push(2 ** 28 + 77);
      return 2 ** 28 + 77;
    };
    const read = exactCount(ydoc, build);
    assert.ok(read !== null && pastBound(ydoc, read.count));
    const c = buildAgain(read.json, draw);
    const state = Y.encodeStateAsUpdate(c.ydoc);
    assert.deepEqual(read.json, text);
    assert.deepEqual(jsonOf(c.ydoc), text);
    assert.ok(documentHolds(c.ydoc, text));
    assert.match(c.history, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(heldStructs(c.ydoc), structCount(state));
    assert.ok(heldStructs(c.ydoc) < before / 4, `${heldStructs(c.ydoc)} structs from ${before}`);
    assert.deepEqual(drawn, [2 ** 28 + 77]);
    assert.deepEqual([...new Set(Y.decodeUpdate(state).structs.map((s) => s.id.client))], [2 ** 28 + 77]);
    assert.equal(pastBound(c.ydoc, { build: heldStructs(c.ydoc), json: jsonBytesOf(read.json), bytes: state.length }), false);
    assert.equal(heldStructs(ydoc), before, "the old document is left as it was");
    assert.deepEqual(jsonOf(ydoc), text);
    ydoc.destroy();
    c.ydoc.destroy();
  });

  test("builds a document past its byte bound again, read exactly", () => {
    const json = docOf("x");
    const ydoc = typedHistory(json, 6_000, 5);
    const state = Y.encodeStateAsUpdate(ydoc);
    const exact = jsonBytesOf(jsonOf(ydoc));
    assert.ok(state.length > byteBound(exact) || heldStructs(ydoc) > structBound(heldStructs(ydoc)), "the typed history passes 4 times its JSON plus 16 KiB");
    const read = exactCount(ydoc, heldStructs(ydoc));
    assert.ok(read !== null && pastBound(ydoc, read.count));
    const c = buildAgain(read.json, () => 2 ** 28 + 5);
    assert.ok(Y.encodeStateAsUpdate(c.ydoc).length < state.length / 4);
    ydoc.destroy();
    c.ydoc.destroy();
  });

  test("reads exactly a document its count finds past only by the bytes its changes emitted, under its bound by that read", () => {
    const json = docOf("Harbor lights", "The tide");
    const ydoc = typedHistory(json, 50, 7);
    const structs = heldStructs(ydoc);
    const exact = { build: structs, json: jsonBytesOf(jsonOf(ydoc)), bytes: Y.encodeStateAsUpdate(ydoc).length };
    const counted = { ...exact, json: 10, bytes: byteBound(10) + 1 };
    assert.equal(pastBound(ydoc, counted), true);
    const read = exactCount(ydoc, counted.build);
    assert.deepEqual(read?.count, exact);
    assert.equal(pastBound(ydoc, read!.count), false, "nothing to build");
    ydoc.destroy();
  });

  test("reads nothing of a document that does not convert, a text at the top level, which a room never holds", () => {
    const ydoc = liveDoc({ gc: true });
    ydoc.getXmlFragment(BODY_FRAGMENT).insert(0, [new Y.XmlText("loose")]);
    assert.equal(exactCount(ydoc, 0), null);
    ydoc.destroy();
  });
});

describe("a body's compaction", () => {
  test("places each secret's anchor at the index its old anchor resolves to, one on a deleted block at the live block before it, one that resolves nowhere at its stored index, and throws for one with none", () => {
    const old = buildDocument(docOf("one", "two", "three", "four"), 2 ** 28 + 1);
    const anchors = anchorsIn(old, [
      { id: "s0", at: 0 },
      { id: "s1", at: 1 },
      { id: "s3", at: 3 },
      { id: "s4", at: 4 },
    ]);
    // The anchor at 3 sits after the third block. Deleting that block leaves it resolving to 2.
    old.getXmlFragment(BODY_FRAGMENT).delete(2, 1);
    const want = new Map([...anchors].map(([id, a]) => [id, indexIn(old, a)]));
    assert.deepEqual([...want.values()], [0, 1, 2, 3]);
    const built = buildDocument(jsonOf(old), 2 ** 28 + 2);
    const moved = compactedAnchors(old, built, anchors);
    assert.deepEqual(new Map([...moved].map(([id, a]) => [id, indexIn(built, a)])), want);
    for (const [id, a] of moved) if (want.get(id) !== 0) assert.equal(Y.decodeRelativePosition(a).item?.client, 2 ** 28 + 2, "into the new body");
    const elsewhere = buildDocument(docOf("other"), 9);
    assert.throws(() => compactedAnchors(old, built, anchorsIn(elsewhere, [{ id: "x", at: 1 }])), /resolves nowhere/);
    // Damaged stored data alone leaves such an anchor, and it stands where the page stored it, as a load's build puts it.
    const damaged = compactedAnchors(old, built, anchorsIn(elsewhere, [{ id: "x", at: 1 }]), new Map([["x", 2]]));
    assert.equal(indexIn(built, damaged.get("x")!), 2);
    for (const d of [old, built, elsewhere]) d.destroy();
  });
});
