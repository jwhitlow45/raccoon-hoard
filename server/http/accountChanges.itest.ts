import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import { DEFAULT_LOOK } from "#shared/accounts.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { lockForChange } from "../accounts/reauth.ts";
import { buildApp } from "../app.ts";
import { HttpError } from "../auth/http.ts";
import { limitKey } from "../auth/budgets.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { runSchemaOn } from "../db.ts";
import { accountWithPassword, freshIp, latch, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { CLEAR_SITE_DATA } from "./account.ts";

/**
 * The account's own changes (docs/design/m1-accounts.md, sections 4.4, 4.6
 * and 4.9): the display name, the password and **Delete account**, the
 * current-password check with its limits, and **Signed-in devices** with
 * **Sign out all other devices**. Accounts are made with a real hash, and
 * devices signed in through the sign-in route.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const PASSWORD = "otter-lantern-maple-harbor-kettle";
const NEW_PASSWORD = "harbor-kettle-otter-lantern-maple";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let app: FastifyInstance;
const hasher = new TestHasher();
const log = new LogCapture();
const canaries: string[] = [PASSWORD, NEW_PASSWORD];

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
  app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log, dist: null, hasher });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await db?.drop();
});

type Who = { id: string; email: string; displayName: string };

async function account(): Promise<Who> {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  canaries.push(email, displayName);
  return { id: await accountWithPassword(pool, hasher, { email, password: PASSWORD, displayName }), email, displayName };
}

function cookieOf(res: LightMyRequestResponse): string {
  const cookie = res.cookies.find((c) => c.name === "hoard");
  assert.ok(cookie?.value, "the answer sets the session cookie");
  canaries.push(cookie.value);
  return cookie.value;
}

/** Signs a new device in, and hands back its cookie. */
async function device(who: Who, password = PASSWORD, userAgent?: string): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/sign-in", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, ...(userAgent ? { "user-agent": userAgent } : {}) }, payload: JSON.stringify({ email: who.email, password }) });
  assert.equal(res.statusCode, 200, res.body);
  return cookieOf(res);
}

async function call(method: InjectOptions["method"], url: string, cookie: string | undefined, body?: unknown, ip = freshIp()): Promise<LightMyRequestResponse> {
  // As the app's own pages call: a JSON body says so, and a request without one sends no content type. The name's change
  // names its page's session, which here is the cookie's own (server/http/account.itest.ts tries others).
  const session = url === "/api/account/name" && cookie ? await sessionId(cookie) : undefined;
  const headers = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie: `hoard=${cookie}` } : {}), ...(session ? { [PAGE_SESSION_HEADER]: session } : {}) };
  return app.inject({ method, url, remoteAddress: ip, headers, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
}

async function signedIn(cookie: string): Promise<boolean> {
  return (await app.inject({ url: "/api/account", headers: { cookie: `hoard=${cookie}` } })).statusCode === 200;
}

async function sessionIds(accountId: string): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>("select id from auth_sessions where user_id = $1 order by id", [accountId]);
  return rows.map((r) => r.id);
}

async function sessionId(cookie: string): Promise<string | undefined> {
  const { rows } = await pool.query<{ id: string }>("select id from auth_sessions where token_hash = $1", [sha256(cookie)]);
  return rows[0]?.id;
}

async function rows(key: string): Promise<number> {
  const { rows: found } = await pool.query<{ n: number }>("select count(*)::int as n from rate_events where key = $1", [key]);
  return found[0]?.n ?? 0;
}

async function epoch(accountId: string): Promise<number> {
  const { rows: found } = await pool.query<{ auth_epoch: number }>("select auth_epoch from users where id = $1", [accountId]);
  return found[0]?.auth_epoch ?? -1;
}

/** One email link of each purpose for the account, with its address, and a sign-up link to its address, which names no account. */
async function plantLinks(who: Who): Promise<void> {
  const insert = (purpose: string, userId: string | null, authEpoch: number | null) =>
    pool.query("insert into email_tokens (token_hash, purpose, email, user_id, auth_epoch, expires_at) values ($1, $2, $3, $4, $5, now() + interval '1 day')", [sha256(randomToken()), purpose, who.email, userId, authEpoch]);
  await insert("signup", null, null);
  await insert("confirm", who.id, null);
  await insert("reset", who.id, 1);
  await insert("email_change", who.id, 1);
}

async function links(who: Who): Promise<string[]> {
  const { rows: found } = await pool.query<{ purpose: string }>("select purpose from email_tokens where email = $1 or user_id = $2 order by purpose", [who.email, who.id]);
  return found.map((r) => r.purpose);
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

describe("the display name", () => {
  test("changes, trimmed and composed, ends no session, and logs by ID", async () => {
    const who = await account();
    const here = await device(who);
    const other = await device(who);
    const from = log.lines.length;
    const res = await call("POST", "/api/account/name", here, { displayName: "  Bree of the Vale  " });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { account: { id: who.id, email: who.email, displayName: "Bree of the Vale", emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK } });
    assert.ok(await signedIn(other), "no session ends");
    assert.deepEqual(
      linesSince(from)
        .filter((l) => l.msg === "name changed")
        .map(({ accountId }) => accountId),
      [who.id],
    );
  });

  test("refuses a name out of bounds and a device with no session", async () => {
    const here = await device(await account());
    for (const displayName of ["", "x".repeat(41), "Bree\u202e", "\u3164", "\u2800", "\u0301", "\ud800Bree"]) {
      const res = await call("POST", "/api/account/name", here, { displayName });
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.json(), { error: "invalid_body", field: "displayName" });
    }
    assert.deepEqual((await call("POST", "/api/account/name", undefined, { displayName: "Bree" })).json(), { error: "no_session" });
  });
});

describe("the password change", () => {
  test("writes the new hash, raises the epoch, voids reset and change links, signs every other device out and gives this one a new token", async () => {
    const who = await account();
    const here = await device(who);
    const others = [await device(who), await device(who)];
    const id = await sessionId(here);
    await plantLinks(who);
    const before = await epoch(who.id);
    const from = log.lines.length;

    const res = await call("POST", "/api/account/password", here, { password: PASSWORD, newPassword: NEW_PASSWORD });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { account: { id: who.id, email: who.email, displayName: who.displayName, emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK } });
    const rotated = cookieOf(res);
    assert.notEqual(rotated, here);
    assert.equal(await sessionId(rotated), id, "the same session, with a new token");
    assert.equal(await signedIn(here), false, "the old token no longer works");
    assert.equal(await signedIn(rotated), true);
    for (const other of others) assert.equal(await signedIn(other), false, "every other device is signed out");
    assert.deepEqual(await sessionIds(who.id), [id]);
    assert.equal(await epoch(who.id), before + 1);
    assert.deepEqual(await links(who), ["confirm", "signup"], "unused reset and email change links are gone");

    const lines = linesSince(from);
    assert.deepEqual(
      lines.filter((l) => l.msg === "sessions ended").map(({ accountId, count, reason }) => ({ accountId, count, reason })),
      [{ accountId: who.id, count: 2, reason: "password_change" }],
    );
    assert.deepEqual(
      lines.filter((l) => l.msg === "password changed").map(({ accountId }) => accountId),
      [who.id],
    );

    assert.equal((await call("POST", "/api/sign-in", undefined, { email: who.email, password: PASSWORD })).statusCode, 401);
    assert.equal(await signedIn(await device(who, NEW_PASSWORD)), true);
  });

  test("a wrong current password answers 403 wrong_password, counts against the account and the address, and changes nothing", async () => {
    const who = await account();
    const here = await device(who);
    const ip = freshIp();
    const from = log.lines.length;
    const res = await call("POST", "/api/account/password", here, { password: "not-the-password-at-all", newPassword: NEW_PASSWORD }, ip);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json(), { error: "wrong_password" });
    assert.deepEqual(
      linesSince(from)
        .filter((l) => l.msg === "reauth failed")
        .map(({ accountId, reason }) => ({ accountId, reason })),
      [{ accountId: who.id, reason: "wrong_password" }],
      "a wrong current password leaves a line by ID",
    );
    assert.equal(await rows(limitKey.reauth(who.id)), 1);
    assert.equal(await rows(limitKey.signinIp(ip)), 1);
    assert.equal(await rows(limitKey.reauthTry(who.id)), 1);
    assert.equal(await signedIn(here), true);
    assert.equal(await epoch(who.id), 1);
  });

  test("the new password follows the rules, with this account's address and name", async () => {
    const who = await account();
    const here = await device(who);
    for (const [newPassword, reason] of [
      ["fourteen chars", "too_short"],
      [who.email, "too_personal"],
      [`${who.displayName}!!`, "too_personal"],
      ["aaaaaaaaaaaaaaaaaaaa", "too_common"],
    ] as const) {
      const res = await call("POST", "/api/account/password", here, { password: PASSWORD, newPassword });
      assert.equal(res.statusCode, 400, newPassword);
      assert.deepEqual(res.json(), { error: "password_rejected", reason });
    }
    assert.equal(await epoch(who.id), 1);
  });

  test("a check held across another password change answers wrong_password and writes nothing", async () => {
    const who = await account();
    const here = await device(who);
    const held = latch();
    hasher.hold = held.wait;
    let pending: Promise<LightMyRequestResponse>;
    try {
      const before = hasher.verifies;
      pending = call("POST", "/api/account/password", here, { password: PASSWORD, newPassword: NEW_PASSWORD });
      while (hasher.verifies === before) await new Promise((resolve) => setTimeout(resolve, 5));
      await pool.query("update users set auth_epoch = auth_epoch + 1 where id = $1", [who.id]);
    } finally {
      hasher.hold = null;
      held.open();
    }
    const res = await pending;
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json(), { error: "wrong_password" });
    assert.equal(await signedIn(here), true, "the old token still works, since nothing was written");
    assert.equal(await epoch(who.id), 2);
  });

  test("a change whose own session ended during the check answers no_session and writes nothing", async () => {
    const who = await account();
    const here = await device(who);
    const held = latch();
    hasher.hold = held.wait;
    let pending: Promise<LightMyRequestResponse>;
    try {
      const before = hasher.verifies;
      pending = call("POST", "/api/account/password", here, { password: PASSWORD, newPassword: NEW_PASSWORD });
      while (hasher.verifies === before) await new Promise((resolve) => setTimeout(resolve, 5));
      await pool.query("delete from auth_sessions where user_id = $1", [who.id]);
    } finally {
      hasher.hold = null;
      held.open();
    }
    const res = await pending;
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.json(), { error: "no_session" });
    assert.equal(await epoch(who.id), 1);
  });

  test("a sign-in held across a real password change answers wrong_sign_in and leaves no session", async () => {
    const who = await account();
    const here = await device(who);
    const held = latch();
    hasher.hold = held.wait;
    let pending: Promise<LightMyRequestResponse>;
    let change: LightMyRequestResponse;
    try {
      const before = hasher.verifies;
      pending = call("POST", "/api/sign-in", undefined, { email: who.email, password: PASSWORD });
      while (hasher.verifies === before) await new Promise((resolve) => setTimeout(resolve, 5));
      // Only the sign-in's verify waits: the change takes the queue's other place, and commits.
      hasher.hold = null;
      change = await call("POST", "/api/account/password", here, { password: PASSWORD, newPassword: NEW_PASSWORD });
      assert.equal(change.statusCode, 200);
    } finally {
      hasher.hold = null;
      held.open();
    }
    const res = await pending;
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.json(), { error: "wrong_sign_in" });
    assert.deepEqual(await sessionIds(who.id), [await sessionId(cookieOf(change))]);
  });
});

describe("the change's lock", () => {
  test("a second change of one account waits for the first, then finds the epoch it moved", async () => {
    const who = await account();
    const here = await device(who);
    const session = { sessionId: (await sessionId(here))!, accountId: who.id };
    let release!: () => void;
    const holding = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const first = withTx(pool, async (tx) => {
      await lockForChange(tx, session, { epoch: 1 });
      locked();
      await holding;
      await tx.query("update users set auth_epoch = auth_epoch + 1 where id = $1", [who.id]);
    });
    await new Promise<void>((resolve) => (locked = resolve));
    let settled = false;
    const second = withTx(pool, (tx) => lockForChange(tx, session, { epoch: 1 })).finally(() => (settled = true));
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(settled, false, "the second waits on the account's row lock");
    } finally {
      // Released whatever the check found, so a failure never leaves the first transaction open.
      release();
      await first;
    }
    await assert.rejects(second, (err: unknown) => err instanceof HttpError && err.code === "wrong_password");
  });
});

describe("the current-password check's limits", () => {
  test("30 checks an hour for one account, whatever their result, and the 31st refused before any verify", async () => {
    const who = await account();
    const here = await device(who);
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 30)", [limitKey.reauthTry(who.id)]);
    const before = hasher.verifies;
    const from = log.lines.length;
    for (const [method, url, body] of [
      ["POST", "/api/account/password", { password: PASSWORD, newPassword: NEW_PASSWORD }],
      ["DELETE", "/api/account", { password: PASSWORD }],
    ] as const) {
      const res = await call(method, url, here, body);
      assert.equal(res.statusCode, 429, url);
      assert.deepEqual(res.json(), { error: "rate_limited" });
      assert.ok(Number(res.headers["retry-after"]) > 3_500);
    }
    assert.equal(hasher.verifies, before);
    assert.equal(await signedIn(here), true);
    assert.deepEqual(limitedSince(from), ["reauth:try", "reauth:try"]);
  });

  test("wrong current passwords slow the account from every address, as failed sign-ins slow one address", async () => {
    const who = await account();
    const here = await device(who);
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 20)", [limitKey.reauth(who.id)]);
    const before = hasher.verifies;
    let from = log.lines.length;
    const res = await call("POST", "/api/account/password", here, { password: PASSWORD, newPassword: NEW_PASSWORD });
    assert.equal(res.statusCode, 429);
    assert.equal(hasher.verifies, before);
    assert.deepEqual(limitedSince(from), ["reauth"]);

    const other = await account();
    const there = await device(other);
    const slowed = freshIp();
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 20)", [limitKey.signinIp(slowed)]);
    from = log.lines.length;
    assert.equal((await call("DELETE", "/api/account", there, { password: PASSWORD }, slowed)).statusCode, 429, "an address slowed by failed sign-ins is slowed here too");
    assert.deepEqual(limitedSince(from), ["signin:ip"]);
  });
});

describe("Delete account", () => {
  test("deletes the account, its sessions and every link sent to its address, clears this device and logs by ID", async () => {
    const who = await account();
    const here = await device(who);
    const other = await device(who);
    await plantLinks(who);
    const from = log.lines.length;
    const res = await call("DELETE", "/api/account", here, { password: PASSWORD });
    assert.equal(res.statusCode, 204);
    assert.equal(res.headers["clear-site-data"], CLEAR_SITE_DATA);
    assert.match(String(res.headers["set-cookie"]), /^hoard=;/);
    const { rows: users } = await pool.query("select 1 from users where id = $1", [who.id]);
    assert.equal(users.length, 0);
    assert.deepEqual(await sessionIds(who.id), []);
    assert.deepEqual(await links(who), [], "no email_tokens row holds the address, the sign-up link included");
    assert.equal(await signedIn(other), false);
    const lines = linesSince(from);
    assert.deepEqual(
      lines.filter((l) => l.msg === "sessions ended").map(({ accountId, count, reason }) => ({ accountId, count, reason })),
      [{ accountId: who.id, count: 2, reason: "deleted" }],
    );
    assert.deepEqual(
      lines.filter((l) => l.msg === "account deleted").map(({ accountId, by }) => ({ accountId, by })),
      [{ accountId: who.id, by: "self" }],
    );
    assert.equal((await call("POST", "/api/sign-in", undefined, { email: who.email, password: PASSWORD })).statusCode, 401);
  });

  test("on a database whose grants on users a run made again from the whole-table one, a sign-in, a name change, a password change and Delete account go through, and the app's role renames no account", async () => {
    const owner = ownerPool(db.url);
    try {
      // As every database from before the secrets limit's review had it, then the next boot's run (CSL-SOL-12).
      await owner.query(`grant update on users to ${TEST_APP_ROLE}`);
      await runSchemaOn(owner, TEST_APP_ROLE);
    } finally {
      await owner.end();
    }
    const who = await account();
    const here = await device(who);
    assert.equal((await call("POST", "/api/account/name", here, { displayName: "Bree of the Vale" })).statusCode, 200);
    const changed = await call("POST", "/api/account/password", here, { password: PASSWORD, newPassword: NEW_PASSWORD });
    assert.equal(changed.statusCode, 200, changed.body);
    await assert.rejects(pool.query("update users set id = $2 where id = $1", [who.id, randomUUID()]), (err: { code?: string }) => err.code === "42501");
    const res = await call("DELETE", "/api/account", cookieOf(changed), { password: NEW_PASSWORD });
    assert.equal(res.statusCode, 204, res.body);
    assert.equal((await pool.query("select 1 from users where id = $1", [who.id])).rowCount, 0);
  });

  test("a wrong current password deletes nothing", async () => {
    const who = await account();
    const here = await device(who);
    const res = await call("DELETE", "/api/account", here, { password: "not-the-password-at-all" });
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json(), { error: "wrong_password" });
    assert.equal(await signedIn(here), true);
  });

  test("a deletion held across a password change deletes nothing", async () => {
    const who = await account();
    const here = await device(who);
    const held = latch();
    hasher.hold = held.wait;
    let pending: Promise<LightMyRequestResponse>;
    try {
      const before = hasher.verifies;
      pending = call("DELETE", "/api/account", here, { password: PASSWORD });
      while (hasher.verifies === before) await new Promise((resolve) => setTimeout(resolve, 5));
      await pool.query("update users set auth_epoch = auth_epoch + 1 where id = $1", [who.id]);
    } finally {
      hasher.hold = null;
      held.open();
    }
    assert.equal((await pending).statusCode, 403);
    const { rows: users } = await pool.query("select 1 from users where id = $1", [who.id]);
    assert.equal(users.length, 1);
  });
});

describe("Signed-in devices", () => {
  test("lists the account's live sessions, most recent use first, with labels, times and which is this device", async () => {
    const who = await account();
    const older = await device(who, PASSWORD, IPHONE);
    const here = await device(who);
    const expired = await device(who);
    await pool.query("update auth_sessions set last_seen_at = now() - interval '2 hours' where token_hash = $1", [sha256(older)]);
    await pool.query("update auth_sessions set expires_at = now() - interval '1 second' where token_hash = $1", [sha256(expired)]);
    const stranger = await device(await account());
    const res = await call("GET", "/api/sessions", here);
    assert.equal(res.statusCode, 200);
    const { sessions } = res.json<{ sessions: Array<{ id: string; device: string; createdAt: string; lastUsedAt: string; current: boolean }> }>();
    assert.deepEqual(
      sessions.map(({ id, device: label, current }) => ({ id, label, current })),
      [
        { id: await sessionId(here), label: "Unknown device", current: true },
        { id: await sessionId(older), label: "Safari on iPhone", current: false },
      ],
    );
    for (const s of sessions) {
      assert.deepEqual(Object.keys(s).sort(), ["createdAt", "current", "device", "id", "lastUsedAt"]);
      assert.ok(!Number.isNaN(Date.parse(s.createdAt)) && !Number.isNaN(Date.parse(s.lastUsedAt)));
    }
    assert.ok(!res.body.includes((await sessionId(stranger))!), "another account's session is not listed");
  });

  test("signs out one of the account's other devices, and answers any other ID as a missing one", async () => {
    const who = await account();
    const here = await device(who);
    const other = await device(who);
    const stranger = await device(await account());
    const from = log.lines.length;
    for (const id of [await sessionId(here), await sessionId(stranger), randomUUID(), "not-a-uuid", "1' or '1'='1"]) {
      const res = await call("DELETE", `/api/sessions/${encodeURIComponent(id!)}`, here);
      assert.equal(res.statusCode, 404, id);
      assert.deepEqual(res.json(), { error: "not_found" });
    }
    assert.equal(await signedIn(stranger), true);
    assert.equal(await signedIn(here), true);
    assert.equal(linesSince(from).filter((l) => l.msg === "sessions ended").length, 0, "a miss logs no ending");

    const res = await call("DELETE", `/api/sessions/${(await sessionId(other))!.toUpperCase()}`, here);
    assert.equal(res.statusCode, 204);
    assert.equal(await signedIn(other), false);
    assert.equal(await signedIn(here), true);
    assert.deepEqual(
      linesSince(from)
        .filter((l) => l.msg === "sessions ended")
        .map(({ accountId, count, reason }) => ({ accountId, count, reason })),
      [{ accountId: who.id, count: 1, reason: "revoked" }],
    );
  });

  test("Sign out all other devices keeps this one, and needs a session of its own", async () => {
    const who = await account();
    const here = await device(who);
    const others = [await device(who), await device(who)];
    const res = await call("POST", "/api/sessions/sign-out-others", here, {});
    assert.equal(res.statusCode, 204);
    assert.equal(await signedIn(here), true);
    for (const other of others) assert.equal(await signedIn(other), false);
    assert.deepEqual(await sessionIds(who.id), [await sessionId(here)]);
    assert.deepEqual((await call("POST", "/api/sessions/sign-out-others", undefined, {})).json(), { error: "no_session" });
    assert.deepEqual((await call("GET", "/api/sessions", undefined)).json(), { error: "no_session" });
  });
});

describe("the log", () => {
  test("no password, address, display name or token reaches it", () => {
    for (const canary of canaries) assert.ok(!log.text.includes(canary), `a canary reached the log: ${canary.slice(0, 6)}`);
  });
});
