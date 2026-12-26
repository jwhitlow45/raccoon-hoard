import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import * as Y from "yjs";
import { holds } from "#core/testing/property.ts";
import { liveDoc } from "./liveDoc.ts";

/**
 * `liveDoc()`'s cleanup of marks against Yjs's own (D-261225-38): three
 * tabs type, delete, format, set a block's attribute and add or remove
 * blocks, and now and then one sends what it holds to two documents, one
 * made by `liveDoc()` and one a plain `Y.Doc`, which must then hold the
 * same content, equal snapshots, the same items alive and deleted, and
 * have sent the same updates. Their states' bytes can differ: the sorted
 * joins of EDIT-FABLE-31 can join neighbors Yjs leaves apart, 3 sessions
 * in 14,000, and an overwritten attribute leaves structs that encode
 * apart, so no code compares states by their bytes (EDIT-OPUS-39,
 * EDIT-FABLE-44). An update of Yjs that changes its cleanup fails here.
 */

const KEYS = ["bold", "italic", "link"] as const;

type Op = { kind: "insert" | "delete" | "format" | "block" | "attribute"; text: number; at: number; len: number; key: (typeof KEYS)[number]; value: number | null };
type Step = { tab: number; ops: Op[]; send: boolean; back: number | null };

const op = fc.record({
  kind: fc.constantFrom("insert", "delete", "format", "format", "block", "attribute"),
  text: fc.nat(7),
  at: fc.nat(40),
  len: fc.integer({ min: 1, max: 5 }),
  key: fc.constantFrom(...KEYS),
  value: fc.option(fc.nat(1), { nil: null, freq: 3 }),
}) as fc.Arbitrary<Op>;
const step = fc.record({ tab: fc.nat(2), ops: fc.array(op, { minLength: 1, maxLength: 3 }), send: fc.boolean(), back: fc.option(fc.nat(2), { nil: null }) });

const texts = (d: Y.Doc) =>
  d
    .getXmlFragment("f")
    .toArray()
    .flatMap((e) => (e instanceof Y.XmlElement && e.get(0) instanceof Y.XmlText ? [e.get(0) as Y.XmlText] : []));

function paragraph(words: string): Y.XmlElement {
  const e = new Y.XmlElement("p");
  e.insert(0, [new Y.XmlText(words)]);
  return e;
}

/** Plays one session and answers how many items Yjs's own cleanup deleted, or throws where the two documents part. */
function session(gc: boolean, steps: readonly Step[]): number {
  const tabs = [0, 1, 2].map((k) => {
    const d = new Y.Doc({ gc });
    d.clientID = 10 + k;
    return d;
  });
  const plain = new Y.Doc({ gc });
  const live = liveDoc({ gc });
  plain.clientID = live.clientID = 999;
  tabs[0]!.getXmlFragment("f").insert(0, [paragraph("abcdefgh"), paragraph("ijklmnop")]);
  const first = Y.encodeStateAsUpdate(tabs[0]!);
  for (const d of [tabs[1]!, tabs[2]!, plain, live]) Y.applyUpdate(d, first);
  let cleaned = 0;
  const sent = { plain: [] as Uint8Array[], live: [] as Uint8Array[] };
  plain.on("update", (update: Uint8Array) => sent.plain.push(update));
  live.on("update", (update: Uint8Array) => sent.live.push(update));
  plain.on("afterTransaction", (tr: Y.Transaction) => {
    if (tr.local) Y.iterateDeletedStructs(tr, tr.deleteSet, () => void cleaned++);
  });
  for (const s of steps) {
    const tab = tabs[s.tab]!;
    tab.transact(() => {
      for (const o of s.ops) {
        const all = texts(tab);
        const fragment = tab.getXmlFragment("f");
        if (o.kind === "block") {
          if (fragment.length > 1 && o.value === null) fragment.delete(o.at % fragment.length, 1);
          else fragment.insert(0, [paragraph("qrst")]);
          continue;
        }
        if (o.kind === "attribute") {
          // Tabs that set one block's attribute without seeing each other overwrite it, the later value standing.
          const block = fragment.get(o.at % fragment.length);
          if (block instanceof Y.XmlElement) {
            if (o.value === null) block.removeAttribute(o.key);
            else block.setAttribute(o.key, String(o.value));
          }
          continue;
        }
        const t = all[o.text % Math.max(1, all.length)];
        if (t === undefined || t.length === 0) continue;
        const at = o.at % t.length;
        const len = Math.min(o.len, t.length - at);
        if (o.kind === "insert") t.insert(at, "xy");
        else if (o.kind === "delete") t.delete(at, len);
        else t.format(at, len, { [o.key]: o.value === null ? null : { v: o.value } });
      }
    });
    if (!s.send) continue;
    const update = Y.encodeStateAsUpdate(tab, Y.encodeStateVector(plain));
    Y.applyUpdate(plain, update);
    Y.applyUpdate(live, update);
    assert.ok(Y.equalSnapshots(Y.snapshot(plain), Y.snapshot(live)), "the two documents hold other items");
    assert.equal(live.getXmlFragment("f").toString(), plain.getXmlFragment("f").toString());
    assert.deepEqual(sent.live, sent.plain, "the two documents sent other updates");
    if (s.back !== null) Y.applyUpdate(tabs[s.back]!, Y.encodeStateAsUpdate(plain));
  }
  return cleaned;
}

test("cleans a text's marks after a remote change as Yjs does, in documents with and without garbage collection", () => {
  let cleaned = 0;
  holds(
    fc.property(fc.boolean(), fc.array(step, { minLength: 1, maxLength: 60 }), (gc, steps) => {
      cleaned += session(gc, steps);
    }),
    300,
  );
  assert.ok(cleaned > 0, "Yjs's own cleanup deleted marks in the generated sessions");
});
