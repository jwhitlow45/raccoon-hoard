import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import * as Y from "yjs";
import { SECRETS_MAX } from "../editor/check.ts";
import { MAX_FRAME_BYTES } from "./limits.ts";
import { ClientMessage, EDIT_BOUNDS, EDIT_JOINED_MAX, EDIT_SLICE_MAX, EditMessage, EditPieceMessage, openMessage, STATE_VECTOR_MAX, type HeldDoc, type RefusedMessage } from "./messages.ts";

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

  test("goes outside the socket's union until part C's last piece, so the socket closes it 4003", () => {
    assert.ok(!ClientMessage.safeParse(live).success);
  });
});

describe("a refusal", () => {
  test("carries each field with its own reason alone, which the type checker holds (EDIT-FABLE-23)", () => {
    const page = randomUUID();
    const passes: RefusedMessage[] = [
      { t: "refused", page, n: 1, why: "too_big", part: "body" },
      { t: "refused", page, n: 2, why: "gone", doc: "body" },
      { t: "refused", page, n: 3, why: "busy", retry: 2 },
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
