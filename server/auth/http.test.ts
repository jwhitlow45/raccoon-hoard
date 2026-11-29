import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { buildApp } from "../app.ts";
import { deadPool, LogCapture, testConfig } from "../testing.ts";
import { enforce, HttpError, parseBody } from "./http.ts";

/**
 * A route's own refusals through the app's one error handler
 * (server/app.ts): each keeps its status and code, and nothing else of an
 * error reaches the answer.
 */

let app: FastifyInstance;
let pool: pg.Pool;
const log = new LogCapture();
const Body = z.object({ name: z.string().min(1).max(4), inner: z.object({ count: z.number().int() }) });
const same = { "content-type": "application/json", "sec-fetch-site": "same-origin" };

before(async () => {
  pool = deadPool();
  app = await buildApp({ config: testConfig(), pool, log, dist: null });
  app.get("/api/refuse", async () => {
    throw new HttpError(401, "no_session");
  });
  app.get("/api/refuse-with-extra", async () => {
    throw new HttpError(400, "password_rejected", { extra: { reason: "too_short" } });
  });
  app.get("/api/enforce/:wait", async (req) => {
    const wait = Number((req.params as { wait: string }).wait);
    enforce(wait === 0 ? null : wait, "signin:ip", req.log);
    return { allowed: true };
  });
  app.post("/api/body", async (req) => parseBody(Body, req.body));
  await app.ready();
});

after(async () => {
  await app.close();
  await pool.end();
});

describe("route refusals", () => {
  test("an HttpError answers its own status and code", async () => {
    const res = await app.inject({ url: "/api/refuse" });
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.json(), { error: "no_session" });
    assert.equal(res.headers["retry-after"], undefined);
    assert.equal(res.headers["cache-control"], "no-store");
  });

  test("its extra fields join the code", async () => {
    const res = await app.inject({ url: "/api/refuse-with-extra" });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: "password_rejected", reason: "too_short" });
  });

  test("an expected refusal is no failure, so it writes no error line", () => {
    assert.ok(!log.text.includes('"msg":"request failed"'));
  });

  test("enforce passes a null verdict and turns a wait into 429 with Retry-After", async () => {
    const from = log.lines.length;
    const allowed = await app.inject({ url: "/api/enforce/0" });
    assert.equal(allowed.statusCode, 200);
    assert.ok(!log.lines.slice(from).some((l) => l.includes('"rate limited"')), "an allowed request writes no line");
    const limited = await app.inject({ url: "/api/enforce/42" });
    assert.equal(limited.statusCode, 429);
    assert.deepEqual(limited.json(), { error: "rate_limited" });
    assert.equal(limited.headers["retry-after"], "42");
    const lines = log.entries().filter((e) => e.msg === "rate limited");
    assert.deepEqual(
      lines.map(({ limit }) => limit),
      ["signin:ip"],
      "one line naming the family",
    );
  });

  test("parseBody answers invalid_body with the first failing field's path and never zod's message", async () => {
    const cases: Array<[unknown, string]> = [
      [{ name: "", inner: { count: 1 } }, "name"],
      [{ name: "abcdefgh-canary", inner: { count: 1 } }, "name"],
      [{ name: "ab", inner: { count: 1.5 } }, "inner.count"],
      [{ name: "ab" }, "inner"],
      [[], ""],
    ];
    for (const [body, field] of cases) {
      const res = await app.inject({ method: "POST", url: "/api/body", headers: same, payload: JSON.stringify(body) });
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.deepEqual(res.json(), { error: "invalid_body", field }, JSON.stringify(body));
      assert.ok(!res.body.includes("canary"));
    }
  });

  test("parseBody hands back the checked body", async () => {
    const res = await app.inject({ method: "POST", url: "/api/body", headers: same, payload: JSON.stringify({ name: "ab", inner: { count: 3 }, more: "dropped" }) });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { name: "ab", inner: { count: 3 } });
  });
});
