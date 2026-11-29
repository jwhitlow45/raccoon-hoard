import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { buildApp } from "./app.ts";
import { DROPPED_LINE_MSG, NO_ROUTE, REDACTED, scrubLine, scrubText, scrubValue, secretName, serializeError } from "./log.ts";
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
  pathToken: "canary-path-0b77e1",
  childPassword: "canary-child-password-2c4a",
  childToken: "canary-child-token-8d13f5",
  boundPassword: "canary-bound-password-e590",
  deepPassword: "canary-deep-password-4b0c",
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

  test("a URL's password is replaced whatever its host looks like", () => {
    assert.equal(scrubText("connect to postgres://hoard:hunter2@db/hoard failed"), `connect to postgres://${REDACTED}@db/hoard failed`);
    assert.equal(scrubText("postgres://hoard:hunter2@postgres:5432/hoard"), `postgres://${REDACTED}@postgres:5432/hoard`);
    assert.equal(scrubText("smtp://mailer:hunter2@smtp.example.com:587"), `smtp://${REDACTED}@smtp.example.com:587`);
    assert.equal(scrubText("https://example.com/a?b=c"), "https://example.com/a?b=c");
    assert.equal(scrubText("connect to postgres://hoard:p@ss-tail@postgres:5432/hoard failed"), `connect to postgres://${REDACTED}@postgres:5432/hoard failed`);
    assert.equal(scrubText("https://example.com/a@b"), "https://example.com/a@b");
  });

  test("a credential after its scheme is replaced, however it is spelled", () => {
    // `ajoo` is Basic for `j:(`, and a lowercase hex token is common, so
    // lowercase words are credentials too.
    for (const credential of ["dTpw", "ajoo", "deadbeef", "4f81d0aa", "a".repeat(32)]) {
      for (const scheme of ["Basic", "Bearer", "bearer", "Token"]) assert.equal(scrubText(`Authorization: ${scheme} ${credential}`), `Authorization: ${scheme} ${REDACTED}`);
    }
  });

  test("an email address is replaced whole, however many labels its domain has", () => {
    assert.equal(scrubText("from reader@a.b.c.d.e.f.g.h.i.example.com today"), `from ${REDACTED} today`);
  });

  test("scrubbing stays fast on long text that holds nothing to replace", () => {
    // Text a request can carry. The email pattern used to backtrack to the
    // end of the run from every start: 64 KB took over a second.
    for (const text of ["a".repeat(65_536), "a.".repeat(32_768), `x@${"a.".repeat(32_768)}`, `${"a".repeat(64)}@${"a.".repeat(32_768)}`, `${`${"a".repeat(64)}@${"a.".repeat(512)}`.repeat(60)}`, `://${"a".repeat(65_536)}`, `Token ${" ".repeat(65_536)}`]) {
      const started = performance.now();
      scrubText(text);
      const took = performance.now() - started;
      assert.ok(took < 250, `${took.toFixed(0)} ms for ${text.slice(0, 8)}...`);
    }
  });

  test("bytes, dates, URLs, maps and sets read as their values, and an object two fields share shows in both", () => {
    const shared = { campaignId: 7 };
    const out = scrubValue({
      bytes: new Uint8Array([1, 2, 3]),
      when: new Date(0),
      never: new Date(Number.NaN),
      link: new URL("postgres://hoard:hunter2@db/hoard"),
      facts: new Map<unknown, unknown>([["password", CANARY.password], ["count", 2]]),
      tags: new Set(["a", CANARY.email]),
      first: shared,
      second: shared,
    });
    assert.deepEqual(out, {
      bytes: "[3 bytes]",
      when: "1970-01-01T00:00:00.000Z",
      never: "Invalid Date",
      link: `postgres://${REDACTED}@db/hoard`,
      facts: { password: REDACTED, count: 2 },
      tags: ["a", REDACTED],
      first: { campaignId: 7 },
      second: { campaignId: 7 },
    });
  });

  test("a finished line is scrubbed again by field name, and a line that cannot be read is dropped", () => {
    assert.equal(scrubLine(`{"level":30,"password":"${CANARY.password}","user":{"sessionToken":"${CANARY.token}"},"msg":"hi"}\n`), `{"level":30,"password":"${REDACTED}","user":{"sessionToken":"${REDACTED}"},"msg":"hi"}\n`);
    for (const line of [`not json ${CANARY.email}\n`, `"${CANARY.password}"\n`, "null\n"]) {
      const out = JSON.parse(scrubLine(line)) as { level: number; msg: string };
      assert.equal(out.msg, DROPPED_LINE_MSG);
      assert.ok(!JSON.stringify(out).includes(CANARY.email) && !JSON.stringify(out).includes(CANARY.password));
    }
  });

  test("a line nested too deep for the digit reader is still scrubbed by field name", () => {
    let deep: unknown = [];
    for (let i = 0; i < 3_000; i++) deep = [deep];
    const out = scrubLine(`${JSON.stringify({ level: 30, password: CANARY.password, deep, msg: "deep" })}\n`);
    assert.ok(!out.includes(CANARY.password));
    assert.equal((JSON.parse(out) as { password: string }).password, REDACTED);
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
    app.post("/api/careless-sign-in", async (req) => {
      const body = req.body as { email: string; password: string };
      // Everything a careless route might log.
      req.log.info({ email: body.email, password: body.password, user: { sessionToken: CANARY.token, headers: req.headers } }, `signed in ${body.email}`);
      req.log.info("headers were %s and %j", req.headers.authorization, req.headers);
      req.log.warn({ body, query: req.query, cookies: req.headers.cookie }, "raw request parts");
      req.log.error({ err: Object.assign(new Error("insert failed"), { detail: `Key (email)=(${body.email}) already exists.` }) }, "insert failed");
      // A child's bindings never pass through the formatters, only the finished line.
      const child = req.log.child({ password: CANARY.childPassword, user: { sessionToken: CANARY.childToken } });
      child.info("child line");
      // pino has setBindings, though Fastify's logger type leaves it out.
      (child as unknown as { setBindings(bindings: object): void }).setBindings({ password: CANARY.boundPassword });
      child.child({}).info("grandchild line");
      // A Buffer in bindings is already JSON's `{type, data}` when the line is scrubbed.
      const bytes = req.log.child({ raw: Buffer.from(CANARY.cookie) });
      bytes.info("buffer child line");
      (bytes as unknown as { setBindings(bindings: object): void }).setBindings({ raw: Buffer.from(CANARY.cookie) });
      bytes.info("buffer bound line");
      req.log.info({ big: 12345678901234567890n }, "big line");
      req.log.child({ bigBound: 12345678901234567891n }).info("big child line");
      let deep: unknown = [];
      for (let i = 0; i < 3_000; i++) deep = [deep];
      req.log.child({ deep, password: CANARY.deepPassword }).info("deep child line");
      return { ok: true };
    });
    await app.ready();
    await app.inject({
      method: "POST",
      url: `/api/careless-sign-in?token=${CANARY.queryToken}&email=${encodeURIComponent(CANARY.email)}`,
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        cookie: `__Host-hoard_session=${CANARY.cookie}`,
        authorization: `Bearer ${CANARY.token}`,
      },
      payload: JSON.stringify({ email: CANARY.email, password: CANARY.password }),
    });
    await app.inject({ url: "/healthz" });
    // A page's link can hold a token in its path, and no route matches a page.
    await app.inject({ url: `/reset/${CANARY.pathToken}?x=1` });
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
    const incoming = entries.find((e) => e.msg === "incoming request" && (e.req as { url?: string }).url === "/api/careless-sign-in");
    assert.deepEqual(incoming?.req, { method: "POST", url: "/api/careless-sign-in", remoteAddress: "127.0.0.1" });
    const done = entries.find((e) => e.msg === "request completed" && e.reqId === incoming?.reqId);
    assert.deepEqual(done?.res, { statusCode: 200 });
    assert.equal(typeof done?.responseTime, "number");
    assert.ok(!log.text.includes("token="), "the query string stays out");
  });

  test("a request no route matched logs a fixed marker, never its path", () => {
    const unmatched = log.entries().filter((e) => e.msg === "incoming request" && (e.req as { url?: string }).url === NO_ROUTE);
    assert.equal(unmatched.length, 1);
    assert.ok(!log.text.includes("/reset/"));
  });

  test("a child logger's lines are written", () => {
    assert.ok(log.entries().some((e) => e.msg === "child line"));
    assert.ok(log.entries().some((e) => e.msg === "grandchild line"));
  });

  test("a Buffer in a child logger's bindings is written as its size, never its bytes", () => {
    for (const msg of ["buffer child line", "buffer bound line"]) {
      const entry = log.entries().find((e) => e.msg === msg);
      assert.equal(entry?.raw, `[${CANARY.cookie.length} bytes]`, msg);
    }
  });

  test("a BigInt keeps every digit, in a line's fields and in a child's bindings", () => {
    assert.equal(log.entries().find((e) => e.msg === "big line")?.big, "12345678901234567890");
    assert.equal(log.entries().find((e) => e.msg === "big child line")?.bigBound, "12345678901234567891");
  });

  test("a child's bindings nested too deep for the digit reader still lose their secret fields", () => {
    assert.ok(log.entries().some((e) => e.msg === "deep child line"));
  });
});

describe("the request line's client address", () => {
  /** The address the incoming line of one request names. */
  async function loggedAddress(trust: "0" | "1", headers: Record<string, string>): Promise<unknown> {
    const log = new LogCapture();
    const pool = deadPool();
    const app = await buildApp({ config: testConfig({ TRUST_CF_CONNECTING_IP: trust }), pool, log, dist: null });
    try {
      await app.inject({ url: "/api/missing", remoteAddress: "10.0.0.2", headers });
      const incoming = log.entries().find((e) => e.msg === "incoming request");
      return (incoming?.req as { remoteAddress?: unknown } | undefined)?.remoteAddress;
    } finally {
      await app.close();
      await pool.end();
    }
  }

  test("is CF-Connecting-IP's with TRUST_CF_CONNECTING_IP=1, as the limits count it", async () => {
    assert.equal(await loggedAddress("1", { "cf-connecting-ip": "198.51.100.7" }), "198.51.100.7");
    assert.equal(await loggedAddress("1", {}), "10.0.0.2", "the socket's when the header is missing");
  });

  test("is the socket's otherwise, whatever the header says", async () => {
    assert.equal(await loggedAddress("0", { "cf-connecting-ip": "198.51.100.7" }), "10.0.0.2");
  });
});
