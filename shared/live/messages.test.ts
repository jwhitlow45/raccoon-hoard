import assert from "node:assert/strict";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import * as Y from "yjs";
import { SECRETS_MAX } from "../editor/check.ts";
import { MAX_FRAME_BYTES } from "./limits.ts";
import type { z } from "zod";
import { ANCHOR_MAX_BYTES, ClientMessage, DOCS_A_PAGE, EDIT_BOUNDS, EDIT_JOINED_MAX, EDIT_SLICE_MAX, EditMessage, EditPieceMessage, openMessage, STATE_VECTOR_MAX, STREAMS_MAX, STRUCTURE_MAX, structureOf, type HeldDoc, type RefusedMessage } from "./messages.ts";

/**
 * The `open` a tab sends fits one frame whatever the page holds (docs/design/m5-coediting.md, section 5.3,
 * ROOMS-OPUS-13): `have` names the body and then the secrets in page order up to the first that does not fit,
 * counted in the frame's own bytes.
 */

/** A state vector, base64, of a document `clients` clients wrote in. */
function vectorOf(clients: number): string {
  const ydoc = new Y.Doc();
  for (let i = 0; i < clients; i++) {
    ydoc.clientID = randomInt(1, 2 ** 32);
    ydoc.getText("t").insert(0, `client ${i} `.repeat(randomInt(1, 200)));
  }
  return Buffer.from(Y.encodeStateVector(ydoc)).toString("base64");
}

const frameBytes = (msg: unknown) => Buffer.byteLength(JSON.stringify(msg));

describe("an open's have", () => {
  test(`for a page at the cap of ${SECRETS_MAX} secrets, each written by many clients, names the body and then the secrets in page order while the frame fits, and the frame fits`, () => {
    const page = randomUUID();
    const held: Array<[string, HeldDoc]> = [["body", { history: randomUUID(), sv: vectorOf(80) }]];
    for (let i = 0; i < SECRETS_MAX; i++) held.push([randomUUID(), { history: randomUUID(), sv: vectorOf(60 + (i % 20)) }]);
    // The caller's order puts the body anywhere: the open puts it first.
    const msg = openMessage({ page, o: 7, preview: "party" }, [...held.slice(1), held[0]!]);
    assert.ok(ClientMessage.safeParse(msg).success, "a message the server reads");
    assert.ok(frameBytes(msg) <= MAX_FRAME_BYTES, `${frameBytes(msg)} bytes`);
    const named = Object.keys(msg.have ?? {});
    assert.ok(named.length > 1 && named.length < held.length, `${named.length} named`);
    assert.deepEqual(named, held.slice(0, named.length).map(([doc]) => doc), "the body, then the secrets in page order");
    const next = held[named.length]!;
    assert.ok(frameBytes({ ...msg, have: { ...msg.have, [next[0]]: next[1] } }) > MAX_FRAME_BYTES, "the next would not fit");
  });

  test("counts the stream with the rest of the frame, so a document that would fit only without the stream's bytes is left out", () => {
    const page = randomUUID();
    const stream = randomUUID();
    const history = randomUUID();
    const entry = (doc: string, sv: string) => JSON.stringify(doc).length + 1 + JSON.stringify({ history, sv }).length + 1;
    // Documents of full state vectors up to the frame's bound, the stream counted, then one that fills the bytes a
    // count without the stream would think left.
    const held: Array<[string, HeldDoc]> = [];
    let left = MAX_FRAME_BYTES - frameBytes({ t: "open", page, o: 7, stream, have: {} });
    const full = "A".repeat(STATE_VECTOR_MAX);
    while (left >= entry(randomUUID(), full) + 64) {
      const doc = held.length === 0 ? "body" : randomUUID();
      held.push([doc, { history, sv: full }]);
      left -= entry(doc, full);
    }
    const last = randomUUID();
    const streamBytes = JSON.stringify({ stream }).length - 1;
    const sv = "A".repeat(Math.floor((left + streamBytes - entry(last, "")) / 4) * 4);
    assert.ok(entry(last, sv) > left, "the last document fits only without the stream's bytes");
    held.push([last, { history, sv }]);
    const msg = openMessage({ page, o: 7, stream }, held);
    assert.equal(msg.stream, stream);
    assert.ok(frameBytes(msg) <= MAX_FRAME_BYTES, `${frameBytes(msg)} bytes`);
    assert.deepEqual(Object.keys(msg.have ?? {}), held.slice(0, -1).map(([doc]) => doc), "the last one left out, to come whole");
    assert.ok(ClientMessage.safeParse(msg).success);
  });

  test("names every document of a page whose documents all fit, and leaves out one whose vector passes its own bound while the next still goes", () => {
    const held: Array<[string, HeldDoc]> = [
      ["body", { history: randomUUID(), sv: vectorOf(3) }],
      [randomUUID(), { history: randomUUID(), sv: "A".repeat(STATE_VECTOR_MAX + 4) }],
      [randomUUID(), { history: randomUUID(), sv: vectorOf(2) }],
    ];
    const msg = openMessage({ page: randomUUID(), o: 0 }, held);
    assert.deepEqual(Object.keys(msg.have ?? {}), [held[0]![0], held[2]![0]]);
    assert.ok(ClientMessage.safeParse(msg).success);
    assert.deepEqual(openMessage({ page: msg.page, o: 0 }, []), { t: "open", page: msg.page, o: 0 }, "no have at all for a tab that holds nothing");
  });
});

describe("an edit", () => {
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  const update = b64(Y.encodeStateAsUpdate(new Y.Doc()));
  const live = { t: "edit", page: randomUUID(), n: 3, m: 1, seen: 12, parts: [{ doc: "body", history: randomUUID(), update }] };

  test("a live edit names seen, a copy's names rev, base and own, and never both", () => {
    assert.ok(EditMessage.safeParse(live).success);
    const snapshot = b64(Y.encodeSnapshot(Y.emptySnapshot));
    const { seen: _seen, ...rest } = live;
    const copy = { ...rest, rev: 40, base: { body: snapshot }, own: { body: snapshot } };
    assert.ok(EditMessage.safeParse(copy).success);
    assert.ok(!EditMessage.safeParse({ ...copy, seen: 1 }).success, "both");
    assert.ok(!EditMessage.safeParse(rest).success, "neither");
    assert.ok(!EditMessage.safeParse({ ...rest, rev: 40, base: { body: snapshot } }).success, "a copy's without own");
    assert.ok(EditMessage.safeParse({ ...live, own: { body: snapshot } }).success, "a live edit's own beside seen, where its delete set holds more than its person deleted");
    const streams = Array.from({ length: 8 }, () => randomUUID());
    assert.ok(EditMessage.safeParse({ ...copy, streams }).success, "a copy's edit names its steps' streams, 8 at most");
    assert.ok(!EditMessage.safeParse({ ...copy, streams: [...streams, randomUUID()] }).success, "9 streams");
    assert.ok(!EditMessage.safeParse({ ...copy, streams: [streams[0], streams[0]] }).success, "a stream twice");
    assert.ok(!EditMessage.safeParse({ ...live, streams: [streams[0]] }).success, "a live edit names none: its open does");
  });

  test("may say it was typed, live or a copy's, and never says it was not (ruling 32)", () => {
    const snapshot = b64(Y.encodeSnapshot(Y.emptySnapshot));
    const { seen: _seen, ...rest } = live;
    const copy = { ...rest, rev: 40, base: { body: snapshot }, own: { body: snapshot } };
    assert.equal(EditMessage.parse({ ...live, typed: true }).typed, true);
    assert.equal(EditMessage.parse({ ...copy, typed: true }).typed, true, "a device copy keeps it");
    assert.equal(EditMessage.parse(live).typed, undefined, "missing, which counts as not typed");
    assert.ok(!EditMessage.safeParse({ ...live, typed: false }).success, "false");
    assert.ok(!EditMessage.safeParse({ ...live, typed: "yes" }).success, "anything else");
  });

  test("its bounds: one part a document, the lists' caps, an anchor's 64 bytes, and nothing it does not name", () => {
    const secret = randomUUID();
    assert.ok(!EditMessage.safeParse({ ...live, parts: [live.parts[0], live.parts[0]] }).success, "two parts of one document");
    const add = [{ id: secret, anchor: b64(new Uint8Array(64)), state: update }];
    assert.ok(EditMessage.safeParse({ ...live, secrets: { add, order: [secret] } }).success, "a secret added with its first state alone");
    assert.ok(!EditMessage.safeParse({ ...live, parts: [...live.parts, { doc: secret, update }], secrets: { add, order: [secret] } }).success, "a part with no history");
    const move = [{ id: secret, anchor: b64(new Uint8Array(64)) }];
    assert.ok(EditMessage.safeParse({ ...live, secrets: { move, order: [secret] } }).success, "a secret moved, with the one order the edit leaves");
    for (const lists of [{ add }, { move }]) assert.ok(!EditMessage.safeParse({ ...live, secrets: lists }).success, "no order with an add or a move");
    assert.ok(!EditMessage.safeParse({ ...live, secrets: { move: [{ ...move[0]!, order: [secret] }], order: [secret] } }).success, "an order of its own in an entry");
    assert.ok(EditMessage.safeParse({ ...live, secrets: { delete: [secret] } }).success, "no order with a delete alone");
    assert.ok(!EditMessage.safeParse({ ...live, secrets: { move: [{ id: secret, anchor: b64(new Uint8Array(65)) }], order: [secret] } }).success, "an anchor past 64 bytes");
    assert.ok(!EditMessage.safeParse({ ...live, secrets: { delete: Array.from({ length: EDIT_BOUNDS.delete + 1 }, () => randomUUID()) } }).success, "201 deletes");
    const links = Object.fromEntries(Array.from({ length: EDIT_BOUNDS.links + 1 }, () => [randomUUID(), randomUUID()]));
    assert.ok(!EditMessage.safeParse({ ...live, links }).success, "501 links");
    assert.ok(!EditMessage.safeParse({ ...live, links: { "Mira": randomUUID() } }).success, "a handle that is no ID");
    assert.ok(!EditMessage.safeParse({ ...live, extra: 1 }).success, "a field it does not name");
    assert.ok(!EditMessage.safeParse({ ...live, parts: [{ doc: "body", history: randomUUID(), update: "not base64!" }] }).success);
  });

  test("its pieces: an index within the count, histories on the first alone, a slice within its bound, and no more pieces than 8 MiB takes", () => {
    const piece = { t: "edit", page: randomUUID(), n: 4, m: 1, piece: { i: 0, of: 3 }, histories: { body: randomUUID() }, slice: "{" };
    assert.ok(EditPieceMessage.safeParse(piece).success);
    assert.ok(EditPieceMessage.safeParse({ ...piece, piece: { i: 1, of: 3 }, histories: undefined }).success);
    assert.ok(!EditPieceMessage.safeParse({ ...piece, piece: { i: 1, of: 3 } }).success, "histories past the first");
    assert.ok(!EditPieceMessage.safeParse({ ...piece, histories: undefined }).success, "a first piece without them");
    assert.ok(!EditPieceMessage.safeParse({ ...piece, piece: { i: 3, of: 3 } }).success);
    assert.ok(!EditPieceMessage.safeParse({ ...piece, piece: { i: 0, of: Math.ceil(EDIT_JOINED_MAX / EDIT_SLICE_MAX) + 1 } }).success, "past 8 MiB in pieces");
    assert.ok(!EditPieceMessage.safeParse({ ...piece, slice: "x".repeat(EDIT_SLICE_MAX + 1) }).success);
  });

  test("is in the socket's union, whole and in pieces", () => {
    assert.deepEqual(ClientMessage.parse(live), live);
    const piece = { t: "edit", page: randomUUID(), n: 4, m: 1, piece: { i: 0, of: 3 }, histories: { body: randomUUID() }, slice: "{" };
    assert.deepEqual(ClientMessage.parse(piece), piece);
    assert.ok(!ClientMessage.safeParse({ ...live, piece: piece.piece }).success, "a whole edit with a piece's field");
  });
});

describe("a refusal", () => {
  test("carries each field with its own reason alone, which the type checker holds (EDIT-FABLE-23)", () => {
    const page = randomUUID();
    const passes: RefusedMessage[] = [
      { t: "refused", page, n: 1, why: "too_big", part: "body" },
      { t: "refused", page, n: 2, why: "gone", doc: "body" },
      { t: "refused", page, n: 3, why: "busy", retry: 2, m: 5 },
      { t: "refused", page, n: 4, why: "secret_limit", max: 50_000 },
      { t: "refused", page, n: 5, why: "stale", waiting: true },
      { t: "refused", page, n: 6, why: "stale" },
      { t: "refused", page, n: 7, why: "invalid" },
    ];
    const fails = [
      // @ts-expect-error `part` comes with `too_big` alone.
      { t: "refused", page, n: 8, why: "stale", part: "body" } satisfies RefusedMessage,
      // @ts-expect-error `too_big` names its part.
      { t: "refused", page, n: 9, why: "too_big" } satisfies RefusedMessage,
      // @ts-expect-error `waiting` comes with `stale` alone.
      { t: "refused", page, n: 10, why: "invalid", waiting: true } satisfies RefusedMessage,
      // @ts-expect-error `busy` says when to try again.
      { t: "refused", page, n: 11, why: "busy" } satisfies RefusedMessage,
    ];
    assert.equal(passes.length + fails.length, 11);
  });
});

describe("every list a client names, counted before any entry is read", () => {
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  const update = b64(Y.encodeStateAsUpdate(new Y.Doc()));
  const snapshot = b64(Y.encodeSnapshot(Y.emptySnapshot));
  const history = randomUUID();
  const live = { t: "edit", page: randomUUID(), n: 3, m: 1, seen: 12, parts: [{ doc: "body", history, update }] };
  const copy = { t: "edit", page: live.page, n: 3, m: 1, rev: 4, base: { body: snapshot }, own: { body: snapshot }, parts: live.parts };
  const piece = { t: "edit", page: live.page, n: 4, m: 1, piece: { i: 0, of: 2 }, histories: { body: history }, slice: "{" };
  const ids = (n: number) => Array.from({ length: n }, () => randomUUID());
  const keyed = (keys: string[], value: unknown) => Object.fromEntries(keys.map((k) => [k, value]));
  const anchor = b64(new Uint8Array(8));
  /** Each list, the message that names `n` entries of it, and its bound. */
  const lists: Array<[string, (n: number) => unknown, number]> = [
    ["an open's have", (n) => ({ t: "open", page: live.page, o: 1, have: keyed(["body", ...ids(n - 1)], { history, sv: "AA==" }) }), DOCS_A_PAGE],
    ["an edit's parts", (n) => ({ ...live, parts: ["body", ...ids(n - 1)].map((doc) => ({ doc, history, update })) }), DOCS_A_PAGE],
    ["its links", (n) => ({ ...live, links: keyed(ids(n), randomUUID()) }), EDIT_BOUNDS.links],
    ["a copy's base", (n) => ({ ...copy, base: keyed(["body", ...ids(n - 1)], snapshot) }), DOCS_A_PAGE],
    ["a copy's own", (n) => ({ ...copy, own: keyed(["body", ...ids(n - 1)], snapshot) }), DOCS_A_PAGE],
    ["a copy's streams", (n) => ({ ...copy, streams: ids(n) }), STREAMS_MAX],
    ["its adds", (n) => ({ ...live, secrets: { add: ids(n).map((id) => ({ id, anchor, state: update })), order: [] } }), EDIT_BOUNDS.add],
    ["its deletes", (n) => ({ ...live, secrets: { delete: ids(n) } }), EDIT_BOUNDS.delete],
    ["its moves", (n) => ({ ...live, secrets: { move: ids(n).map((id) => ({ id, anchor })), order: [] } }), EDIT_BOUNDS.move],
    ["its secrets' order", (n) => ({ ...live, secrets: { order: ids(n) } }), SECRETS_MAX + EDIT_BOUNDS.add],
    ["a piece's histories", (n) => ({ ...piece, histories: keyed(["body", ...ids(n - 1)], history) }), DOCS_A_PAGE],
  ];

  test("an order past the page's bound of secrets passes, so a tab that shows 101 after two adds at once meets the page's own bound", () => {
    const add = [{ id: randomUUID(), anchor, state: update }];
    assert.ok(ClientMessage.safeParse({ ...live, secrets: { add, order: [...ids(SECRETS_MAX), add[0]!.id] } }).success);
  });

  test("each list at its bound passes, and one past it is refused", () => {
    for (const [name, make, bound] of lists) {
      assert.ok(ClientMessage.safeParse(make(bound)).success, `${name} at ${bound}`);
      assert.ok(!ClientMessage.safeParse(make(bound + 1)).success, `${name} past ${bound}`);
    }
  });

  test("a list past its bound is refused with none of its entries read", () => {
    const untouchable = (n: number) =>
      new Proxy(Array.from({ length: n }, () => null), {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) throw new Error(`entry ${key} read`);
          return Reflect.get(target, key, receiver);
        },
      });
    const untouchableRecord = (n: number) => {
      const record = {};
      for (const id of ids(n))
        Object.defineProperty(record, id, {
          enumerable: true,
          get() {
            throw new Error(`entry ${id} read`);
          },
        });
      return record;
    };
    assert.ok(!ClientMessage.safeParse({ ...live, parts: untouchable(DOCS_A_PAGE + 1) }).success);
    assert.ok(!ClientMessage.safeParse({ ...live, secrets: { delete: untouchable(EDIT_BOUNDS.delete + 1) } }).success);
    assert.ok(!ClientMessage.safeParse({ ...live, links: untouchableRecord(EDIT_BOUNDS.links + 1) }).success);
    assert.ok(!ClientMessage.safeParse({ ...copy, base: untouchableRecord(DOCS_A_PAGE + 1) }).success);
    assert.ok(!ClientMessage.safeParse({ ...piece, histories: untouchableRecord(DOCS_A_PAGE + 1) }).success);
  });

  test("every array and record of the client's messages stands behind a count, so a list added without one fails here", () => {
    type Def = { type: string; shape?: Record<string, z.ZodType>; element?: z.ZodType; valueType?: z.ZodType; innerType?: z.ZodType; options?: z.ZodType[]; in?: z.ZodType; out?: z.ZodType };
    const uncounted: string[] = [];
    const visit = (schema: z.ZodType, path: string, counted: boolean) => {
      const def = (schema as unknown as { _zod: { def: Def } })._zod.def;
      switch (def.type) {
        case "pipe":
          visit(def.in!, path, false);
          visit(def.out!, path, (def.in as unknown as { _zod: { def: Def } })._zod.def.type === "custom");
          return;
        case "optional":
        case "nullable":
          visit(def.innerType!, path, counted);
          return;
        case "object":
          for (const [key, value] of Object.entries(def.shape!)) visit(value, `${path}.${key}`, false);
          return;
        case "union":
          for (const [i, option] of def.options!.entries()) visit(option, `${path}|${i}`, false);
          return;
        case "array":
          if (!counted) uncounted.push(path);
          visit(def.element!, `${path}[]`, false);
          return;
        case "record":
          if (!counted) uncounted.push(path);
          visit(def.valueType!, `${path}{}`, false);
          return;
        default:
          return;
      }
    };
    visit(ClientMessage, "ClientMessage", false);
    assert.deepEqual(uncounted, []);
  });
});

describe("a message's structure (FABLE-1, OPUS-5)", () => {
  test("an edit with every list at its bound is an edit, counts well under the bound, and no string or key of it holds a brace, a bracket or a comma", () => {
    const b64 = (n: number) => randomBytes(n).toString("base64");
    const docs = ["body", ...Array.from({ length: SECRETS_MAX }, () => randomUUID())];
    const full = {
      t: "edit",
      page: randomUUID(),
      n: Number.MAX_SAFE_INTEGER,
      m: Number.MAX_SAFE_INTEGER,
      rev: Number.MAX_SAFE_INTEGER,
      base: Object.fromEntries(docs.map((d) => [d, b64(30)])),
      own: Object.fromEntries(docs.map((d) => [d, b64(30)])),
      streams: Array.from({ length: STREAMS_MAX }, () => randomUUID()),
      typed: true,
      parts: docs.map((doc) => ({ doc, history: randomUUID(), update: b64(30) })),
      links: Object.fromEntries(Array.from({ length: EDIT_BOUNDS.links }, () => [randomUUID(), randomUUID()])),
      secrets: {
        add: Array.from({ length: EDIT_BOUNDS.add }, () => ({ id: randomUUID(), anchor: b64(ANCHOR_MAX_BYTES), state: b64(30) })),
        delete: Array.from({ length: EDIT_BOUNDS.delete }, () => randomUUID()),
        move: Array.from({ length: EDIT_BOUNDS.move }, () => ({ id: randomUUID(), anchor: b64(ANCHOR_MAX_BYTES) })),
        order: Array.from({ length: SECRETS_MAX + EDIT_BOUNDS.add }, () => randomUUID()),
      },
    };
    assert.ok(EditMessage.safeParse(full).success, "an edit as the schema takes it");
    const text = JSON.stringify(full);
    assert.ok(structureOf(text) < STRUCTURE_MAX * 0.6, `${structureOf(text)} of the three`);
    const strings: string[] = [];
    JSON.parse(text, (key, value: unknown) => {
      strings.push(key);
      if (typeof value === "string") strings.push(value);
      return value;
    });
    assert.deepEqual(strings.filter((x) => /[{[,]/.test(x)), []);
    const open = { t: "open", page: randomUUID(), o: 1, stream: randomUUID(), have: Object.fromEntries(docs.map((d) => [d, { history: randomUUID(), sv: b64(300) }])) };
    assert.ok(ClientMessage.safeParse(open).success);
    assert.equal(structureOf(JSON.stringify(open)), 3 * DOCS_A_PAGE + 5, "an open with have for every document");
  });
});
