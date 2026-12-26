import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import type { WebSocket } from "ws";
import type { LiveDocState, LiveFacts, LiveSecretDoc } from "#shared/live/messages.ts";
import { deliverPage, MESSAGE_CLASSES, SendBuffers, type SubscriptionMessage, type Subscriber } from "./deliver.ts";

/**
 * The subscription guard (docs/design/m5-coediting.md, section 5.15,
 * D-261222-153): a subscription message leaves only for a page its
 * socket's access table holds, naming only secrets its viewer reads
 * there, so one built for the wrong socket, or before a recheck applied,
 * throws and sends nothing. A `closed` follows its subscription's end, and
 * an `update`'s removals name secrets the viewer read until then.
 */

/** A socket that keeps what it is sent and writes it to the kernel at once. */
class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readonly CLOSED = 3;
  readyState = 1;
  readonly sent: string[] = [];
  send(data: Buffer, _opts: unknown, cb: () => void): void {
    this.sent.push(data.toString("utf8"));
    cb();
  }
  terminate(): void {
    this.readyState = 3;
  }
}

function subscriber(pages: Record<string, string[]>): Subscriber & { ws: FakeWs } {
  return {
    id: "o1",
    account: "a",
    session: "s",
    address: "x",
    ws: new FakeWs() as unknown as WebSocket & FakeWs,
    queued: 0,
    settled: false,
    closing: false,
    closedWith: null,
    pages: new Map(Object.entries(pages).map(([page, secrets]) => [page, { secrets }])),
  };
}

const facts: LiveFacts = { links: {}, images: [] };
const quiet = { warn: () => undefined };
/** A document with no state, as a reader of a page no writer opened yet takes it. */
const doc: LiveDocState = { history: null, sv: "AA==", state: null };
const secret = (id: string): LiveSecretDoc => ({ id, anchor: "AAE=", ...doc });

/** Sends through the guard with a fresh send buffer, answering whether the message was queued. */
function send(o: Subscriber & { ws: FakeWs }, msg: SubscriptionMessage): boolean {
  return deliverPage(o, msg, new SendBuffers(), quiet);
}

describe("the subscription guard", () => {
  test("every message about a page is a subscription message", () => {
    for (const t of ["opened", "update", "mode", "reset", "closed"] as const) assert.equal(MESSAGE_CLASSES[t], "subscription", t);
  });

  test("an opened, update or mode for a page the socket does not hold throws and sends nothing", () => {
    const o = subscriber({ p1: [] });
    const messages: SubscriptionMessage[] = [
      { t: "opened", page: "p2", o: 1, mode: "read", m: 1, body: doc, secrets: [], facts },
      { t: "update", page: "p2", secrets: { order: [] }, facts },
      { t: "mode", page: "p2", mode: "read", m: 2, why: "role", facts },
    ];
    for (const msg of messages) assert.throws(() => send(o, msg), /for a page the socket does not hold/, msg.t);
    assert.deepEqual(o.ws.sent, []);
  });

  test("an opened naming a secret its subscription does not read throws", () => {
    const o = subscriber({ p1: ["s1"] });
    assert.throws(() => send(o, { t: "opened", page: "p1", o: 1, mode: "read", m: 1, body: doc, secrets: [secret("s1"), secret("s2")], facts }), /names a secret the subscription does not read/);
    assert.deepEqual(o.ws.sent, []);
    assert.equal(send(o, { t: "opened", page: "p1", o: 1, mode: "edit", m: 1, rev: 3, body: doc, secrets: [secret("s1")], facts }), true);
    assert.equal(o.ws.sent.length, 1);
  });

  test("an update whose added secrets or order name one the subscription does not read throws", () => {
    const o = subscriber({ p1: ["s1", "s2"] });
    assert.throws(() => send(o, { t: "update", page: "p1", secrets: { add: [secret("s3")], order: ["s1", "s2"] }, facts }), /names a secret the subscription does not read/, "in its additions");
    assert.throws(() => send(o, { t: "update", page: "p1", secrets: { add: [secret("s2")], order: ["s1", "s2", "s3"] }, facts }), /names a secret the subscription does not read/, "in its order");
    assert.deepEqual(o.ws.sent, []);
    assert.equal(send(o, { t: "update", page: "p1", secrets: { add: [secret("s2")], order: ["s2", "s1"] }, facts }), true);
  });

  test("a relay whose parts name a secret the subscription does not read throws, and one of the body and its secrets goes (D-261225-36)", () => {
    const o = subscriber({ p1: ["s1"] });
    assert.throws(() => send(o, { t: "update", page: "p1", no: 1, parts: [{ doc: "body", update: "AAA=" }, { doc: "s2", update: "AAA=" }] }), /names a secret the subscription does not read/);
    assert.deepEqual(o.ws.sent, []);
    assert.equal(send(o, { t: "update", page: "p1", no: 1, parts: [{ doc: "body", update: "AAA=" }, { doc: "s1", update: "AAA=" }] }), true);
  });

  test("an update's removal may name a secret no longer read", () => {
    const o = subscriber({ p1: ["s1"] });
    assert.equal(send(o, { t: "update", page: "p1", secrets: { remove: ["s2"], order: ["s1"] }, facts }), true);
    assert.deepEqual(JSON.parse(o.ws.sent[0]!), { t: "update", page: "p1", secrets: { remove: ["s2"], order: ["s1"] }, facts });
  });

  test("a closed goes with no subscription, since it follows the subscription's end", () => {
    const o = subscriber({});
    assert.equal(send(o, { t: "closed", page: "p1", o: 1, why: "gone" }), true);
    assert.equal(send(o, { t: "closed", page: "p2", o: 1, why: "busy", retry: 2 }), true);
    assert.deepEqual(
      o.ws.sent.map((s) => JSON.parse(s) as unknown),
      [
        { t: "closed", page: "p1", o: 1, why: "gone" },
        { t: "closed", page: "p2", o: 1, why: "busy", retry: 2 },
      ],
    );
  });

  test("a message the guard passes is not queued to a socket that is closing or no longer open, and one it refuses still throws there", () => {
    const closing = subscriber({ p1: [] });
    closing.closing = true;
    assert.equal(send(closing, { t: "mode", page: "p1", mode: "read", m: 2, facts }), false);
    assert.throws(() => send(closing, { t: "mode", page: "p2", mode: "read", m: 2, facts }), /does not hold/);
    const shut = subscriber({ p1: [] });
    shut.ws.readyState = shut.ws.CLOSED;
    assert.equal(send(shut, { t: "closed", page: "p1", o: 1, why: "gone" }), false);
    assert.deepEqual([closing.ws.sent, shut.ws.sent], [[], []]);
  });
});
