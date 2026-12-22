import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { BODY_MAX_BYTES, BODY_MAX_DEPTH, BODY_MAX_NODES, checkBody, checkDocument, DOCUMENT_MAX_BYTES, SECRET_MAX_BYTES, SECRETS_MAX, type BodyJson, type CheckedSecret } from "./check.ts";
import { secretIds, spliceDocument, splitDocument } from "./secrets.ts";

/*
 * A DM's document and its parts (docs/design/m4-audiences.md, sections 5.9
 * and 7, section 12's Secrets row): random documents with secrets split
 * and spliced back equal to themselves, a reader's spliced document equal
 * to the DM's without the secrets they cannot read, `at` counting public
 * blocks alone and `place` ordering one index, and each bound of
 * `checkDocument()`, the parts' own counted as each part alone.
 */

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; text?: string; marks?: unknown[] };

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const uuid = fc.uuid({ version: 4 }).map((id) => id.toLowerCase());
const handle = fc.constantFrom("5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f", "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b");
const word = fc.constantFrom("Mira", "the docks", "é", "\u{1F600}", "a b");
const inline = fc.array(
  fc.oneof(
    word.map((text): Json => ({ type: "text", text })),
    fc.tuple(handle, word).map(([link, text]): Json => ({ type: "pageMention", attrs: { link, text } })),
  ),
  { maxLength: 3 },
);
const paragraph = inline.map((content): Json => (content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" }));
const block: fc.Arbitrary<Json> = fc.oneof(
  { weight: 4, arbitrary: paragraph },
  { weight: 1, arbitrary: fc.constant<Json>({ type: "horizontalRule" }) },
  { weight: 1, arbitrary: fc.array(paragraph, { minLength: 1, maxLength: 2 }).map((ps): Json => ({ type: "bulletList", content: ps.map((p) => ({ type: "listItem", content: [p] })) })) },
  { weight: 1, arbitrary: fc.constant<Json>({ type: "image", attrs: { asset: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", alt: "" } }) },
);

/**
 * A secret's own copy of its handles, since no two secrets of a document
 * hold one (`SHARED_SECRET_HANDLE`): the first secret keeps them, so it
 * may share one with the public body, and each later one takes its own by
 * the handle's last group.
 */
const ownHandles = (blocks: Json[], k: number): Json[] =>
  k === 0 ? blocks : (JSON.parse(JSON.stringify(blocks).replace(/("link":"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-)[0-9a-f]{12}"/g, `$1${k.toString(16).padStart(12, "0")}"`)) as Json[]);

/** A DM's document: public blocks and secrets in any order, each secret's ID and handles its own, at least one top-level node. */
const documents = fc
  .array(fc.oneof({ weight: 3, arbitrary: block.map((b) => ({ kind: "block" as const, b })) }, { weight: 2, arbitrary: fc.array(block, { minLength: 1, maxLength: 3 }).map((bs) => ({ kind: "secret" as const, bs })) }), {
    minLength: 1,
    maxLength: 10,
  })
  .chain((parts) => fc.uniqueArray(uuid, { minLength: parts.length, maxLength: parts.length }).map((ids) => ({ parts, ids })))
  .map(({ parts, ids }): Json => {
    let k = 0;
    return { type: "doc", content: parts.map((p, i) => (p.kind === "block" ? p.b : { type: "secret", attrs: { id: ids[i]! }, content: ownHandles(p.bs, k++) })) };
  });

/** JSON as a read gives it, attributes with a prototype, so documents compare by value alone. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

test("random DM documents pass, split and splice back equal to themselves, at counting public blocks alone and place ordering one index", () => {
  holds(
    fc.property(documents, (doc) => {
      const checked = checkDocument(doc);
      assert.ok(checked.ok, JSON.stringify(checked));
      const whole = plain(checked.doc);
      const top = whole.content as Json[];
      const publicBlocks = top.filter((n) => n.type !== "secret");
      assert.deepEqual(plain(checked.body).content, publicBlocks.length > 0 ? publicBlocks : [{ type: "paragraph" }]);
      assert.deepEqual(
        checked.secrets.map((s) => s.id),
        secretIds(whole),
      );
      let seen = 0;
      const places = new Map<number, number>();
      for (const node of top) {
        if (node.type !== "secret") {
          seen++;
          continue;
        }
        const s: CheckedSecret = checked.secrets.find((x) => x.id === node.attrs?.id)!;
        assert.equal(s.at, seen, "at is the number of public blocks before it");
        assert.equal(s.place, places.get(seen) ?? 0, "place counts the secrets already at that index");
        places.set(seen, s.place + 1);
        assert.deepEqual(plain(s.body), { type: "doc", content: node.content });
      }
      const back = plain(spliceDocument(checked.body, checked.secrets));
      // A document of secrets alone stores an empty paragraph as its body, which comes back after them.
      assert.deepEqual(back, publicBlocks.length > 0 ? whole : { type: "doc", content: [...top, { type: "paragraph" }] });
      assert.deepEqual(plain(splitDocument(back as BodyJson)), plain(splitDocument(checked.doc)), "a splice splits back to the same parts");
    }),
    300,
  );
});

test("a reader's spliced document is the DM's without the secrets they cannot read, whatever secrets those are, with no gap or marker where one stood", () => {
  holds(
    fc.property(
      documents.filter((d) => (d.content ?? []).some((n) => n.type !== "secret")),
      fc.infiniteStream(fc.boolean()),
      (doc, reads) => {
        const checked = checkDocument(doc);
        assert.ok(checked.ok);
        const readable = checked.secrets.filter(() => reads.next().value);
        const ids = new Set(readable.map((s) => s.id));
        // A reader receives each readable secret with its at, by at and then place, and never its place.
        const received = readable.map((s) => ({ id: s.id, at: s.at, body: s.body }));
        const reader = plain(spliceDocument(checked.body, received));
        const expected = plain(checked.doc);
        expected.content = (expected.content as Json[]).filter((n) => n.type !== "secret" || ids.has(n.attrs?.id as string));
        assert.deepEqual(reader, expected);
        assert.ok(checkDocument(reader).ok, "a reader's document is one the check takes");
      },
    ),
    300,
  );
});

test("a secret past the body's length splices in at its end, and splicing keeps the order given among those at one index", () => {
  const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "a" }] }] };
  const s = (id: string, at: number) => ({ id, at, body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: id }] }] } });
  const doc = spliceDocument(body, [s("x", 5), s("y", 0), s("z", 1)]);
  assert.deepEqual(
    (doc.content as Json[]).map((n) => (n.type === "secret" ? n.attrs?.id : n.type)),
    ["y", "paragraph", "x", "z"],
  );
});

const text = (n: number) => ({ type: "paragraph", content: [{ type: "text", text: "x".repeat(n) }] });
const secret = (id: string, ...content: unknown[]) => ({ type: "secret", attrs: { id }, content });
const ids = (n: number) => Array.from({ length: n }, (_, i) => `${i.toString(16).padStart(8, "0")}-abcd-4ef0-8abc-def012345678`);

test("the bounds: 100 secrets, a secret's 64 KiB, the public body's 256 KiB and the whole document's 512 KiB, each named by its part", () => {
  assert.ok(checkDocument({ type: "doc", content: ids(SECRETS_MAX).map((id) => secret(id, text(1))) }).ok);
  assert.deepEqual(checkDocument({ type: "doc", content: ids(SECRETS_MAX + 1).map((id) => secret(id, text(1))) }), { ok: false, problem: "too_many_secrets" });
  const overSecret = checkDocument({ type: "doc", content: [text(1), secret(ids(1)[0]!, text(SECRET_MAX_BYTES))] });
  assert.ok(!overSecret.ok && overSecret.problem === "too_big" && overSecret.part === "secret" && overSecret.max === SECRET_MAX_BYTES && overSecret.secret === ids(1)[0]);
  assert.ok(checkDocument({ type: "doc", content: [text(1), secret(ids(1)[0]!, text(SECRET_MAX_BYTES - 100))] }).ok);
  const overBody = checkDocument({ type: "doc", content: [text(BODY_MAX_BYTES), secret(ids(1)[0]!, text(1))] });
  assert.ok(!overBody.ok && overBody.problem === "too_big" && overBody.part === "body" && overBody.max === BODY_MAX_BYTES);
  const overWhole = checkDocument({ type: "doc", content: [text(200_000), ...ids(6).map((id) => secret(id, text(60_000)))] });
  assert.ok(!overWhole.ok && overWhole.problem === "too_big" && overWhole.part === "document" && overWhole.max === DOCUMENT_MAX_BYTES);
});

test("a document past 512 KiB with no secret is refused as its public body, past 256 KiB, with no word of secrets", () => {
  const plain = { type: "doc", content: [text(300_000), text(300_000)] };
  const bytes = JSON.stringify(plain).length;
  assert.ok(bytes > DOCUMENT_MAX_BYTES);
  assert.deepEqual(checkDocument(plain), { ok: false, problem: "too_big", part: "body", bytes, max: BODY_MAX_BYTES });
});

test("each part meets milestone 3's depth and node bounds as it will alone: a secret's blocks stand at depth 1, and its nodes count apart from the body's", () => {
  const chain = (levels: number) => {
    let node: unknown = text(1);
    for (let i = 0; i < levels; i++) node = { type: "blockquote", content: [node] };
    return node;
  };
  // Under 18 quotes a paragraph is at depth 19 and its text at 20, the deepest a body allows.
  const deepest = BODY_MAX_DEPTH - 2;
  assert.ok(checkBody({ type: "doc", content: [chain(deepest)] }).ok);
  assert.ok(checkDocument({ type: "doc", content: [secret(ids(1)[0]!, chain(deepest))] }).ok, "the same blocks inside a secret pass");
  assert.ok(!checkBody({ type: "doc", content: [chain(deepest + 1)] }).ok);
  assert.ok(!checkDocument({ type: "doc", content: [secret(ids(1)[0]!, chain(deepest + 1))] }).ok, "one level more fails there too");
  // Nodes: 23,201 in all pass, since no part holds 20,000, while a secret past it fails. Each part's size keeps it far
  // under its nodes, so only the whole document could reach them, and the bound is each part's.
  const paragraphs = (n: number) => Array.from({ length: n }, () => ({ type: "paragraph" }));
  assert.ok(checkDocument({ type: "doc", content: [...paragraphs(12_000), ...ids(4).map((id) => secret(id, ...paragraphs(2_800)))] }).ok);
  const r = checkDocument({ type: "doc", content: [text(1), secret(ids(1)[0]!, ...paragraphs(BODY_MAX_NODES))] });
  assert.ok(!r.ok && r.problem === "invalid");
});

test("handles and images count across the whole document, a secret's with the body's", () => {
  const handles = (from: number, n: number) => ({ type: "paragraph", content: Array.from({ length: n }, (_, i) => ({ type: "pageMention", attrs: { link: `${String(from + i).padStart(8, "0")}-0000-4000-8000-000000000000`, text: "M" } })) });
  assert.ok(checkDocument({ type: "doc", content: [handles(0, 250), secret(ids(1)[0]!, handles(250, 250))] }).ok);
  assert.ok(!checkDocument({ type: "doc", content: [handles(0, 250), secret(ids(1)[0]!, handles(250, 251))] }).ok);
  const images = (n: number) => Array.from({ length: n }, () => ({ type: "image", attrs: { asset: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", alt: "" } }));
  assert.ok(checkDocument({ type: "doc", content: [...images(50), secret(ids(1)[0]!, ...images(50))] }).ok);
  assert.ok(!checkDocument({ type: "doc", content: [...images(50), secret(ids(1)[0]!, ...images(51))] }).ok);
});

test("a secret's ID is a UUID version 4 in lower case, once a document, and a secret stands at the top level alone and holds none", () => {
  const id = ids(1)[0]!;
  assert.match(id, ID);
  for (const doc of [
    { type: "doc", content: [secret("00000000-0000-1000-8000-000000000000", text(1))] },
    { type: "doc", content: [secret(id.toUpperCase(), text(1))] },
    { type: "doc", content: [secret(id, text(1)), secret(id, text(1))] },
    { type: "doc", content: [{ type: "secret", content: [text(1)] }] },
    { type: "doc", content: [{ type: "secret", attrs: { id, audience: "party" }, content: [text(1)] }] },
    { type: "doc", content: [{ type: "blockquote", content: [secret(id, text(1))] }] },
    { type: "doc", content: [{ type: "bulletList", content: [{ type: "listItem", content: [text(1), secret(id, text(1))] }] }] },
    { type: "doc", content: [secret(id, secret(ids(2)[1]!, text(1)))] },
    { type: "doc", content: [secret(id)] },
  ]) {
    const r = checkDocument(doc);
    assert.ok(!r.ok && r.problem === "invalid", JSON.stringify(doc));
  }
});

test("a body, a reader's or a secret's own, holds no secret: checkBody refuses one anywhere", () => {
  assert.ok(!checkBody({ type: "doc", content: [secret(ids(1)[0]!, text(1))] }).ok);
  assert.ok(!checkBody({ type: "doc", content: [text(1), { type: "blockquote", content: [secret(ids(1)[0]!, text(1))] }] }).ok);
  assert.ok(checkDocument({ type: "doc", content: [text(1)] }).ok, "a document with no secret passes the document's check as a body");
});
