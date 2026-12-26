import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { prosemirrorJSONToYDoc } from "y-prosemirror";
import * as Y from "yjs";
import { holds } from "#core/testing/property.ts";
import { documents, textString } from "#shared/editor/generated.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { countSnapshot, countUpdate, type Counted } from "./preflight.ts";

/*
 * The preflight against Y.decodeUpdate (docs/design/m5-coediting.md,
 * Appendix L step 2): for every generated editor document, built through
 * y-prosemirror and changed by two clients' typing, formatting and cuts,
 * the counts are Y.decodeUpdate's exactly, and so are they for updates
 * written field by field with every struct kind, which are invalid when
 * one kind is refused. For random bytes and random changes to a real
 * update, a written one or a snapshot, the preflight never throws, and
 * whenever it gives counts and Yjs reads the bytes, the counts are Yjs's.
 */

// `holds` takes a count, and each property here runs fast-check's default.
const RUNS = 100;

function decoded(update: Uint8Array): Counted {
  const { structs, ds } = Y.decodeUpdate(update);
  let ranges = 0;
  for (const items of ds.clients.values()) ranges += items.length;
  // Each plain value counts as a struct of its own (EDIT-OPUS-14).
  return { ok: true, structs: structs.reduce((n, s) => n + (s instanceof Y.Item && s.content instanceof Y.ContentAny ? s.content.arr.length : 1), 0), ranges };
}

function texts(parent: Y.XmlFragment | Y.XmlElement): Y.XmlText[] {
  const out: Y.XmlText[] = [];
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlText) out.push(child);
    else if (child instanceof Y.XmlElement) out.push(...texts(child));
  }
  return out;
}

const MARKS: Array<Record<string, object | null>> = [{ bold: {} }, { italic: {} }, { link: { href: "https://example.com/" } }, { bold: null }];

/** A change a tab's typing makes, each picking its text and place by index, wrapped to what the document holds. */
const change = fc.oneof(
  fc.tuple(fc.constant("type" as const), fc.nat(), fc.nat(), textString),
  fc.tuple(fc.constant("delete" as const), fc.nat(), fc.nat(), fc.nat({ max: 6 })),
  fc.tuple(fc.constant("format" as const), fc.nat(), fc.nat(), fc.nat({ max: 6 }), fc.nat({ max: MARKS.length - 1 })),
  fc.tuple(fc.constant("cut" as const), fc.nat(), fc.nat({ max: 2 })),
  fc.tuple(fc.constant("block" as const), fc.nat(), textString),
);
type Change = typeof change extends fc.Arbitrary<infer T> ? T : never;

function apply(doc: Y.Doc, c: Change): void {
  const fragment = doc.getXmlFragment("prosemirror");
  if (c[0] === "cut") {
    if (fragment.length === 0) return;
    const from = c[1] % fragment.length;
    fragment.delete(from, Math.min(c[2], fragment.length - from));
    return;
  }
  if (c[0] === "block") {
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText(c[2])]);
    fragment.insert(c[1] % (fragment.length + 1), [paragraph]);
    return;
  }
  const all = texts(fragment);
  if (all.length === 0) return;
  const text = all[c[1] % all.length]!;
  const at = c[2] % (text.length + 1);
  if (c[0] === "type") text.insert(at, c[3]);
  else if (c[0] === "delete") text.delete(at, Math.min(c[3], text.length - at));
  else text.format(at, Math.min(c[3], text.length - at), MARKS[c[4]]!);
}

/**
 * The preflight's answer for `bytes` agrees with Yjs: it never throws, its
 * structs are Yjs's, its ranges at least Yjs's, since a client's group of
 * no structs or no ranges counts as a range too (LIVE-ASTRA-03), and a
 * limit only turns counts past it into "past".
 */
function agrees(bytes: Uint8Array, limit: number): void {
  const got = countUpdate(bytes, Infinity);
  const limited = countUpdate(bytes, limit);
  if (got.ok) {
    assert.deepEqual(limited, got.structs + got.ranges > limit ? { ok: false, why: "past" } : got);
    let want: Counted;
    try {
      want = decoded(bytes);
    } catch {
      return;
    }
    assert.ok(want.ok);
    assert.equal(got.structs, want.structs);
    assert.ok(got.ranges >= want.ranges, `${got.ranges} ranges against Yjs's ${want.ranges}`);
  } else {
    assert.deepEqual(got, { ok: false, why: "invalid" });
    assert.ok(!limited.ok);
  }
}

/** Random changes to bytes: a byte replaced, added or removed, or the bytes cut short. */
const mutation = fc.oneof(
  fc.tuple(fc.constant("set" as const), fc.nat(), fc.integer({ min: 0, max: 255 })),
  fc.tuple(fc.constant("add" as const), fc.nat(), fc.integer({ min: 0, max: 255 })),
  fc.tuple(fc.constant("remove" as const), fc.nat()),
  fc.tuple(fc.constant("cut" as const), fc.nat()),
);
type Mutation = typeof mutation extends fc.Arbitrary<infer T> ? T : never;

function mutate(bytes: Uint8Array, mutations: Mutation[]): Uint8Array {
  const out = [...bytes];
  for (const m of mutations) {
    const at = m[1] % (out.length + 1);
    if (m[0] === "set") {
      if (out.length > 0) out[Math.min(at, out.length - 1)] = m[2];
    }
    else if (m[0] === "add") out.splice(at, 0, m[2]);
    else if (m[0] === "remove") out.splice(at, 1);
    else out.length = at;
  }
  return Uint8Array.from(out);
}

/** A generated document built through y-prosemirror. */
function built(json: unknown): Y.Doc {
  return prosemirrorJSONToYDoc(editorSchema, json);
}

test("for every generated document, built and changed by two clients, the counts are Y.decodeUpdate's", () => {
  holds(
    fc.property(documents, fc.array(change, { maxLength: 10 }), fc.array(change, { maxLength: 6 }), fc.boolean(), (json, ours, theirs, gc) => {
      const a = built(json);
      a.gc = gc;
      const b = new Y.Doc();
      b.clientID = a.clientID === 8 ? 9 : 8;
      Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
      const before = Y.encodeStateVector(a);
      const updates: Uint8Array[] = [];
      a.on("update", (u: Uint8Array) => updates.push(u));
      for (const c of ours) a.transact(() => apply(a, c));
      for (const c of theirs) b.transact(() => apply(b, c));
      Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
      // Every writer of Yjs a tab or the server uses: each passes the preflight's order of a delete set's ranges.
      const whole = Y.encodeStateAsUpdate(a);
      const writers = [whole, Y.encodeStateAsUpdate(a, before), ...updates, Y.mergeUpdates(updates), Y.mergeUpdates([...updates].reverse()), Y.diffUpdate(whole, before)];
      for (const snapshot of [Y.snapshot(a), Y.createSnapshot(Y.mergeDeleteSets(updates.map((u) => Y.decodeUpdate(u).ds)), Y.decodeStateVector(before))]) {
        assert.ok(countSnapshot(Y.encodeSnapshot(snapshot), Infinity).ok, "a snapshot's delete set");
      }
      for (const u of writers) {
        const want = decoded(u);
        assert.deepEqual(countUpdate(u, Infinity), want);
        assert.ok(want.ok);
        const total = want.structs + want.ranges;
        assert.deepEqual(countUpdate(u, total), want);
        if (total > 0) assert.deepEqual(countUpdate(u, total - 1), { ok: false, why: "past" });
      }
      a.destroy();
      b.destroy();
    }),
    RUNS,
  );
});

// Bytes near the format's own values turn up valid headers, struct kinds and value tags far more often than uniform bytes.
const byte = fc.oneof(fc.constantFrom(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 0x20, 0x40, 0x80, 0x84, 0xc4, 116, 117, 118, 119, 123, 125, 126, 127, 0xff), fc.integer({ min: 0, max: 255 }));

test("for random bytes the preflight never throws, and any counts it gives are Y.decodeUpdate's", () => {
  holds(
    fc.property(fc.array(byte, { maxLength: 48 }), fc.nat({ max: 8 }), (bytes, limit) => agrees(Uint8Array.from(bytes), limit)),
    RUNS,
  );
});

/*
 * Updates written byte by byte as yjs's encoder lays them out, with every
 * content ref, type ref, origin and parent form and plain value tag, so
 * the reader meets each branch with fields no editor would send. Random
 * bytes almost never parse, so these are what show the reader parses
 * as Yjs does, and refuses exactly the kinds it must.
 */

function varuint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push(0x80 | n % 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return out;
}

/** lib0's signed varint: a continuation bit, a sign bit and 6 bits, then 7 bits a byte. */
function varint(n: number): number[] {
  let m = Math.abs(n);
  const out = [(m > 0x3f ? 0x80 : 0) | (n < 0 ? 0x40 : 0) | m % 0x40];
  m = Math.floor(m / 0x40);
  while (m > 0) {
    out.push((m > 0x7f ? 0x80 : 0) | m % 0x80);
    m = Math.floor(m / 0x80);
  }
  return out;
}

const str = (s: string) => {
  const bytes = Buffer.from(s, "utf8");
  return [...varuint(bytes.length), ...bytes];
};
const word = fc.constantFrom("", "a", "level", "prosemirror", "東\u{1F600}").map(str);
const json = fc.constantFrom("{}", '{"href":"https://example.com/"}', "null", "1").map(str);
const id = fc.tuple(fc.nat({ max: 2 ** 32 - 1 }), fc.nat({ max: 1000 })).map(([client, clock]) => [...varuint(client), ...varuint(clock)]);

/** A plain value in lib0's writeAny format, nested a few levels at most. */
const plain: fc.Arbitrary<number[]> = fc.letrec<{ value: number[] }>((tie) => ({
  value: fc.oneof(
    { maxDepth: 3, depthIdentifier: "plain" },
    fc.constantFrom<number[]>([127], [126], [121], [120], [124, 0x3f, 0xc0, 0, 0], [123, 0x3f, 0xb9, 0x99, 0x99, 0x99, 0x99, 0x99, 0x9a], [122, 0, 0, 0, 0, 0, 0, 0, 2]),
    fc.integer({ min: -(2 ** 31 - 1), max: 2 ** 31 - 1 }).map((n) => [125, ...varint(n)]),
    word.map((w) => [119, ...w]),
    fc.uint8Array({ maxLength: 4 }).map((b) => [116, ...varuint(b.length), ...b]),
    fc.array(tie("value"), { maxLength: 3 }).map((vs) => [117, ...varuint(vs.length), ...vs.flat()]),
    fc.array(fc.tuple(word, tie("value")), { maxLength: 3 }).map((es) => [118, ...varuint(es.length), ...es.flatMap(([k, v]) => [...k, ...v])]),
  ),
})).value;

/** A struct's bytes, whether the walk allows it, and the structs the preflight counts for it: one, or one for each plain value. */
type Part = { bytes: number[]; allowed: boolean; counts?: number };

/** A format's key: marks of the schema, and keys it lacks (EDIT-OPUS-17). */
const formatKey = fc.constantFrom("bold", "link", "pageLink", "", "a", "level", "Bold", "bold--1").map((k) => ({ key: k, bytes: str(k), mark: Object.hasOwn(editorSchema.marks, k) }));

/** An item's content by its ref, and whether the walk allows it: never at length 0 (EDIT-OPUS-5). */
const content: fc.Arbitrary<Part & { ref: number }> = fc.oneof(
  fc.nat({ max: 1000 }).map((n) => ({ ref: 1, bytes: varuint(n), allowed: n > 0 })),
  fc.array(json, { maxLength: 2 }).map((js) => ({ ref: 2, bytes: [...varuint(js.length), ...js.flat()], allowed: false })),
  fc.uint8Array({ maxLength: 4 }).map((b) => ({ ref: 3, bytes: [...varuint(b.length), ...b], allowed: false })),
  word.map((w) => ({ ref: 4, bytes: w, allowed: w[0] !== 0 })),
  json.map((j) => ({ ref: 5, bytes: j, allowed: false })),
  fc.tuple(formatKey, json).map(([k, j]) => ({ ref: 6, bytes: [...k.bytes, ...j], allowed: k.mark })),
  fc.tuple(fc.integer({ min: 0, max: 7 }), word).map(([type, k]) => ({ ref: 7, bytes: type === 3 || type === 5 ? [type, ...k] : [type], allowed: type === 3 || type === 6 })),
  fc.array(plain, { maxLength: 3 }).map((vs) => ({ ref: 8, bytes: [...varuint(vs.length), ...vs.flat()], allowed: vs.length > 0, counts: vs.length })),
  fc.tuple(word, plain).map(([guid, opts]) => ({ ref: 9, bytes: [...guid, ...opts], allowed: false })),
);

const struct: fc.Arbitrary<Part> = fc.oneof(
  fc.nat({ max: 50 }).map((n) => ({ bytes: [0, ...varuint(n)], allowed: n > 0 })),
  fc.nat({ max: 50 }).map((n) => ({ bytes: [10, ...varuint(n)], allowed: false })),
  fc.tuple(content, fc.boolean(), fc.boolean(), fc.boolean(), id, id, fc.option(id, { nil: undefined }), word, word).map(([c, left, right, sub, origin, rightOrigin, parentId, parentKey, subKey]) => {
    const bytes = [c.ref | (left ? 0x80 : 0) | (right ? 0x40 : 0) | (sub ? 0x20 : 0)];
    if (left) bytes.push(...origin);
    if (right) bytes.push(...rightOrigin);
    if (!left && !right) {
      bytes.push(...(parentId === undefined ? [1, ...parentKey] : [0, ...parentId]));
      if (sub) bytes.push(...subKey);
    }
    bytes.push(...c.bytes);
    return { bytes, allowed: c.allowed, counts: c.counts };
  }),
);

const written = fc
  .tuple(
    // Each client once, from the highest down, as every Yjs writer lays its groups out (EDIT-FABLE-26).
    fc.uniqueArray(fc.tuple(fc.nat({ max: 2 ** 32 - 1 }), fc.nat({ max: 1000 }), fc.array(struct, { maxLength: 4 })), { maxLength: 3, selector: ([client]) => client }),
    // Each range as the gap before it and its length, so they stand in order and apart, as Yjs writes them.
    fc.uniqueArray(fc.tuple(fc.nat({ max: 2 ** 32 - 1 }), fc.array(fc.tuple(fc.nat({ max: 1000 }), fc.integer({ min: 1, max: 50 })), { maxLength: 3 })), {
      maxLength: 3,
      selector: ([client]) => client,
    }),
  )
  .map(([unordered, unorderedDeletes]) => {
    const clients = unordered.toSorted(([a], [b]) => b - a);
    const deletes = unorderedDeletes.toSorted(([a], [b]) => b - a);
    const bytes = varuint(clients.length);
    let allowed = true;
    let structs = 0;
    // A client's group of no structs, or of no ranges, counts as a range (LIVE-ASTRA-03), which Yjs's decoding never shows.
    let empty = 0;
    for (const [client, clock, parts] of clients) {
      bytes.push(...varuint(parts.length), ...varuint(client), ...varuint(clock));
      for (const part of parts) bytes.push(...part.bytes);
      allowed &&= parts.every((part) => part.allowed);
      structs += parts.reduce((n, part) => n + (part.counts ?? 1), 0);
      if (parts.length === 0) empty++;
    }
    bytes.push(...varuint(deletes.length));
    let ranges = 0;
    for (const [client, pairs] of deletes) {
      bytes.push(...varuint(client), ...varuint(pairs.length));
      let end = -1;
      for (const [gap, length] of pairs) {
        const clock = end + 1 + gap;
        bytes.push(...varuint(clock), ...varuint(length));
        end = clock + length;
      }
      ranges += pairs.length;
      if (pairs.length === 0) empty++;
    }
    return { update: Uint8Array.from(bytes), allowed, structs, ranges, empty };
  });

test("for updates written as yjs's encoder lays them out, the counts are Y.decodeUpdate's when every struct is allowed, and invalid when one is not", () => {
  holds(
    fc.property(written, ({ update, allowed, structs, ranges, empty }) => {
      const got = countUpdate(update, Infinity);
      if (allowed) {
        assert.deepEqual(got, { ok: true, structs, ranges: ranges + empty });
        assert.deepEqual(decoded(update), { ok: true, structs, ranges });
      } else {
        assert.deepEqual(got, { ok: false, why: "invalid" });
      }
    }),
    RUNS,
  );
});

test("for random changes to such an update the preflight never throws, and any counts it gives are Y.decodeUpdate's", () => {
  holds(
    fc.property(written, fc.array(mutation, { minLength: 1, maxLength: 3 }), fc.nat({ max: 16 }), ({ update }, mutations, limit) => agrees(mutate(update, mutations), limit)),
    RUNS,
  );
});

test("for random changes to a real update the preflight never throws, and any counts it gives are Y.decodeUpdate's", () => {
  holds(
    fc.property(documents, fc.array(change, { maxLength: 4 }), fc.array(mutation, { minLength: 1, maxLength: 4 }), fc.nat({ max: 64 }), (json, changes, mutations, limit) => {
      const doc = built(json);
      for (const c of changes) doc.transact(() => apply(doc, c));
      agrees(mutate(Y.encodeStateAsUpdate(doc), mutations), limit);
      doc.destroy();
    }),
    RUNS,
  );
});

test("for random changes to a real snapshot the preflight never throws, and any count it gives is at least Y.decodeSnapshot's ranges and state vector entries, and exactly that unchanged", () => {
  holds(
    fc.property(documents, fc.array(change, { minLength: 1, maxLength: 6 }), fc.array(mutation, { maxLength: 3 }), (json, changes, mutations) => {
      const doc = built(json);
      doc.gc = false;
      for (const c of changes) doc.transact(() => apply(doc, c));
      const bytes = mutate(Y.encodeSnapshot(Y.snapshot(doc)), mutations);
      const got = countSnapshot(bytes, Infinity);
      doc.destroy();
      if (!got.ok) return;
      let ranges = 0;
      try {
        const snapshot = Y.decodeSnapshot(bytes);
        for (const items of snapshot.ds.clients.values()) ranges += items.length;
        ranges += snapshot.sv.size;
      } catch {
        return;
      }
      assert.equal(got.structs, 0);
      if (mutations.length === 0) assert.equal(got.ranges, ranges);
      else assert.ok(got.ranges >= ranges);
    }),
    RUNS,
  );
});
