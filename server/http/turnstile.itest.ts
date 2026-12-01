import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { MockAgent } from "undici";
import { mintInvite } from "../accounts/invites.ts";
import { setSignupMode } from "../accounts/signupMode.ts";
import { buildApp } from "../app.ts";
import { addressHmac, addressKey } from "../auth/addressKey.ts";
import { limitKey } from "../auth/budgets.ts";
import { DEVELOPMENT_SECRET_KEY, loadConfig } from "../config.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { accountWithPassword, EMAIL_ORIGIN, emailConfig, freshIp, mailSettled, prepareTestDatabase, recordingPool, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { contentSecurityPolicy, widgetPagePolicy } from "./security.ts";

/**
 * Turnstile through the routes (docs/design/m1-accounts.md, sections 4.2,
 * 4.3, 4.8 and 6, and section 11's Turnstile, Limits, Same answer, CSRF and
 * Logs rows): the challenge at 10 failures for a typed address, known or
 * not, before the lookup and the hash, the solved check that always gets
 * through, open sign-up's check, and the policy each page gets. Cloudflare
 * is a stub dispatcher the app takes in place of the strict egress port's,
 * and it answers by the token: `solved` passes, `refused` fails and `down`
 * answers 502.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const PASSWORD = "otter-lantern-maple-harbor-kettle";
// Cloudflare's published test keys, which hold nothing secret.
const KEYS = { TURNSTILE_SITE_KEY: "1x00000000000000000000AA", TURNSTILE_SECRET: "test-secret" };
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let app: FastifyInstance;
let plain: FastifyInstance;
/** The same server behind a front end that sets CF-Connecting-IP, trusted. */
let trusted: FastifyInstance;
let cloudflare: MockAgent;
let dist: string;
const calls: Array<{ response: string | null; remoteip: string | null }> = [];
const statements: string[] = [];
const hasher = new TestHasher();
const transport = new FakeTransport();
const log = new LogCapture();
const key = addressKey(DEVELOPMENT_SECRET_KEY);
// Every password, address, HMAC and token this file makes, none of which may reach the log.
const canaries: string[] = [PASSWORD];

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
  cloudflare = new MockAgent();
  cloudflare.disableNetConnect();
  cloudflare
    .get("https://challenges.cloudflare.com")
    .intercept({ path: "/turnstile/v0/siteverify", method: "POST" })
    .reply((opts) => {
      const form = new URLSearchParams(String(opts.body));
      const token = form.get("response");
      calls.push({ response: token, remoteip: form.get("remoteip") });
      if (token?.startsWith("down")) return { statusCode: 502, data: "" };
      return { statusCode: 200, data: { success: token?.startsWith("solved") === true, hostname: "hoard.example.com" }, responseOptions: { headers: { "content-type": "application/json" } } };
    })
    .persist();
  // A build of two pages, so the policy each gets can be read.
  dist = path.join(ROOT, "test-results", `turnstile-dist-${randomUUID().slice(0, 8)}`);
  mkdirSync(dist, { recursive: true });
  writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>app</title>");
  writeFileSync(path.join(dist, "turnstile.html"), "<!doctype html><title>widget</title>");
  transport.auto = true;
  app = await buildApp({ config: emailConfig(db.url, KEYS), pool: recordingPool(pool, statements), log, dist, hasher, transport, strict: cloudflare });
  plain = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log, dist, hasher, strict: cloudflare });
  trusted = await buildApp({ config: emailConfig(db.url, { ...KEYS, TRUST_CF_CONNECTING_IP: "1" }), pool, log, dist, hasher, transport, strict: cloudflare });
});

after(async () => {
  await app?.close();
  await plain?.close();
  await trusted?.close();
  await cloudflare?.close();
  await pool?.end();
  await db?.drop();
  if (dist) rmSync(dist, { recursive: true, force: true });
});

beforeEach(async () => {
  await setSignupMode(pool, "invite");
});

function address(): string {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  canaries.push(email, addressHmac(key, email));
  return email;
}

function token(kind: "solved" | "refused" | "down"): string {
  const value = `${kind}-${randomUUID()}`;
  canaries.push(value);
  return value;
}

function post(url: string, body: unknown, opts: { ip?: string; on?: FastifyInstance; headers?: Record<string, string> } = {}): Promise<LightMyRequestResponse> {
  return (opts.on ?? app).inject({ method: "POST", url, remoteAddress: opts.ip ?? freshIp(), headers: { ...SAME_ORIGIN, ...opts.headers }, payload: JSON.stringify(body) });
}

/** Failed sign-ins to the typed address, as other clients' guesses leave them. */
async function fail(email: string, n: number): Promise<void> {
  await pool.query("insert into rate_events (key, at) select $1, now() - interval '1 second' from generate_series(1, $2)", [limitKey.signinAddr(addressHmac(key, email)), n]);
}

async function rows(keyText: string): Promise<number> {
  const { rows: found } = await pool.query<{ n: number }>("select count(*)::int as n from rate_events where key = $1", [keyText]);
  return found[0]?.n ?? 0;
}

function comparable(res: LightMyRequestResponse): Record<string, unknown> {
  const { date: _date, ...rest } = res.headers;
  return rest;
}

function entries(from: number): Record<string, unknown>[] {
  return log.lines
    .slice(from)
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("GET /api/config", () => {
  test("gives the site key when Turnstile is configured, and null without it", async () => {
    assert.equal(((await app.inject({ method: "GET", url: "/api/config" })).json() as { turnstileSiteKey: unknown }).turnstileSiteKey, KEYS.TURNSTILE_SITE_KEY);
    assert.equal(((await plain.inject({ method: "GET", url: "/api/config" })).json() as { turnstileSiteKey: unknown }).turnstileSiteKey, null);
  });
});

describe("the pages' policies", () => {
  test("the app's pages and answers add Cloudflare's hosts and the one Trusted Types policy only when Turnstile is configured", async () => {
    for (const url of ["/", "/signin", "/api/config"]) {
      assert.equal((await app.inject({ method: "GET", url })).headers["content-security-policy"], contentSecurityPolicy(true), url);
      assert.equal((await plain.inject({ method: "GET", url })).headers["content-security-policy"], contentSecurityPolicy(), url);
    }
  });

  test("the widget page has its own policy, by its route, and the app's own without Turnstile", async () => {
    for (const url of ["/turnstile.html", "/turnstile.html?size=compact"]) {
      const res = await app.inject({ method: "GET", url });
      assert.equal(res.statusCode, 200, url);
      assert.equal(res.headers["content-security-policy"], widgetPagePolicy(), url);
      assert.equal((await plain.inject({ method: "GET", url })).headers["content-security-policy"], contentSecurityPolicy(), url);
    }
    // A path that only looks like it, served as the app's page, keeps the app's policy.
    assert.equal((await app.inject({ method: "GET", url: "/turnstile.html/x" })).headers["content-security-policy"], contentSecurityPolicy(true));
    assert.equal((await app.inject({ method: "GET", url: "/%74urnstile.html" })).headers["content-security-policy"], widgetPagePolicy());
  });
});

describe("the sign-in challenge", () => {
  test("starts at the typed address's tenth failure in the hour, for an address with an account and one without alike, before the lookup and the hash", async () => {
    const known = address();
    await accountWithPassword(pool, hasher, { email: known, password: PASSWORD });
    const unknown = address();
    for (const email of [known, unknown]) {
      // Nine failures, then the tenth guess is still checked, and refused.
      await fail(email, 9);
      const tenth = await post("/api/sign-in", { email, password: "wrong-password-here" });
      assert.equal(tenth.statusCode, 401, email === known ? "known" : "unknown");
      assert.equal(await rows(limitKey.signinAddr(addressHmac(key, email))), 10);
    }

    const answers: LightMyRequestResponse[] = [];
    const seen: string[][] = [];
    for (const email of [known, unknown]) {
      const verifies = hasher.verifies;
      const from = statements.length;
      const at = log.lines.length;
      const res = await post("/api/sign-in", { email, password: PASSWORD });
      answers.push(res);
      seen.push(statements.slice(from));
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json(), { error: "turnstile_required" });
      assert.equal(hasher.verifies, verifies, "no verify for a challenged sign-in");
      assert.equal(await rows(limitKey.signinAddr(addressHmac(key, email))), 10, "a challenge records no failure");
      const failed = entries(at).filter((e) => e.msg === "sign-in failed");
      assert.deepEqual(
        failed.map((e) => ({ reason: e.reason, accountId: e.accountId })),
        [{ reason: "challenge_failed", accountId: undefined }],
      );
    }
    const [a, b] = answers;
    assert.ok(a && b);
    assert.deepEqual(comparable(a), comparable(b));
    assert.equal(a.body, b.body);
    assert.deepEqual(seen[0], seen[1], "the same statements, so nothing tells the two apart");
  });

  test("counts case and space variants of one address as one", async () => {
    const email = address();
    await fail(email, 10);
    const res = await post("/api/sign-in", { email: `  ${email.toUpperCase()} `, password: PASSWORD });
    assert.deepEqual(res.json(), { error: "turnstile_required" });
  });

  test("a solved check and the right password sign in, even after 1,000 failures, and the check carries the visitor's own address only from a trusted CF-Connecting-IP", async () => {
    const email = address();
    const id = await accountWithPassword(pool, hasher, { email, password: PASSWORD });
    await fail(email, 1_000);
    const solved = token("solved");
    const before = calls.length;
    const res = await post("/api/sign-in", { email, password: PASSWORD, turnstileToken: solved }, { on: trusted, ip: "172.18.0.4", headers: { "cf-connecting-ip": "2001:db8:42:7::9" } });
    assert.equal(res.statusCode, 200);
    assert.equal((res.json() as { account: { id: string } }).account.id, id);
    assert.deepEqual(calls.slice(before), [{ response: solved, remoteip: "2001:db8:42:7::9" }]);

    // Without the setting the socket address is the front end's, so none is sent.
    const untrusted = token("solved");
    const later = calls.length;
    assert.equal((await post("/api/sign-in", { email, password: PASSWORD, turnstileToken: untrusted }, { ip: "172.18.0.4", headers: { "cf-connecting-ip": "2001:db8:42:7::9" } })).statusCode, 200);
    const signUp = token("solved");
    await setSignupMode(pool, "open");
    assert.equal((await post("/api/sign-up", { email: address(), turnstileToken: signUp }, { ip: "172.18.0.4" })).statusCode, 202);
    assert.deepEqual(calls.slice(later), [
      { response: untrusted, remoteip: null },
      { response: signUp, remoteip: null },
    ]);
  });

  test("a solved check with a wrong password is still a wrong password, and counts", async () => {
    const email = address();
    await accountWithPassword(pool, hasher, { email, password: PASSWORD });
    await fail(email, 10);
    const res = await post("/api/sign-in", { email, password: "wrong-password-here", turnstileToken: token("solved") });
    assert.equal(res.statusCode, 401);
    assert.equal(await rows(limitKey.signinAddr(addressHmac(key, email))), 11);
  });

  test("a refused token answers 403 turnstile_failed and Cloudflare not answering 503 turnstile_unavailable, each before the hash", async () => {
    const email = address();
    await accountWithPassword(pool, hasher, { email, password: PASSWORD });
    await fail(email, 10);
    const verifies = hasher.verifies;
    const refused = await post("/api/sign-in", { email, password: PASSWORD, turnstileToken: token("refused") });
    assert.equal(refused.statusCode, 403);
    assert.deepEqual(refused.json(), { error: "turnstile_failed" });
    const at = log.lines.length;
    const down = await post("/api/sign-in", { email, password: PASSWORD, turnstileToken: token("down") });
    assert.equal(down.statusCode, 503);
    assert.deepEqual(down.json(), { error: "turnstile_unavailable" });
    assert.equal(hasher.verifies, verifies);
    const warn = entries(at).filter((e) => e.msg === "turnstile unavailable");
    assert.equal(warn.length, 1);
    const { level, time, pid, hostname, reqId, msg, ...rest } = warn[0] ?? {};
    assert.equal(level, 40);
    assert.ok(time && pid && hostname && reqId && msg);
    assert.deepEqual(rest, {}, "nothing else in the line");
  });

  test("a sign-in under the limit sends no token anywhere, and a token it carries is not checked", async () => {
    const email = address();
    await accountWithPassword(pool, hasher, { email, password: PASSWORD });
    await fail(email, 9);
    const before = calls.length;
    assert.equal((await post("/api/sign-in", { email, password: PASSWORD, turnstileToken: token("refused") })).statusCode, 200);
    assert.equal(calls.length, before);
  });

  test("a server without Turnstile never challenges, however many failures an address has", async () => {
    const email = address();
    await accountWithPassword(pool, hasher, { email, password: PASSWORD });
    await fail(email, 1_000);
    assert.equal((await post("/api/sign-in", { email, password: PASSWORD }, { on: plain })).statusCode, 200);
  });

  test("the client address's own limits refuse before the challenge, which never reaches Cloudflare for them", async () => {
    const email = address();
    await fail(email, 10);
    const ip = freshIp();
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 100)", [limitKey.signinTry(ip)]);
    const before = calls.length;
    const res = await post("/api/sign-in", { email, password: PASSWORD, turnstileToken: token("solved") }, { ip });
    assert.equal(res.statusCode, 429);
    assert.equal(calls.length, before);
  });
});

describe("open sign-up's check", () => {
  test("open sign-up without an invite needs a solved check before the mail budget and the queue, and with one is answered and queued", async () => {
    await setSignupMode(pool, "open");
    const ip = freshIp();
    const email = address();
    const sent = transport.sent.length;
    for (const [body, status, error] of [
      [{ email }, 403, "turnstile_required"],
      [{ email, turnstileToken: token("refused") }, 403, "turnstile_failed"],
      [{ email, turnstileToken: token("down") }, 503, "turnstile_unavailable"],
    ] as const) {
      const res = await post("/api/sign-up", body, { ip });
      assert.equal(res.statusCode, status, error);
      assert.deepEqual(res.json(), { error }, error);
    }
    assert.equal(await rows(limitKey.mailIp(ip)), 0, "no refused check takes a mail slot");
    await mailSettled(app);
    assert.equal(transport.sent.length, sent, "and none queues an email");

    const res = await post("/api/sign-up", { email, turnstileToken: token("solved") }, { ip });
    assert.equal(res.statusCode, 202);
    await mailSettled(app);
    assert.equal(transport.sent.length, sent + 1);
    assert.equal(await rows(limitKey.mailIp(ip)), 1);
  });

  test("a sign-up that carries an invite needs no check, whatever the mode", async () => {
    for (const mode of ["open", "invite", "closed"] as const) {
      await setSignupMode(pool, mode);
      const { token: invite } = await mintInvite(pool, { uses: 1, days: 1, note: null });
      canaries.push(invite);
      const before = calls.length;
      const res = await post("/api/sign-up", { email: address(), invite });
      assert.equal(res.statusCode, 202, mode);
      assert.equal(calls.length, before, mode);
    }
    await mailSettled(app);
  });

  test("the mode and the open sign-up limits refuse first, without a round trip to Cloudflare", async () => {
    const before = calls.length;
    await setSignupMode(pool, "invite");
    assert.deepEqual((await post("/api/sign-up", { email: address(), turnstileToken: token("solved") })).json(), { error: "signup_closed" });
    await setSignupMode(pool, "open");
    const ip = freshIp();
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 5)", [limitKey.signupIp(ip)]);
    const limited = await post("/api/sign-up", { email: address(), turnstileToken: token("solved") }, { ip });
    assert.equal(limited.statusCode, 429);
    assert.deepEqual(limited.json(), { error: "rate_limited", limit: "signup:ip" });
    assert.equal(calls.length, before);
  });
});

describe("CSRF", () => {
  test("a cross-site or wrong-origin sign-in or sign-up carrying a token is refused before any check reaches Cloudflare, and so is text/plain", async () => {
    await setSignupMode(pool, "open");
    const email = address();
    await fail(email, 10);
    const before = calls.length;
    for (const url of ["/api/sign-in", "/api/sign-up"]) {
      const body = { email, password: PASSWORD, turnstileToken: token("solved") };
      const cross = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" }, payload: JSON.stringify(body) });
      assert.equal(cross.statusCode, 403, url);
      assert.deepEqual(cross.json(), { error: "cross_origin" }, url);
      const wrong = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "content-type": "application/json", origin: "https://evil.example" }, payload: JSON.stringify(body) });
      assert.deepEqual(wrong.json(), { error: "cross_origin" }, url);
      const text = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "content-type": "text/plain", origin: EMAIL_ORIGIN }, payload: JSON.stringify(body) });
      assert.equal(text.statusCode, 415, url);
    }
    assert.equal(calls.length, before);
  });
});

describe("the log", () => {
  test("holds no Turnstile token, password, address or address HMAC", async () => {
    await mailSettled(app);
    const text = log.text;
    for (const canary of canaries) assert.ok(!text.includes(canary), `the log holds ${canary.slice(0, 12)}…`);
  });
});
