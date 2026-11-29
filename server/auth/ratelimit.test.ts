import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify";
import type pg from "pg";
import { buildApp } from "../app.ts";
import { contentSecurityPolicy } from "../http/security.ts";
import { deadPool, LogCapture, testConfig } from "../testing.ts";
import { registerRequestLimits, SlowLimits } from "./ratelimit.ts";

/**
 * The request limiter (docs/design/m1-accounts.md, section 6): its keying,
 * its answer and its headers. Request limits live in memory, so no
 * database is needed: the app runs on a pool that never connects.
 */

const RATE_HEADERS = ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"];

/** Sends `n` requests and counts the 429s. */
async function hammer(app: FastifyInstance, inject: InjectOptions, n: number): Promise<number> {
  let limited = 0;
  for (let i = 0; i < n; i++) {
    const res = await app.inject({ remoteAddress: "203.0.113.9", ...inject });
    for (const name of RATE_HEADERS) assert.equal(res.headers[name], undefined, `${name} on a ${res.statusCode}`);
    if (res.statusCode === 429) limited++;
  }
  return limited;
}

describe("the request limiter on its own, with a stand-in for sessions", () => {
  // An `x-test-session` header stands in for a cookie that names a live session, so no database is needed.
  // sessions.itest.ts checks the real lookup.
  async function limitedApp(trust: "0" | "1" = "0"): Promise<FastifyInstance> {
    const app = Fastify();
    await registerRequestLimits(app, {
      config: { TRUST_CF_CONNECTING_IP: trust },
      session: async (req) => {
        const id = req.headers["x-test-session"];
        return typeof id === "string" ? id : null;
      },
    });
    app.get("/api/thing", async () => ({ ok: true }));
    app.post("/api/thing", async () => ({ ok: true }));
    // A stand-in for one of the build's files, marked as server/http/static.ts marks them.
    app.get("/index.html", { config: { staticFile: true } }, async () => "page");
    app.post("/index.html", async () => "page");
    app.get("/ws", async () => ({ ok: true }));
    app.get("/healthz", async () => ({ status: "ok" }));
    await app.ready();
    return app;
  }

  test("without a session, 120 a minute per address", async () => {
    const app = await limitedApp();
    assert.equal(await hammer(app, { url: "/api/thing" }, 125), 5);
    // Every method and the socket's path count against the same address.
    assert.equal(await hammer(app, { method: "POST", url: "/api/thing" }, 1), 1);
    assert.equal(await hammer(app, { url: "/ws" }, 1), 1);
    assert.equal(await hammer(app, { url: "/healthz" }, 1), 1);
    // Another address has its own.
    assert.equal(await hammer(app, { url: "/api/thing", remoteAddress: "203.0.113.10" }, 10), 0);
    await app.close();
  });

  test("with a session, 600 a minute per session, apart from the address", async () => {
    const app = await limitedApp();
    assert.equal(await hammer(app, { url: "/api/thing", headers: { "x-test-session": "a" } }, 605), 5);
    assert.equal(await hammer(app, { url: "/api/thing", headers: { "x-test-session": "b" } }, 10), 0);
    assert.equal(await hammer(app, { url: "/api/thing" }, 10), 0);
    await app.close();
  });

  test("static files are exempt, and only their reads", async () => {
    const app = await limitedApp();
    assert.equal(await hammer(app, { url: "/index.html" }, 200), 0);
    assert.equal(await hammer(app, { method: "HEAD", url: "/index.html" }, 10), 0);
    assert.equal(await hammer(app, { method: "POST", url: "/index.html" }, 125), 5);
    await app.close();
  });

  test("addresses in one IPv6 /64 share one count", async () => {
    const app = await limitedApp();
    for (let i = 0; i < 120; i++) {
      assert.equal((await app.inject({ url: "/api/thing", remoteAddress: `2001:db8:77:0::${(i + 1).toString(16)}` })).statusCode, 200);
    }
    assert.equal((await app.inject({ url: "/api/thing", remoteAddress: "2001:db8:77:0::ffff" })).statusCode, 429);
    assert.equal((await app.inject({ url: "/api/thing", remoteAddress: "2001:db8:78:0::1" })).statusCode, 200);
    await app.close();
  });

  test("CF-Connecting-IP names the address only when TRUST_CF_CONNECTING_IP is 1", async () => {
    const trusting = await limitedApp("1");
    // One socket address, many forwarded ones: each forwarded address has its own count.
    for (let i = 0; i < 130; i++) {
      const res = await trusting.inject({ url: "/api/thing", remoteAddress: "10.0.0.2", headers: { "cf-connecting-ip": `198.51.100.${i % 2}` } });
      assert.equal(res.statusCode, 200);
    }
    assert.equal(await hammer(trusting, { url: "/api/thing", remoteAddress: "10.0.0.2", headers: { "cf-connecting-ip": "198.51.100.0" } }, 60), 5);
    await trusting.close();

    const ignoring = await limitedApp("0");
    let limited = 0;
    for (let i = 0; i < 125; i++) {
      const res = await ignoring.inject({ url: "/api/thing", remoteAddress: "10.0.0.2", headers: { "cf-connecting-ip": `198.51.100.${i}` } });
      if (res.statusCode === 429) limited++;
    }
    assert.equal(limited, 5, "a forged header changes nothing");
    await ignoring.close();
  });

  test("with TRUST_CF_CONNECTING_IP at 0, the first request that carries the header writes one warn line naming the setting, never the header's value", async () => {
    for (const trust of ["0", "1"] as const) {
      const log = new LogCapture();
      const app = Fastify({ logger: { level: "info", stream: log } });
      await registerRequestLimits(app, { config: { TRUST_CF_CONNECTING_IP: trust } });
      app.get("/api/thing", async () => ({ ok: true }));
      await app.ready();
      await app.inject({ url: "/api/thing", remoteAddress: "10.0.0.2" });
      assert.deepEqual(log.entries().filter((e) => e.level === 40), [], `${trust}: no header, no line`);
      for (let i = 0; i < 3; i++) await app.inject({ url: "/api/thing", remoteAddress: "10.0.0.2", headers: { "cf-connecting-ip": `198.51.100.${70 + i}` } });
      const warns = log.entries().filter((e) => e.level === 40);
      if (trust === "0") {
        assert.deepEqual(
          warns.map(({ msg, setting }) => ({ msg, setting })),
          [{ msg: "CF-Connecting-IP ignored", setting: "TRUST_CF_CONNECTING_IP" }],
        );
      } else {
        assert.deepEqual(warns, [], "a server that trusts the header has nothing to warn of");
      }
      assert.ok(!log.text.includes("198.51.100."), "the header's value is never logged");
      await app.close();
    }
  });
});

describe("the request limiter in the app", () => {
  let app: FastifyInstance;
  let pool: pg.Pool;
  let dist: string;
  const log = new LogCapture();

  before(async () => {
    dist = mkdtempSync(path.join(tmpdir(), "hoard-dist-"));
    writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>Raccoon Hoard</title>\n");
    pool = deadPool();
    app = await buildApp({ config: testConfig(), pool, log, dist });
    // Routes added after the app is built are covered too, as every area's are.
    app.get("/api/thing", async () => ({ ok: true }));
    await app.ready();
  });

  after(async () => {
    await app.close();
    await pool.end();
    rmSync(dist, { recursive: true, force: true });
  });

  test("past the limit, 429 rate_limited with Retry-After and the security headers, and no count in any header", async () => {
    const ip = "198.51.100.20";
    assert.equal(await hammer(app, { url: "/api/thing", remoteAddress: ip }, 120), 0);
    const res = await app.inject({ url: "/api/thing", remoteAddress: ip });
    assert.equal(res.statusCode, 429);
    assert.deepEqual(res.json(), { error: "rate_limited" });
    const wait = Number(res.headers["retry-after"]);
    assert.ok(wait >= 1 && wait <= 60, `Retry-After ${res.headers["retry-after"]}`);
    assert.equal(res.headers["content-security-policy"], contentSecurityPolicy());
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    for (const name of RATE_HEADERS) assert.equal(res.headers[name], undefined, name);
  });

  test("a percent-encoded path is counted as the route it reaches", async () => {
    const ip = "198.51.100.21";
    let ok = 0;
    let limited = 0;
    for (let i = 0; i < 130; i++) {
      const res = await app.inject({ url: "/%61pi/thing", remoteAddress: ip });
      if (res.statusCode === 200) ok++;
      if (res.statusCode === 429) limited++;
    }
    assert.equal(ok, 120);
    assert.equal(limited, 10);
  });

  test("the build's files and the app's page are exempt, and /healthz counts per address", async () => {
    const ip = "198.51.100.22";
    assert.equal(await hammer(app, { url: "/", remoteAddress: ip }, 130), 0);
    assert.equal(await hammer(app, { url: "/index.html", remoteAddress: ip }, 130), 0);
    assert.equal(await hammer(app, { url: "/campaigns/somewhere", remoteAddress: ip }, 10), 0);
    // /healthz queries the database, so once the address is over its limit
    // it is refused before the query, as every API route is.
    assert.equal(await hammer(app, { url: "/api/thing", remoteAddress: ip }, 121), 1);
    assert.equal(await hammer(app, { url: "/healthz", remoteAddress: ip }, 1), 1);
    assert.equal(await hammer(app, { url: "/", remoteAddress: ip }, 1), 0);
  });

  test("each refusal logs its key's family, never the key or the address", () => {
    const lines = log.entries().filter((e) => e.msg === "rate limited");
    assert.ok(lines.length >= 11, `${lines.length} lines`);
    for (const line of lines) assert.equal(line.limit, "ip");
    const text = log.lines.filter((l) => l.includes('"rate limited"')).join("");
    assert.ok(!text.includes("198.51.100."), "no address in the line");
  });
});

describe("slow limits that cannot work, refused before any query", () => {
  const pool = deadPool();
  const limits = new SlowLimits(pool);
  after(() => pool.end());

  test("reserve() needs a transaction, since its lock would otherwise end with its own statement", async () => {
    const queries: string[] = [];
    const bare = { query: async (text: string) => (queries.push(text), { rows: [], rowCount: 0 }) } as unknown as pg.Pool;
    await assert.rejects(limits.reserve(bare, "test:key", 60, 1), /needs a transaction from withTx/);
    assert.deepEqual(queries, []);
  });

  test("a window must be within the day of rows the prune keeps", async () => {
    for (const seconds of [0, -1, 24 * 3600 + 1, Number.NaN]) await assert.rejects(limits.window("test:key", seconds), RangeError, String(seconds));
  });
});
