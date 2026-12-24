import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, InjectOptions } from "fastify";
import type pg from "pg";
import { buildApp } from "./app.ts";
import { noteWorkDone } from "./auth/tx.ts";
import { guardPoolWaits } from "./db.ts";
import { contentSecurityPolicy } from "./http/security.ts";
import { DEAD_DATABASE_PASSWORD, deadPool, LogCapture, testConfig } from "./testing.ts";

const ORIGIN = "http://localhost:5180";
const ASSET = "assets/index-Bt3UaMHt.js";

let app: FastifyInstance;
let pool: pg.Pool;
let dist: string;
const log = new LogCapture();

before(async () => {
  dist = mkdtempSync(path.join(tmpdir(), "hoard-dist-"));
  mkdirSync(path.join(dist, "assets"));
  writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>Raccoon Hoard</title>\n");
  writeFileSync(path.join(dist, ASSET), "export {};\n");
  pool = deadPool();
  app = await buildApp({ config: testConfig(), pool, log, dist });
  app.post("/api/echo", async (req) => ({ got: req.body }));
  app.get("/api/boom", async () => {
    throw new Error("connect to postgres://hoard:hunter2@db/hoard failed");
  });
  // Errors whose status is not the client's doing, as a library can throw them.
  app.get("/api/redirect-error", async () => {
    throw Object.assign(new Error("upstream said: internal-address 10.0.0.5"), { statusCode: 302 });
  });
  app.get("/api/library-400", async () => {
    throw Object.assign(new Error("upstream said: internal-address 10.0.0.6"), { statusCode: 400 });
  });
  app.get("/api/throw-null", async () => {
    throw null;
  });
  await app.ready();
});

after(async () => {
  await app.close();
  await pool.end();
  rmSync(dist, { recursive: true, force: true });
});

describe("every response carries the security headers", () => {
  const requests: { name: string; inject: InjectOptions }[] = [
    ...["/healthz", "/", "/campaigns/somewhere", "/api/missing", `/${ASSET}`].map((url) => ({ name: url, inject: { url } })),
    { name: "a URL that does not decode", inject: { url: "/%zz" } },
    { name: "a cross-site POST", inject: { method: "POST" as const, url: "/api/echo", headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" }, payload: "{}" } },
    { name: "a wrong content type", inject: { method: "POST" as const, url: "/api/echo", headers: { "content-type": "text/plain", "sec-fetch-site": "same-origin" }, payload: "{}" } },
    { name: "an unexpected error", inject: { url: "/api/boom" } },
  ];
  for (const { name, inject } of requests) {
    test(name, async () => {
      const res = await app.inject(inject);
      assert.equal(res.headers["content-security-policy"], contentSecurityPolicy());
      assert.equal(res.headers["referrer-policy"], "no-referrer");
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      assert.equal(res.headers["permissions-policy"], "camera=(), microphone=(), geolocation=()");
      assert.equal(res.headers["strict-transport-security"], undefined, "no HSTS outside production");
      assert.equal(res.headers["access-control-allow-origin"], undefined, "no CORS headers");
    });
  }

  test("production adds HSTS", async () => {
    const prod = await buildApp({
      config: testConfig({ NODE_ENV: "production", PUBLIC_ORIGIN: "https://hoard.example.com", EGRESS_STRICT_PROXY: "http://egress:3128", EGRESS_PUBLIC_PROXY: "http://egress:3129", SECRET_KEY: Buffer.alloc(32, 1).toString("base64") }),
      pool,
      log: new LogCapture(),
      dist: null,
    });
    try {
      assert.equal((await prod.inject({ url: "/" })).headers["strict-transport-security"], "max-age=31536000");
    } finally {
      await prod.close();
    }
  });
});

describe("cross-site requests", () => {
  const json = { "content-type": "application/json" };

  test("a state-changing request from another site is refused before any route runs", async () => {
    for (const headers of [{ "sec-fetch-site": "cross-site", origin: ORIGIN }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }, { origin: "null" }, {}]) {
      const res = await app.inject({ method: "POST", url: "/api/echo", headers: { ...json, ...headers }, payload: "{}" });
      assert.equal(res.statusCode, 403, JSON.stringify(headers));
      assert.deepEqual(res.json(), { error: "cross_origin" });
    }
  });

  test("the app's own pages pass, by Sec-Fetch-Site or by the exact origin", async () => {
    for (const headers of [{ "sec-fetch-site": "same-origin" }, { origin: ORIGIN }]) {
      const res = await app.inject({ method: "POST", url: "/api/echo", headers: { ...json, ...headers }, payload: '{"a":1}' });
      assert.equal(res.statusCode, 200, JSON.stringify(headers));
      assert.deepEqual(res.json(), { got: { a: 1 } });
    }
  });

  test("a text/plain body, the one a cross-site form sends without a preflight, is refused", async () => {
    const res = await app.inject({ method: "POST", url: "/api/echo", headers: { "content-type": "text/plain", "sec-fetch-site": "same-origin" }, payload: '{"a":1}' });
    assert.equal(res.statusCode, 415);
    assert.deepEqual(res.json(), { error: "bad_request" });
  });
});

describe("the built client", () => {
  test("a client route loads the app's page", async () => {
    for (const url of ["/", "/campaigns/somewhere"]) {
      const res = await app.inject({ url });
      assert.equal(res.statusCode, 200, url);
      assert.match(res.headers["content-type"] ?? "", /^text\/html/);
      assert.match(res.body, /<title>Raccoon Hoard<\/title>/);
      assert.notEqual(res.headers["cache-control"], "public, max-age=31536000, immutable", "the page revalidates");
    }
  });

  test("hashed build files are cached for good", async () => {
    const res = await app.inject({ url: `/${ASSET}` });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], "public, max-age=31536000, immutable");
  });

  test("the API and missing build files answer a JSON 404, never the page", async () => {
    for (const url of ["/api/missing", "/assets/index-gone0000.js", "/fonts/missing.woff2"]) {
      const res = await app.inject({ url });
      assert.equal(res.statusCode, 404, url);
      assert.deepEqual(res.json(), { error: "not_found" });
    }
  });
});

describe("failures", () => {
  test("an unexpected error answers a bare code, and its message stays in the log", async () => {
    const res = await app.inject({ url: "/api/boom" });
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.json(), { error: "internal" });
    assert.ok(!res.body.includes("hunter2"));
    assert.ok(log.text.includes("request failed"));
    assert.ok(!log.text.includes("hunter2"), "the URL's password stays out of the log too");
  });

  test("a client's own mistake keeps its status, with a bare code and never the error's message", async () => {
    const same = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
    for (const [payload, status] of [["{not json", 400], ["", 400], [`{"a":"${"x".repeat(70 * 1024)}"}`, 413]] as const) {
      const res = await app.inject({ method: "POST", url: "/api/echo", headers: same, payload });
      assert.equal(res.statusCode, status, payload.slice(0, 12));
      assert.deepEqual(res.json(), { error: "bad_request" });
    }
  });

  test("an error whose status is not the client's doing is a 500 with a bare code", async () => {
    for (const url of ["/api/redirect-error", "/api/library-400", "/api/throw-null"]) {
      const res = await app.inject({ url });
      assert.equal(res.statusCode, 500, url);
      assert.deepEqual(res.json(), { error: "internal" }, url);
    }
  });

  test("no database connection within the pool's wait answers busy with a time to try again and a warning, but only while the request has committed nothing (POOL-BUSY)", async () => {
    // Its own app on a real socket, so a body that comes in pieces after the
    // hooks ran still reaches the route inside the request's context.
    const busyLog = new LogCapture();
    const busyPool = deadPool();
    const busyApp = await buildApp({ config: testConfig(), pool: busyPool, log: busyLog, dist });
    // A pool whose every wait for a connection runs out, behind a route that
    // may first commit some work.
    const full = guardPoolWaits({ connect: () => Promise.reject(new Error("timeout exceeded when trying to connect")), query: async () => ({ rows: [] }) } as unknown as pg.Pool);
    busyApp.post("/api/pool-busy", async (req) => {
      if ((req.body as { after?: string }).after === "work") noteWorkDone();
      await full.connect();
      return {};
    });
    try {
      await busyApp.listen({ port: 0, host: "127.0.0.1" });
      const { port } = busyApp.server.address() as AddressInfo;
      const said = async (after: string) => {
        const from = busyLog.lines.length;
        const res = await fetch(`http://127.0.0.1:${port}/api/pool-busy`, {
          method: "POST",
          headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
          body: JSON.stringify({ after, pad: "x".repeat(40_000) }),
        });
        const body = (await res.json()) as unknown;
        await delay(20);
        const lines = busyLog.lines
          .slice(from)
          .join("")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        return { res, body, lines };
      };
      for (const round of [1, 2]) {
        const before = await said("nothing");
        assert.equal(before.res.status, 429, `round ${round}`);
        assert.equal(before.res.headers.get("retry-after"), "2");
        assert.deepEqual(before.body, { error: "busy" });
        const warned = before.lines.filter((l) => l.msg === "no database connection free");
        assert.equal(warned.length, 1);
        assert.equal(warned[0]!.level, 40, "at warn");
        assert.equal(warned[0]!.wait, "in_use", "which wait ran out");
        assert.equal(warned[0]!.err, undefined, "a plain line, not a fault's");
        assert.ok(!before.lines.some((l) => l.msg === "request failed"));

        // Work that committed stands, and trying again would repeat it.
        const after = await said("work");
        assert.equal(after.res.status, 500, `round ${round}, after work`);
        assert.equal(after.res.headers.get("retry-after"), null);
        assert.deepEqual(after.body, { error: "internal" });
        assert.ok(after.lines.some((l) => l.msg === "request failed" && l.level === 50 && (l.err as { message?: unknown }).message === "no database connection free: in_use"));
        assert.ok(!after.lines.some((l) => l.msg === "no database connection free"));
      }
    } finally {
      await busyApp.close();
      await busyPool.end();
    }
  });

  test("a URL that does not decode is refused with a bare code and never echoed", async () => {
    const res = await app.inject({ url: "/%zz-path-canary" });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: "bad_request" });
  });

  test("a client that hangs up partway through its body is logged at info, never as a failure", async () => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    const from = log.lines.length;
    const socket = net.connect(port, "127.0.0.1");
    await once(socket, "connect");
    socket.write('POST /api/echo HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nSec-Fetch-Site: same-origin\r\nContent-Length: 100\r\n\r\n{"a":');
    const said = () => log.lines.slice(from).join("");
    // Hang up only once the server has taken the request, so a slow runner still reaches the handler.
    let deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !said().includes('"msg":"incoming request"')) await delay(10);
    socket.destroy();
    deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !said().includes("the client closed the request")) await delay(20);
    assert.ok(said().includes("the client closed the request before sending all of it"));
    assert.ok(!said().includes('"msg":"request failed"'));
  });

  test("/healthz says when the database does not answer, and names neither its address nor its password", async () => {
    const res = await app.inject({ url: "/healthz" });
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.json(), { status: "unavailable", database: "unreachable" });
    assert.ok(log.text.includes("health check: the database did not answer"));
    assert.ok(!log.text.includes(DEAD_DATABASE_PASSWORD));
  });
});
