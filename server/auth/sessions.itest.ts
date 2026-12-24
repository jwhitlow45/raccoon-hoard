import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import { DEFAULT_LOOK } from "#shared/accounts.ts";
import { buildApp, CLEANUP_MS, CLEANUP_TIMES } from "../app.ts";
import { loadConfig, type Config } from "../config.ts";
import { CLEAR_SITE_DATA } from "../http/account.ts";
import { accountWithPassword, insertAccount, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { COOKIE_MAX_AGE_S, endSessions, PREVIOUS_TOKEN_SIGN_OUT_S, SESSION_CAP, SessionStore, type EndTarget, type SessionRequest, type SessionRow } from "./sessions.ts";
import { CommitOutcomeUnknown, withTx, type Queryable } from "./tx.ts";

/**
 * Sessions on Postgres (docs/design/m1-accounts.md, sections 4.3, 4.4 and
 * 4.9): startSession(), endSessions(), the request's session and its
 * sliding expiry, sign-out, and the cookie. No route signs in yet, so
 * accounts come from SQL and sessions from startSession() directly, with a
 * request that carries only what startSession() reads.
 */

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };
const JSON_SAME_ORIGIN = { ...SAME_ORIGIN, "content-type": "application/json" };
const PASSWORD = "otter-lantern-maple-harbor-kettle";
const NEW_PASSWORD = "harbor-kettle-otter-lantern-maple";
const hasher = new TestHasher();

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let config: Config;
let app: FastifyInstance;
let store: SessionStore;
const log = new LogCapture();
// Every token, address and name this file makes, none of which may reach the log.
const canaries: string[] = [];

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
  config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE });
  app = await buildApp({ config, pool, log, dist: null });
  store = new SessionStore(pool, { name: "hoard", secure: false });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await db?.drop();
});

/** A request as startSession() reads it, logging into the app's capture so the canary check covers it. */
function request(token?: string, userAgent?: string): SessionRequest {
  return {
    cookies: token === undefined ? {} : { hoard: token },
    headers: userAgent === undefined ? {} : { "user-agent": userAgent },
    log: { info: (fields, msg) => log.write(`${JSON.stringify({ level: 30, msg, ...fields })}\n`) },
  };
}

async function account(): Promise<string> {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  canaries.push(email, displayName);
  return insertAccount(pool, { email, displayName });
}

async function signIn(accountId: string, cookie?: string, opts: { epoch?: number; userAgent?: string; on?: { pool: pg.Pool; store: SessionStore } } = {}): Promise<SessionRow> {
  const on = opts.on ?? { pool, store };
  const row = await withTx(on.pool, (tx) => on.store.startSession(tx, request(cookie, opts.userAgent), accountId, opts.epoch));
  assert.ok(row, "signed in");
  canaries.push(row.token);
  return row;
}

function end(accountId: string, target: EndTarget): Promise<string[]> {
  return withTx(pool, (tx) => endSessions(tx, accountId, target, "revoked", request().log));
}

function getAccount(token: string | undefined, a: FastifyInstance = app, name = "hoard"): Promise<LightMyRequestResponse> {
  return a.inject({ url: "/api/account", headers: token === undefined ? {} : { cookie: `${name}=${token}` } });
}

function signOut(token: string | undefined, headers: InjectOptions["headers"] = SAME_ORIGIN): Promise<LightMyRequestResponse> {
  return app.inject({ method: "DELETE", url: "/api/session", headers: { ...headers, ...(token === undefined ? {} : { cookie: `hoard=${token}` }) } });
}

async function sessionIds(accountId: string): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>("select id from auth_sessions where user_id = $1 order by id", [accountId]);
  return rows.map((r) => r.id);
}

function linesSince(from: number): Record<string, unknown>[] {
  return log.lines
    .slice(from)
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("startSession()", () => {
  test("makes a session stored only as its token's hash, with a device label and 180 days to live", async () => {
    const a = await account();
    const row = await signIn(a, undefined, { userAgent: IPHONE });
    const { rows } = await pool.query("select * from auth_sessions where id = $1", [row.id]);
    const stored = rows[0] as Record<string, unknown>;
    assert.deepEqual(stored.token_hash, sha256(row.token));
    assert.equal(stored.device_label, "Safari on iPhone");
    assert.equal(stored.user_id, a);
    for (const value of Object.values(stored)) assert.ok(!String(value).includes(row.token), "no column holds the token");
    const { rows: life } = await pool.query<{ days: number }>("select extract(epoch from expires_at - now()) / 86400 as days from auth_sessions where id = $1", [row.id]);
    assert.ok(Math.abs((life[0]?.days ?? 0) - 180) < 0.01);

    const res = await getAccount(row.token);
    assert.equal(res.statusCode, 200);
    assert.equal(res.json<{ account: { id: string } }>().account.id, a);
  });

  test("a device with no user agent reads as an unknown device", async () => {
    const row = await signIn(await account());
    const { rows } = await pool.query<{ device_label: string }>("select device_label from auth_sessions where id = $1", [row.id]);
    assert.equal(rows[0]?.device_label, "Unknown device");
  });

  test("replaces the session the device's cookie names, of the same account or another, so a planted session is useless", async () => {
    const victim = await account();
    const attacker = await account();
    const planted = await signIn(attacker);
    const from = log.lines.length;
    const mine = await signIn(victim, planted.token);
    assert.notEqual(mine.token, planted.token);
    assert.deepEqual(await sessionIds(attacker), [], "the attacker's planted session ended");
    assert.equal((await getAccount(planted.token)).statusCode, 401);
    assert.deepEqual(
      linesSince(from).filter((l) => l.msg === "sessions ended"),
      [{ level: 30, msg: "sessions ended", accountId: attacker, count: 1, reason: "replaced" }],
    );

    const again = await signIn(victim, mine.token);
    assert.deepEqual(await sessionIds(victim), [again.id], "signing in again as the same account keeps one session for the device");
  });

  test("an expired session the cookie names is replaced too", async () => {
    const a = await account();
    const old = await signIn(a);
    await pool.query("update auth_sessions set expires_at = now() - interval '1 second' where id = $1", [old.id]);
    const fresh = await signIn(a, old.token);
    assert.deepEqual(await sessionIds(a), [fresh.id]);
  });

  test("with an epoch that moved, or for an account deleted meanwhile, it makes nothing and leaves the cookie's session", async () => {
    const a = await account();
    const held = await signIn(a);
    assert.ok(await signIn(a, undefined, { epoch: 1 }), "the epoch it was read at");
    await pool.query("update users set auth_epoch = auth_epoch + 1 where id = $1", [a]);
    const before = await sessionIds(a);
    const moved = await withTx(pool, (tx) => store.startSession(tx, request(held.token), a, 1));
    assert.equal(moved, null);
    assert.deepEqual(await sessionIds(a), before, "nothing ended and nothing made");

    const gone = randomUUID();
    assert.equal(await withTx(pool, (tx) => store.startSession(tx, request(held.token), gone)), null);
    assert.deepEqual(await sessionIds(a), before);
  });

  test(`the ${SESSION_CAP + 1}st session ends the least recently used`, async () => {
    const a = await account();
    const rows: SessionRow[] = [];
    for (let i = 0; i < SESSION_CAP; i++) rows.push(await signIn(a));
    // Spread the uses so the order is plain, with one session clearly the oldest.
    await pool.query("update auth_sessions set last_seen_at = now() - make_interval(mins => 20 + (random() * 100)::int) where user_id = $1", [a]);
    const oldest = rows[17]!;
    await pool.query("update auth_sessions set last_seen_at = now() - interval '3 days' where id = $1", [oldest.id]);
    const from = log.lines.length;
    const newest = await signIn(a);
    const left = await sessionIds(a);
    assert.equal(left.length, SESSION_CAP);
    assert.ok(!left.includes(oldest.id), "the least recently used ended");
    assert.ok(left.includes(newest.id));
    assert.equal((await getAccount(oldest.token)).statusCode, 401);
    assert.deepEqual(
      linesSince(from).filter((l) => l.msg === "sessions ended"),
      [{ level: 30, msg: "sessions ended", accountId: a, count: 1, reason: "over_cap" }],
    );
  });

  test("is the request's own once its transaction has committed and said so, and not before, after a rollback or when the answer was lost", async () => {
    const id = await account();
    const begin = (req: SessionRequest, end: (tx: Queryable) => Promise<void>) =>
      withTx(pool, async (tx) => {
        const row = await store.startSession(tx, req, id);
        canaries.push(row!.token);
        await end(tx);
        return row!;
      });
    const kept = request();
    const row = await begin(kept, async () => undefined);
    assert.deepEqual(await store.session(kept), { sessionId: row.id, accountId: id });

    const undone = request();
    await assert.rejects(
      begin(undone, async () => {
        throw new Error("the caller changed its mind");
      }),
      /changed its mind/,
    );
    assert.equal(await store.session(undone), null);

    // A deferred check fails at COMMIT itself, standing in for a connection that drops there.
    const lost = request();
    await assert.rejects(
      begin(lost, async (tx) => {
        await tx.query("create temp table lost_commit (n int unique deferrable initially deferred) on commit drop");
        await tx.query("insert into lost_commit values (1), (1)");
      }),
      CommitOutcomeUnknown,
    );
    assert.equal(await store.session(lost), null);
  });

  test("a rotation that rolls back leaves the request without the new token, and one that commits gives it", async () => {
    const id = await account();
    const row = await signIn(id);
    const rotate = async (req: SessionRequest, fail: boolean) => {
      await withTx(pool, async (tx) => {
        const next = await store.rotate(tx, req, { sessionId: row.id, accountId: id });
        canaries.push(next.token);
        if (fail) throw new Error("the caller changed its mind");
      });
    };
    // Neither request has a cookie, so only what the store remembers can say whose it is.
    const [undone, kept] = [request(), request()];
    await assert.rejects(rotate(undone, true), /changed its mind/);
    assert.equal(await store.session(undone), null);
    await rotate(kept, false);
    assert.deepEqual(await store.session(kept), { sessionId: row.id, accountId: id });
  });

  test("the new session is kept even when every other one was used later than its transaction began", async () => {
    const a = await account();
    for (let i = 0; i < SESSION_CAP; i++) await signIn(a);
    await pool.query("update auth_sessions set last_seen_at = now() + interval '1 hour' where user_id = $1", [a]);
    const newest = await signIn(a);
    const left = await sessionIds(a);
    assert.equal(left.length, SESSION_CAP);
    assert.ok(left.includes(newest.id));
  });
});

describe("endSessions()", () => {
  test("ends one, all but one, or all of an account's sessions, and no other account's", async () => {
    const a = await account();
    const b = await account();
    const [a1, a2, a3, a4] = [await signIn(a), await signIn(a), await signIn(a), await signIn(a)];
    const b1 = await signIn(b);
    assert.deepEqual(await end(a, { one: a1!.id }), [a1!.id]);
    assert.deepEqual((await end(a, { allBut: a2!.id })).sort(), [a3!.id, a4!.id].sort());
    assert.deepEqual(await sessionIds(a), [a2!.id]);
    assert.deepEqual(await end(a, { all: true }), [a2!.id]);
    assert.deepEqual(await sessionIds(a), []);
    assert.deepEqual(await sessionIds(b), [b1.id]);
  });

  test("another account's session ID, an unknown ID or one that is not a UUID ends nothing, as a missing one does", async () => {
    const a = await account();
    const b = await account();
    const mine = await signIn(a);
    const theirs = await signIn(b);
    for (const id of [theirs.id, randomUUID(), "not-a-uuid", "", `${mine.id}x`, "1 or 1=1"]) assert.deepEqual(await end(a, { one: id }), [], id);
    assert.deepEqual(await sessionIds(b), [theirs.id]);
    assert.deepEqual(await sessionIds(a), [mine.id]);
  });

  test("logs one sessions ended line after commit, and none on a rollback", async () => {
    const a = await account();
    const s = await signIn(a);
    let from = log.lines.length;
    await assert.rejects(
      withTx(pool, async (tx) => {
        await endSessions(tx, a, { one: s.id }, "revoked", request().log);
        throw new Error("the rest failed");
      }),
      /the rest failed/,
    );
    assert.deepEqual(linesSince(from), []);
    assert.deepEqual(await sessionIds(a), [s.id], "rolled back");
    from = log.lines.length;
    await end(a, { all: true });
    assert.deepEqual(linesSince(from), [{ level: 30, msg: "sessions ended", accountId: a, count: 1, reason: "revoked" }]);
  });

  test("a call that ends nothing writes no line, so the line always means a session ended", async () => {
    const a = await account();
    const s = await signIn(a);
    const from = log.lines.length;
    assert.deepEqual(await end(a, { allBut: s.id }), []);
    assert.deepEqual(await end(a, { one: randomUUID() }), []);
    assert.deepEqual(linesSince(from), []);
  });

  test("refuses to run outside a transaction", async () => {
    await assert.rejects(endSessions(pool, randomUUID(), { all: true }, "revoked", request().log), /needs a transaction/);
  });

  test("waits for the account's row lock, so it never ends sessions under a change still in flight", async () => {
    const a = await account();
    const s = await signIn(a);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked = () => {};
    const hasLock = new Promise<void>((resolve) => (locked = resolve));
    // Another flow, such as a password change, holds the account's row.
    const change = withTx(pool, async (tx) => {
      await tx.query("select 1 from users where id = $1 for update", [a]);
      locked();
      await held;
    });
    await hasLock;
    let done = false;
    const ending = end(a, { all: true }).finally(() => (done = true));
    await delay(150);
    assert.equal(done, false, "endSessions waits");
    assert.deepEqual(await sessionIds(a), [s.id]);
    release();
    await change;
    assert.deepEqual(await ending, [s.id]);
  });
});

describe("the request's session", () => {
  test("GET /api/account answers the account for a live session, and no_session for none, an unknown token or an expired one", async () => {
    const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(email);
    const a = await insertAccount(pool, { email, displayName: "Bree Underhill" });
    const s = await signIn(a);
    const res = await getAccount(s.token);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], "no-store");
    // The session's row ID, never its token, which page requests name (docs/design/m3-pages.md, D-261202-34).
    assert.deepEqual(res.json(), { account: { id: a, email, displayName: "Bree Underhill", emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK }, sessionId: s.id });

    for (const token of [undefined, randomToken(), "not-a-token"]) {
      const none = await getAccount(token);
      assert.equal(none.statusCode, 401, String(token));
      assert.deepEqual(none.json(), { error: "no_session" });
      assert.equal(none.headers["cache-control"], "no-store");
    }
    await pool.query("update auth_sessions set expires_at = now() - interval '1 second' where id = $1", [s.id]);
    assert.equal((await getAccount(s.token)).statusCode, 401);
  });

  test("the expiry slides at most once a day with no cookie, and the last use moves at most every 10 minutes", async () => {
    const s = await signIn(await account());
    const state = async () =>
      (
        await pool.query<{ expires_in_days: number; seen_ago_s: number }>(
          "select extract(epoch from expires_at - now()) / 86400 as expires_in_days, extract(epoch from now() - last_seen_at) as seen_ago_s from auth_sessions where id = $1",
          [s.id],
        )
      ).rows[0]!;

    // Fresh: no write and no cookie.
    await pool.query("update auth_sessions set last_seen_at = now() - interval '5 minutes' where id = $1", [s.id]);
    let res = await getAccount(s.token);
    assert.equal(res.headers["set-cookie"], undefined);
    assert.ok((await state()).seen_ago_s > 299, "the last use stays");

    // Used over 10 minutes ago: the last use moves, the expiry and the cookie do not.
    await pool.query("update auth_sessions set last_seen_at = now() - interval '11 minutes', expires_at = now() + interval '179 days 12 hours' where id = $1", [s.id]);
    res = await getAccount(s.token);
    assert.equal(res.headers["set-cookie"], undefined);
    let now = await state();
    assert.ok(now.seen_ago_s < 5, `the last use moved, ${now.seen_ago_s} s ago`);
    assert.ok(Math.abs(now.expires_in_days - 179.5) < 0.01, "the expiry stays");

    // An expiry over a day old slides back to 180 days. The cookie, set for longer than that when it was minted, is not sent again (D-261129-41).
    await pool.query("update auth_sessions set expires_at = now() + interval '178 days' where id = $1", [s.id]);
    res = await getAccount(s.token);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["set-cookie"], undefined);
    now = await state();
    assert.ok(Math.abs(now.expires_in_days - 180) < 0.01, `slid to ${now.expires_in_days} days`);
  });

  test("a slide or touch after another request rotated or ended the session acts for nobody", async () => {
    for (const change of ["rotate", "end", "expire"] as const) {
      const a = await account();
      const s = await signIn(a);
      // Due both a slide and a touch, so the refresh writes and would send the cookie.
      await pool.query("update auth_sessions set expires_at = now() + interval '178 days', last_seen_at = now() - interval '11 minutes' where id = $1", [s.id]);
      // The request limiter looks the session up before the route runs.
      const req = { cookies: { hoard: s.token } };
      assert.ok(await store.lookup(req), change);

      if (change === "rotate") {
        const rotated = await withTx(pool, (tx) => store.rotate(tx, { cookies: {} }, { sessionId: s.id, accountId: a }));
        canaries.push(rotated.token);
      } else if (change === "end") {
        await end(a, { one: s.id });
      } else {
        await pool.query("update auth_sessions set expires_at = now() - interval '1 second' where id = $1", [s.id]);
      }
      const before = (await pool.query<{ expires_at: Date; last_seen_at: Date }>("select expires_at, last_seen_at from auth_sessions where id = $1", [s.id])).rows[0];

      assert.equal(await store.session(req), null, change);
      assert.equal(await store.session(req), null, `${change}, asked again`);
      assert.equal(await store.lookup(req), null, `${change}: the request holds no session`);
      const after = (await pool.query<{ expires_at: Date; last_seen_at: Date }>("select expires_at, last_seen_at from auth_sessions where id = $1", [s.id])).rows[0];
      assert.deepEqual(after, before, `${change}: the row is unchanged`);
    }
  });

  test("concurrent calls in one request refresh once and all see the session", async () => {
    const a = await account();
    const s = await signIn(a);
    await pool.query("update auth_sessions set expires_at = now() + interval '178 days' where id = $1", [s.id]);
    const req = { cookies: { hoard: s.token } };
    const writes: string[] = [];
    const counting: Queryable = {
      query: (text, values) => {
        if (text.trimStart().startsWith("update")) writes.push(text);
        return pool.query(text, values);
      },
    };
    const answers = await Promise.all([store.session(req, counting), store.session(req, counting), store.session(req, counting)]);
    assert.deepEqual(answers, [0, 1, 2].map(() => ({ sessionId: s.id, accountId: a })));
    assert.equal(writes.length, 1);
  });

  test("a deleted account's session is gone with it", async () => {
    const a = await account();
    const s = await signIn(a);
    await pool.query("delete from users where id = $1", [a]);
    assert.equal((await getAccount(s.token)).statusCode, 401);
  });
});

describe("sign-out", () => {
  test("ends this device's session only, clears the cookie and the site's data, and logs it by ID", async () => {
    const a = await account();
    const here = await signIn(a);
    const there = await signIn(a);
    const from = log.lines.length;
    const res = await signOut(here.token);
    assert.equal(res.statusCode, 204);
    assert.equal(res.headers["set-cookie"], "hoard=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict");
    assert.equal(res.headers["clear-site-data"], CLEAR_SITE_DATA);
    assert.equal(res.headers["clear-site-data"], '"cache", "storage"');
    assert.equal(res.headers["cache-control"], "no-store");
    assert.deepEqual(await sessionIds(a), [there.id]);
    assert.equal((await getAccount(here.token)).statusCode, 401);
    assert.equal((await getAccount(there.token)).statusCode, 200);
    const events = linesSince(from).filter((l) => l.msg === "sessions ended" || l.msg === "signed out");
    assert.deepEqual(
      events.map(({ msg, accountId, sessionId, count, reason }) => ({ msg, accountId, sessionId, count, reason })),
      [
        { msg: "sessions ended", accountId: a, sessionId: undefined, count: 1, reason: "sign_out" },
        { msg: "signed out", accountId: a, sessionId: here.id, count: undefined, reason: undefined },
      ],
    );
  });

  test("without a live session it still answers 204 and clears the cookie and the site's data, and logs nothing", async () => {
    for (const token of [undefined, randomToken()]) {
      const from = log.lines.length;
      const res = await signOut(token);
      assert.equal(res.statusCode, 204);
      assert.equal(res.headers["set-cookie"], "hoard=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict");
      assert.equal(res.headers["clear-site-data"], CLEAR_SITE_DATA);
      assert.ok(!linesSince(from).some((l) => l.msg === "sessions ended" || l.msg === "signed out"));
    }
  });

  test("a request from another site, with a wrong Origin or a text/plain body, is refused and the session stays", async () => {
    const a = await account();
    const s = await signIn(a);
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }, { origin: "null" }, {}]) {
      const res = await signOut(s.token, headers);
      assert.equal(res.statusCode, 403, JSON.stringify(headers));
      assert.deepEqual(res.json(), { error: "cross_origin" });
      assert.equal(res.headers["set-cookie"], undefined);
      assert.equal(res.headers["clear-site-data"], undefined);
    }
    const plain = await app.inject({ method: "DELETE", url: "/api/session", headers: { ...SAME_ORIGIN, cookie: `hoard=${s.token}`, "content-type": "text/plain" }, payload: "{}" });
    assert.equal(plain.statusCode, 415);
    assert.deepEqual(plain.json(), { error: "bad_request" });
    assert.deepEqual(await sessionIds(a), [s.id]);
    // The development origin passes by its exact Origin, as a browser over plain http sends it.
    assert.equal((await signOut(s.token, { origin: config.publicOrigin })).statusCode, 204);
    assert.deepEqual(await sessionIds(a), []);
  });
});

describe("the cookie (D-261129-41)", () => {
  test("is set only when a token is minted, for 400 days: at sign-in and at a password change, and by no read, slide or touch", async () => {
    const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(email);
    const id = await accountWithPassword(pool, hasher, { email, password: PASSWORD });
    const signedIn = await app.inject({ method: "POST", url: "/api/sign-in", headers: JSON_SAME_ORIGIN, payload: JSON.stringify({ email, password: PASSWORD }) });
    assert.equal(signedIn.statusCode, 200, signedIn.body);
    const token = signedIn.cookies.find((c) => c.name === "hoard")!.value;
    canaries.push(token);
    assert.equal(signedIn.headers["set-cookie"], `hoard=${token}; Max-Age=${COOKIE_MAX_AGE_S}; Path=/; HttpOnly; SameSite=Strict`);
    assert.equal(COOKIE_MAX_AGE_S, 34_560_000);

    // Due a slide and a touch, on every read a signed-in page makes.
    await pool.query("update auth_sessions set expires_at = now() + interval '170 days', last_seen_at = now() - interval '1 hour' where user_id = $1", [id]);
    for (const url of ["/api/account", "/api/sessions"]) {
      const res = await app.inject({ url, headers: { cookie: `hoard=${token}`, ...(await pageSession(pool, token)) } });
      assert.equal(res.statusCode, 200, url);
      assert.equal(res.headers["set-cookie"], undefined, url);
    }
    const { rows } = await pool.query<{ days: number }>("select extract(epoch from expires_at - now()) / 86400 as days from auth_sessions where user_id = $1", [id]);
    assert.ok(Math.abs((rows[0]?.days ?? 0) - 180) < 0.01, "the row slid, and decides");

    const changed = await app.inject({
      method: "POST",
      url: "/api/account/password",
      headers: { ...JSON_SAME_ORIGIN, cookie: `hoard=${token}`, ...(await pageSession(pool, token)) },
      payload: JSON.stringify({ password: PASSWORD, newPassword: NEW_PASSWORD }),
    });
    assert.equal(changed.statusCode, 200, changed.body);
    const rotated = changed.cookies.find((c) => c.name === "hoard")!.value;
    canaries.push(rotated);
    assert.notEqual(rotated, token);
    assert.equal(changed.headers["set-cookie"], `hoard=${rotated}; Max-Age=${COOKIE_MAX_AGE_S}; Path=/; HttpOnly; SameSite=Strict`);
  });
});

describe("a rotated session's previous token (D-261129-40)", () => {
  async function rotated(): Promise<{ accountId: string; old: SessionRow; token: string }> {
    const accountId = await account();
    const old = await signIn(accountId);
    const row = await withTx(pool, (tx) => store.rotate(tx, { cookies: {} }, { sessionId: old.id, accountId }));
    canaries.push(row.token);
    return { accountId, old, token: row.token };
  }

  test("for 2 minutes it signs the session out, and is a session for nothing else", async () => {
    const { accountId, old, token } = await rotated();
    // Asked first, so the request limiter's memory of unknown tokens holds it too.
    assert.equal((await getAccount(old.token)).statusCode, 401);
    assert.equal((await app.inject({ url: "/api/sessions", headers: { cookie: `hoard=${old.token}` } })).statusCode, 401);
    const named = await app.inject({ method: "POST", url: "/api/account/name", headers: { ...JSON_SAME_ORIGIN, cookie: `hoard=${old.token}` }, payload: JSON.stringify({ displayName: "Taken over" }) });
    assert.equal(named.statusCode, 401);
    assert.equal((await getAccount(token)).statusCode, 200, "the rotated token still works");

    const from = log.lines.length;
    const out = await signOut(old.token);
    assert.equal(out.statusCode, 204);
    assert.match(String(out.headers["set-cookie"]), /^hoard=;/);
    assert.deepEqual(await sessionIds(accountId), []);
    assert.equal((await getAccount(token)).statusCode, 401, "the session it ended is the rotated one");
    assert.deepEqual(
      linesSince(from)
        .filter((l) => l.msg === "signed out")
        .map((l) => l.sessionId),
      [old.id],
    );
  });

  test("after 2 minutes, or once the session is rotated again, it ends nothing", async () => {
    const late = await rotated();
    await pool.query("update auth_sessions set rotated_at = now() - make_interval(secs => $2) where id = $1", [late.old.id, PREVIOUS_TOKEN_SIGN_OUT_S + 1]);
    assert.equal((await signOut(late.old.token)).statusCode, 204);
    assert.deepEqual(await sessionIds(late.accountId), [late.old.id]);
    assert.equal((await getAccount(late.token)).statusCode, 200);

    const twice = await rotated();
    const again = await withTx(pool, (tx) => store.rotate(tx, { cookies: {} }, { sessionId: twice.old.id, accountId: twice.accountId }));
    canaries.push(again.token);
    assert.equal((await signOut(twice.old.token)).statusCode, 204);
    assert.deepEqual(await sessionIds(twice.accountId), [twice.old.id], "the first token is two rotations old");
    assert.equal((await signOut(twice.token)).statusCode, 204);
    assert.deepEqual(await sessionIds(twice.accountId), [], "the token the second rotation replaced signs it out");
  });

  test("an expired session is not ended by it, and the sign-out still clears the cookie", async () => {
    const { accountId, old } = await rotated();
    await pool.query("update auth_sessions set expires_at = now() - interval '1 second' where user_id = $1", [accountId]);
    const out = await signOut(old.token);
    assert.equal(out.statusCode, 204);
    assert.match(String(out.headers["set-cookie"]), /^hoard=;/);
    assert.deepEqual(await sessionIds(accountId), [old.id], "left for the hourly cleanup");
  });
});

describe("the request limiter", () => {
  test("counts a live session apart from its address, and an invented cookie against the address", async () => {
    const limited = await buildApp({ config, pool, log, dist: null });
    try {
      const s = await signIn(await account());
      const hammer = async (cookie: string | undefined, n: number) => {
        let refused = 0;
        for (let i = 0; i < n; i++) {
          const res = await limited.inject({ url: "/api/account", remoteAddress: "203.0.113.40", headers: cookie ? { cookie: `hoard=${cookie}` } : {} });
          if (res.statusCode === 429) refused++;
        }
        return refused;
      };
      assert.equal(await hammer(s.token, 130), 0, "a session has 600 a minute");
      assert.equal(await hammer(randomToken(), 120), 0, "the address still has its own 120");
      assert.equal(await hammer(undefined, 3), 3);
      assert.equal(await hammer(s.token, 3), 0);
    } finally {
      await limited.close();
    }
  });
});

describe("the hourly cleanup", () => {
  test("deletes expired sessions and keeps live ones", async () => {
    const a = await account();
    const live = await signIn(a);
    const dead = await signIn(a);
    await pool.query("update auth_sessions set expires_at = now() - interval '1 second' where id = $1", [dead.id]);
    mock.timers.enable({ apis: ["setInterval"] });
    const timed = await buildApp({ config, pool, log: new LogCapture(), dist: null, cleanupTimes: CLEANUP_TIMES });
    try {
      mock.timers.tick(CLEANUP_MS);
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && (await sessionIds(a)).length !== 1) await delay(20);
      assert.deepEqual(await sessionIds(a), [live.id]);
    } finally {
      await timed.close();
      mock.timers.reset();
    }
  });
});

describe("the production cookie", () => {
  test("is __Host-hoard with Secure, set for 400 days at sign-in, never by a slide, and cleared on sign-out", async () => {
    const prodConfig = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: db.url,
      DATABASE_APP_ROLE: TEST_APP_ROLE,
      PUBLIC_ORIGIN: "https://hoard.example.com",
      EGRESS_STRICT_PROXY: "http://egress:3128",
      EGRESS_PUBLIC_PROXY: "http://egress:3129",
      SECRET_KEY: Buffer.alloc(32, 1).toString("base64"),
    });
    const prod = await buildApp({ config: prodConfig, pool, log, dist: null });
    try {
      const s = await signIn(await account());
      // Only the production name counts, so a development cookie sent to a production server names no session.
      assert.equal((await getAccount(s.token, prod)).statusCode, 401);
      await pool.query("update auth_sessions set expires_at = now() + interval '170 days' where id = $1", [s.id]);
      const res = await getAccount(s.token, prod, "__Host-hoard");
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["set-cookie"], undefined);
      const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
      canaries.push(email);
      await accountWithPassword(pool, hasher, { email, password: PASSWORD });
      const signedIn = await prod.inject({ method: "POST", url: "/api/sign-in", headers: { ...SAME_ORIGIN, "content-type": "application/json" }, payload: JSON.stringify({ email, password: PASSWORD }) });
      assert.equal(signedIn.statusCode, 200, signedIn.body);
      const minted = signedIn.cookies.find((c) => c.name === "__Host-hoard")!.value;
      canaries.push(minted);
      assert.equal(signedIn.headers["set-cookie"], `__Host-hoard=${minted}; Max-Age=${COOKIE_MAX_AGE_S}; Path=/; HttpOnly; Secure; SameSite=Strict`);
      const out = await prod.inject({ method: "DELETE", url: "/api/session", headers: { ...SAME_ORIGIN, cookie: `__Host-hoard=${s.token}` } });
      assert.equal(out.statusCode, 204);
      assert.equal(out.headers["set-cookie"], "__Host-hoard=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Strict");
      assert.equal((await getAccount(s.token, prod, "__Host-hoard")).statusCode, 401);
    } finally {
      await prod.close();
    }
  });
});

describe("two app instances", () => {
  /**
   * Holds each transaction just after its first row lock until both have
   * one, or for half a second. Taken in one order, the second transaction
   * waits in Postgres for the first's lock and never arrives here, so the
   * first goes on alone after the wait. Taken in opposite orders, both
   * arrive holding one lock each, and each then asks for the other's.
   */
  function lockBarrier(parties: number, ms: number) {
    let arrived = 0;
    let open = () => {};
    const all = new Promise<void>((resolve) => (open = resolve));
    return {
      get arrived() {
        return arrived;
      },
      watch(tx: pg.PoolClient) {
        const original = tx.query.bind(tx) as (text: string, values?: unknown[]) => Promise<pg.QueryResult>;
        let first = true;
        (tx as unknown as { query: unknown }).query = async (text: string, values?: unknown[]) => {
          const result = await original(text, values);
          if (first && text.includes("for update")) {
            first = false;
            if (++arrived >= parties) open();
            await Promise.race([all, delay(ms)]);
          }
          return result;
        };
        return () => delete (tx as unknown as { query?: unknown }).query;
      },
    };
  }

  test("sign-ins that swap two devices between two accounts at once both finish", async () => {
    const other = testPool({ connectionString: db.url });
    const otherStore = new SessionStore(other, { name: "hoard", secure: false });
    try {
      for (let round = 0; round < 4; round++) {
        const a = await account();
        const b = await account();
        const one = await signIn(a);
        const two = await signIn(b, undefined, { on: { pool: other, store: otherStore } });
        const barrier = lockBarrier(2, 400);
        const swap = (p: pg.Pool, s: SessionStore, cookie: string, to: string) =>
          withTx(p, async (tx) => {
            const restore = barrier.watch(tx);
            try {
              return await s.startSession(tx, request(cookie), to);
            } finally {
              restore();
            }
          });
        const [oneNow, twoNow] = await Promise.all([swap(pool, store, one.token, b), swap(other, otherStore, two.token, a)]);
        assert.ok(oneNow && twoNow, "both finished");
        canaries.push(oneNow.token, twoNow.token);
        assert.deepEqual(await sessionIds(a), [twoNow.id]);
        assert.deepEqual(await sessionIds(b), [oneNow.id]);
        assert.equal((await getAccount(oneNow.token)).json<{ account: { id: string } }>().account.id, b);
        assert.equal((await getAccount(twoNow.token)).json<{ account: { id: string } }>().account.id, a);
        assert.equal(barrier.arrived, 2, "the second reached its first lock only after the first committed");
      }
    } finally {
      await other.end();
    }
  });
});

describe("the log", () => {
  test("holds no token, address or display name from any test above", () => {
    assert.ok(canaries.length > 50);
    assert.ok(log.text.includes('"msg":"sessions ended"'));
    for (const canary of canaries) assert.ok(!log.text.includes(canary), `the log holds ${canary.slice(0, 12)}...`);
  });
});
