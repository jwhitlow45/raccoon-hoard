import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { buildApp } from "./app.ts";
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
  await app.ready();
});

after(async () => {
  await app.close();
  await pool.end();
  rmSync(dist, { recursive: true, force: true });
});

describe("every response carries the security headers", () => {
  for (const url of ["/healthz", "/", "/campaigns/somewhere", "/api/missing", `/${ASSET}`]) {
    test(url, async () => {
      const res = await app.inject({ url });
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
  });

  test("/healthz says when the database does not answer, and names neither its address nor its password", async () => {
    const res = await app.inject({ url: "/healthz" });
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.json(), { status: "unavailable", database: "unreachable" });
    assert.ok(log.text.includes("health check: the database did not answer"));
    assert.ok(!log.text.includes(DEAD_DATABASE_PASSWORD));
  });
});
