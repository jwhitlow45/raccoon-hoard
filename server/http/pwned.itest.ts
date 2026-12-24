import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { MockAgent } from "undici";
import { mintInvite } from "../accounts/invites.ts";
import { buildApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { accountWithPassword, emailConfig, freshIp, linkToken, mailSettled, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * The breached-password check through every route that sets a password
 * (docs/design/m1-accounts.md, sections 6 and 11, Password rules and
 * Logs): Finish signing up, sign-up from an invite, Reset password and the
 * password change each refuse a breached password as `breached` before the
 * hash, take it when the range API does not answer, and ask the API
 * nothing on a server without PWNED_PASSWORDS. The API is a stub
 * dispatcher the app takes in place of the strict egress port's.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const PASSWORD = "otter-lantern-maple-harbor-kettle";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
/** With email and the check, without email and with the check, and with email and no check. */
let mailApp: FastifyInstance;
let plainApp: FastifyInstance;
let offApp: FastifyInstance;
let api: MockAgent;
const asked: string[] = [];
const breached = new Set<string>();
const down = new Set<string>();
const hasher = new TestHasher();
const transport = new FakeTransport();
const log = new LogCapture();
// Every password, its SHA-1 and that hash's prefix, and every address and token, none of which may reach the log.
const canaries: string[] = [PASSWORD];

function sha1(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex").toUpperCase();
}

/**
 * A new password of its own, whose hash's prefix holds a letter, so the
 * prefix can be looked for in the log without matching a number there.
 */
function password(kind: "clear" | "breached" | "down"): string {
  for (;;) {
    const value = `${kind}-${randomUUID()}`;
    const key = sha1(value);
    if (!/[A-F]/.test(key.slice(0, 5))) continue;
    canaries.push(value, key, key.toLowerCase(), key.slice(0, 5));
    if (kind === "breached") breached.add(key);
    if (kind === "down") down.add(key.slice(0, 5));
    return value;
  }
}

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
  api = new MockAgent();
  api.disableNetConnect();
  api
    .get("https://api.pwnedpasswords.com")
    .intercept({ path: (p) => p.startsWith("/range/"), method: "GET" })
    .reply((opts) => {
      const prefix = opts.path.slice("/range/".length);
      asked.push(prefix);
      if (down.has(prefix)) return { statusCode: 503, data: "" };
      const lines = [...breached].filter((key) => key.startsWith(prefix)).map((key) => `${key.slice(5)}:12`);
      lines.push(`${sha1(`pad-${prefix}`).slice(5)}:0`);
      return { statusCode: 200, data: lines.join("\r\n") };
    })
    .persist();
  transport.auto = true;
  const on = { PWNED_PASSWORDS: "1" };
  mailApp = await buildApp({ config: emailConfig(db.url, on), pool, log, dist: null, hasher, transport, strict: api });
  plainApp = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, ...on }), pool, log, dist: null, hasher, strict: api });
  offApp = await buildApp({ config: emailConfig(db.url), pool, log, dist: null, hasher, transport, strict: api });
});

after(async () => {
  await mailApp?.close();
  await plainApp?.close();
  await offApp?.close();
  await api?.close();
  await pool?.end();
  await db?.drop();
});

function address(): string {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  canaries.push(email);
  return email;
}

async function post(on: FastifyInstance, url: string, body: unknown, cookie?: string): Promise<LightMyRequestResponse> {
  return on.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, ...(cookie ? { cookie: `hoard=${cookie}` } : {}), ...(await pageSession(pool, cookie)) }, payload: JSON.stringify(body) });
}

function tokenTo(email: string, path: string): string {
  const token = linkToken(transport.sent.filter((m) => m.to === email).at(-1), path);
  canaries.push(token);
  return token;
}

/** A sign-up link from an invite on a server with email. */
async function signupLink(on: FastifyInstance): Promise<{ token: string; email: string }> {
  const { token: invite } = await mintInvite(pool, { uses: 1, days: 1, note: null });
  canaries.push(invite);
  const email = address();
  assert.equal((await post(on, "/api/sign-up", { email, invite })).statusCode, 202);
  await mailSettled(on);
  return { token: tokenTo(email, "/welcome"), email };
}

async function resetLink(on: FastifyInstance): Promise<string> {
  const email = address();
  await accountWithPassword(pool, hasher, { email, password: PASSWORD });
  assert.equal((await post(on, "/api/password/forgot", { email })).statusCode, 202);
  await mailSettled(on);
  return tokenTo(email, "/reset");
}

async function signedIn(on: FastifyInstance): Promise<string> {
  const email = address();
  await accountWithPassword(pool, hasher, { email, password: PASSWORD });
  const res = await post(on, "/api/sign-in", { email, password: PASSWORD });
  assert.equal(res.statusCode, 200, res.body);
  const cookie = res.cookies.find((c) => c.name === "hoard")?.value ?? "";
  canaries.push(cookie);
  return cookie;
}

type Send = (newPassword: string) => Promise<LightMyRequestResponse>;

/** Each route that sets a password: `ready` makes what it needs, such as a link or a session, and gives what sends a new password there. */
const ROUTES: Array<{ name: string; on: () => FastifyInstance; ok: number; ready: (on: FastifyInstance) => Promise<Send> }> = [
  {
    name: "Finish signing up",
    on: () => mailApp,
    ok: 201,
    ready: async (on) => {
      const { token } = await signupLink(on);
      return (p) => post(on, "/api/sign-up/finish", { token, displayName: "Wren", password: p });
    },
  },
  {
    name: "sign-up from an invite",
    on: () => plainApp,
    ok: 201,
    ready: async (on) => {
      const { token: invite } = await mintInvite(pool, { uses: 1, days: 1, note: null });
      canaries.push(invite);
      const email = address();
      return (p) => post(on, "/api/sign-up/invite", { invite, email, displayName: "Wren", password: p });
    },
  },
  {
    name: "Reset password",
    on: () => mailApp,
    ok: 204,
    ready: async (on) => {
      const token = await resetLink(on);
      return (p) => post(on, "/api/password/reset", { token, password: p });
    },
  },
  {
    name: "the password change",
    on: () => mailApp,
    ok: 200,
    ready: async (on) => {
      const cookie = await signedIn(on);
      return (p) => post(on, "/api/account/password", { password: PASSWORD, newPassword: p }, cookie);
    },
  },
];

describe("the breached-password check", () => {
  for (const route of ROUTES) {
    test(`${route.name} refuses a breached password as breached, before the hash, and takes a clear one`, async () => {
      const send = await route.ready(route.on());
      const hashes = hasher.hashes;
      const before = asked.length;
      const refused = await send(password("breached"));
      assert.equal(refused.statusCode, 400, refused.body);
      assert.deepEqual(refused.json(), { error: "password_rejected", reason: "breached" });
      assert.equal(hasher.hashes, hashes, "no hash for a refused password");
      assert.equal(asked.length, before + 1, "one lookup");
      // The same link, invite or session then takes a clear password.
      const taken = await send(password("clear"));
      assert.equal(taken.statusCode, route.ok, taken.body);
    });

    test(`${route.name} takes the password when the range API does not answer, and logs that alone`, async () => {
      const send = await route.ready(route.on());
      const at = log.lines.length;
      const res = await send(password("down"));
      assert.equal(res.statusCode, route.ok, res.body);
      const lines = log.lines
        .slice(at)
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((e) => e.msg === "breach check unavailable");
      assert.equal(lines.length, 1);
      const { level, time, pid, hostname, reqId, msg, ...rest } = lines[0] ?? {};
      assert.equal(level, 40);
      assert.ok(time && pid && hostname && reqId && msg);
      assert.deepEqual(rest, {}, "nothing else in the line");
    });
  }

  test("a password the other rules refuse is never looked up", async () => {
    const before = asked.length;
    const res = await post(plainApp, "/api/sign-up/invite", { invite: (await mintInvite(pool, { uses: 1, days: 1, note: null })).token, email: address(), displayName: "Wren", password: "short" });
    assert.deepEqual(res.json(), { error: "password_rejected", reason: "too_short" });
    assert.equal(asked.length, before);
  });

  test("a server without PWNED_PASSWORDS asks the API nothing, and takes a breached password", async () => {
    const before = asked.length;
    for (const route of ROUTES.filter((r) => r.on() === mailApp)) {
      const res = await (await route.ready(offApp))(password("breached"));
      assert.equal(res.statusCode, route.ok, `${route.name}: ${res.body}`);
    }
    assert.equal(asked.length, before);
  });

  test("the log holds no password, no hash of one and no prefix sent", async () => {
    await mailSettled(mailApp);
    const text = log.text;
    for (const canary of canaries) assert.ok(!text.includes(canary), `the log holds ${canary.slice(0, 12)}…`);
  });
});
