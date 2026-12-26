import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { prosemirrorJSONToYDoc } from "y-prosemirror";
import * as Y from "yjs";
import { editorSchema } from "#shared/editor/schema.ts";
import { RICH_BODY as BODY } from "../fixtures/richBody.ts";
import { countSnapshot, countUpdate, type Counted, deleteSetOf, STRUCT_CLIENTS_MAX } from "./preflight.ts";

/*
 * The preflight's counts and refusals (docs/design/m5-coediting.md,
 * Appendix L step 2): counts equal to Y.decodeUpdate's for documents
 * y-prosemirror built and then changed, "past" at the limit, each struct
 * kind the structure walk refuses, made by real Yjs types, and bytes cut
 * short, left over, too long or too deep.
 */

const INVALID: Counted = { ok: false, why: "invalid" };
const PAST: Counted = { ok: false, why: "past" };

/** The counts Y.decodeUpdate gives: its structs, each plain value as one, and the ranges of its delete set. */
function decoded(update: Uint8Array): Counted {
  const { structs, ds } = Y.decodeUpdate(update);
  let ranges = 0;
  for (const items of ds.clients.values()) ranges += items.length;
  // Each plain value counts as a struct of its own (EDIT-OPUS-14).
  return { ok: true, structs: structs.reduce((n, s) => n + (s instanceof Y.Item && s.content instanceof Y.ContentAny ? s.content.arr.length : 1), 0), ranges };
}

/** What a struct is, by its class and its content's, so a test can show its update holds the kind it means to. */
function kindsOf(update: Uint8Array): Set<string> {
  const kinds = new Set<string>();
  for (const s of Y.decodeUpdate(update).structs) {
    if (s instanceof Y.GC) kinds.add("GC");
    else if (s instanceof Y.Skip) kinds.add("Skip");
    else if (s instanceof Y.Item) {
      const c = s.content;
      if (c instanceof Y.ContentType) kinds.add(`type:${c.type.constructor.name}`);
      else kinds.add(c.constructor.name);
    }
  }
  return kinds;
}

/** lib0's varuint, for hand-made bytes. */
function varuint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push(0x80 | n % 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return out;
}

const ascii = (s: string) => [...Buffer.from(s, "utf8")];

/** An update of one struct by client 1 at clock 0, its parent the root `a`: `info`, the parent's key, then `content` and an empty delete set. */
function oneItem(info: number, content: number[], tail: number[] = [0]): Uint8Array {
  return Uint8Array.from([1, 1, 1, 0, info, 1, 1, ...ascii("a"), ...content, ...tail]);
}

/** Every text in a fragment, depth first. */
function texts(parent: Y.XmlFragment | Y.XmlElement): Y.XmlText[] {
  const out: Y.XmlText[] = [];
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlText) out.push(child);
    else if (child instanceof Y.XmlElement) out.push(...texts(child));
  }
  return out;
}

/** The body built, then typed in, formatted, cut and changed in separate transactions, with each transaction's update. */
function changedBody(gc: boolean): { built: Uint8Array; doc: Y.Doc; updates: Uint8Array[]; before: Uint8Array } {
  const doc = prosemirrorJSONToYDoc(editorSchema, BODY);
  doc.gc = gc;
  const built = Y.encodeStateAsUpdate(doc);
  const before = Y.encodeStateVector(doc);
  const updates: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => updates.push(u));
  const fragment = doc.getXmlFragment("prosemirror");
  const [heading, tide] = texts(fragment);
  assert.ok(heading !== undefined && tide !== undefined);
  doc.transact(() => heading.insert(4, "old "));
  doc.transact(() => heading.delete(0, 4));
  doc.transact(() => tide.format(0, 3, { italic: {} }));
  doc.transact(() => tide.insert(tide.length, "!", { bold: {} }));
  doc.transact(() => (fragment.get(0) as Y.XmlElement).setAttribute("level", "3"));
  // Cutting whole blocks deletes their texts with them, so the collector leaves GC structs in their place.
  doc.transact(() => fragment.delete(2, 2));
  doc.transact(() => fragment.insert(fragment.length, [new Y.XmlElement("paragraph")]));
  doc.transact(() => (fragment.get(fragment.length - 1) as Y.XmlElement).insert(0, [new Y.XmlText("new")]));
  return { built, doc, updates, before };
}

describe("the counts", () => {
  test("equal Y.decodeUpdate's for a body y-prosemirror built, then typed in, formatted and cut, whole, as a difference and a transaction at a time", () => {
    for (const gc of [true, false]) {
      const { built, doc, updates, before } = changedBody(gc);
      const whole = Y.encodeStateAsUpdate(doc);
      const all = [built, whole, Y.encodeStateAsUpdate(doc, before), ...updates];
      for (const u of all) assert.deepEqual(countUpdate(u, Infinity), decoded(u));
      const kinds = new Set(all.flatMap((u) => [...kindsOf(u)]));
      for (const kind of ["ContentString", "ContentFormat", "ContentAny", "type:YXmlElement", "type:YXmlText"]) assert.ok(kinds.has(kind), `${kind} is among the structs (gc ${gc})`);
      // Only the collector turns deleted content into ContentDeleted and a deleted block's texts into GC structs.
      if (gc) assert.ok(kindsOf(whole).has("ContentDeleted") && kindsOf(whole).has("GC"));
      const counted = countUpdate(whole, Infinity);
      assert.ok(counted.ok && counted.ranges > 0 && counted.structs > 0);
      doc.destroy();
    }
  });

  test("merge two clients' typing, as a reconnecting copy's update does", () => {
    const a = prosemirrorJSONToYDoc(editorSchema, BODY);
    const b = new Y.Doc();
    b.clientID = 8;
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    texts(a.getXmlFragment("prosemirror"))[0]!.insert(0, "a ");
    const theirs = texts(b.getXmlFragment("prosemirror"))[1]!;
    theirs.insert(2, "b");
    theirs.delete(5, 3);
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    const merged = Y.encodeStateAsUpdate(a);
    assert.ok(Y.decodeUpdate(merged).ds.clients.size >= 1);
    assert.deepEqual(countUpdate(merged, Infinity), decoded(merged));
    const both = Y.mergeUpdates([Y.encodeStateAsUpdate(b), Y.encodeStateAsUpdate(a)]);
    assert.deepEqual(countUpdate(both, Infinity), decoded(both));
  });

  test("of an empty document are none", () => {
    assert.deepEqual(countUpdate(Y.encodeStateAsUpdate(new Y.Doc()), 0), { ok: true, structs: 0, ranges: 0 });
  });

  test("answer past once structs and ranges together pass the limit, and the counts at the limit itself", () => {
    const { doc } = changedBody(true);
    const u = Y.encodeStateAsUpdate(doc);
    const want = decoded(u);
    assert.ok(want.ok);
    const total = want.structs + want.ranges;
    assert.deepEqual(countUpdate(u, total), want);
    assert.deepEqual(countUpdate(u, total - 1), PAST, "the last range passes it");
    assert.deepEqual(countUpdate(u, want.structs - 1), PAST, "the last struct passes it");
    assert.deepEqual(countUpdate(u, 0), PAST);
    doc.destroy();
  });

  test("stop at the limit however many structs or ranges a header claims, and answer invalid where its bytes end", () => {
    // Six GC structs of length 1 under a header claiming 2^53 - 1 of them.
    const structs = Uint8Array.from([1, ...varuint(Number.MAX_SAFE_INTEGER), 1, 0, ...Array.from({ length: 6 }, () => [0, 1]).flat()]);
    assert.deepEqual(countUpdate(structs, 5), PAST);
    assert.deepEqual(countUpdate(structs, Infinity), INVALID);
    const ranges = Uint8Array.from([0, 1, 1, ...varuint(Number.MAX_SAFE_INTEGER), ...Array.from({ length: 6 }, (_, i) => [2 * i, 1]).flat()]);
    assert.deepEqual(countUpdate(ranges, 5), PAST);
    assert.deepEqual(countUpdate(ranges, Infinity), INVALID);
  });
});

describe("an update's delete set", () => {
  test("reads as a snapshot holding the update's delete set and no state vector, with no struct decoded", () => {
    for (const gc of [true, false]) {
      const { doc, updates, before } = changedBody(gc);
      for (const u of [Y.encodeStateAsUpdate(doc), Y.encodeStateAsUpdate(doc, before), ...updates]) {
        const snapshot = Y.decodeSnapshot(deleteSetOf(u));
        assert.ok(Y.equalDeleteSets(snapshot.ds, Y.decodeUpdate(u).ds));
        assert.equal(snapshot.sv.size, 0);
      }
      doc.destroy();
    }
  });
});

describe("a delete set out of order", () => {
  /** An update of no structs whose delete set names client 9's ranges as written. */
  const ranges = (pairs: Array<[number, number]>) => Uint8Array.from([0, 1, 9, pairs.length, ...pairs.flat()]);

  test("is invalid: last first, overlapping, touching, or a range of length 0 (EDIT-FABLE-21)", () => {
    assert.deepEqual(countUpdate(ranges([[2, 1], [4, 1], [6, 1]]), Infinity), { ok: true, structs: 0, ranges: 3 }, "in order and apart");
    assert.deepEqual(countUpdate(ranges([[6, 1], [4, 1], [2, 1]]), Infinity), INVALID, "last first");
    assert.deepEqual(countUpdate(ranges([[2, 3], [4, 1]]), Infinity), INVALID, "overlapping");
    assert.deepEqual(countUpdate(ranges([[2, 2], [4, 1]]), Infinity), INVALID, "touching, which Yjs merges into one");
    assert.deepEqual(countUpdate(ranges([[2, 0]]), Infinity), INVALID, "of length 0");
    assert.deepEqual(countSnapshot(Uint8Array.from([1, 9, 2, 6, 1, 2, 1, 0]), Infinity), INVALID, "a snapshot's too");
    // Each client's group stands alone: another client's ranges may start anywhere.
    assert.deepEqual(countUpdate(Uint8Array.from([0, 2, 9, 1, 6, 1, 8, 1, 2, 1]), Infinity), { ok: true, structs: 0, ranges: 2 });
  });
});

describe("a client named twice", () => {
  /** An update of no structs whose delete set names `client` once for each range, a group apiece (EDIT-FABLE-26). */
  function grouped(client: number, ranges: ReadonlyArray<readonly [number, number]>): Uint8Array {
    const out = [0, ...varuint(ranges.length)];
    for (const [clock, len] of ranges) out.push(...varuint(client), 1, ...varuint(clock), ...varuint(len));
    return Uint8Array.from(out);
  }

  test("in a delete set is invalid: 23,000 groups of one client over the same 100,000 deleted structs, 138 KB, which cost the apply 6.4 seconds the clock never saw (EDIT-FABLE-26)", () => {
    const fixed = grouped(7, Array.from({ length: 23_000 }, () => [2, 100_000] as const));
    assert.equal(fixed.length, 138_004);
    const started = performance.now();
    assert.deepEqual(countUpdate(fixed, 147_000), INVALID);
    assert.ok(performance.now() - started < 100, "refused at the second group");
    assert.deepEqual(countUpdate(grouped(7, [[2, 1], [4, 1]]), Infinity), INVALID, "two groups of one client, its ranges in order across them");
    assert.deepEqual(countSnapshot(Uint8Array.from([...grouped(7, [[9, 1], [3, 1]]).subarray(1), 0]), Infinity), INVALID, "a snapshot's too");
  });

  test("in struct groups is invalid, and so are groups of structs or ranges whose clients climb, which no writer in Yjs makes", () => {
    const struct = (client: number) => [1, ...varuint(client), 0, 4, 1, 1, ...ascii("a"), 1, ...ascii("b")];
    assert.deepEqual(countUpdate(Uint8Array.from([2, ...struct(9), ...struct(8), 0]), Infinity), { ok: true, structs: 2, ranges: 0 }, "the higher client first");
    assert.deepEqual(countUpdate(Uint8Array.from([2, ...struct(9), ...struct(9), 0]), Infinity), INVALID, "one client twice");
    assert.deepEqual(countUpdate(Uint8Array.from([2, ...struct(8), ...struct(9), 0]), Infinity), INVALID, "the lower client first");
    assert.deepEqual(countUpdate(Uint8Array.from([0, 2, 8, 1, 2, 1, 9, 1, 2, 1]), Infinity), INVALID, "a delete set's lower client first");
    // Yjs's own writers, for three clients at once: a transaction's update, a state, and their merge.
    const docs = [11, 3, 7].map((client) => {
      const d = new Y.Doc();
      d.clientID = client;
      d.getText("t").insert(0, `client ${client}`);
      return d;
    });
    const all = new Y.Doc();
    for (const d of docs) Y.applyUpdate(all, Y.encodeStateAsUpdate(d));
    const text = all.getText("t");
    let update: Uint8Array | null = null;
    all.on("update", (u: Uint8Array) => (update = u));
    all.transact(() => {
      text.delete(0, 3);
      text.delete(text.length - 3, 3);
    });
    assert.ok(update !== null);
    for (const written of [Y.encodeStateAsUpdate(all), update, Y.mergeUpdates([update, ...docs.map((d) => Y.encodeStateAsUpdate(d))])]) assert.equal(countUpdate(written, Infinity).ok, true);
  });
});

describe("a snapshot", () => {
  test("counts its delete set's ranges and its state vector's entries, as Y.decodeSnapshot reads them, and no structs (LIVE-ASTRA-03)", () => {
    const { doc } = changedBody(false);
    const bytes = Y.encodeSnapshot(Y.snapshot(doc));
    const snapshot = Y.decodeSnapshot(bytes);
    let ranges = snapshot.sv.size;
    for (const items of snapshot.ds.clients.values()) ranges += items.length;
    assert.ok(ranges > snapshot.sv.size && snapshot.sv.size > 0);
    assert.deepEqual(countSnapshot(bytes, Infinity), { ok: true, structs: 0, ranges });
    assert.deepEqual(countSnapshot(bytes, ranges), { ok: true, structs: 0, ranges });
    assert.deepEqual(countSnapshot(bytes, ranges - 1), PAST);
    assert.deepEqual(countSnapshot(Y.encodeSnapshot(Y.emptySnapshot), 0), { ok: true, structs: 0, ranges: 0 });
    doc.destroy();
  });

  test("cut short, or with a byte left over, is invalid", () => {
    const { doc } = changedBody(false);
    const bytes = Y.encodeSnapshot(Y.snapshot(doc));
    for (let n = 0; n < bytes.length; n++) assert.deepEqual(countSnapshot(bytes.subarray(0, n), Infinity), INVALID, `cut to ${n} of ${bytes.length}`);
    assert.deepEqual(countSnapshot(Uint8Array.from([...bytes, 0]), Infinity), INVALID);
    doc.destroy();
  });
});

describe("the refused kinds", () => {
  type Attrs = Record<string, NonNullable<unknown> | null>;

  /** A body of one paragraph whose attribute `x` is `value`: every struct but the attribute's is one the walk allows. */
  function attribute(value: NonNullable<unknown> | null): Uint8Array {
    const doc = new Y.Doc();
    const fragment = doc.getXmlFragment("prosemirror");
    fragment.insert(0, [new Y.XmlElement("paragraph")]);
    (fragment.get(0) as unknown as Y.XmlElement<Attrs>).setAttribute("x", value);
    return Y.encodeStateAsUpdate(doc);
  }

  /** A body of one paragraph and its text, with `change` made to the text. */
  function inText(change: (text: Y.XmlText, doc: Y.Doc) => void): Uint8Array {
    const doc = new Y.Doc();
    const text = new Y.XmlText("ab");
    const element = new Y.XmlElement("paragraph");
    element.insert(0, [text]);
    doc.getXmlFragment("prosemirror").insert(0, [element]);
    change(text, doc);
    return Y.encodeStateAsUpdate(doc);
  }

  const cases: Array<[string, () => Uint8Array, string]> = [
    ["a Y.Array as a value (type ref 0)", () => attribute(new Y.Array()), "type:YArray"],
    ["a Y.Map as a value (type ref 1)", () => attribute(new Y.Map()), "type:YMap"],
    ["a Y.Text as a value (type ref 2)", () => attribute(new Y.Text()), "type:YText"],
    ["a Y.XmlFragment as a value (type ref 4)", () => attribute(new Y.XmlFragment()), "type:YXmlFragment"],
    [
      "a Y.XmlHook as a child (type ref 5)",
      () => {
        const doc = new Y.Doc();
        doc.getXmlFragment("prosemirror").insert(0, [new Y.XmlHook("hook") as unknown as Y.XmlElement]);
        return Y.encodeStateAsUpdate(doc);
      },
      "type:YXmlHook",
    ],
    ["binary content (ref 3): a Uint8Array set as an attribute itself", () => attribute(new Uint8Array([1, 2, 3])), "ContentBinary"],
    ["an embed (ref 5)", () => inText((text) => text.insertEmbed(1, { image: "x" })), "ContentEmbed"],
    ["a subdocument (ref 9)", () => attribute(new Y.Doc()), "ContentDoc"],
    // No Yjs type writes JSON content now, so its bytes are made by hand, and Y.decodeUpdate shows they are JSON content.
    ["JSON content (ref 2)", () => oneItem(2, [1, 1, ...ascii("1")]), "ContentJSON"],
    [
      "a Skip, where merged updates leave a gap",
      () => {
        const parts: Uint8Array[] = [];
        inText((text, doc) => {
          doc.on("update", (u: Uint8Array) => parts.push(u));
          text.insert(0, "x");
          text.insert(0, "y");
          text.insert(0, "z");
        });
        assert.equal(parts.length, 3);
        return Y.mergeUpdates([parts[0]!, parts[2]!]);
      },
      "Skip",
    ],
  ];

  for (const [name, make, kind] of cases) {
    test(`${name} is invalid, though Y.decodeUpdate reads it`, () => {
      const u = make();
      assert.ok(kindsOf(u).has(kind), `the update holds ${kind}: ${[...kindsOf(u)].join(", ")}`);
      assert.deepEqual(countUpdate(u, Infinity), INVALID);
    });
  }

  test("a content or type ref past the ones Yjs defines is invalid", () => {
    for (const info of [10 | 0x20, 11, 31]) assert.deepEqual(countUpdate(oneItem(info, [0]), Infinity), INVALID, `info ${info}`);
    for (const type of [7, 127]) assert.deepEqual(countUpdate(oneItem(7, [type]), Infinity), INVALID, `type ref ${type}`);
  });

  test("the allowed kinds alone pass, each made by hand as yjs writes it", () => {
    assert.deepEqual(countUpdate(oneItem(1, [3]), Infinity), { ok: true, structs: 1, ranges: 0 }, "deleted content");
    assert.deepEqual(countUpdate(oneItem(4, [1, ...ascii("b")]), Infinity), { ok: true, structs: 1, ranges: 0 }, "a string");
    assert.deepEqual(countUpdate(oneItem(6, [4, ...ascii("bold"), 2, ...ascii("{}")]), Infinity), { ok: true, structs: 1, ranges: 0 }, "a format");
    assert.deepEqual(countUpdate(oneItem(7, [3, 1, ...ascii("p")]), Infinity), { ok: true, structs: 1, ranges: 0 }, "an XML element");
    assert.deepEqual(countUpdate(oneItem(7, [6]), Infinity), { ok: true, structs: 1, ranges: 0 }, "an XML text");
    assert.deepEqual(countUpdate(oneItem(8, [1, 126]), Infinity), { ok: true, structs: 1, ranges: 0 }, "a plain value");
    assert.deepEqual(countUpdate(oneItem(8, [3, 126, 120, 121]), Infinity), { ok: true, structs: 3, ranges: 0 }, "three plain values in one struct, each counted (EDIT-OPUS-14)");
    assert.deepEqual(countUpdate(Uint8Array.from([1, 1, 1, 0, 0, 5, 0]), Infinity), { ok: true, structs: 1, ranges: 0 }, "a GC struct");
    for (const u of [oneItem(1, [3]), oneItem(4, [1, ...ascii("b")]), oneItem(7, [6])]) assert.deepEqual(countUpdate(u, Infinity), decoded(u));
  });

  test("a format whose key is no mark of the schema is invalid, compared byte for byte, and each plain value counts as a struct (EDIT-OPUS-14, EDIT-OPUS-17)", () => {
    for (const key of ["bold", "italic", "link", "pageLink"]) assert.deepEqual(countUpdate(oneItem(6, [key.length, ...ascii(key), 2, ...ascii("{}")]), Infinity), { ok: true, structs: 1, ranges: 0 }, key);
    for (const key of ["", "b", "bolder", "Bold", "bold ", "comment", "bold--1", "東"]) assert.deepEqual(countUpdate(oneItem(6, [...varuint(ascii(key).length), ...ascii(key), 2, ...ascii("{}")]), Infinity), INVALID, key);
    // A mark the schema lacks, as a text formats it, among ones it has.
    const doc = new Y.Doc();
    const text = doc.getText("t");
    text.insert(0, "abc");
    const before = Y.encodeStateVector(doc);
    text.format(0, 1, { bold: {} });
    assert.ok(countUpdate(Y.encodeStateAsUpdate(doc, before), Infinity).ok);
    text.format(1, 1, { m1: {} });
    assert.deepEqual(countUpdate(Y.encodeStateAsUpdate(doc, before), Infinity), INVALID);
    // One struct of 48,000 values counts as 48,000 structs, so the preflight's bound stops it before the apply.
    const list = new Y.Doc();
    list.getArray("a").push(Array.from({ length: 48_000 }, () => 3));
    const values = Y.encodeStateAsUpdate(list);
    assert.equal(Y.decodeUpdate(values).structs.length, 1);
    assert.deepEqual(countUpdate(values, Infinity), { ok: true, structs: 48_000, ranges: 0 });
    assert.deepEqual(countUpdate(values, 1_000), PAST);
  });

  test("a struct of length 0 is invalid, a GC, deleted content, a string or plain values, which Yjs decodes and then throws on later (EDIT-OPUS-5)", () => {
    // A GC that threw out of a scratch's collection, an empty string that threw out of the room's apply, and an empty
    // string after typing and deletions that made the room relay the edit and then throw.
    for (const bytes of ["AQEyAAAAAA==", "AQEpCQQAgICAgAIIAAA=", "AQGAgICAAnkEAICAgIACHQACgICAgAIAgICAgAIDRAUrAWcC"]) {
      const u = Buffer.from(bytes, "base64");
      assert.equal(Y.decodeUpdate(u).structs.at(-1)!.length, 0, bytes);
      assert.deepEqual(countUpdate(u, Infinity), INVALID, bytes);
    }
    assert.deepEqual(countUpdate(Uint8Array.from([1, 1, 1, 0, 0, 0, 0]), Infinity), INVALID, "a GC struct");
    assert.deepEqual(countUpdate(oneItem(1, [0]), Infinity), INVALID, "deleted content");
    assert.deepEqual(countUpdate(oneItem(4, [0]), Infinity), INVALID, "a string");
    assert.deepEqual(countUpdate(oneItem(8, [0]), Infinity), INVALID, "plain values");
  });
});

describe("bytes that do not parse", () => {
  test("cut short anywhere are invalid", () => {
    const { doc } = changedBody(true);
    const u = Y.encodeStateAsUpdate(doc);
    for (let n = 0; n < u.length; n++) assert.deepEqual(countUpdate(u.subarray(0, n), Infinity), INVALID, `cut to ${n} of ${u.length}`);
    doc.destroy();
  });

  test("with a byte left over are invalid, though Yjs ignores it", () => {
    const { doc } = changedBody(true);
    const u = Y.encodeStateAsUpdate(doc);
    const longer = Uint8Array.from([...u, 0]);
    assert.deepEqual(decoded(longer), decoded(u));
    assert.deepEqual(countUpdate(longer, Infinity), INVALID);
    doc.destroy();
  });

  test("a varuint of 10 bytes is invalid, though lib0 reads it as 0", () => {
    const padded = Uint8Array.from([...Array<number>(9).fill(0x80), 0, 0]);
    assert.deepEqual(decoded(padded), { ok: true, structs: 0, ranges: 0 });
    assert.deepEqual(countUpdate(padded, Infinity), INVALID);
    assert.deepEqual(countUpdate(Uint8Array.from([0, 1, ...varuint(2 ** 53), 0]), Infinity), INVALID);
  });

  test("a client, a clock or an end past 32 bits is invalid, since the guard packs them in 32-bit words (LIVE-ASTRA-02)", () => {
    const deleting = (client: number, clock: number, len: number) => Uint8Array.from([0, 1, ...varuint(client), 1, ...varuint(clock), ...varuint(len)]);
    assert.deepEqual(countUpdate(deleting(2 ** 32 - 1, 2 ** 32 - 2, 2), Infinity), { ok: true, structs: 0, ranges: 1 });
    assert.deepEqual(countUpdate(deleting(2 ** 32, 0, 1), Infinity), INVALID);
    // The client a crafted tab wrote a block as, which the guard read as client 77 and let a later edit in it pass (EDIT-OPUS-8).
    const struct = (client: number) => Uint8Array.from([1, 1, ...varuint(client), 0, 1, 1, 0, 1, 0]);
    assert.deepEqual(countUpdate(struct(77), Infinity), { ok: true, structs: 1, ranges: 0 });
    assert.deepEqual(countUpdate(struct(4294967373), Infinity), INVALID);
    assert.deepEqual(countUpdate(deleting(4294967373, 0, 1), Infinity), INVALID);
    assert.deepEqual(countUpdate(deleting(1, 2 ** 32 - 1, 2), Infinity), INVALID);
    // A client's structs, from its first clock: one deleted run of 2 at the last clock but one fits, of 3 does not.
    const run = (clock: number, len: number) => Uint8Array.from([1, 1, 1, ...varuint(clock), 1, 1, 0, ...varuint(len), 0]);
    assert.deepEqual(countUpdate(run(2 ** 32 - 2, 2), Infinity), { ok: true, structs: 1, ranges: 0 });
    assert.deepEqual(countUpdate(run(2 ** 32 - 2, 3), Infinity), INVALID);
    // A state vector's clock may stand one past the last ID.
    assert.deepEqual(countSnapshot(Uint8Array.from([0, 1, 5, ...varuint(2 ** 32)]), Infinity), { ok: true, structs: 0, ranges: 1 });
    assert.deepEqual(countSnapshot(Uint8Array.from([0, 1, 5, ...varuint(2 ** 32 + 1)]), Infinity), INVALID);
  });

  test("a client's group of no structs or no ranges counts as a range, as Yjs makes an entry for each (LIVE-ASTRA-03)", () => {
    assert.deepEqual(countUpdate(Uint8Array.from([2, 0, 8, 0, 0, 7, 0, 1, 9, 0]), Infinity), { ok: true, structs: 0, ranges: 3 });
    assert.deepEqual(countUpdate(Uint8Array.from([2, 0, 8, 0, 0, 7, 0, 1, 9, 0]), 2), { ok: false, why: "past" });
  });

  test("an update of 1,000,000 clients with no struct is invalid at its first read, and a snapshot of 1,000,000 state vector entries stops at the limit (EDIT-OPUS-7, EDIT-OPUS-28)", () => {
    const clients = 1_000_000;
    const groups: number[] = [...varuint(clients)];
    const entries: number[] = [0, ...varuint(clients)];
    for (let i = 0; i < clients; i++) {
      groups.push(0, ...varuint(2 ** 20 + clients - i), 0);
      entries.push(...varuint(2 ** 20 + i), 1);
    }
    groups.push(0);
    const update = Uint8Array.from(groups);
    const snapshot = Uint8Array.from(entries);
    assert.ok(update.length > 5_000_000 && snapshot.length > 4_000_000);
    const started = performance.now();
    assert.deepEqual(countUpdate(update, 100_000), INVALID);
    assert.deepEqual(countUpdate(update, Infinity), INVALID, "past 1,000 clients whatever the limit");
    assert.deepEqual(countSnapshot(snapshot, 100_000), { ok: false, why: "past" });
    assert.ok(performance.now() - started < 1_000, "stopped where the limit passed");
  });

  test("an update whose struct groups name more than 1,000 clients is invalid, and its delete set may name any number (EDIT-OPUS-28)", () => {
    // Each client writes one letter in one transaction of the tab's, as many clients' structs that wait on a missing one would stand.
    const written = (clients: number) => {
      const tab = new Y.Doc();
      const text = tab.getText("t");
      tab.transact(() => {
        for (let i = 0; i < clients; i++) {
          tab.clientID = 1_000_000 + i;
          text.insert(0, "a");
        }
      });
      return Y.encodeStateAsUpdate(tab);
    };
    assert.deepEqual(countUpdate(written(STRUCT_CLIENTS_MAX), Infinity), { ok: true, structs: STRUCT_CLIENTS_MAX, ranges: 0 });
    assert.deepEqual(countUpdate(written(STRUCT_CLIENTS_MAX + 1), Infinity), INVALID);
    // No struct, and one range for each of 5,000 clients, the highest first.
    const ranges: number[] = [0, ...varuint(5_000)];
    for (let i = 0; i < 5_000; i++) ranges.push(...varuint(2 ** 20 + 5_000 - i), 1, 0, 1);
    assert.deepEqual(countUpdate(Uint8Array.from(ranges), Infinity), { ok: true, structs: 0, ranges: 5_000 });
  });

  test("a length past the bytes left is invalid, small or huge, and a count of values past them too", () => {
    assert.deepEqual(countUpdate(oneItem(4, [1, ...ascii("b")]), Infinity), { ok: true, structs: 1, ranges: 0 }, "the same item, its length right");
    assert.deepEqual(countUpdate(oneItem(4, [5, ...ascii("b")]), Infinity), INVALID);
    assert.deepEqual(countUpdate(oneItem(4, [...varuint(2 ** 40), ...ascii("b")]), Infinity), INVALID);
    assert.deepEqual(countUpdate(oneItem(8, [...varuint(Number.MAX_SAFE_INTEGER), 126]), Infinity), INVALID);
    assert.deepEqual(countUpdate(oneItem(8, [1, 117, ...varuint(2 ** 40), 126]), Infinity), INVALID);
    assert.deepEqual(countUpdate(oneItem(8, [1, 123, 0, 0, 0]), Infinity), INVALID, "a float64 of 3 bytes");
  });
});

describe("plain values", () => {
  test("of every lib0 tag pass, counted as Y.decodeUpdate counts them", () => {
    const doc = new Y.Doc();
    const fragment = doc.getXmlFragment("prosemirror");
    fragment.insert(0, [new Y.XmlElement("paragraph")]);
    const element = fragment.get(0) as unknown as Y.XmlElement<Record<string, NonNullable<unknown> | null>>;
    // Each value's comment names the tag lib0's writeAny gives it.
    const values: Array<NonNullable<unknown> | null> = [
      null, // 126
      true, // 120
      false, // 121
      7, // 125, one byte
      -300_000, // 125, its sign and three bytes
      1.5, // 124
      0.1, // 123
      2n, // 122
      "東 \u{1F600}", // 119
      { a: 1, b: [2, "c"], d: {} }, // 118, an object holding an array and an empty object
      [undefined, null, [new Uint8Array([1, 2, 3])], []], // 117, holding 127 and, nested, 116
    ];
    values.forEach((value, i) => element.setAttribute(`k${i}`, value));
    const u = Y.encodeStateAsUpdate(doc);
    const read = Y.decodeUpdate(u).structs.flatMap((s) => (s instanceof Y.Item && s.content instanceof Y.ContentAny ? s.content.arr : []));
    assert.deepEqual(read, values, "yjs wrote each value as a plain value");
    assert.deepEqual(countUpdate(u, Infinity), decoded(u));
    doc.destroy();
  });

  test("nest 64 levels deep and no further", () => {
    const nested = (depth: number) => {
      let v: unknown = 1;
      for (let i = 0; i < depth; i++) v = i % 2 === 0 ? [v] : { k: v };
      return v as NonNullable<unknown>;
    };
    const at = (depth: number) => {
      const doc = new Y.Doc();
      const fragment = doc.getXmlFragment("prosemirror");
      fragment.insert(0, [new Y.XmlElement("paragraph")]);
      (fragment.get(0) as unknown as Y.XmlElement<Record<string, NonNullable<unknown>>>).setAttribute("x", nested(depth));
      return Y.encodeStateAsUpdate(doc);
    };
    assert.deepEqual(countUpdate(at(64), Infinity), decoded(at(64)));
    assert.ok(decoded(at(65)).ok, "Y.decodeUpdate reads 65 levels");
    assert.deepEqual(countUpdate(at(65), Infinity), INVALID);
    // Bytes nested far past any call stack answer invalid without throwing.
    const deep = oneItem(8, [1, ...Array.from({ length: 200_000 }, () => [117, 1]).flat(), 126]);
    assert.deepEqual(countUpdate(deep, Infinity), INVALID);
  });

  test("an unknown tag is invalid", () => {
    for (const tag of [0, 115, 128, 255]) assert.deepEqual(countUpdate(oneItem(8, [1, tag]), Infinity), INVALID, `tag ${tag}`);
  });
});
