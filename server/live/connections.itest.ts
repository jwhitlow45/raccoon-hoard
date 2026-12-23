import assert from "node:assert/strict";
import { pbkdf2, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import WebSocket from "ws";
import { buildApp } from "../app.ts";
import { imagePath, type ReadableImage } from "../images/paths.ts";
import { sendImage } from "../images/serve.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { liveConfig, openSocket, signedIn, until, type TestSocket } from "../fixtures/live.ts";
import { freshIp, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { liveOf } from "./socket.ts";

/**
 * The HTTP class (docs/design/m5-coediting.md, section 7, Connections,
 * section 12's Upgrade row, D-261222-44, D-261222-185, D-261222-186,
 * D-261223-104 to 106) on real connections: with the cap saturated, idle
 * ones close first, then connections that never finished their headers,
 * then the oldest request of the address holding the most, at any age,
 * and with every address holding one the new connection is refused until
 * the oldest request is past the patience. Existing WebSockets stay
 * untouched, an answer under its speed floor closes and one read steadily
 * never does, a request sent before
 * the previous answer waits for it and a second one never runs, an image's
 * next request sent the moment its last byte arrives runs, an image's
 * answer ends at the file's size when it began, and answers
 * waiting on slow readers past the cap close the connection holding the
 * most. The app's caps and times
 * here are small, so a few connections fill them. The rule's every case
 * is in connections.test.ts.
 */

const CAP = 4;
const ANSWER_CAP = 4 * 1024 * 1024;
const BIG = 3 * 1024 * 1024;
/** The tests' stand-ins for the 5 seconds a request may wait and the 30 seconds an answer is timed over. */
const PATIENCE_MS = 1_500;
// Long enough that the slow readers below, paused for a moment, are judged by the answers' cap alone.
const SPEED_WINDOW_MS = 3_000;
let counted = 0;
let imageDir: string;
/** Two images as a read under I would give them, one of 200 KiB and one empty, for the image route below. */
const IMAGE = { campaignId: randomUUID(), id: randomUUID(), pipeline: 1, phone: false } as unknown as ReadableImage;
const EMPTY = { campaignId: randomUUID(), id: randomUUID(), pipeline: 1, phone: false } as unknown as ReadableImage;
/** An image whose file a test writes, then lengthens while its answer streams. */
const GROWN = { campaignId: randomUUID(), id: randomUUID(), pipeline: 1, phone: false } as unknown as ReadableImage;
const IMAGE_BYTES = 200 * 1024;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let port: number;
const log = new LogCapture();

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({ config: liveConfig(db.url), pool, log, dist: null, connections: { cap: CAP, answerCap: ANSWER_CAP, patienceMs: PATIENCE_MS, speedWindowMs: SPEED_WINDOW_MS } });
  // A JSON answer as large as a full page's, for the slow readers.
  const body = JSON.stringify({ text: "x".repeat(BIG) });
  app.get("/api/test-big", async (_req, reply) => reply.type("application/json").send(body));
  // A streamed answer, as a file of the build or an image is sent.
  app.get("/api/test-stream", async (_req, reply) => reply.type("application/octet-stream").send(Readable.from((function* () {
    for (let i = 0; i < BIG / 65_536; i++) yield Buffer.alloc(65_536, 0x61);
  })())));
  app.post("/api/test-upload", async () => ({ ok: true }));
  imageDir = mkdtempSync(join(tmpdir(), "hoard-connections-"));
  for (const [image, bytes] of [[IMAGE, IMAGE_BYTES], [EMPTY, 0]] as const) {
    const path = imagePath(imageDir, image, "full");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.alloc(bytes, 0x61));
  }
  // The image route's own sending, from the file, as an image read answers.
  app.get("/api/test-image/:which", async (req, reply) => sendImage(reply, imageDir, { empty: EMPTY, grown: GROWN }[(req.params as { which: string }).which] ?? IMAGE, "full", { previewed: false, head: false }));
  app.post("/api/test-save", async () => {
    counted++;
    return { saved: true };
  });
  app.get("/api/test-count", async () => {
    counted++;
    return { ok: true };
  });
  // A connection the server let go of while it read the request, as the cap's closing does.
  app.server.prependListener("request", (req) => {
    if (req.headers["x-test-cut"]) req.socket.destroy();
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

after(async () => {
  if (imageDir) rmSync(imageDir, { recursive: true, force: true });
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

/** A raw connection, open once the server accepted it, with whether and when the server closed it. */
async function connect(): Promise<{ socket: net.Socket; closed: Promise<void>; isClosed: () => boolean }> {
  const socket = net.connect(port, "127.0.0.1");
  socket.on("error", () => undefined);
  let closedFlag = false;
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => {
      closedFlag = true;
      resolve();
    }),
  );
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  return { socket, closed, isClosed: () => closedFlag };
}

/** A keep-alive connection that asked once and was answered, so it waits idle. */
async function idleConnection(): Promise<Awaited<ReturnType<typeof connect>>> {
  const c = await connect();
  const answered = new Promise<void>((resolve, reject) => {
    let seen = "";
    c.socket.on("data", (b: Buffer) => {
      seen += b.toString("latin1");
      if (seen.includes("\r\n\r\n") && seen.includes('"status"')) resolve();
    });
    // A connection refused at accept fails here at once, not at the test's timeout.
    c.socket.once("close", () => reject(new Error("the server closed the connection before its answer")));
  });
  c.socket.write(`GET /healthz HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`);
  await answered;
  return c;
}

/** A connection that sent part of its headers and nothing more. */
async function slowConnection(): Promise<Awaited<ReturnType<typeof connect>>> {
  const c = await connect();
  c.socket.write("GET /healthz HTTP/1.1\r\nhost: 12");
  return c;
}

/** A request from `address` whose headers arrived whole, and whose body never comes. */
async function slowUpload(address: string): Promise<Awaited<ReturnType<typeof connect>>> {
  const c = await connect();
  c.socket.write(`POST /api/test-upload HTTP/1.1\r\nhost: 127.0.0.1\r\ncf-connecting-ip: ${address}\r\nsec-fetch-site: same-origin\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{`);
  return c;
}

/** `GET /healthz` from `address` on a connection of its own: its status, or 0 when the connection closed unanswered. */
async function healthz(address: string): Promise<number> {
  const c = await connect().catch(() => null);
  if (!c) return 0;
  const status = new Promise<number>((resolve) => {
    let seen = "";
    c.socket.on("data", (b: Buffer) => {
      seen += b.toString("latin1");
      const line = /^HTTP\/1\.1 (\d{3})/.exec(seen);
      if (line && seen.includes("\r\n\r\n")) resolve(Number(line[1]));
    });
    void c.closed.then(() => resolve(0));
  });
  c.socket.write(`GET /healthz HTTP/1.1\r\nhost: 127.0.0.1\r\ncf-connecting-ip: ${address}\r\n\r\n`);
  const answer = await status;
  c.socket.destroy();
  return answer;
}

/**
 * The answers on a connection, one at a time, each whole as soon as its
 * last byte by `content-length` arrives, so the next request can go at that
 * very moment, as a browser's does.
 */
function reader(socket: net.Socket): { next(): Promise<{ status: number; body: Buffer }> } {
  let buffered = Buffer.alloc(0);
  let waiting: (() => void) | null = null;
  socket.on("data", (b: Buffer) => {
    buffered = Buffer.concat([buffered, b]);
    waiting?.();
  });
  socket.once("close", () => waiting?.());
  return {
    async next() {
      for (;;) {
        const end = buffered.indexOf("\r\n\r\n");
        if (end >= 0) {
          const head = buffered.subarray(0, end).toString("latin1");
          const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? "0");
          if (buffered.length >= end + 4 + length) {
            const body = buffered.subarray(end + 4, end + 4 + length);
            buffered = buffered.subarray(end + 4 + length);
            return { status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]), body };
          }
        }
        if (socket.destroyed) throw new Error("the server closed the connection before the answer was whole");
        await new Promise<void>((resolve) => (waiting = resolve));
        waiting = null;
      }
    },
  };
}

/** A moment for the server to read what was sent. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

async function liveSocket(): Promise<TestSocket> {
  const dm = await signedIn(owner);
  const campaign = await seedCampaign(owner, [[dm.account, "dm"]]);
  const s = await openSocket({ port, campaign, cookie: dm.cookie, headers: { "cf-connecting-ip": freshIp() } });
  await s.hello(dm);
  return s;
}

describe("the HTTP class", () => {
  test("idle connections close first, oldest first, existing WebSockets untouched", async () => {
    const ws = await liveSocket();
    await until("the class holds nothing", () => liveOf(app).connections.size === 0);
    const idle = [];
    for (let i = 0; i < CAP; i++) idle.push(await idleConnection());
    const newcomer = await idleConnection();
    await idle[0]!.closed;
    assert.ok(!idle[1]!.isClosed() && !newcomer.isClosed());
    ws.send({ t: "ping" });
    await ws.next("pong");
    for (const c of [...idle, newcomer]) c.socket.destroy();
    ws.ws.close();
  });

  test("connections that never finish their headers: the oldest closes for a new one, an upgrade included, and the WebSocket already open never notices", async () => {
    const ws = await liveSocket();
    await until("the class holds nothing", () => liveOf(app).connections.size === 0);
    const slow = [];
    for (let i = 0; i < CAP; i++) slow.push(await slowConnection());
    const dm = await signedIn(owner);
    const campaign = await seedCampaign(owner, [[dm.account, "dm"]]);
    const s = await openSocket({ port, campaign, cookie: dm.cookie, headers: { "cf-connecting-ip": freshIp() } });
    await s.hello(dm);
    await slow[0]!.closed;
    assert.ok(slow.slice(1).every((c) => !c.isClosed()), "only the oldest closed");
    ws.send({ t: "ping" });
    await ws.next("pong");
    for (const c of slow) c.socket.destroy();
    for (const x of [s, ws]) x.ws.close();
  });

  test("one address holding every slot with uploads whose bodies never come loses its oldest to another address, at any age", async () => {
    await until("the class holds nothing", () => liveOf(app).connections.size === 0);
    const uploads = [];
    for (let i = 0; i < CAP; i++) uploads.push(await slowUpload("198.51.100.1"));
    await settled();
    assert.equal(await healthz("198.51.100.2"), 200);
    await uploads[0]!.closed;
    assert.ok(uploads.slice(1).every((c) => !c.isClosed()), "only the oldest closed");
    for (const c of uploads) c.socket.destroy();
  });

  test("one address holding every slot with streamed answers it never reads loses its oldest the same way", async () => {
    await until("the class holds nothing", () => liveOf(app).connections.size === 0);
    const readers = [];
    for (let i = 0; i < CAP; i++) {
      const c = await connect();
      c.socket.pause();
      c.socket.write(`GET /api/test-stream HTTP/1.1\r\nhost: 127.0.0.1\r\ncf-connecting-ip: 198.51.100.3\r\n\r\n`);
      readers.push(c);
    }
    await settled();
    assert.equal(await healthz("198.51.100.4"), 200);
    for (const c of readers) c.socket.resume();
    await readers[0]!.closed;
    for (const c of readers) c.socket.destroy();
  });

  test("with every address holding one request, a new connection is refused until the oldest is past the patience, then that one closes", async () => {
    await until("the class holds nothing", () => liveOf(app).connections.size === 0);
    const uploads = [];
    for (let i = 0; i < CAP; i++) uploads.push(await slowUpload(`198.51.100.${10 + i}`));
    await settled();
    assert.equal(await healthz("198.51.100.20"), 0, "refused at accept");
    await new Promise((resolve) => setTimeout(resolve, PATIENCE_MS));
    assert.equal(await healthz("198.51.100.21"), 200);
    await uploads[0]!.closed;
    for (const c of uploads) c.socket.destroy();
  });

  test("an IPv6 address counts by its /56 for this rule", async () => {
    await until("the class holds nothing", () => liveOf(app).connections.size === 0);
    const uploads = [await slowUpload("198.51.100.30"), await slowUpload("2001:db8:1:100::1"), await slowUpload("198.51.100.31"), await slowUpload("2001:db8:1:1ff::2")];
    await settled();
    assert.equal(await healthz("198.51.100.32"), 200);
    await uploads[1]!.closed;
    assert.ok(!uploads[0]!.isClosed() && !uploads[2]!.isClosed() && !uploads[3]!.isClosed());
    for (const c of uploads) c.socket.destroy();
  });

  test("an upgraded connection leaves the class: more WebSockets than the cap stay open beside it", async () => {
    const sockets: TestSocket[] = [];
    for (let i = 0; i < CAP + 3; i++) sockets.push(await liveSocket());
    const idle = await idleConnection();
    for (const s of sockets) {
      s.send({ t: "ping" });
      await s.next("pong");
    }
    idle.socket.destroy();
    for (const s of sockets) s.ws.close();
  });
});

describe("an answer's speed", () => {
  test("an answer that moves less than its floor in the window with bytes still waiting closes, and one that is read never does", async () => {
    await until("the class holds nothing", () => liveOf(app).connections.size === 0);
    const stuck = await connect();
    stuck.socket.pause();
    stuck.socket.write(`GET /api/test-stream HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`);
    // A reader that reads gets its whole answer meanwhile, on a connection that then closes, so the class empties for the next test.
    const reader = await connect();
    let read = 0;
    reader.socket.on("data", (b: Buffer) => (read += b.length));
    reader.socket.write(`GET /api/test-stream HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\n\r\n`);
    await reader.closed;
    assert.ok(read > BIG, "the reader that reads got its whole answer");
    await new Promise((resolve) => setTimeout(resolve, 2 * SPEED_WINDOW_MS));
    let received = 0;
    stuck.socket.on("data", (b: Buffer) => (received += b.length));
    // A paused connection hears of its close only once it reads again.
    stuck.socket.resume();
    const closedInTime = await Promise.race([stuck.closed.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2 * SPEED_WINDOW_MS))]);
    assert.ok(closedInTime, "the stuck answer's connection closed");
    assert.ok(received < BIG, "and its answer was cut short");
    assert.ok(log.entries().some((e) => e.msg === "slow answers closed" && e.cap === "speed"));
  });
});

describe("a steady reader of a large answer", () => {
  test("taking one large JSON answer steadily, well above the floor, is never cut, though the answer is one write that ends only at its last byte", async () => {
    await until("the class holds nothing", () => liveOf(app).connections.size === 0);
    const cutBefore = log.entries().filter((e) => e.msg === "slow answers closed").length;
    const c = await connect();
    let read = 0;
    let thisTick = 0;
    // 64 KiB each 250 ms, 256 KiB a second, eight times the floor's 32 KiB a window, so the answer takes several windows.
    c.socket.on("data", (b: Buffer) => {
      read += b.length;
      thisTick += b.length;
      if (thisTick >= 64 * 1024) c.socket.pause();
    });
    const pace = setInterval(() => {
      thisTick = 0;
      c.socket.resume();
    }, 250);
    try {
      c.socket.write(`GET /api/test-big HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`);
      await until("the whole answer", () => read > BIG || c.isClosed(), 60_000);
      assert.equal(c.isClosed(), false, "the steady reader's connection was not cut");
      assert.ok(read > BIG);
      assert.equal(log.entries().filter((e) => e.msg === "slow answers closed").length, cutBefore);
    } finally {
      clearInterval(pace);
      c.socket.destroy();
    }
  });
});

describe("one request at a time on a connection", () => {
  test("a request sent before the first one's answer waits for it and runs, a third never does, and the connection closes once the second answer is out", async () => {
    await until("the class holds nothing", () => liveOf(app).connections.size === 0);
    const before = counted;
    const two = await connect();
    let seen = "";
    two.socket.on("data", (b: Buffer) => (seen += b.toString("latin1")));
    two.socket.write(`GET /api/test-count HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\nGET /api/test-count HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`);
    await until("both answers", () => seen.match(/HTTP\/1\.1 200/g)?.length === 2);
    await settled();
    assert.equal(counted - before, 2, "both handlers ran, one after the other");
    assert.equal(two.isClosed(), false, "and the connection stays");
    two.socket.destroy();

    const three = await connect();
    seen = "";
    three.socket.on("data", (b: Buffer) => (seen += b.toString("latin1")));
    three.socket.write(`GET /api/test-count HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`.repeat(3));
    await three.closed;
    assert.equal(counted - before, 4, "the third handler never ran");
    assert.equal(seen.match(/HTTP\/1\.1 200/g)?.length, 2, "two answers");
  });

  test("an image's next request sent the moment its last byte arrives runs, with the thread pool busy, and so does a save after it", async () => {
    await until("the class holds nothing", () => liveOf(app).connections.size === 0);
    // Four long hashes at a time hold every thread of libuv's pool, which reads the image files.
    let busy = true;
    const hashes: Array<Promise<void>> = [];
    const hash = (): Promise<void> => new Promise<void>((resolve) => pbkdf2("x", "y", 400_000, 32, "sha256", () => resolve())).then(() => (busy ? hash() : undefined));
    for (let i = 0; i < 4; i++) hashes.push(hash());
    try {
      const c = await connect();
      const answers = reader(c.socket);
      for (let i = 0; i < 12; i++) {
        const which = i % 4 === 3 ? "empty" : "full";
        c.socket.write(`GET /api/test-image/${which} HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`);
        const answer = await answers.next();
        assert.equal(answer.status, 200, `image ${i}`);
        assert.equal(answer.body.length, which === "empty" ? 0 : IMAGE_BYTES);
      }
      const before = counted;
      c.socket.write(`POST /api/test-save HTTP/1.1\r\nhost: 127.0.0.1\r\nsec-fetch-site: same-origin\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}`);
      const saved = await answers.next();
      assert.equal(saved.status, 200);
      assert.deepEqual(JSON.parse(saved.body.toString()), { saved: true });
      assert.equal(counted - before, 1);
      assert.equal(c.isClosed(), false);
      c.socket.destroy();
    } finally {
      busy = false;
      await Promise.all(hashes);
    }
  });

  test("an image's answer ends at the file's size when it began, with no read past it, so a file that grows meanwhile adds nothing", async () => {
    await until("the class holds nothing", () => liveOf(app).connections.size === 0);
    const path = imagePath(imageDir, GROWN, "full");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.alloc(IMAGE_BYTES, 0x61));
    // The pool's threads busy, so the file's reads wait, and it grows long before the last of them.
    let busy = true;
    const hashes: Array<Promise<void>> = [];
    const hash = (): Promise<void> => new Promise<void>((resolve) => pbkdf2("x", "y", 400_000, 32, "sha256", () => resolve())).then(() => (busy ? hash() : undefined));
    for (let i = 0; i < 4; i++) hashes.push(hash());
    try {
      const c = await connect();
      const answers = reader(c.socket);
      const begun = new Promise<void>((resolve) => c.socket.once("data", () => resolve()));
      c.socket.write(`GET /api/test-image/grown HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`);
      await begun;
      appendFileSync(path, Buffer.alloc(4096, 0x62));
      const answer = await answers.next();
      assert.equal(answer.status, 200);
      assert.equal(answer.body.length, IMAGE_BYTES);
      assert.equal(answer.body.indexOf(0x62), -1);
      // A read past the end would have sent the new bytes after the answer, where the next answer's head should be.
      c.socket.write(`POST /api/test-save HTTP/1.1\r\nhost: 127.0.0.1\r\nsec-fetch-site: same-origin\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}`);
      const saved = await answers.next();
      assert.equal(saved.status, 200, "the next answer starts where the image's ended");
      assert.deepEqual(JSON.parse(saved.body.toString()), { saved: true });
      c.socket.destroy();
    } finally {
      busy = false;
      await Promise.all(hashes);
    }
  });

  test("a request whose connection is already gone never runs, nor one read with it", async () => {
    await until("the class holds nothing", () => liveOf(app).connections.size === 0);
    const before = counted;
    const c = await connect();
    c.socket.write(`GET /api/test-count HTTP/1.1\r\nhost: 127.0.0.1\r\nx-test-cut: 1\r\n\r\nGET /api/test-count HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`);
    await c.closed;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(counted - before, 0);
  });
});

describe("answers waiting on slow readers", () => {
  test("past the cap across the server the connection holding the most closes, and a reader that reads gets its whole answer", async () => {
    // Two readers that read nothing each hold most of a 3 MiB answer: together they pass 4 MiB.
    const readers = [];
    for (let i = 0; i < 2; i++) {
      const c = await connect();
      c.socket.pause();
      c.socket.write(`GET /api/test-big HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`);
      readers.push(c);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await until("the overload", () => log.entries().some((e) => e.msg === "server overload" && e.cap === "answers"));
    const line = log.entries().find((e) => e.msg === "server overload" && e.cap === "answers");
    assert.ok(line && (line.bytes as number) > ANSWER_CAP);
    // A paused socket hears of its close only once it reads again.
    let received = [0, 0];
    readers.forEach((r, i) => r.socket.on("data", (b: Buffer) => (received[i]! += b.length)));
    for (const r of readers) r.socket.resume();
    await Promise.race(readers.map((r) => r.closed));
    await until("the other's whole answer", () => received.some((n) => n > BIG));
    assert.equal(readers.filter((r) => r.isClosed()).length, 1, "one of the two closed, the other kept its connection");
    received = [0, 0];
    for (const r of readers) r.socket.destroy();
    // A reader that reads is never closed: its bytes reach the kernel as fast as it takes them.
    const res = await fetch(`http://127.0.0.1:${port}/api/test-big`);
    assert.equal((await res.text()).length, BIG + 11);
  });
});
