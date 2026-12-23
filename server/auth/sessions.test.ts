import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import type { FastifyReply } from "fastify";
import { randomToken } from "#core/server/tokens.ts";
import { loadConfig } from "../config.ts";
import { testConfig } from "../testing.ts";
import { afterRotation, assertCookieSettings, cookieSettings, COOKIE_MAX_AGE_S, onSessionsEnded, SESSION_MAX_AGE_S, SessionStore } from "./sessions.ts";

/**
 * The session cookie's settings, the lookup's memory of misses
 * (docs/design/m1-accounts.md, section 4.3), on a pool that only counts,
 * and when a password change's rotation is told to the live sockets
 * (docs/design/m5-coediting.md, D-261223-110, D-261223-124).
 * The rest needs Postgres, in sessions.itest.ts.
 *
 * Shaped after raccoon-vtt's server/auth/sessions.test.ts at commit d2768be0258d.
 */

const PRODUCTION = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://hoard@127.0.0.1:1/hoard",
  PUBLIC_ORIGIN: "https://hoard.example.com",
  EGRESS_STRICT_PROXY: "http://egress:3128",
  EGRESS_PUBLIC_PROXY: "http://egress:3129",
  SECRET_KEY: Buffer.alloc(32, 1).toString("base64"),
};

describe("session cookie settings", () => {
  test("production uses __Host-hoard with Secure", () => {
    assert.deepEqual(cookieSettings(loadConfig(PRODUCTION)), { name: "__Host-hoard", secure: true });
  });

  test("development uses hoard without Secure, a name apart from RaccoonVTT's rvtt", () => {
    assert.deepEqual(cookieSettings(testConfig()), { name: "hoard", secure: false });
  });

  test("a session lasts 180 days after its last use, and its cookie 400, so the session's row ends it first", () => {
    assert.equal(SESSION_MAX_AGE_S, 15_552_000);
    assert.equal(COOKIE_MAX_AGE_S, 34_560_000);
    assert.ok(COOKIE_MAX_AGE_S > SESSION_MAX_AGE_S);
  });

  test("production refuses the development cookie", () => {
    const prod = loadConfig(PRODUCTION);
    assert.throws(() => assertCookieSettings(prod, { name: "hoard", secure: false }), /development session cookie/);
    assert.throws(() => assertCookieSettings(prod, { name: "__Host-hoard", secure: false }), /development session cookie/);
    assert.throws(() => assertCookieSettings(prod, { name: "hoard", secure: true }), /development session cookie/);
    assert.doesNotThrow(() => assertCookieSettings(prod, cookieSettings(prod)));
  });

  test("production refuses a plain http origin", () => {
    assert.throws(() => assertCookieSettings({ production: true, publicOrigin: "http://hoard.example.com" }, { name: "__Host-hoard", secure: true }), /not https/);
  });

  test("development accepts its own settings", () => {
    const dev = testConfig();
    assert.doesNotThrow(() => assertCookieSettings(dev, cookieSettings(dev)));
  });
});

describe("session lookups", () => {
  function countingStore(now: () => number) {
    const counter = { queries: 0 };
    const pool = {
      query: async () => {
        counter.queries++;
        return { rows: [] };
      },
    };
    return { store: new SessionStore(pool as never, { name: "hoard", secure: false }, now), counter };
  }
  const request = (token: string) => ({ cookies: { hoard: token } });

  test("a cookie that names no session is answered from memory for a minute", async () => {
    let now = 0;
    const { store, counter } = countingStore(() => now);
    const invented = randomToken();
    assert.equal(await store.lookup(request(invented)), null);
    assert.equal(await store.lookup(request(invented)), null);
    assert.equal(counter.queries, 1);
    // Another invented value is its own miss.
    assert.equal(await store.lookup(request(randomToken())), null);
    assert.equal(counter.queries, 2);
    now += 61_000;
    assert.equal(await store.lookup(request(invented)), null);
    assert.equal(counter.queries, 3);
  });

  test("a cookie that is not token-shaped never reaches the database", async () => {
    const { store, counter } = countingStore(() => 0);
    for (const value of ["nope", "", `${randomToken()}x`, "a".repeat(42) + "!"]) assert.equal(await store.lookup(request(value)), null);
    assert.equal(await store.lookup({ cookies: {} }), null);
    assert.equal(counter.queries, 0);
  });

  test("one request looks its session up once, however many ask", async () => {
    const { store, counter } = countingStore(() => 0);
    const req = request(randomToken());
    await Promise.all([store.lookup(req), store.lookup(req), store.lookup(req)]);
    assert.equal(counter.queries, 1);
  });

  test("a transaction-only call refuses to run outside one", async () => {
    const { store } = countingStore(() => 0);
    const req = { ...request(randomToken()), headers: {}, log: { info: () => undefined } };
    await assert.rejects(store.startSession({ query: async () => ({ rows: [] }) } as never, req, "00000000-0000-4000-8000-000000000000"), /needs a transaction/);
  });
});

describe("a rotated session's live sockets", () => {
  test("the rotated session's sockets wait for the reply: nothing is heard before its response closes, and the session is named once after", () => {
    const heard: string[][] = [];
    const stop = onSessionsEnded((ids) => heard.push([...ids]));
    try {
      const raw = new EventEmitter();
      afterRotation({ raw } as unknown as FastifyReply, "a-session");
      assert.deepEqual(heard, [], "not at the commit");
      raw.emit("finish");
      assert.deepEqual(heard, [], "not before the response closes");
      raw.emit("close");
      raw.emit("close");
      assert.deepEqual(heard, [["a-session"]]);
      // A reply that closed before the commit is told at once.
      afterRotation({ raw: Object.assign(new EventEmitter(), { closed: true }) } as unknown as FastifyReply, "another-session");
      assert.deepEqual(heard, [["a-session"], ["another-session"]]);
    } finally {
      stop();
    }
  });
});
