import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { liveDoc } from "#shared/live/liveDoc.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument, documentHolds, indexIn } from "../pages/secrets.ts";
import { structCount } from "../pages/structs.ts";
import { convertPart } from "./bounds.ts";
import { byteBound, compactedAnchors, compaction, jsonBytesOf, pastBound, structBound, structsOf, type HistoryCount } from "./compact.ts";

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
        for (const x of docs) assert.equal(structsOf(x), structCount(Y.encodeStateAsUpdate(x)), `run ${run}, step ${step}`);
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
    for (let client = 5_000; (structsOf(ydoc) - 128) % 2 !== 0; client++) {
      ydoc.clientID = client;
      ((ydoc.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "c");
    }
    const structs = structsOf(ydoc);
    assert.ok(structs > 200, `${structs} structs`);
    const at = (structs - 128) / 2;
    const count = (build: number, json: number, bytes: number): HistoryCount => ({ build, json, bytes });
    assert.equal(pastBound(ydoc, count(at, 1_000, 0)), false, "at 2 times the build count plus 128");
    assert.equal(pastBound(ydoc, count(at - 1, 1_000, 0)), true, "one struct past");
    assert.equal(pastBound(ydoc, count(structs, 1_000, byteBound(1_000))), false, "at 4 times the JSON plus 16 KiB");
    assert.equal(pastBound(ydoc, count(structs, 1_000, byteBound(1_000) + 1)), true, "one byte past");
    ydoc.destroy();
  });
});

describe("a compaction", () => {
  test("builds a document past its struct bound again from its own JSON under a new history and a drawn client, its build count its new state's, far under its new bound, and leaves the old document as it was", () => {
    const json = docOf("Harbor lights over the water", "The tide comes in at dawn", "Nobody saw the boat");
    const build = structCount(Y.encodeStateAsUpdate(buildDocument(json, 7)));
    const ydoc = typedHistory(json, 2_000, 11);
    const before = structsOf(ydoc);
    assert.ok(before > structBound(build), `${before} structs against a bound of ${structBound(build)}`);
    const text = jsonOf(ydoc);
    const drawn: number[] = [];
    const draw = () => {
      drawn.push(2 ** 28 + 77);
      return 2 ** 28 + 77;
    };
    const out = compaction(ydoc, { build, json: jsonBytesOf(text), bytes: Y.encodeStateAsUpdate(ydoc).length }, draw);
    assert.ok(out !== null && "compacted" in out);
    const c = out.compacted;
    assert.deepEqual(c.json, text);
    assert.deepEqual(jsonOf(c.ydoc), text);
    assert.ok(documentHolds(c.ydoc, text));
    assert.match(c.history, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual(c.state, Y.encodeStateAsUpdate(c.ydoc));
    assert.equal(c.build, structCount(c.state));
    assert.equal(c.build, structsOf(c.ydoc));
    assert.ok(c.build < before / 4, `${c.build} structs from ${before}`);
    assert.deepEqual(drawn, [2 ** 28 + 77]);
    assert.deepEqual([...new Set(Y.decodeUpdate(c.state).structs.map((s) => s.id.client))], [2 ** 28 + 77]);
    assert.equal(pastBound(c.ydoc, { build: c.build, json: jsonBytesOf(c.json), bytes: c.state.length }), false);
    assert.equal(structsOf(ydoc), before, "the old document is left as it was");
    assert.deepEqual(jsonOf(ydoc), text);
    ydoc.destroy();
    c.ydoc.destroy();
  });

  test("builds a document past its byte bound again, read exactly", () => {
    const json = docOf("x");
    const ydoc = typedHistory(json, 6_000, 5);
    const state = Y.encodeStateAsUpdate(ydoc);
    const exact = jsonBytesOf(jsonOf(ydoc));
    assert.ok(state.length > byteBound(exact) || structsOf(ydoc) > structBound(structsOf(ydoc)), "the typed history passes 4 times its JSON plus 16 KiB");
    const out = compaction(ydoc, { build: structsOf(ydoc), json: exact, bytes: state.length }, () => 2 ** 28 + 5);
    assert.ok(out !== null && "compacted" in out);
    assert.ok(out.compacted.state.length < state.length / 4);
    ydoc.destroy();
    out.compacted.ydoc.destroy();
  });

  test("builds nothing for a document its count finds past only by the bytes its edits' takes emitted, and gives its exact count", () => {
    const json = docOf("Harbor lights", "The tide");
    const ydoc = typedHistory(json, 50, 7);
    const structs = structsOf(ydoc);
    const exact = { build: structs, json: jsonBytesOf(jsonOf(ydoc)), bytes: Y.encodeStateAsUpdate(ydoc).length };
    const counted = { ...exact, json: 10, bytes: byteBound(10) + 1 };
    assert.equal(pastBound(ydoc, counted), true);
    let draws = 0;
    const out = compaction(ydoc, counted, () => {
      draws++;
      return 2 ** 28;
    });
    assert.deepEqual(out, { count: exact });
    assert.equal(draws, 0, "no build");
    ydoc.destroy();
  });

  test("answers null for a document that does not convert, a text at the top level, which a room never holds, and builds nothing", () => {
    const ydoc = liveDoc({ gc: true });
    ydoc.getXmlFragment(BODY_FRAGMENT).insert(0, [new Y.XmlText("loose")]);
    assert.equal(compaction(ydoc, { build: 0, json: 0, bytes: 1_000_000 }, () => 2 ** 28), null);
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
