import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo, Socket } from "node:net";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import WebSocket from "ws";
import { CLOSE, HELLO_MS, livePath, MAX_FRAME_BYTES, RECEIVED_BYTES } from "#shared/live/limits.ts";
import { buildApp } from "../app.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { liveConfig, ORIGIN, openSocket, rawUpgrade, signedIn, until, type TestSession, type TestSocket } from "../fixtures/live.ts";
import { freshIp, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { liveOf } from "./socket.ts";

/**
 * The socket's messages (docs/design/m5-coediting.md, section 4, Appendix A
 * and B, section 12's Messages row, the parts milestone 5a's first commit
 * builds): each message at its bounds and one past them, the protocol's
 * violations, frames past 1 MiB, the frame and ping rates with the
 * frames counted before they are parsed, an unanswered ping, and
 * shutdown's `1012`. The clock the socket's rates read is the test's, so
 * a burst is judged with no refill between its frames.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let port: number;
let clock = 1_000_000;
const log = new LogCapture();

const PING_TEST_MS = 300;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({ config: liveConfig(db.url), pool, log, dist: null, live: { now: () => clock, pingMs: PING_TEST_MS } });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

async function member(): Promise<{ campaign: string; dm: TestSession }> {
  const dm = await signedIn(owner);
  const campaign = await seedCampaign(owner, [[dm.account, "dm"]]);
  return { campaign, dm };
}

async function opened(): Promise<{ s: TestSocket; dm: TestSession }> {
  const { campaign, dm } = await member();
  const s = await openSocket({ port, campaign, cookie: dm.cookie, headers: { "cf-connecting-ip": freshIp() } });
  return { s, dm };
}

/** Waits a moment for anything the server would send. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 150));

describe("hello and ping at their bounds", () => {
  test("hello's every field at its bound passes, and each one past it closes 4003", async () => {
    const pass = await opened();
    await pass.s.hello(pass.dm);
    const cases: Array<[string, (session: string) => unknown]> = [
      ["v 0", (session) => ({ t: "hello", v: 0, session, tab: randomUUID() })],
      ["v past a million", (session) => ({ t: "hello", v: 1_000_001, session, tab: randomUUID() })],
      ["v a fraction", (session) => ({ t: "hello", v: 1.5, session, tab: randomUUID() })],
      ["an uppercase session", (session) => ({ t: "hello", v: 1, session: session.toUpperCase(), tab: randomUUID() })],
      ["a tab of version 1", (session) => ({ t: "hello", v: 1, session, tab: "6b0c2a1e-1f7b-1d1a-9c3e-2b4f5a6c7d8e" })],
      ["no tab", (session) => ({ t: "hello", v: 1, session })],
      ["a field past the object", (session) => ({ t: "hello", v: 1, session, tab: randomUUID(), extra: true })],
      ["a ping with a field", () => ({ t: "ping", k: 1 })],
    ];
    for (const [name, msg] of cases) {
      const { s, dm } = await opened();
      s.send(msg(dm.id));
      assert.equal((await s.closed).code, CLOSE.violation, name);
    }
    pass.s.ws.close();
  });

  test("a ping is answered with a pong", async () => {
    const { s, dm } = await opened();
    await s.hello(dm);
    s.send({ t: "ping" });
    assert.deepEqual(await s.next("pong"), { t: "pong" });
    s.ws.close();
  });
});

describe("violations close 4003", () => {
  const cases: Array<[string, (s: TestSocket, dm: TestSession) => Promise<void> | void]> = [
    // A good hello, sent as a binary frame, so only its being binary refuses it.
    ["a binary frame", (s, dm) => s.ws.send(Buffer.from(JSON.stringify({ t: "hello", v: 1, session: dm.id, tab: randomUUID() })))],
    ["bad JSON", (s) => s.send("{not json")],
    ["JSON that is no object", (s) => s.send("[1,2]")],
    [
      "an unknown type",
      async (s, dm) => {
        await s.hello(dm);
        s.send({ t: "subscribe", page: randomUUID() });
      },
    ],
    [
      "an open with a field it does not have",
      async (s, dm) => {
        await s.hello(dm);
        s.send({ t: "open", page: randomUUID(), o: 1, as: "dm" });
      },
    ],
    [
      "a preview that is not the party or a Player's ID",
      async (s, dm) => {
        await s.hello(dm);
        s.send({ t: "open", page: randomUUID(), o: 1, preview: "dms" });
      },
    ],
    [
      "an open with no number",
      async (s, dm) => {
        await s.hello(dm);
        s.send({ t: "open", page: randomUUID() });
      },
    ],
    ["an open before hello", (s) => s.send({ t: "open", page: randomUUID(), o: 1 })],
    [
      "an edit, whole or its first piece, while live editing is off, as it is by default",
      async (s, dm) => {
        await s.hello(dm);
        s.send({ t: "edit", page: randomUUID(), n: 1, m: 1, seen: 0, parts: [{ doc: "body", history: randomUUID(), update: "AAA=" }] });
      },
    ],
    [
      "a piece of an edit while live editing is off",
      async (s, dm) => {
        await s.hello(dm);
        s.send({ t: "edit", page: randomUUID(), n: 1, m: 1, piece: { i: 0, of: 2 }, histories: { body: randomUUID() }, slice: "{" });
      },
    ],
    ["a message before hello", (s) => s.send({ t: "ping" })],
    [
      "a frame whose repeated key hides its structure from the schema",
      async (s, dm) => {
        await s.hello(dm);
        s.send(`{"t":${"[".repeat(5_000)}${"]".repeat(5_000)},"t":"ping"}`);
      },
    ],
    [
      "a second hello",
      async (s, dm) => {
        await s.hello(dm);
        s.send({ t: "hello", v: 1, session: dm.id, tab: randomUUID() });
      },
    ],
  ];
  for (const [name, send] of cases) {
    test(name, async () => {
      const { s, dm } = await opened();
      const started = Date.now();
      await send(s, dm);
      assert.equal((await s.closed).code, CLOSE.violation);
      // At once, not at the hello deadline, and with nothing answered after the hello it may have had.
      assert.ok(Date.now() - started < HELLO_MS, "closed at the violation");
      assert.deepEqual(
        s.messages.map((m) => m.t),
        s.messages.length > 0 ? ["welcome"] : [],
      );
    });
  }
});

/** A frame as a client sends it, masked: a whole one, or with `fin` false the first or a later fragment of a message. */
function frame(opcode: number, payload: Buffer, fin = true): Buffer {
  const mask = randomBytes(4);
  const head = payload.length < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | payload.length]) : Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] = body[i]! ^ mask[i % 4]!;
  return Buffer.concat([head, mask, body]);
}

/** The client's own connection, to write frames ws would not send. */
function rawOf(s: TestSocket): Socket {
  return (s.ws as unknown as { _socket: Socket })._socket;
}

const TEXT = 0x1;
const CONTINUATION = 0x0;
const PING = 0x9;
const PONG = 0xa;

/** A socket's bound on received bytes in the app `small`, whose pings padded to half of it show reads the real bound cannot: a network read holds at most 64 KiB. */
const SMALL_RECEIVED = 8 * 1024;

/** An app of its own, with each socket's received bytes at `received.socket` and the cap above their floors at `received.cap`. */
async function appWith(received: { socket?: number; cap?: number }, pingMs?: number): Promise<{ app: FastifyInstance; port: number }> {
  const other = await buildApp({ config: liveConfig(db.url), pool, log, dist: null, live: { now: () => clock, received, ...(pingMs === undefined ? {} : { pingMs }) } });
  await other.listen({ port: 0, host: "127.0.0.1" });
  return { app: other, port: (other.server.address() as AddressInfo).port };
}

async function openedOn(at: number): Promise<{ s: TestSocket; dm: TestSession }> {
  const { campaign, dm } = await member();
  const s = await openSocket({ port: at, campaign, cookie: dm.cookie, headers: { "cf-connecting-ip": freshIp() } });
  return { s, dm };
}

describe("received bytes", () => {
  test(`past ${RECEIVED_BYTES / 1024} KiB received since the last whole message the socket is cut, whatever frames carry them: a one-byte fragment, then pongs`, async () => {
    const { s, dm } = await opened();
    await s.hello(dm);
    clock += 60_000;
    // Pongs past the bound, each one a whole frame and none a message.
    const pongs = Buffer.concat(Array.from({ length: Math.ceil(RECEIVED_BYTES / 131) + 100 }, () => frame(PONG, Buffer.alloc(125, 0x70))));
    rawOf(s).write(Buffer.concat([frame(TEXT, Buffer.from("x"), false), pongs]));
    const closed = await Promise.race([s.closed, new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000))]);
    assert.ok(closed, "the socket is cut");
    await until("the close's line", () => log.entries().some((e) => e.msg === "socket closed" && e.accountId === dm.account));
    const line = log.entries().find((e) => e.msg === "socket closed" && e.accountId === dm.account)!;
    assert.deepEqual({ code: line.code, closedWith: line.closedWith }, { code: 1006, closedWith: CLOSE.tooBig }, "cut with no close frame, the server's code kept apart");
  });

  test("whole messages that arrive together in one network read pass however many bytes they carry, and only what follows the last counts", async (t) => {
    const small = await appWith({ socket: SMALL_RECEIVED });
    t.after(() => small.app.close());
    const { s, dm } = await openedOn(small.port);
    await s.hello(dm);
    clock += 60_000;
    // Six pings, each padded to half the bound, 24 KiB in one write, so one read carries three times the bound.
    // Then a message's first fragment and pongs to just under the bound, a margin left for pongs to the server's pings.
    const ping = Buffer.from(`{"t":"ping"}${" ".repeat(SMALL_RECEIVED / 2 - 12 - 8)}`);
    const first = frame(TEXT, Buffer.from("{"), false);
    const pong = frame(PONG, Buffer.alloc(125, 0x70));
    const pongs = Math.floor((SMALL_RECEIVED - 256 - first.length) / pong.length);
    rawOf(s).write(Buffer.concat([...Array.from({ length: 6 }, () => frame(TEXT, ping)), first, ...Array.from({ length: pongs }, () => pong)]));
    await until("a pong", () => s.messages.some((m) => m.t === "pong"));
    await quiet();
    assert.equal(s.messages.filter((m) => m.t === "pong").length, 2, "the six pings were read in one go: the first answered at once, and the last once that answer was written");
    assert.equal(s.ws.readyState, WebSocket.OPEN);
    assert.ok(!log.entries().some((e) => e.msg === "socket received too much" && e.accountId === dm.account), "no whole message counts toward the bound");
    rawOf(s).write(Buffer.concat(Array.from({ length: 3 }, () => pong)));
    assert.equal((await s.closed).code, 1006, "past the bound it is cut");
  });

  test("whole messages pass however many, and a message's second fragment closes 1008, ws's own", async () => {
    const { s, dm } = await opened();
    await s.hello(dm);
    clock += 60_000;
    for (let i = 0; i < 20; i++) s.send({ t: "ping" });
    // The first ping and the latest are answered, and those between as their reads allow.
    await until("the pongs", () => s.messages.filter((m) => m.t === "pong").length >= 2);
    rawOf(s).write(frame(TEXT, Buffer.from('{"t":'), false));
    await quiet();
    assert.equal(s.ws.readyState, WebSocket.OPEN, "one fragment is no violation");
    rawOf(s).write(frame(CONTINUATION, Buffer.from('"pi'), false));
    assert.equal((await s.closed).code, CLOSE.policy);
  });

  test("pings and pongs count in the frame rate: past the burst, a message after them is dropped unread", async () => {
    const { s, dm } = await opened();
    await s.hello(dm);
    // hello took one of the 200. The clock stands still, so nothing refills.
    for (let i = 0; i < 40; i++) s.ws.ping();
    for (let i = 0; i < 159; i++) s.ws.pong();
    s.send("{garbage past the budget, never parsed");
    await quiet();
    assert.equal(s.ws.readyState, WebSocket.OPEN, "the dropped garbage closed nothing");
    clock += 1_000;
    s.send("{garbage read");
    assert.equal((await s.closed).code, CLOSE.violation);
  });
});

describe("received bytes across the server", () => {
  test("the socket whose read takes the sockets past the cap above their floors is cut, logged 1013, no other, and its bytes come back at once", async (t) => {
    const KIB = 1024;
    const capped = await appWith({ cap: 32 * KIB });
    t.after(() => capped.app.close());
    const across = liveOf(capped.app).received;
    const [a, b, c] = [await openedOn(capped.port), await openedOn(capped.port), await openedOn(capped.port)];
    for (const x of [a, b, c]) await x.s.hello(x.dm);
    // Each a message's first fragment, held unfinished: 12 KiB above A's floor of 8, then 22 above B's.
    rawOf(a.s).write(frame(TEXT, Buffer.alloc(20 * KIB, 0x78), false));
    await until("A's bytes", () => across.total >= 12 * KIB);
    rawOf(b.s).write(frame(TEXT, Buffer.alloc(30 * KIB, 0x78), false));
    const cutOff = await Promise.race([b.s.closed, new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000))]);
    assert.equal(cutOff?.code, 1006, "B is cut, with no close frame");
    await until("B's lines", () => log.entries().some((e) => e.msg === "socket closed" && e.accountId === b.dm.account));
    const line = log.entries().find((e) => e.msg === "socket received too much" && e.accountId === b.dm.account);
    assert.equal(line?.cap, "server");
    assert.equal(log.entries().find((e) => e.msg === "socket closed" && e.accountId === b.dm.account)?.closedWith, CLOSE.overloaded);
    assert.ok(across.total >= 12 * KIB && across.total < 13 * KIB, `A's bytes alone are held: ${across.total}`);
    // 17 KiB above C's floor fits beside A's 12.
    rawOf(c.s).write(frame(TEXT, Buffer.alloc(25 * KIB, 0x78), false));
    await until("C's bytes", () => across.total >= 29 * KIB);
    await quiet();
    assert.equal(a.s.ws.readyState, WebSocket.OPEN);
    assert.equal(c.s.ws.readyState, WebSocket.OPEN);
    assert.ok(!log.entries().some((e) => e.msg === "socket received too much" && (e.accountId === a.dm.account || e.accountId === c.dm.account)));
    a.s.ws.terminate();
    c.s.ws.terminate();
    await until("every socket's bytes back", () => across.total === 0);
  });

  test("a socket closing counts none of what it receives in its grace, so no closing socket keeps the cap full", async (t) => {
    const KIB = 1024;
    const other = await appWith({});
    t.after(() => other.app.close());
    const across = liveOf(other.app).received;
    const { campaign, dm } = await member();
    const raw = await rawUpgrade(other.port, livePath(campaign), { cookie: dm.cookie, headers: { "cf-connecting-ip": freshIp() } });
    t.after(() => raw.socket.destroy());
    assert.equal(await raw.status, 101);
    // A frame outside the union: the server closes 4003 and waits its grace for an answer this client never gives.
    raw.socket.write(frame(TEXT, Buffer.from('{"t":"nope"}')));
    await until("closing", () => [...liveOf(other.app).sockets].some((s) => s.closing));
    raw.socket.write(frame(TEXT, Buffer.alloc(30 * KIB, 0x78), false));
    await quiet();
    assert.ok(!raw.isClosed(), "still in its grace");
    assert.equal(across.total, 0, "nothing counted while it closes");
  });

  // Not seen by any test: that a socket the cap cut gives its bytes back at the cut, and not only at its close a moment
  // later. Only a read of another socket between the two would tell, and no test can place one there.

  test("a message's first bytes count with the whole network read they came in, the whole messages before them included, until the next whole message", async (t) => {
    const KIB = 1024;
    const app2 = await appWith({});
    t.after(() => app2.app.close());
    const across = liveOf(app2.app).received;
    const { s, dm } = await openedOn(app2.port);
    await s.hello(dm);
    clock += 60_000;
    // Three pings of 15 KiB and a message's one-byte first fragment in one write, which one network read carries.
    const ping = Buffer.from(`{"t":"ping"}${" ".repeat(15 * KIB - 12)}`);
    rawOf(s).write(Buffer.concat([frame(TEXT, ping), frame(TEXT, ping), frame(TEXT, ping), frame(TEXT, Buffer.from("{"), false)]));
    await until("the pongs", () => s.messages.filter((m) => m.t === "pong").length >= 1);
    await quiet();
    assert.ok(across.total >= 45 * KIB - 8 * KIB, `the read the fragment keeps counts: ${across.total}`);
    s.ws.terminate();
    await until("its bytes back", () => across.total === 0);
  });
});

describe("frames", () => {
  test(`a frame past ${MAX_FRAME_BYTES} bytes closes 1009, and one of exactly that many is read`, async () => {
    const atBound = await opened();
    await atBound.s.hello(atBound.dm);
    // A JSON string of exactly the bound, which the union then refuses: read, so 4003, not 1009.
    atBound.s.send(`"${"x".repeat(MAX_FRAME_BYTES - 2)}"`);
    assert.equal((await atBound.s.closed).code, CLOSE.violation);
    const past = await opened();
    await past.s.hello(past.dm);
    past.s.send(`"${"x".repeat(MAX_FRAME_BYTES - 1)}"`);
    assert.equal((await past.s.closed).code, CLOSE.tooBig);
    // ws sends its own close frame, which the client reads, and stops reading, so the answering close never
    // arrives and the connection reports 1006: the log's `closedWith` keeps the code the server sent.
    await until("the close's line", () => log.entries().some((e) => e.msg === "socket closed" && e.accountId === past.dm.account));
    const line = log.entries().find((e) => e.msg === "socket closed" && e.accountId === past.dm.account)!;
    assert.deepEqual({ code: line.code, closedWith: line.closedWith }, { code: 1006, closedWith: CLOSE.tooBig });
  });

  test("frames are counted before they are parsed: past the burst of 200 a frame is dropped unread, garbage included", async () => {
    const { s, dm } = await opened();
    await s.hello(dm);
    // hello took one of the 200. The clock stands still, so nothing refills.
    for (let i = 0; i < 199; i++) s.send({ t: "ping" });
    s.send("{garbage past the budget, never parsed");
    s.ws.send(Buffer.from([9]));
    await quiet();
    assert.equal(s.ws.readyState, WebSocket.OPEN, "the dropped frames closed nothing");
    // A second later the bucket holds 100 frames again, and garbage is read and closes 4003.
    clock += 1_000;
    s.send("{garbage read");
    assert.equal((await s.closed).code, CLOSE.violation);
  });

  test("pings past 10 a second and a burst of 30 are dropped, unanswered", async () => {
    const { s, dm } = await opened();
    await s.hello(dm);
    clock += 10_000;
    const pongs = () => s.messages.filter((m) => m.t === "pong").length;
    for (let i = 0; i < 30; i++) s.send({ t: "ping" });
    // The first and the latest of the burst are answered, and those between as their reads allow.
    await until("the pongs", () => pongs() >= 2);
    await quiet();
    const answered = pongs();
    assert.ok(answered >= 2 && answered <= 30, `${answered} pongs`);
    // The burst is spent and the clock stands still, so these are dropped before they are read, and none is answered.
    for (let i = 0; i < 10; i++) s.send({ t: "ping" });
    await quiet();
    assert.equal(pongs(), answered);
    assert.equal(s.ws.readyState, WebSocket.OPEN);
    s.ws.close();
  });

  // Every frame past the frame gate is parsed, and in this commit only a
  // ping can be read without closing the socket, so pings pass the ping
  // rate's three times first: the frame rate's own 4008 is
  // server/live/budgets.test.ts's.
  test("past three times the ping rate for 10 seconds ends the socket at once, logged 4008, and the abuse is one line with IDs and no body", async () => {
    for (const [rate, perSecond, frame] of [["other", 35, { t: "ping" }]] as const) {
      const { s, dm } = await opened();
      await s.hello(dm);
      clock += 60_000;
      let closedCode: number | null = null;
      void s.closed.then((c) => (closedCode = c.code));
      for (let second = 0; second < 12 && closedCode === null; second++) {
        for (let i = 0; i < perSecond; i++) {
          clock += Math.floor(1000 / perSecond);
          s.send(frame);
        }
        await quiet();
      }
      // Ended with no close frame, so the client reads 1006, and the server's code is the log's.
      assert.equal((await s.closed).code, 1006, rate);
      await until("the close's line", () => log.entries().some((e) => e.msg === "socket closed" && e.accountId === dm.account));
      const closedLine = log.entries().find((e) => e.msg === "socket closed" && e.accountId === dm.account)!;
      assert.deepEqual({ code: closedLine.code, closedWith: closedLine.closedWith }, { code: 1006, closedWith: CLOSE.abuse }, rate);
      const lines = log.entries().filter((e) => e.msg === "socket abuse" && e.accountId === dm.account);
      assert.equal(lines.length, 1, `${rate}: one line, however many frames came after`);
      const line = lines[0];
      assert.ok(line, rate);
      assert.equal(line.rate, rate);
      assert.deepEqual(Object.keys(line).filter((k) => !["level", "time", "pid", "hostname", "reqId", "msg"].includes(k)).sort(), ["accountId", "campaignId", "rate", "socketId"]);
    }
  });
});

describe("the heartbeat and shutdown", () => {
  test("a socket that does not answer the server's ping is ended at the next", async () => {
    const { campaign, dm } = await member();
    const ws = new WebSocket(`ws://127.0.0.1:${port}${livePath(campaign)}`, { headers: { cookie: dm.cookie, origin: ORIGIN, "cf-connecting-ip": freshIp() }, autoPong: false });
    ws.on("error", () => undefined);
    await new Promise((resolve) => ws.once("open", resolve));
    ws.send(JSON.stringify({ t: "hello", v: 1, session: dm.id, tab: randomUUID() }));
    const started = Date.now();
    const code = await new Promise<number>((resolve) => ws.once("close", (c) => resolve(c)));
    assert.equal(code, 1006, "cut off, with no close frame");
    assert.ok(Date.now() - started >= PING_TEST_MS * 2 - 50);
    await until("the close's line", () => log.entries().some((e) => e.msg === "socket closed" && e.accountId === dm.account));
    const line = log.entries().find((e) => e.msg === "socket closed" && e.accountId === dm.account)!;
    assert.deepEqual({ code: line.code, closedWith: line.closedWith }, { code: 1006, closedWith: null }, "the server chose no code");
  });

  test("pongs that never echo the server's ping keep nothing alive, however many come", async () => {
    const { campaign, dm } = await member();
    const ws = new WebSocket(`ws://127.0.0.1:${port}${livePath(campaign)}`, { headers: { cookie: dm.cookie, origin: ORIGIN, "cf-connecting-ip": freshIp() }, autoPong: false });
    ws.on("error", () => undefined);
    await new Promise((resolve) => ws.once("open", resolve));
    ws.send(JSON.stringify({ t: "hello", v: 1, session: dm.id, tab: randomUUID() }));
    // Unasked pongs, and pongs with a payload of their own, several a ping: a peer that never reads could keep itself open with them.
    const pongs = setInterval(() => {
      ws.pong();
      ws.pong(randomBytes(8));
    }, PING_TEST_MS / 4);
    try {
      const code = await new Promise<number>((resolve) => ws.once("close", (c) => resolve(c)));
      assert.equal(code, 1006, "cut off at the second ping, as one that answers nothing is");
    } finally {
      clearInterval(pongs);
    }
    // The heartbeat chose it, with no code, long before the pongs' own bytes could pass the bound.
    await until("the close's line", () => log.entries().some((e) => e.msg === "socket closed" && e.accountId === dm.account));
    const line = log.entries().find((e) => e.msg === "socket closed" && e.accountId === dm.account)!;
    assert.deepEqual({ code: line.code, closedWith: line.closedWith }, { code: 1006, closedWith: null });
    assert.ok(!log.entries().some((e) => e.msg === "socket received too much" && e.accountId === dm.account));
  });

  test("an echo of the server's ping sent again and again comes off the received bytes once a ping, so its copies still count", async () => {
    const { campaign, dm } = await member();
    const ws = new WebSocket(`ws://127.0.0.1:${port}${livePath(campaign)}`, { headers: { cookie: dm.cookie, origin: ORIGIN, "cf-connecting-ip": freshIp() }, autoPong: false });
    ws.on("error", () => undefined);
    // 600 copies of each echo, the first of which keeps the socket, are 599 counted a ping, past RECEIVED_BYTES within about 16 pings.
    ws.on("ping", (data: Buffer) => {
      for (let i = 0; i < 600; i++) ws.pong(data);
    });
    await new Promise((resolve) => ws.once("open", resolve));
    ws.send(JSON.stringify({ t: "hello", v: 1, session: dm.id, tab: randomUUID() }));
    const code = await Promise.race([
      new Promise<number>((resolve) => ws.once("close", (c) => resolve(c))),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), PING_TEST_MS * 60)),
    ]);
    ws.terminate();
    assert.equal(code, 1006, "cut for the copies' bytes");
    await until("the close's line", () => log.entries().some((e) => e.msg === "socket closed" && e.accountId === dm.account));
    const line = log.entries().find((e) => e.msg === "socket closed" && e.accountId === dm.account)!;
    assert.deepEqual({ code: line.code, closedWith: line.closedWith }, { code: 1006, closedWith: CLOSE.tooBig });
    assert.ok(log.entries().some((e) => e.msg === "socket received too much" && e.accountId === dm.account));
  });

  test("a tab that only answers the server's pings, for more pings than its received bytes' bound of pongs, is never cut for their bytes", async () => {
    // Every 25 ms, since a busy machine missed an answer to pings every 5 ms now and then, and the heartbeat cut the
    // socket for it. Under a bound of 8 KiB, since the real one would take minutes of pings.
    const fast = await buildApp({ config: liveConfig(db.url), pool, log, dist: null, live: { pingMs: 25, received: { socket: SMALL_RECEIVED } } });
    await fast.listen({ port: 0, host: "127.0.0.1" });
    try {
      const { campaign, dm } = await member();
      const s = await openSocket({ port: (fast.server.address() as AddressInfo).port, campaign, cookie: dm.cookie, headers: { "cf-connecting-ip": freshIp() } });
      await s.hello(dm);
      let pings = 0;
      s.ws.on("ping", () => pings++);
      // Each echo is 14 bytes on the wire, so 8 KiB of them is 586.
      await until("700 pings answered", () => pings >= 700 || s.ws.readyState !== WebSocket.OPEN, 60_000);
      const lines = () => log.entries().filter((e) => e.accountId === dm.account && e.msg !== "socket opened").map((e) => `${e.msg} ${e.closedWith ?? ""}`);
      assert.equal(s.ws.readyState, WebSocket.OPEN, `after ${pings} pings: ${lines().join(", ")}`);
      assert.ok(!log.entries().some((e) => e.msg === "socket received too much" && e.accountId === dm.account));
      s.ws.close();
    } finally {
      await fast.close();
    }
  });

  test("the peer's own pings are answered one at a time, the first at once and the latest once that answer is written", async () => {
    const { s, dm } = await opened();
    await s.hello(dm);
    const pongs: string[] = [];
    s.ws.on("pong", (data: Buffer) => pongs.push(data.toString()));
    // Thirty pings in one write are read in one go, so each after the first finds the first's answer on its way, and
    // only the latest of them waits: a peer that pings and never reads holds one answer and one ping.
    rawOf(s).write(Buffer.concat(Array.from({ length: 30 }, (_, i) => frame(PING, Buffer.from(`tab ${i}`)))));
    await until("the answers", () => pongs.length >= 2);
    await quiet();
    assert.deepEqual(pongs, ["tab 0", "tab 29"], "the last ping of the burst is answered (RFC 6455, section 5.5.3)");
    s.ws.ping(Buffer.from("again"));
    await until("the next answer", () => pongs.length === 3);
    assert.equal(pongs[2], "again");
    s.ws.close();
  });

  test("a socket that answers stays open past many pings", async () => {
    const { s, dm } = await opened();
    await s.hello(dm);
    await new Promise((resolve) => setTimeout(resolve, PING_TEST_MS * 4));
    assert.equal(s.ws.readyState, WebSocket.OPEN);
    s.ws.close();
  });

  test("shutdown closes every socket 1012 before the server stops, and logs how many", async () => {
    const other = await buildApp({ config: liveConfig(db.url), pool, log, dist: null });
    await other.listen({ port: 0, host: "127.0.0.1" });
    const otherPort = (other.server.address() as AddressInfo).port;
    const sockets: TestSocket[] = [];
    for (let i = 0; i < 3; i++) {
      const { campaign, dm } = await member();
      const s = await openSocket({ port: otherPort, campaign, cookie: dm.cookie, headers: { "cf-connecting-ip": freshIp() } });
      await s.hello(dm);
      sockets.push(s);
    }
    await other.close();
    for (const s of sockets) assert.equal((await s.closed).code, CLOSE.restarting);
    const line = log.entries().findLast((e) => e.msg === "shutdown: sockets closed");
    assert.equal(line?.sockets, 3);
    assert.equal(liveOf(other).sockets.size, 0);
  });
});
