import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import WebSocket from "ws";
import { buildApp } from "../app.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { liveConfig, openSocket, signedIn, until, type TestSocket } from "../fixtures/live.ts";
import { freshIp, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { liveOf } from "./socket.ts";

/**
 * The HTTP class (docs/design/m5-coediting.md, section 7, Connections,
 * section 12's Upgrade row, D-261222-44, D-261222-185, D-261222-186): with
 * the cap saturated by idle and slow connections, idle ones close first,
 * existing WebSockets stay untouched, an upgrade succeeds once a slot
 * frees, excess connections are refused at accept, and answers waiting on
 * slow readers past the cap close the connection holding the most. The
 * app's caps here are small, so a few connections fill them.
 */

const CAP = 4;
const ANSWER_CAP = 4 * 1024 * 1024;
const BIG = 3 * 1024 * 1024;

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
  app = await buildApp({ config: liveConfig(db.url), pool, log, dist: null, connections: { cap: CAP, answerCap: ANSWER_CAP } });
  // A JSON answer as large as a full page's, for the slow readers.
  const body = JSON.stringify({ text: "x".repeat(BIG) });
  app.get("/api/test-big", async (_req, reply) => reply.type("application/json").send(body));
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

after(async () => {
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

  test("with slow connections only, a new connection is refused at accept, an upgrade too, and the upgrade succeeds once a slot frees", async () => {
    const ws = await liveSocket();
    await until("the class holds nothing", () => liveOf(app).connections.size === 0);
    const slow = [];
    for (let i = 0; i < CAP; i++) slow.push(await slowConnection());
    const refused = await connect();
    await refused.closed;
    const dm = await signedIn(owner);
    const campaign = await seedCampaign(owner, [[dm.account, "dm"]]);
    const upgrade = new WebSocket(`ws://127.0.0.1:${port}/api/campaigns/${campaign}/live`, { headers: { cookie: dm.cookie, origin: "https://hoard.example.com", "cf-connecting-ip": freshIp() } });
    const failed = await new Promise<boolean>((resolve) => {
      upgrade.once("open", () => resolve(false));
      upgrade.once("error", () => resolve(true));
    });
    assert.ok(failed, "the upgrade that could not send its headers is refused");
    // The existing WebSocket never noticed.
    ws.send({ t: "ping" });
    await ws.next("pong");
    slow[0]!.socket.destroy();
    await slow[0]!.closed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const s = await openSocket({ port, campaign, cookie: dm.cookie, headers: { "cf-connecting-ip": freshIp() } });
    await s.hello(dm);
    for (const c of slow) c.socket.destroy();
    for (const x of [s, ws]) x.ws.close();
    assert.ok(log.entries().some((e) => e.msg === "server overload" && e.cap === "http"));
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
