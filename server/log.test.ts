import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { buildApp } from "./app.ts";
import { REDACTED, scrubText, scrubValue, secretName, serializeError } from "./log.ts";
import { DEAD_DATABASE_PASSWORD, deadPool, LogCapture, testConfig } from "./testing.ts";

/**
 * The log canaries (docs/assurance-case.md, "Logs"): a planted password,
 * token, cookie and email address, sent every way a request can carry them
 * and logged every way code might log them by mistake, never reach a line.
 */
const CANARY = {
  password: "canary-password-7e2b9c",
  token: "canary-token-4f81d0aa",
  cookie: "canary-cookie-93ce1b",
  email: "canary.reader@example.org",
  queryToken: "canary-query-61a0e7",
};

describe("scrubbing", () => {
  test("names that hold a secret are matched at the end, so IDs stay readable", () => {
    for (const name of ["password", "newPassword", "current_password", "token", "sessionToken", "api-key", "apiKey", "cookie", "set-cookie", "authorization", "email", "userEmail", "secret", "clientSecret", "SECRET_KEY", "credentials"]) {
      assert.equal(secretName(name), true, name);
    }
    for (const name of ["tokenId", "secretId", "campaignId", "emailVerifiedAt", "status", "method", "url"]) assert.equal(secretName(name), false, name);
  });

  test("email addresses and bearer credentials are replaced inside any text", () => {
    assert.equal(scrubText(`mail to ${CANARY.email}, then stop`), `mail to ${REDACTED}, then stop`);
    assert.equal(scrubText(`Authorization: Bearer ${CANARY.token}`), `Authorization: Bearer ${REDACTED}`);
    assert.equal(scrubText("Key (email)=(someone@example.com) already exists."), `Key (email)=(${REDACTED}) already exists.`);
  });

  test("fields are replaced at any depth, cycles end, and buffers are never dumped", () => {
    const loop: Record<string, unknown> = { password: CANARY.password, nested: { list: [{ token: CANARY.token }, CANARY.email] }, raw: Buffer.from(CANARY.cookie) };
    loop.self = loop;
    const text = JSON.stringify(scrubValue(loop));
    for (const canary of [CANARY.password, CANARY.token, CANARY.email, CANARY.cookie]) assert.ok(!text.includes(canary), canary);
    assert.match(text, /"self":"\[omitted\]"/);
  });

  test("an error keeps its type, message, code and stack, never a Postgres error's detail", () => {
    const err = Object.assign(new Error(`duplicate key value violates unique constraint "users_email_key"`), { code: "23505", detail: `Key (email)=(${CANARY.email}) already exists.`, where: CANARY.password });
    const out = serializeError(err);
    assert.deepEqual(Object.keys(out).sort(), ["code", "message", "stack", "type"]);
    assert.equal(out.code, "23505");
    assert.ok(!JSON.stringify(out).includes(CANARY.email));
  });
});

describe("the app's log", () => {
  let app: FastifyInstance;
  let pool: pg.Pool;
  const log = new LogCapture();

  before(async () => {
    pool = deadPool();
    app = await buildApp({ config: testConfig(), pool, log, dist: null });
    app.post("/api/sign-in", async (req) => {
      const body = req.body as { email: string; password: string };
      // Everything a careless route might log.
      req.log.info({ email: body.email, password: body.password, user: { sessionToken: CANARY.token, headers: req.headers } }, `signed in ${body.email}`);
      req.log.info("headers were %s and %j", req.headers.authorization, req.headers);
      req.log.warn({ body, query: req.query, cookies: req.headers.cookie }, "raw request parts");
      req.log.error({ err: Object.assign(new Error("insert failed"), { detail: `Key (email)=(${body.email}) already exists.` }) }, "insert failed");
      return { ok: true };
    });
    await app.ready();
    await app.inject({
      method: "POST",
      url: `/api/sign-in?token=${CANARY.queryToken}&email=${encodeURIComponent(CANARY.email)}`,
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        cookie: `__Host-hoard_session=${CANARY.cookie}`,
        authorization: `Bearer ${CANARY.token}`,
      },
      payload: JSON.stringify({ email: CANARY.email, password: CANARY.password }),
    });
    await app.inject({ url: "/healthz" });
  });

  after(async () => {
    await app.close();
    await pool.end();
  });

  test("no canary reaches any line", () => {
    assert.ok(log.lines.length >= 6, `the app logged (${log.lines.length} lines)`);
    for (const [name, canary] of [...Object.entries(CANARY), ["database password", DEAD_DATABASE_PASSWORD]]) {
      assert.ok(!log.text.includes(canary!), `the ${name} canary reached the log`);
    }
  });

  test("a request line carries the method, the route's pattern, the address, the status and the time, and no query", () => {
    const entries = log.entries();
    const incoming = entries.find((e) => e.msg === "incoming request" && (e.req as { url?: string }).url === "/api/sign-in");
    assert.deepEqual(incoming?.req, { method: "POST", url: "/api/sign-in", remoteAddress: "127.0.0.1" });
    const done = entries.find((e) => e.msg === "request completed" && e.reqId === incoming?.reqId);
    assert.deepEqual(done?.res, { statusCode: 200 });
    assert.equal(typeof done?.responseTime, "number");
    assert.ok(!log.text.includes("token="), "the query string stays out");
  });
});
