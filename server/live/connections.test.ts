import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect as connectTcp, type AddressInfo, type Socket } from "node:net";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { flushedOf, HttpConnections } from "./connections.ts";

/**
 * The HTTP class's rule at its cap (docs/design/m5-coediting.md, section 7,
 * Connections), driven through the server's own events on stand-in
 * connections with a clock the test moves: the attacks a review measured,
 * each from addresses that hold every slot, and what a new connection
 * closes or is refused. Then an answer's speed floor, the backstop on an
 * upgrade that never becomes a socket, and requests sent before the
 * previous one's answer.
 */

const CAP = 64;
const PATIENCE_MS = 5_000;
const WINDOW_MS = 30_000;
const KIB = 1024;

class FakeSocket extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  writableLength = 0;
  bytesWritten = 0;
  /** Node's libuv handle, or none, as for a socket whose handle has gone. */
  _handle: { bytesWritten: number; writeQueueSize: number } | null = null;
  remoteAddress = "127.0.0.1";
  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    queueMicrotask(() => this.emit("close"));
    return this;
  }
}

class FakeResponse extends EventEmitter {
  readonly socket: FakeSocket | null;
  constructor(socket: FakeSocket | null) {
    super();
    this.socket = socket;
  }
}

type Conn = {
  socket: FakeSocket;
  /** A request from `address` whose headers arrived whole, with the function that ends its answer. */
  ask(address: string): { req: IncomingMessage; answer(): void };
  upgrade(address: string): IncomingMessage;
};

let clock = 0;
let server: EventEmitter;
let http: HttpConnections;
let lines: Array<{ fields: Record<string, unknown>; msg: string }>;

beforeEach(() => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  clock = 1_000_000;
  server = new EventEmitter();
  lines = [];
  http = new HttpConnections({
    cap: CAP,
    log: { warn: (fields, msg) => lines.push({ fields, msg }) },
    now: () => clock,
    addressOf: (req) => req.headers["cf-connecting-ip"] as string,
  });
  http.attach(server as unknown as Server);
});

afterEach(() => {
  server.emit("close");
  mock.timers.reset();
});

/** Moves the clock and the timers together. */
async function advance(ms: number): Promise<void> {
  clock += ms;
  mock.timers.tick(ms);
  await new Promise<void>((resolve) => queueMicrotask(resolve));
}

function connect(): Conn {
  const socket = new FakeSocket();
  server.emit("connection", socket);
  const conn: Conn = {
    socket,
    ask(address) {
      const req = { socket, headers: { "cf-connecting-ip": address } } as unknown as IncomingMessage;
      const res = new FakeResponse(socket);
      server.emit("request", req, res);
      return {
        req,
        answer() {
          res.emit("finish");
          res.emit("close");
        },
      };
    },
    upgrade(address) {
      const req = { socket, headers: { "cf-connecting-ip": address } } as unknown as IncomingMessage;
      server.emit("upgrade", req, socket, Buffer.alloc(0));
      return req;
    },
  };
  return conn;
}

/** Fills every slot with requests held from `addresses` in turn, a millisecond apart. */
async function fill(addresses: string[]): Promise<Conn[]> {
  const conns: Conn[] = [];
  for (let i = 0; i < CAP; i++) {
    const c = connect();
    c.ask(addresses[i % addresses.length]!);
    conns.push(c);
    await advance(1);
  }
  return conns;
}

const addresses = (n: number, base = 1) => Array.from({ length: n }, (_, i) => `203.0.113.${base + i}`);

describe("at the cap, a new connection", () => {
  test("closes the connection idle the longest before any with a request", async () => {
    const conns: Conn[] = [];
    for (let i = 0; i < CAP - 1; i++) {
      const c = connect();
      c.ask(addresses(4)[i % 4]!);
      conns.push(c);
      await advance(1);
    }
    const idle = connect();
    idle.ask("198.51.100.1").answer();
    await advance(1);
    const honest = connect();
    await advance(1);
    assert.ok(idle.socket.destroyed);
    assert.ok(!honest.socket.destroyed);
    assert.ok(conns.every((c) => !c.socket.destroyed));
  });

  test("4 addresses holding 16 each: the oldest request of the one holding the most goes, at any age", async () => {
    const conns = await fill(addresses(4));
    const honest = connect();
    await advance(1);
    assert.ok(!honest.socket.destroyed, "the new connection is kept");
    assert.deepEqual(conns.map((c, i) => (c.socket.destroyed ? i : -1)).filter((i) => i >= 0), [0]);
  });

  test("16 addresses holding 4 each lose one the same way", async () => {
    const conns = await fill(addresses(16));
    const honest = connect();
    await advance(1);
    assert.ok(!honest.socket.destroyed);
    assert.equal(conns.filter((c) => c.socket.destroyed).length, 1);
  });

  for (const n of [1, 8]) {
    test(`${n} address${n === 1 ? "" : "es"} letting go of each request at 4.5 seconds and asking again lose one all the same`, async () => {
      const from = addresses(n);
      const conns: Conn[] = [];
      const answers: Array<() => void> = [];
      for (let i = 0; i < CAP; i++) {
        const c = connect();
        answers.push(c.ask(from[i % n]!).answer);
        conns.push(c);
      }
      for (let round = 0; round < 3; round++) {
        await advance(4_500);
        for (let i = 0; i < CAP; i++) {
          answers[i]!();
          answers[i] = conns[i]!.ask(from[i % n]!).answer;
        }
      }
      const honest = connect();
      await advance(1);
      assert.ok(!honest.socket.destroyed, "the new connection is kept");
      assert.equal(conns.filter((c) => c.socket.destroyed).length, 1);
    });
  }

  test("64 addresses holding one each: refused while every request is under 5 seconds, then the oldest goes", async () => {
    const conns = await fill(addresses(64));
    const early = connect();
    await advance(1);
    assert.ok(early.socket.destroyed, "refused at accept");
    assert.ok(conns.every((c) => !c.socket.destroyed));
    assert.ok(lines.some((l) => l.msg === "server overload" && l.fields.cap === "http"));
    await advance(PATIENCE_MS);
    const later = connect();
    await advance(1);
    assert.ok(!later.socket.destroyed);
    assert.deepEqual(conns.map((c, i) => (c.socket.destroyed ? i : -1)).filter((i) => i >= 0), [0]);
  });

  test("connections that never finish their headers count as one address, so the oldest goes at once, and past 5 seconds before any request", async () => {
    const stalled: Conn[] = [];
    for (let i = 0; i < CAP; i++) {
      stalled.push(connect());
      await advance(1);
    }
    connect();
    await advance(1);
    assert.ok(stalled[0]!.socket.destroyed);
    // Past the patience, one that never sent a whole request goes before a request of the address holding the most.
    for (let i = 1; i < 40; i++) {
      stalled[i]!.socket.destroy();
    }
    await advance(1);
    const asked: Conn[] = [];
    for (let i = 0; i < 39; i++) {
      const c = connect();
      c.ask("203.0.113.9");
      asked.push(c);
    }
    await advance(PATIENCE_MS);
    connect();
    await advance(1);
    assert.ok(stalled[40]!.socket.destroyed);
    assert.ok(asked.every((c) => !c.socket.destroyed));
  });

  test("an IPv6 address counts by its /56", async () => {
    const from = ["2001:db8:1:100::1", "2001:db8:1:1ff::2", "203.0.113.1", "2001:db8:1:200::1"];
    const conns: Conn[] = [];
    for (let i = 0; i < CAP; i++) {
      const c = connect();
      // The /56 2001:db8:1:100::/56 holds two of every four, more than any other.
      c.ask(from[i % 4]!);
      conns.push(c);
      await advance(1);
    }
    connect();
    await advance(1);
    assert.deepEqual(conns.map((c, i) => (c.socket.destroyed ? i : -1)).filter((i) => i >= 0), [0]);
  });

  test("an upgrade counts as its address's request", async () => {
    const conns: Conn[] = [];
    for (let i = 0; i < CAP; i++) {
      const c = connect();
      if (i < 2) c.upgrade("203.0.113.200");
      else c.ask(`198.51.100.${i}`);
      conns.push(c);
      await advance(1);
    }
    connect();
    await advance(1);
    assert.deepEqual(conns.map((c, i) => (c.socket.destroyed ? i : -1)).filter((i) => i >= 0), [0]);
  });
});

describe("an answer's speed", () => {
  test("bytes waiting that moved less than 32 KiB in 30 seconds close the connection, and an answer that moves, or has nothing waiting, stays", async () => {
    const stuck = connect();
    stuck.ask("203.0.113.1");
    const moving = connect();
    moving.ask("203.0.113.2");
    const waiting = connect();
    waiting.ask("203.0.113.3");
    for (const c of [stuck, moving]) {
      c.socket.writableLength = 200 * KIB;
      c.socket.bytesWritten = 400 * KIB;
    }
    for (let t = 0; t < WINDOW_MS * 2; t += 1_000) {
      await advance(1_000);
      // A byte a second does not help, and 2 KiB a second is past the floor.
      stuck.socket.bytesWritten += 1;
      moving.socket.bytesWritten += 2 * KIB;
    }
    assert.ok(stuck.socket.destroyed);
    assert.ok(!moving.socket.destroyed);
    assert.ok(!waiting.socket.destroyed, "a request whose route has not answered yet is no slow reader");
    assert.ok(lines.some((l) => l.fields.cap === "speed"));
  });

  test("a steady reader of one large write is judged by what left the process, and one that stops is closed", async () => {
    const steady = connect();
    steady.ask("203.0.113.1");
    const stopped = connect();
    stopped.ask("203.0.113.2");
    // One write of 3 MiB still in flight: the socket's own count stays put until it is done.
    for (const c of [steady, stopped]) {
      c.socket.writableLength = 3 * 1024 * KIB;
      c.socket.bytesWritten = 3 * 1024 * KIB;
      c.socket._handle = { bytesWritten: 3 * 1024 * KIB, writeQueueSize: 3 * 1024 * KIB };
    }
    for (let t = 0; t < WINDOW_MS * 2; t += 1_000) {
      await advance(1_000);
      steady.socket._handle!.writeQueueSize -= 2 * KIB;
    }
    assert.ok(!steady.socket.destroyed, "2 KiB a second into the kernel is past the floor");
    assert.ok(stopped.socket.destroyed);
  });

  test("Node's socket handle still holds the fields that say what left the process", async () => {
    // If this fails, a Node release renamed or dropped them: the speed floor then falls back to the count that cuts a steady reader of a large answer.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const accepted = new Promise<Socket>((resolve) => server.once("connection", resolve));
    const client = connectTcp((server.address() as AddressInfo).port, "127.0.0.1");
    try {
      const socket = await accepted;
      const handle = (socket as unknown as { _handle?: { bytesWritten?: unknown; writeQueueSize?: unknown } })._handle;
      assert.equal(typeof handle?.bytesWritten, "number");
      assert.equal(typeof handle?.writeQueueSize, "number");
      socket.write(Buffer.alloc(1024));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(flushedOf(socket), 1024);
    } finally {
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("an upgrade that never becomes a socket", () => {
  test("is cut 15 seconds after it began, and one that became a socket is not", async () => {
    const lost = connect();
    lost.upgrade("203.0.113.1");
    const opened = connect();
    opened.upgrade("203.0.113.2");
    http.upgraded(opened.socket as never);
    await advance(14_999);
    assert.ok(!lost.socket.destroyed);
    await advance(1);
    assert.ok(lost.socket.destroyed);
    assert.ok(!opened.socket.destroyed);
    assert.equal(http.size, 0);
  });

  test("is cut when its client ends its side, and one that became a socket is left to ws", async () => {
    const ended = connect();
    ended.upgrade("203.0.113.1");
    const opened = connect();
    opened.upgrade("203.0.113.2");
    http.upgraded(opened.socket as never);
    ended.socket.emit("end");
    opened.socket.emit("end");
    await advance(1);
    assert.ok(ended.socket.destroyed);
    assert.ok(!opened.socket.destroyed);
  });
});

describe("one request at a time on a connection", () => {
  test("a request sent before the previous one's answer waits for it and then runs, and the connection stays", async () => {
    const c = connect();
    const first = c.ask("203.0.113.1");
    assert.equal(http.turn(first.req), undefined);
    const second = c.ask("203.0.113.1");
    let started = false;
    void http.turn(second.req)!.then(() => (started = true));
    await advance(1);
    assert.equal(started, false, "its route waits for the answer in flight");
    first.answer();
    await advance(1);
    assert.equal(started, true);
    assert.ok(!http.drops(second.req));
    second.answer();
    await advance(1);
    assert.ok(!c.socket.destroyed);
  });

  test("a second request sent before the answer is dropped, and the connection closes once the waiting one's answer is out", async () => {
    const c = connect();
    const first = c.ask("203.0.113.1");
    const second = c.ask("203.0.113.1");
    const third = c.ask("203.0.113.1");
    assert.ok(http.drops(third.req));
    first.answer();
    await advance(1);
    assert.ok(!c.socket.destroyed, "the waiting request is still served");
    assert.ok(!http.drops(second.req));
    second.answer();
    await advance(1);
    assert.ok(c.socket.destroyed);
  });

  test("a waiting request whose connection ends before the answer is out is dropped, not run", async () => {
    const c = connect();
    c.ask("203.0.113.1");
    const second = c.ask("203.0.113.1");
    const turn = http.turn(second.req)!;
    c.socket.destroy();
    await turn;
    assert.ok(http.drops(second.req));
  });

  test("a waiting request whose connection the answer before it ended, as with Connection: close, is dropped, not run (M5A1-OPUS-28)", async () => {
    const c = connect();
    const first = c.ask("203.0.113.1");
    const second = c.ask("203.0.113.1");
    const turn = http.turn(second.req)!;
    assert.ok(!http.drops(second.req), "it waits while the connection stays");
    c.socket.writableEnded = true;
    first.answer();
    await turn;
    assert.ok(http.drops(second.req), "its answer could never go out");
    // Node can still hand over a request read in the same bytes: it is dropped at once, never set to wait on a connection that is ending.
    const later = c.ask("203.0.113.1");
    assert.equal(http.turn(later.req), undefined);
    assert.ok(http.drops(later.req));
    const third = connect();
    third.socket.writableEnded = true;
    assert.ok(http.drops(third.ask("203.0.113.1").req), "a request on an ending connection is dropped at once too");
  });

  test("an upgrade sent before the answer never waits", async () => {
    const c = connect();
    const first = c.ask("203.0.113.1");
    const upgrade = c.upgrade("203.0.113.1");
    assert.ok(http.drops(upgrade));
    first.answer();
    await advance(1);
    assert.ok(c.socket.destroyed);
  });

  test("a request whose connection is gone is dropped", async () => {
    const c = connect();
    c.socket.destroyed = true;
    assert.ok(http.drops(c.ask("203.0.113.1").req));
  });
});
