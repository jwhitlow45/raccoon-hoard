import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { sha256 } from "#core/server/tokens.ts";
import { DEFAULT_LOOK } from "#shared/accounts.ts";
import { buildApp } from "../app.ts";
import { addressHmac, addressKey } from "../auth/addressKey.ts";
import { limitKey } from "../auth/budgets.ts";
import { loadConfig, type Config } from "../config.ts";
import { accountWithPassword, freshIp, latch, prepareTestDatabase, recordingPool, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Sign-in (docs/design/m1-accounts.md, sections 4.3, 4.8 and 6): the
 * answer, the same answer and the same work for an address with and
 * without an account, the hashing queue, the epoch recheck and the slow
 * limits. Each test signs in from an address of its own, so the limits
 * one test spends never reach another.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const PASSWORD = "otter-lantern-maple-harbor-kettle";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let config: Config;
let app: FastifyInstance;
const hasher = new TestHasher();
const log = new LogCapture();
// Every password, address and token this file makes, none of which may reach the log.
const canaries: string[] = [PASSWORD];

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
  config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE });
  app = await buildApp({ config, pool, log, dist: null, hasher });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await db?.drop();
});

function address(): string {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  canaries.push(email);
  return email;
}

async function account(opts: { email?: string; password?: string } = {}): Promise<{ id: string; email: string }> {
  const email = opts.email ?? address();
  return { id: await accountWithPassword(pool, hasher, { email, password: opts.password ?? PASSWORD }), email };
}

function signIn(body: unknown, opts: { ip?: string; cookie?: string; on?: FastifyInstance } = {}): Promise<LightMyRequestResponse> {
  return (opts.on ?? app).inject({
    method: "POST",
    url: "/api/sign-in",
    remoteAddress: opts.ip ?? freshIp(),
    headers: { ...SAME_ORIGIN, ...(opts.cookie ? { cookie: `hoard=${opts.cookie}` } : {}) },
    payload: JSON.stringify(body),
  });
}

function cookieOf(res: LightMyRequestResponse): string {
  const cookie = res.cookies.find((c) => c.name === "hoard");
  assert.ok(cookie, "the answer sets the session cookie");
  canaries.push(cookie.value);
  return cookie.value;
}

/** Headers that must be equal between two answers: all of them but the date. */
function comparable(res: LightMyRequestResponse): Record<string, unknown> {
  const { date: _date, ...rest } = res.headers;
  return rest;
}

async function rows(key: string): Promise<number> {
  const { rows: found } = await pool.query<{ n: number }>("select count(*)::int as n from rate_events where key = $1", [key]);
  return found[0]?.n ?? 0;
}

async function fill(key: string, n: number, agoSeconds = 1): Promise<void> {
  await pool.query("insert into rate_events (key, at) select $1, now() - make_interval(secs => $3) from generate_series(1, $2)", [key, n, agoSeconds]);
}

function linesSince(from: number): Record<string, unknown>[] {
  return log.lines
    .slice(from)
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** The families of the `rate limited` lines written since `from`. */
function limitedSince(from: number): unknown[] {
  return linesSince(from)
    .filter((l) => l.msg === "rate limited")
    .map((l) => l.limit);
}

describe("signing in", () => {
  test("the right password answers the account and a session cookie, and logs the sign-in by ID", async () => {
    const a = await account();
    const from = log.lines.length;
    const res = await signIn({ email: a.email, password: PASSWORD });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { account: { id: a.id, email: a.email, displayName: "Test account", emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK } });
    const token = cookieOf(res);
    const session = await pool.query<{ id: string }>("select id from auth_sessions where token_hash = $1", [sha256(token)]);
    assert.equal(session.rows.length, 1);
    const me = await app.inject({ url: "/api/account", headers: { cookie: `hoard=${token}` } });
    assert.equal(me.json<{ account: { id: string } }>().account.id, a.id);
    const lines = linesSince(from).filter((l) => l.msg === "signed in");
    assert.deepEqual(lines.map(({ accountId, sessionId }) => ({ accountId, sessionId })), [{ accountId: a.id, sessionId: session.rows[0]?.id }]);
  });

  test("an address in any case or spacing signs in to the one account it names", async () => {
    const a = await account({ email: `bree-${randomUUID().slice(0, 8)}@example.com` });
    canaries.push(a.email);
    const res = await signIn({ email: `  ${a.email.toUpperCase()}\t`, password: PASSWORD });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json<{ account: { id: string } }>().account.id, a.id);
  });

  test("a decomposed password signs in as its composed form, since both are hashed and checked as NFC", async () => {
    const decomposed = `${"e\u0301".repeat(16)}-tide`;
    const a = await account({ password: decomposed });
    assert.equal((await signIn({ email: a.email, password: decomposed })).statusCode, 200);
    assert.equal((await signIn({ email: a.email, password: decomposed.normalize("NFC") })).statusCode, 200);
  });

  test("signing in ends the session the device's cookie named, of the same account or another", async () => {
    const mine = await account();
    const theirs = await account();
    const planted = cookieOf(await signIn({ email: theirs.email, password: PASSWORD }));
    const res = await signIn({ email: mine.email, password: PASSWORD }, { cookie: planted });
    assert.equal(res.statusCode, 200);
    const { rows: left } = await pool.query("select 1 from auth_sessions where token_hash = $1", [sha256(planted)]);
    assert.equal(left.length, 0, "the planted session is gone");
    assert.notEqual(cookieOf(res), planted);
  });

  test("a body that fails its schema answers invalid_body naming the field, before any limit or hash", async () => {
    const ip = freshIp();
    const verifies = hasher.verifies;
    for (const [body, field] of [
      [{ email: "a@example.com,b@example.com", password: PASSWORD }, "email"],
      [{ email: "a@example.com\r\nBcc: b@example.com", password: PASSWORD }, "email"],
      [{ email: '"a"@example.com', password: PASSWORD }, "email"],
      [{ email: "a@example.com.", password: PASSWORD }, "email"],
      [{ email: "a@example.com", password: "" }, "password"],
      [{ email: "a@example.com", password: "x".repeat(129) }, "password"],
      [{ email: "a@example.com", password: "\u00e9".repeat(2_049) }, "password"],
      [{ email: "a@example.com", password: PASSWORD, turnstileToken: "x".repeat(2_049) }, "turnstileToken"],
    ] as const) {
      const res = await signIn(body, { ip });
      assert.equal(res.statusCode, 400, JSON.stringify(body).slice(0, 60));
      assert.deepEqual(res.json(), { error: "invalid_body", field });
    }
    assert.equal(hasher.verifies, verifies);
    assert.equal(await rows(limitKey.signinTry(ip)), 0);
  });

  test("128 code points once composed is a password sign-in reads, though it has 256 as typed", async () => {
    const ip = freshIp();
    const res = await signIn({ email: address(), password: "e\u0301".repeat(128) }, { ip });
    assert.equal(res.statusCode, 401);
  });
});

describe("the same answer and the same work for any address", () => {
  test("a wrong password and an unknown address answer the same status, body and headers, after one verify each", async () => {
    const a = await account();
    const gone = await account();
    await pool.query("delete from users where id = $1", [gone.id]);
    const answers: LightMyRequestResponse[] = [];
    for (const email of [a.email, address(), gone.email]) {
      const before = hasher.verifies;
      answers.push(await signIn({ email, password: "not-the-password-at-all" }));
      assert.equal(hasher.verifies - before, 1, "one verify");
    }
    for (const res of answers) {
      assert.equal(res.statusCode, 401);
      assert.equal(res.body, JSON.stringify({ error: "wrong_sign_in" }));
      assert.deepEqual(comparable(res), comparable(answers[0]!));
      assert.equal(res.headers["set-cookie"], undefined);
    }
  });

  test("a wrong password and an unknown address run the same statements", async () => {
    const statements: string[] = [];
    const recorded = await buildApp({ config, pool: recordingPool(pool, statements), log: new LogCapture(), dist: null, hasher });
    try {
      const a = await account();
      const run = async (email: string) => {
        statements.length = 0;
        assert.equal((await signIn({ email, password: "not-the-password-at-all" }, { on: recorded })).statusCode, 401);
        return [...statements];
      };
      const known = await run(a.email);
      const unknown = await run(address());
      assert.ok(known.length > 3, "the sign-in ran its statements");
      assert.deepEqual(unknown, known);
    } finally {
      await recorded.close();
    }
  });

  test("40 interleaved sign-ins take about as long for an address with an account as for one without, in one of three tries", async () => {
    const a = await account();
    const time = async (email: string) => {
      const start = process.hrtime.bigint();
      assert.equal((await signIn({ email, password: "not-the-password-at-all" })).statusCode, 401);
      return Number(process.hrtime.bigint() - start) / 1e6;
    };
    // The fastest of each, since other work on the machine only ever adds time, and by more than the hash takes. It can
    // still slow every one of a try's, so another try settles it: a difference the server makes shows in all three.
    const tries: string[] = [];
    while (tries.length < 3) {
      const known: number[] = [];
      const unknown: number[] = [];
      for (let i = 0; i < 40; i++) {
        if (i % 2 === 0) known.push(await time(a.email));
        else unknown.push(await time(address()));
      }
      const [fastest, other] = [Math.min(...known), Math.min(...unknown)];
      if (fastest / other > 0.75 && fastest / other < 1.25) return;
      tries.push(`known ${fastest.toFixed(1)} ms, unknown ${other.toFixed(1)} ms`);
    }
    assert.fail(tries.join(". "));
  });

  test("each failure records one row for the client's address and one for the typed address, which every spelling of it shares", async () => {
    const a = await account();
    const ip = freshIp();
    for (const email of [a.email, a.email.toUpperCase(), ` ${a.email} `]) {
      assert.equal((await signIn({ email, password: "not-the-password-at-all" }, { ip })).statusCode, 401);
    }
    assert.equal(await rows(limitKey.signinIp(ip)), 3);
    assert.equal(await rows(limitKey.signinAddr(addressHmac(addressKey(config.secretKey), a.email))), 3);
    const { rows: keys } = await pool.query<{ key: string }>("select key from rate_events where key like 'signin:addr:%'");
    for (const { key } of keys) assert.ok(!key.includes("@") && !key.includes("example"), "the typed address is never stored");
  });

  test("a failure logs the account's ID when the address has one, and never the address", async () => {
    const a = await account();
    const unknown = address();
    const from = log.lines.length;
    await signIn({ email: a.email, password: "not-the-password-at-all" });
    await signIn({ email: unknown, password: "not-the-password-at-all" });
    const failed = linesSince(from).filter((l) => l.msg === "sign-in failed");
    // Every field but pino's own, so nothing else rides along, even what the scrubber would catch.
    const own = (line: Record<string, unknown>) => Object.fromEntries(Object.entries(line).filter(([key]) => !["level", "time", "pid", "hostname", "reqId", "msg"].includes(key)));
    assert.deepEqual(failed.map(own), [{ accountId: a.id, reason: "wrong_password" }, { reason: "no_account" }]);
  });
});

describe("the hashing queue", () => {
  test("the eleventh sign-in at once answers 429 busy before any verify, and the ten in the queue finish", async () => {
    const a = await account();
    const held = latch();
    hasher.hold = held.wait;
    const before = hasher.verifies;
    try {
      const queued = Array.from({ length: 10 }, () => signIn({ email: a.email, password: "not-the-password-at-all" }));
      while (hasher.semaphore.active < 2 || hasher.semaphore.waiting < 8) await new Promise((resolve) => setTimeout(resolve, 5));
      const eleventh = await signIn({ email: a.email, password: "not-the-password-at-all" });
      assert.equal(eleventh.statusCode, 429);
      assert.deepEqual(eleventh.json(), { error: "busy" });
      assert.equal(eleventh.headers["retry-after"], "2");
      assert.equal(hasher.verifies - before, 2, "only the two running verifies have started");
      held.open();
      for (const res of await Promise.all(queued)) assert.equal(res.statusCode, 401);
      assert.equal(hasher.verifies - before, 10);
    } finally {
      hasher.hold = null;
      held.open();
    }
  });
});

describe("the epoch recheck", () => {
  test("a sign-in whose verify is held across a password change answers wrong_sign_in, leaves no session and gives back its success slot", async () => {
    const a = await account();
    const ip = freshIp();
    const held = latch();
    hasher.hold = held.wait;
    let pending: Promise<LightMyRequestResponse>;
    try {
      const before = hasher.verifies;
      pending = signIn({ email: a.email, password: PASSWORD }, { ip });
      while (hasher.verifies === before) await new Promise((resolve) => setTimeout(resolve, 5));
      // What every password change, reset and email change does to the account.
      await pool.query("update users set auth_epoch = auth_epoch + 1 where id = $1", [a.id]);
    } finally {
      hasher.hold = null;
      held.open();
    }
    const from = log.lines.length;
    const res = await pending;
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.json(), { error: "wrong_sign_in" });
    assert.equal(res.headers["set-cookie"], undefined);
    const { rows: sessions } = await pool.query("select 1 from auth_sessions where user_id = $1", [a.id]);
    assert.equal(sessions.length, 0);
    assert.equal(await rows(limitKey.signinOk(ip)), 0);
    assert.deepEqual(
      linesSince(from)
        .filter((l) => l.msg === "sign-in failed")
        .map(({ accountId, reason }) => ({ accountId, reason })),
      [{ accountId: a.id, reason: "epoch_moved" }],
    );
  });

  test("an account deleted during the verify leaves no session", async () => {
    const a = await account();
    const held = latch();
    hasher.hold = held.wait;
    let pending: Promise<LightMyRequestResponse>;
    try {
      const before = hasher.verifies;
      pending = signIn({ email: a.email, password: PASSWORD });
      while (hasher.verifies === before) await new Promise((resolve) => setTimeout(resolve, 5));
      await pool.query("delete from users where id = $1", [a.id]);
    } finally {
      hasher.hold = null;
      held.open();
    }
    const res = await pending;
    assert.equal(res.statusCode, 401);
    const { rows: sessions } = await pool.query("select 1 from auth_sessions where user_id = $1", [a.id]);
    assert.equal(sessions.length, 0);
  });
});

describe("the sign-in limits", () => {
  test("signin:try takes 100 attempts an hour from one address, whatever their result, and refuses the next before any verify", async () => {
    const a = await account();
    const ip = freshIp();
    await fill(limitKey.signinTry(ip), 99);
    assert.equal((await signIn({ email: a.email, password: PASSWORD }, { ip })).statusCode, 200);
    const before = hasher.verifies;
    const from = log.lines.length;
    const res = await signIn({ email: a.email, password: PASSWORD }, { ip });
    assert.equal(res.statusCode, 429);
    assert.deepEqual(limitedSince(from), ["signin:try"]);
    assert.deepEqual(res.json(), { error: "rate_limited" });
    assert.ok(Number(res.headers["retry-after"]) > 3_500, `Retry-After ${res.headers["retry-after"]}`);
    assert.equal(hasher.verifies, before);
    assert.equal(await rows(limitKey.signinTry(ip)), 100, "a refused attempt takes no slot");
  });

  test("signin:ok refuses the 31st success in an hour before the hash", async () => {
    const a = await account();
    const ip = freshIp();
    await fill(limitKey.signinOk(ip), 30);
    const before = hasher.verifies;
    const from = log.lines.length;
    const res = await signIn({ email: a.email, password: PASSWORD }, { ip });
    assert.equal(res.statusCode, 429);
    assert.deepEqual(limitedSince(from), ["signin:ok"]);
    assert.deepEqual(res.json(), { error: "rate_limited" });
    assert.equal(hasher.verifies, before);
  });

  test("signin:ok's last slot goes to one of two sign-ins that both passed the read before the hash", async () => {
    const a = await account();
    const ip = freshIp();
    await fill(limitKey.signinOk(ip), 29);
    const from = log.lines.length;
    const answers = await Promise.all([signIn({ email: a.email, password: PASSWORD }, { ip }), signIn({ email: a.email, password: PASSWORD }, { ip })]);
    assert.deepEqual(answers.map((r) => r.statusCode).sort(), [200, 429]);
    assert.deepEqual(limitedSince(from), ["signin:ok"], "the refusal in the success transaction logs too");
    assert.equal(await rows(limitKey.signinOk(ip)), 30);
    const { rows: sessions } = await pool.query("select 1 from auth_sessions where user_id = $1", [a.id]);
    assert.equal(sessions.length, 1);
  });

  test("signin:ip lets 20 failures in 10 minutes through, then each retry waits a delay that grows", async () => {
    const a = await account();
    const ip = freshIp();
    for (let i = 0; i < 20; i++) assert.equal((await signIn({ email: a.email, password: "not-the-password-at-all" }, { ip })).statusCode, 401, `failure ${i + 1}`);
    const before = hasher.verifies;
    const from = log.lines.length;
    const slowed = await signIn({ email: a.email, password: PASSWORD }, { ip });
    assert.equal(slowed.statusCode, 429);
    assert.deepEqual(limitedSince(from), ["signin:ip"]);
    assert.equal(slowed.headers["retry-after"], "1");
    assert.equal(hasher.verifies, before, "a slowed sign-in never reaches the hasher");

    const later = freshIp();
    await fill(limitKey.signinIp(later), 25, 2);
    const waits = await signIn({ email: a.email, password: PASSWORD }, { ip: later });
    assert.equal(waits.statusCode, 429);
    assert.equal(waits.headers["retry-after"], "30", "2^5 seconds after the latest, 2 of them gone");
  });

  test("a thousand failures to an address from everywhere never lock its owner out", async () => {
    const a = await account();
    await fill(limitKey.signinAddr(addressHmac(addressKey(config.secretKey), a.email)), 1_000);
    assert.equal((await signIn({ email: a.email, password: PASSWORD })).statusCode, 200);
  });

  test("the counts outlive the app: a new app on the same database refuses what the old one counted", async () => {
    const ip = freshIp();
    await fill(limitKey.signinTry(ip), 100);
    const fresh = await buildApp({ config, pool, log: new LogCapture(), dist: null, hasher });
    try {
      assert.equal((await signIn({ email: address(), password: PASSWORD }, { ip, on: fresh })).statusCode, 429);
    } finally {
      await fresh.close();
    }
  });
});

describe("the log", () => {
  test("no password, address, token or address HMAC reaches it", async () => {
    const hmacs = canaries.filter((c) => c.includes("@")).map((email) => addressHmac(addressKey(config.secretKey), email));
    for (const canary of [...canaries, ...hmacs]) assert.ok(!log.text.includes(canary), `a canary reached the log: ${canary.slice(0, 6)}`);
  });
});
