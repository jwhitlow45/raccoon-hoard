import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import { DEFAULT_LOOK } from "#shared/accounts.ts";
import { mintInvite } from "../accounts/invites.ts";
import { setSignupMode } from "../accounts/signupMode.ts";
import { buildApp } from "../app.ts";
import { limitKey } from "../auth/budgets.ts";
import { loadConfig, type Config } from "../config.ts";
import { freshIp, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Sign-up from a sign-up invite on a server without email, and the config
 * every page reads first (docs/design/m1-accounts.md, sections 3, 4.2 and
 * 4.9). Invites are made as the admin command makes them, with
 * `mintInvite()`.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const PASSWORD = "otter-lantern-maple-harbor-kettle";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let config: Config;
let app: FastifyInstance;
const hasher = new TestHasher();
const log = new LogCapture();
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

async function invite(opts: { uses?: number; days?: number } = {}): Promise<{ id: string; token: string }> {
  const made = await mintInvite(pool, { uses: opts.uses ?? 1, days: opts.days ?? 7, note: null });
  canaries.push(made.token);
  return { id: made.invite.id, token: made.token };
}

function address(): string {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  canaries.push(email);
  return email;
}

function name(): string {
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  canaries.push(displayName);
  return displayName;
}

function post(url: string, body: unknown, opts: { ip?: string; cookie?: string; on?: FastifyInstance } = {}): Promise<LightMyRequestResponse> {
  return (opts.on ?? app).inject({
    method: "POST",
    url,
    remoteAddress: opts.ip ?? freshIp(),
    headers: { ...SAME_ORIGIN, ...(opts.cookie ? { cookie: `hoard=${opts.cookie}` } : {}) },
    payload: JSON.stringify(body),
  });
}

function signUp(body: Record<string, unknown>, opts: { ip?: string; cookie?: string; on?: FastifyInstance } = {}): Promise<LightMyRequestResponse> {
  return post("/api/sign-up/invite", { email: address(), displayName: name(), password: PASSWORD, ...body }, opts);
}

function cookieOf(res: LightMyRequestResponse): string {
  const cookie = res.cookies.find((c) => c.name === "hoard");
  assert.ok(cookie, "the answer sets the session cookie");
  canaries.push(cookie.value);
  return cookie.value;
}

async function uses(id: string): Promise<number> {
  const { rows } = await pool.query<{ uses: number }>("select uses from signup_invites where id = $1", [id]);
  return rows[0]?.uses ?? -1;
}

async function accounts(email: string): Promise<number> {
  const { rows } = await pool.query("select 1 from users where email = $1", [email]);
  return rows.length;
}

async function rows(key: string): Promise<number> {
  const { rows: found } = await pool.query<{ n: number }>("select count(*)::int as n from rate_events where key = $1", [key]);
  return found[0]?.n ?? 0;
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

describe("GET /api/config", () => {
  test("says who can sign up, that the server has no email, needs no Turnstile check and adds images by address", async () => {
    const read = async () => (await app.inject({ url: "/api/config" })).json();
    assert.deepEqual(await read(), { signup: "invite", email: false, turnstileSiteKey: null, imageFetch: true, sso: null, passwordLogin: true });
    await setSignupMode(pool, "closed");
    assert.deepEqual(await read(), { signup: "closed", email: false, turnstileSiteKey: null, imageFetch: true, sso: null, passwordLogin: true });
    // A stored open sign-up, from before the server lost its email, reads as invite only.
    await setSignupMode(pool, "open");
    assert.deepEqual(await read(), { signup: "invite", email: false, turnstileSiteKey: null, imageFetch: true, sso: null, passwordLogin: true });
    await setSignupMode(pool, "invite");
  });
});

describe("checking an invite", () => {
  test("a live invite answers 204 and spends nothing", async () => {
    const inv = await invite();
    const res = await post("/api/sign-up-invites/check", { invite: inv.token });
    assert.equal(res.statusCode, 204);
    assert.equal(await uses(inv.id), 0);
  });

  test("an unknown, malformed, expired, revoked or used-up invite answers one 410 invite_gone", async () => {
    const expired = await invite();
    await pool.query("update signup_invites set expires_at = now() - interval '1 second' where id = $1", [expired.id]);
    const revoked = await invite();
    await pool.query("update signup_invites set revoked_at = now() where id = $1", [revoked.id]);
    const usedUp = await invite();
    await pool.query("update signup_invites set uses = max_uses where id = $1", [usedUp.id]);
    const answers = [];
    for (const token of [randomToken(), "short", `${randomToken()}x`, "!".repeat(43), expired.token, revoked.token, usedUp.token]) {
      answers.push(await post("/api/sign-up-invites/check", { invite: token }));
    }
    for (const res of answers) {
      assert.equal(res.statusCode, 410);
      assert.equal(res.body, JSON.stringify({ error: "invite_gone" }));
    }
  });
});

describe("signing up from an invite", () => {
  test("makes the account, signs the device in, spends one use and logs both by ID", async () => {
    const inv = await invite({ uses: 2 });
    const email = address();
    const from = log.lines.length;
    const res = await signUp({ invite: inv.token, email: `  ${email.toUpperCase()} `, displayName: "  Bree of the Vale " });
    assert.equal(res.statusCode, 201);
    const { account } = res.json<{ account: { id: string; email: string; displayName: string; emailConfirmed: null, hasPassword: true } }>();
    assert.deepEqual(account, { id: account.id, email, displayName: "Bree of the Vale", emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK });
    const token = cookieOf(res);
    const me = await app.inject({ url: "/api/account", headers: { cookie: `hoard=${token}` } });
    assert.equal(me.json<{ account: { id: string } }>().account.id, account.id);
    assert.equal(await uses(inv.id), 1);
    const { rows: stored } = await pool.query<{ email_confirmed_at: Date | null; password_hash: string }>("select email_confirmed_at, password_hash from users where id = $1", [account.id]);
    assert.equal(stored[0]?.email_confirmed_at, null, "a server without email never confirms the address");
    assert.match(stored[0]?.password_hash ?? "", /^\$argon2id\$/);
    const { rows: sessions } = await pool.query<{ id: string }>("select id from auth_sessions where token_hash = $1", [sha256(token)]);
    const lines = linesSince(from);
    assert.deepEqual(
      lines.filter((l) => l.msg === "account created").map(({ accountId, inviteId }) => ({ accountId, inviteId })),
      [{ accountId: account.id, inviteId: inv.id }],
    );
    assert.deepEqual(
      lines.filter((l) => l.msg === "signed in").map(({ accountId, sessionId }) => ({ accountId, sessionId })),
      [{ accountId: account.id, sessionId: sessions[0]?.id }],
    );
  });

  test("an invite works for its uses, then answers invite_gone to the check and to sign-up", async () => {
    const inv = await invite({ uses: 2 });
    assert.equal((await signUp({ invite: inv.token })).statusCode, 201);
    assert.equal((await signUp({ invite: inv.token })).statusCode, 201);
    const third = await signUp({ invite: inv.token });
    assert.equal(third.statusCode, 410);
    assert.deepEqual(third.json(), { error: "invite_gone" });
    assert.equal((await post("/api/sign-up-invites/check", { invite: inv.token })).statusCode, 410);
    assert.equal(await uses(inv.id), 2);
  });

  test("makes an account in every sign-up mode, closed included (D-261129-13)", async () => {
    await setSignupMode(pool, "closed");
    try {
      assert.equal((await signUp({ invite: (await invite()).token })).statusCode, 201);
    } finally {
      await setSignupMode(pool, "invite");
    }
  });

  test("a gone invite answers before the limits, the password rules and the address", async () => {
    const ip = freshIp();
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 30)", [limitKey.redeemIp(ip)]);
    const res = await signUp({ invite: randomToken(), password: "short" }, { ip });
    assert.equal(res.statusCode, 410);
    assert.deepEqual(res.json(), { error: "invite_gone" });
  });

  test("a password that breaks a rule answers its reason and spends nothing", async () => {
    const inv = await invite();
    const email = address();
    const displayName = name();
    for (const [password, reason] of [
      ["fourteen chars", "too_short"],
      ["x".repeat(64) + "y".repeat(65), "too_long"],
      ["abcabcabcabcabcabc", "too_common"],
      [email.toUpperCase(), "too_personal"],
      [`${displayName}!!!`, "too_personal"],
      ["Raccoon Hoard!!!", "too_personal"],
    ] as const) {
      const before = hasher.hashes;
      const res = await signUp({ invite: inv.token, email, displayName, password });
      assert.equal(res.statusCode, 400, password);
      assert.deepEqual(res.json(), { error: "password_rejected", reason }, password);
      assert.equal(hasher.hashes, before, "no hash for a refused password");
    }
    assert.equal(await uses(inv.id), 0);
    assert.equal(await accounts(email), 0);
  });

  test("15 and 128 code points are taken, and a decomposed password of 129 that NFC makes 65 signs up and then signs in", async () => {
    for (const password of ["fifteen-chars!!", "\u{1F99D}".repeat(64) + "x".repeat(64)]) {
      assert.equal((await signUp({ invite: (await invite()).token, password })).statusCode, 201, `${[...password].length} code points`);
    }
    const decomposed = `${"e\u0301".repeat(64)}x`;
    assert.equal([...decomposed].length, 129);
    assert.equal([...decomposed.normalize("NFC")].length, 65);
    const email = address();
    assert.equal((await signUp({ invite: (await invite()).token, email, password: decomposed })).statusCode, 201);
    const res = await post("/api/sign-in", { email, password: decomposed });
    assert.equal(res.statusCode, 200);
  });

  test("an address with an account answers 409 email_taken, counted as a failure from the client's address, in any case or spacing", async () => {
    const email = address();
    assert.equal((await signUp({ invite: (await invite()).token, email })).statusCode, 201);
    const inv = await invite();
    const ip = freshIp();
    for (const variant of [email, ` ${email.toUpperCase()}`]) {
      const before = hasher.hashes;
      const res = await signUp({ invite: inv.token, email: variant }, { ip });
      assert.equal(res.statusCode, 409);
      assert.deepEqual(res.json(), { error: "email_taken" });
      assert.equal(hasher.hashes, before, "the address is checked before the hash");
    }
    assert.equal(await rows(limitKey.signinIp(ip)), 2);
    assert.equal(await uses(inv.id), 0);
  });

  test("a comma list, CR LF, a quoted local part and a trailing dot answer invalid_body, as at sign-in", async () => {
    const inv = await invite();
    for (const email of ["a@example.com,b@example.com", "a@example.com\r\nBcc: b@example.com", '"a"@example.com', "a@example.com."]) {
      const res = await signUp({ invite: inv.token, email });
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.json(), { error: "invalid_body", field: "email" });
    }
  });

  test("a display name is 1 to 40 characters once trimmed, with no control or format characters", async () => {
    const inv = await invite();
    for (const displayName of ["", "   ", "x".repeat(41), "Bree\u0007", "Bree\u202e", "Bree\nVale", "\u3164", "\u115f", "\uffa0", "\u2800", "\u200b", "\u0301", "Bree\ud800"]) {
      const res = await signUp({ invite: inv.token, displayName });
      assert.equal(res.statusCode, 400, JSON.stringify(displayName));
      assert.deepEqual(res.json(), { error: "invalid_body", field: "displayName" });
    }
    assert.equal((await signUp({ invite: inv.token, displayName: "\u{1F99D}".repeat(40) })).statusCode, 201);
  });

  test("redeem:ip takes 30 accounts an hour from one address and refuses the next before the hash", async () => {
    const ip = freshIp();
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 29)", [limitKey.redeemIp(ip)]);
    assert.equal((await signUp({ invite: (await invite()).token }, { ip })).statusCode, 201);
    const inv = await invite();
    const before = hasher.hashes;
    const from = log.lines.length;
    const res = await signUp({ invite: inv.token }, { ip });
    assert.equal(res.statusCode, 429);
    assert.deepEqual(res.json(), { error: "rate_limited" });
    assert.deepEqual(limitedSince(from), ["redeem:ip"]);
    assert.ok(Number(res.headers["retry-after"]) > 3_500);
    assert.equal(hasher.hashes, before);
    assert.equal(await uses(inv.id), 0);
  });

  test("a client address slowed by failed sign-ins is slowed here too", async () => {
    const ip = freshIp();
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 20)", [limitKey.signinIp(ip)]);
    const from = log.lines.length;
    const res = await signUp({ invite: (await invite()).token }, { ip });
    assert.equal(res.statusCode, 429);
    assert.deepEqual(limitedSince(from), ["signin:ip"]);
  });

  test("signing up ends the session the device's cookie named", async () => {
    const first = cookieOf(await signUp({ invite: (await invite()).token }));
    const second = await signUp({ invite: (await invite()).token }, { cookie: first });
    assert.equal(second.statusCode, 201);
    const { rows: left } = await pool.query("select 1 from auth_sessions where token_hash = $1", [sha256(first)]);
    assert.equal(left.length, 0);
  });
});

describe("races between app instances", () => {
  test("two sign-ups for one address at once make one account and one 409, and spend one use", async () => {
    const otherPool = testPool({ connectionString: db.url });
    const other = await buildApp({ config, pool: otherPool, log, dist: null, hasher });
    try {
      for (let round = 0; round < 4; round++) {
        const inv = await invite({ uses: 2 });
        const email = address();
        const ip = freshIp();
        const answers = await Promise.all([signUp({ invite: inv.token, email }, { ip }), signUp({ invite: inv.token, email }, { ip, on: other })]);
        assert.deepEqual(answers.map((r) => r.statusCode).sort(), [201, 409], `round ${round}`);
        assert.equal(await accounts(email), 1);
        assert.equal(await uses(inv.id), 1);
        assert.equal(await rows(limitKey.signinIp(ip)), 1);
      }
    } finally {
      await other.close();
      await otherPool.end();
    }
  });

  test("a burst probing taken addresses from one client address, across two instances, records exactly the free 20 before the delay answers", async () => {
    const otherPool = testPool({ connectionString: db.url });
    const other = await buildApp({ config, pool: otherPool, log, dist: null, hasher });
    try {
      const taken: string[] = [];
      for (let i = 0; i < 8; i++) {
        const email = address();
        assert.equal((await signUp({ invite: (await invite()).token, email })).statusCode, 201);
        taken.push(email);
      }
      const inv = await invite({ uses: 50 });
      const ip = freshIp();
      const before = hasher.hashes;
      const from = log.lines.length;
      const answers = await Promise.all(
        Array.from({ length: 40 }, (_, i) => signUp({ invite: inv.token, email: taken[i % taken.length] }, { ip, on: i % 2 === 0 ? app : other })),
      );
      const counts = new Map<number, number>();
      for (const res of answers) counts.set(res.statusCode, (counts.get(res.statusCode) ?? 0) + 1);
      assert.deepEqual(Object.fromEntries(counts), { 409: 20, 429: 20 });
      assert.equal(await rows(limitKey.signinIp(ip)), 20);
      assert.equal(hasher.hashes, before, "no answer reached the hash");
      assert.deepEqual(limitedSince(from), Array.from({ length: 20 }, () => "signin:ip"));
      assert.equal(await uses(inv.id), 0);
    } finally {
      await other.close();
      await otherPool.end();
    }
  });

  test("two sign-ups at an invite's last use make one account and one 410", async () => {
    const otherPool = testPool({ connectionString: db.url });
    const other = await buildApp({ config, pool: otherPool, log, dist: null, hasher });
    try {
      for (let round = 0; round < 4; round++) {
        const inv = await invite({ uses: 1 });
        const answers = await Promise.all([signUp({ invite: inv.token }), signUp({ invite: inv.token }, { on: other })]);
        assert.deepEqual(answers.map((r) => r.statusCode).sort(), [201, 410], `round ${round}`);
        assert.equal(await uses(inv.id), 1);
      }
    } finally {
      await other.close();
      await otherPool.end();
    }
  });
});

describe("the log", () => {
  test("no password, invite, address, display name or token reaches it", () => {
    for (const canary of canaries) assert.ok(!log.text.includes(canary), `a canary reached the log: ${canary.slice(0, 6)}`);
  });
});
