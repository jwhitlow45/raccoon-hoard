import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { contentSecurityPolicy } from "./http/security.ts";
import { DATABASE_URL, prepareTestDatabase, TEST_APP_ROLE, testPool } from "./itesting.ts";
import { LogCapture } from "./testing.ts";

describe("the app on the development database", () => {
  let app: FastifyInstance;
  let pool: pg.Pool;
  let base: string;
  const log = new LogCapture();

  before(async () => {
    await prepareTestDatabase(DATABASE_URL);
    pool = testPool({ connectionString: DATABASE_URL });
    app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log, dist: null });
    await app.listen({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await app?.close();
    await pool?.end();
  });

  test("/healthz reports the database as answering", async () => {
    const res = await fetch(`${base}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok", database: "ok" });
    assert.equal(res.headers.get("content-security-policy"), contentSecurityPolicy());
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  });

  test("the database's address and password never reach the log", () => {
    const url = new URL(DATABASE_URL);
    assert.ok(log.lines.length > 0);
    if (url.password) assert.ok(!log.text.includes(`:${url.password}@`));
    assert.ok(!log.text.includes(DATABASE_URL));
  });
});
