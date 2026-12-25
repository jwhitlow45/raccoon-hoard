import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import * as Y from "yjs";
import { SECRETS_MAX } from "../editor/check.ts";
import { MAX_FRAME_BYTES } from "./limits.ts";
import { ClientMessage, openMessage, STATE_VECTOR_MAX, type HeldDoc } from "./messages.ts";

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
  test(`for a page at the cap of ${SECRETS_MAX} secrets, each written by several clients, names the body and then the secrets in page order while the frame fits, and the frame fits`, () => {
    const page = randomUUID();
    const held: Array<[string, HeldDoc]> = [["body", { history: randomUUID(), sv: vectorOf(12) }]];
    for (let i = 0; i < SECRETS_MAX; i++) held.push([randomUUID(), { history: randomUUID(), sv: vectorOf(2 + (i % 6)) }]);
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
