import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import { mintInvite } from "../accounts/invites.ts";
import { setSignupMode } from "../accounts/signupMode.ts";
import { buildApp } from "../app.ts";
import { addressHmac, addressKey } from "../auth/addressKey.ts";
import { DEVELOPMENT_SECRET_KEY } from "../config.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { accountWithPassword, EMAIL_ORIGIN, emailConfig, freshIp, linkToken, mailSettled, prepareTestDatabase, scratchDatabase, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Sign-up on a server with email (docs/design/m1-accounts.md, sections
 * 4.2, 4.8, 4.9 and 6, and section 11's Same answer, Same time, Tokens,
 * Races, Limits, Email, CSRF aside, and Logs rows): the address first,
 * from an invite or by open sign-up, then the account made from the
 * emailed link, already confirmed. The transport is the tests' own, which
 * sends at once unless a test holds it.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const PASSWORD = "otter-lantern-maple-harbor-kettle";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
/** Two app instances on one database, each with its own queue and transport. */
let app: FastifyInstance;
let other: FastifyInstance;
let transport: FakeTransport;
let otherTransport: FakeTransport;
const hasher = new TestHasher();
const log = new LogCapture();
const canaries: string[] = [PASSWORD];
const key = addressKey(DEVELOPMENT_SECRET_KEY);

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
  transport = new FakeTransport();
  otherTransport = new FakeTransport();
  transport.auto = true;
  otherTransport.auto = true;
  app = await buildApp({ config: emailConfig(db.url, { SIGNUPS_PER_IP_PER_DAY: "3", SIGNUPS_PER_DAY: "40" }), pool, log, dist: null, hasher, transport });
  other = await buildApp({ config: emailConfig(db.url, { SIGNUPS_PER_IP_PER_DAY: "3", SIGNUPS_PER_DAY: "40" }), pool, log, dist: null, hasher, transport: otherTransport });
});

after(async () => {
  await app?.close();
  await other?.close();
  await pool?.end();
  await db?.drop();
});

beforeEach(async () => {
  await setSignupMode(pool, "invite");
});

afterEach(async () => {
  transport.auto = true;
  while (transport.release()) {
    // Every held send goes, so no test leaves the worker waiting.
  }
  await mailSettled(app);
  await mailSettled(other);
});

function address(): string {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  canaries.push(email, addressHmac(key, email));
  return email;
}

function name(): string {
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  canaries.push(displayName);
  return displayName;
}

async function invite(uses = 1): Promise<{ id: string; token: string }> {
  const made = await mintInvite(pool, { uses, days: 7, note: null });
  canaries.push(made.token);
  return { id: made.invite.id, token: made.token };
}

function post(url: string, body: unknown, opts: { ip?: string; cookie?: string; on?: FastifyInstance; headers?: Record<string, string> } = {}): Promise<LightMyRequestResponse> {
  return (opts.on ?? app).inject({
    method: "POST",
    url,
    remoteAddress: opts.ip ?? freshIp(),
    headers: { ...SAME_ORIGIN, ...(opts.cookie ? { cookie: `hoard=${opts.cookie}` } : {}), ...opts.headers },
    payload: JSON.stringify(body),
  });
}

/** Sign-up by email, then every job it queued. */
async function signUp(body: Record<string, unknown>, opts: { ip?: string; on?: FastifyInstance; headers?: Record<string, string> } = {}): Promise<LightMyRequestResponse> {
  const res = await post("/api/sign-up", body, opts);
  await mailSettled(opts.on ?? app);
  return res;
}

/** The newest email sent to `to`, from either instance. */
function lastTo(to: string, from: FakeTransport = transport) {
  return from.sent.filter((m) => m.to === to).at(-1);
}

function tokenFrom(to: string, path: string, from: FakeTransport = transport): string {
  const token = linkToken(lastTo(to, from), path);
  canaries.push(token);
  return token;
}

function finish(token: string, opts: { displayName?: string; password?: string; ip?: string; cookie?: string; on?: FastifyInstance } = {}): Promise<LightMyRequestResponse> {
  return post("/api/sign-up/finish", { token, displayName: opts.displayName ?? name(), password: opts.password ?? PASSWORD }, opts);
}

function cookieOf(res: LightMyRequestResponse): string {
  const cookie = res.cookies.find((c) => c.name === "hoard");
  assert.ok(cookie, "the answer sets the session cookie");
  canaries.push(cookie.value);
  return cookie.value;
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`select count(*)::int as n from (${sql}) as q`, values);
  return rows[0]?.n ?? 0;
}

const signupLinks = (email: string) => count("select 1 from email_tokens where email = $1 and purpose = 'signup'", [email]);
const accounts = (email: string) => count("select 1 from users where email = $1", [email]);
const rows = (key: string) => count("select 1 from rate_events where key = $1", [key]);

function answer(res: LightMyRequestResponse): { status: number; body: string; headers: Record<string, unknown> } {
  const { date: _date, ...headers } = res.headers;
  return { status: res.statusCode, body: res.body, headers };
}

function linesSince(from: number): Record<string, unknown>[] {
  return log.entries().slice(from);
}

/** The families of the `rate limited` lines written since `from`. */
function limitedSince(from: number): unknown[] {
  return linesSince(from)
    .filter((l) => l.msg === "rate limited")
    .map((l) => l.limit);
}

describe("from a sign-up invite", () => {
  test("the address alone answers 202, and the emailed link makes a confirmed account and signs this device in", async () => {
    const { id, token } = await invite();
    const email = address();
    const res = await signUp({ email, invite: token });
    assert.equal(res.statusCode, 202);
    assert.equal(res.body, "{}");
    assert.equal(await accounts(email), 0, "no account until the link is opened");
    const mail = lastTo(email);
    assert.equal(mail?.email.subject, "Finish signing up for Raccoon Hoard");
    const link = tokenFrom(email, "/welcome");
    assert.equal(await count("select 1 from signup_invites where id = $1 and uses = 0", [id]), 1, "the invite is checked, never spent, when the link is sent");

    const check = await post("/api/email-links/check", { token: link, purpose: "signup" });
    assert.equal(check.statusCode, 200);
    assert.deepEqual(check.json(), { email, invite: true });

    const from = log.entries().length;
    const made = await finish(link);
    assert.equal(made.statusCode, 201, made.body);
    const account = made.json<{ account: { id: string; email: string; emailConfirmed: boolean } }>().account;
    assert.equal(account.email, email);
    assert.equal(account.emailConfirmed, true, "the link proved the address");
    assert.equal(await count("select 1 from signup_invites where id = $1 and uses = 1", [id]), 1);
    assert.equal(await signupLinks(email), 0, "the spent link's row is gone");
    const me = await app.inject({ url: "/api/account", remoteAddress: freshIp(), headers: { cookie: `hoard=${cookieOf(made)}` } });
    assert.equal(me.json<{ account: { emailConfirmed: boolean } }>().account.emailConfirmed, true);
    const lines = linesSince(from);
    assert.ok(lines.some((l) => l.msg === "account created" && l.accountId === account.id && l.inviteId === id && l.open === undefined));
    assert.ok(lines.some((l) => l.msg === "signed in" && l.accountId === account.id));
  });

  test("works in every sign-up mode, closed included (D-261129-13), and its sign-ups never count as open ones", async () => {
    for (const mode of ["invite", "closed", "open"] as const) {
      await setSignupMode(pool, mode);
      const ip = freshIp();
      const email = address();
      assert.equal((await signUp({ email, invite: (await invite()).token }, { ip })).statusCode, 202, mode);
      assert.equal((await finish(tokenFrom(email, "/welcome"), { ip })).statusCode, 201, mode);
      assert.equal(await rows(`signup:ip:${ip}`), 0);
      assert.equal(await rows(`redeem:ip:${ip}`), 1);
    }
  });

  test("an invite's finish from an address whose redeem:ip budget is spent answers 429 naming it, before the hash", async () => {
    const ip = freshIp();
    const email = address();
    assert.equal((await signUp({ email, invite: (await invite()).token }, { ip })).statusCode, 202);
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 30)", [`redeem:ip:${ip}`]);
    const hashes = hasher.hashes;
    const from = log.entries().length;
    const limited = await finish(tokenFrom(email, "/welcome"), { ip });
    assert.equal(limited.statusCode, 429);
    assert.deepEqual(limited.json(), { error: "rate_limited", limit: "redeem:ip" });
    assert.deepEqual(limitedSince(from), ["redeem:ip"]);
    assert.equal(hasher.hashes, hashes);
  });

  test("one invite's mail stops at 3 a day for each of its uses, answered 429 naming the invite before any email, and another invite's still goes (D-261129-39)", async () => {
    const leaked = await invite(2);
    for (let i = 0; i < 6; i++) {
      const email = address();
      assert.equal((await signUp({ email, invite: leaked.token })).statusCode, 202, String(i));
      assert.ok(lastTo(email), `email ${i} went`);
    }
    assert.equal(await rows(`mail:invite:${leaked.id}`), 6);
    const sent = transport.sent.length;
    const from = log.entries().length;
    const refused = await signUp({ email: address(), invite: leaked.token });
    assert.equal(refused.statusCode, 429);
    assert.deepEqual(refused.json(), { error: "rate_limited", limit: "mail:invite" });
    assert.ok(Number(refused.headers["retry-after"]) > 0);
    assert.deepEqual(limitedSince(from), ["mail:invite"]);
    assert.equal(transport.sent.length, sent, "nothing was queued");
    const ip = freshIp();
    await signUp({ email: address(), invite: leaked.token }, { ip });
    assert.equal(await rows(`mail:ip:${ip}`), 0, "a refused invite takes none of the client address's mail budget");
    const kept = address();
    assert.equal((await signUp({ email: kept, invite: (await invite()).token })).statusCode, 202);
    assert.ok(lastTo(kept), "another invitee's link still goes");
  });

  test("an invite that no longer works answers 410 invite_gone and queues nothing", async () => {
    const ended = await invite();
    await pool.query("update signup_invites set revoked_at = now() where id = $1", [ended.id]);
    const sent = transport.sent.length;
    for (const token of [ended.token, randomToken(), "not-a-token", ""]) {
      const res = await signUp({ email: address(), invite: token });
      assert.equal(res.statusCode, 410, token);
      assert.deepEqual(res.json(), { error: "invite_gone" });
    }
    assert.equal(transport.sent.length, sent);
  });

  test("an invite that ends before its job runs sends no link", async () => {
    const { id, token } = await invite();
    const email = address();
    transport.auto = false;
    const first = address();
    await post("/api/sign-up", { email: first, invite: (await invite()).token });
    await new Promise((resolve) => setImmediate(resolve));
    await transport.started();
    assert.equal((await post("/api/sign-up", { email, invite: token })).statusCode, 202);
    await pool.query("update signup_invites set revoked_at = now() where id = $1", [id]);
    transport.auto = true;
    while (transport.release()) {
      // Let the held send go.
    }
    await mailSettled(app);
    assert.equal(lastTo(email), undefined);
    assert.equal(await signupLinks(email), 0);
  });

  test("an invite that ends while its link waits answers 410 invite_gone at the check and the finish, and makes nothing", async () => {
    const { id, token } = await invite();
    const email = address();
    await signUp({ email, invite: token });
    const link = tokenFrom(email, "/welcome");
    await pool.query("update signup_invites set revoked_at = now() where id = $1", [id]);
    const check = await post("/api/email-links/check", { token: link, purpose: "signup" });
    assert.equal(check.statusCode, 410);
    assert.deepEqual(check.json(), { error: "invite_gone" });
    const hashes = hasher.hashes;
    const res = await finish(link);
    assert.equal(res.statusCode, 410);
    assert.deepEqual(res.json(), { error: "invite_gone" });
    assert.equal(hasher.hashes, hashes, "refused before the hash");
    assert.equal(await accounts(email), 0);
  });

  test("an invite another sign-up used up answers 410 invite_gone at the finish, making nothing", async () => {
    const { id, token } = await invite(2);
    const [a, b] = [address(), address()];
    await signUp({ email: a, invite: token });
    await signUp({ email: b, invite: token });
    const [linkA, linkB] = [tokenFrom(a, "/welcome"), tokenFrom(b, "/welcome")];
    assert.equal((await finish(linkA)).statusCode, 201);
    // Another sign-up took its last use while the second link waited.
    await pool.query("update signup_invites set max_uses = 1 where id = $1", [id]);
    const res = await finish(linkB);
    assert.equal(res.statusCode, 410);
    assert.deepEqual(res.json(), { error: "invite_gone" });
    assert.equal(await accounts(b), 0);
    assert.equal(await signupLinks(b), 1, "nothing was spent");
  });
});

describe("open sign-up", () => {
  test("without an invite, invite only and closed answer 403 signup_closed and queue nothing", async () => {
    const sent = transport.sent.length;
    for (const mode of ["invite", "closed"] as const) {
      await setSignupMode(pool, mode);
      const res = await signUp({ email: address() });
      assert.equal(res.statusCode, 403, mode);
      assert.deepEqual(res.json(), { error: "signup_closed" });
    }
    assert.equal(transport.sent.length, sent);
  });

  test("open, the address's link makes an account, counted per client address and across the server", async () => {
    await setSignupMode(pool, "open");
    const ip = freshIp();
    const email = address();
    assert.equal((await signUp({ email }, { ip })).statusCode, 202);
    const link = tokenFrom(email, "/welcome");
    assert.deepEqual((await post("/api/email-links/check", { token: link, purpose: "signup" })).json(), { email, invite: false });
    const site = await rows("signup:site");
    const from = log.entries().length;
    const res = await finish(link, { ip });
    assert.equal(res.statusCode, 201, res.body);
    const id = res.json<{ account: { id: string } }>().account.id;
    assert.equal(await rows(`signup:ip:${ip}`), 1);
    assert.equal(await rows("signup:site"), site + 1);
    assert.equal(await rows(`mail:ip:${ip}`), 1, "the request took one mail:ip slot");
    assert.ok(linesSince(from).some((l) => l.msg === "account created" && l.accountId === id && l.open === true && l.inviteId === undefined));
  });

  test("SIGNUPS_PER_IP_PER_DAY and SIGNUPS_PER_DAY answer 429 with the limit that refused, before any email", async () => {
    await setSignupMode(pool, "open");
    const ip = freshIp();
    // This server's limits are 3 a day per address and 40 across the server.
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 3)", [`signup:ip:${ip}`]);
    const sent = transport.sent.length;
    const from = log.entries().length;
    const perIp = await signUp({ email: address() }, { ip });
    assert.equal(perIp.statusCode, 429);
    assert.deepEqual(perIp.json(), { error: "rate_limited", limit: "signup:ip" });
    assert.ok(Number(perIp.headers["retry-after"]) > 0);

    const site = 40 - (await rows("signup:site"));
    await pool.query("insert into rate_events (key, at) select 'signup:site', now() from generate_series(1, $1::int)", [Math.max(0, site)]);
    try {
      const full = await signUp({ email: address() });
      assert.equal(full.statusCode, 429);
      assert.deepEqual(full.json(), { error: "rate_limited", limit: "signup:site" });
      assert.deepEqual(limitedSince(from), ["signup:ip", "signup:site"]);
      assert.equal(transport.sent.length, sent);
      // A sign-up that carries an invite never counts against them.
      const invited = address();
      assert.equal((await signUp({ email: invited, invite: (await invite()).token })).statusCode, 202);
      assert.equal((await finish(tokenFrom(invited, "/welcome"))).statusCode, 201);
    } finally {
      await pool.query("delete from rate_events where key = 'signup:site'");
    }
  });

  test("a link sent while open is refused at the finish once the mode or the limits refuse it, spending nothing", async () => {
    await setSignupMode(pool, "open");
    const email = address();
    await signUp({ email });
    const link = tokenFrom(email, "/welcome");
    await setSignupMode(pool, "invite");
    const closed = await finish(link);
    assert.equal(closed.statusCode, 403);
    assert.deepEqual(closed.json(), { error: "signup_closed" });
    await setSignupMode(pool, "open");
    const ip = freshIp();
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 3)", [`signup:ip:${ip}`]);
    const hashes = hasher.hashes;
    const from = log.entries().length;
    const limited = await finish(link, { ip });
    assert.equal(limited.statusCode, 429);
    assert.deepEqual(limited.json(), { error: "rate_limited", limit: "signup:ip" });
    assert.deepEqual(limitedSince(from), ["signup:ip"]);
    assert.equal(hasher.hashes, hashes, "a finish the limits refuse never costs a hash");
    assert.equal(await signupLinks(email), 1, "the link still works");
    assert.equal((await finish(link)).statusCode, 201);
  });
});

describe("the answer and its time", () => {
  test("an address with an account answers the same bytes, and gets an email saying so with a reset link that works", async () => {
    await setSignupMode(pool, "open");
    const taken = address();
    const id = await accountWithPassword(pool, hasher, { email: taken, password: PASSWORD });
    const fresh = address();
    const answers = [answer(await signUp({ email: fresh })), answer(await signUp({ email: `  ${taken.toUpperCase()} ` }))];
    assert.deepEqual(answers[1], answers[0]);
    assert.equal(answers[0]?.status, 202);
    const mail = lastTo(taken);
    assert.equal(mail?.email.subject, "You already have a Raccoon Hoard account");
    assert.ok(mail?.email.text.includes(`${EMAIL_ORIGIN}/signin\n`));
    assert.equal(await signupLinks(taken), 0, "no sign-up link for an address with an account");
    const reset = tokenFrom(taken, "/reset");
    assert.deepEqual((await post("/api/email-links/check", { token: reset, purpose: "reset" })).json(), { email: taken, invite: false });
    assert.equal((await post("/api/password/reset", { token: reset, password: "harbor-kettle-otter-lantern-maple" })).statusCode, 204);
    assert.equal(await count("select 1 from users where id = $1 and auth_epoch = 2", [id]), 1);
  });

  test("the answer comes before the job runs: held behind another send, nothing about the address is written yet", async () => {
    await setSignupMode(pool, "open");
    transport.auto = false;
    // A first email holds the one worker in its send.
    const first = address();
    await post("/api/sign-up", { email: first });
    await new Promise((resolve) => setImmediate(resolve));
    await transport.started();
    const email = address();
    const taken = address();
    await accountWithPassword(pool, hasher, { email: taken, password: PASSWORD });
    const res = [await post("/api/sign-up", { email }), await post("/api/sign-up", { email: taken })];
    assert.deepEqual(answer(res[0]!), answer(res[1]!));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await signupLinks(email), 0, "the job has not run");
    assert.equal(await count("select 1 from email_tokens where email = $1", [taken]), 0, "the job has not run");
    transport.auto = true;
    while (transport.release()) {
      // Let the held sends go.
    }
    await mailSettled(app);
    assert.equal(await signupLinks(email), 1);
    assert.equal(await count("select 1 from email_tokens where email = $1 and purpose = 'reset'", [taken]), 1);
  });

  test("a finish with a made-up, malformed, used or expired token answers 410 link_gone and never reaches the hasher", async () => {
    await setSignupMode(pool, "open");
    const email = address();
    await signUp({ email });
    const link = tokenFrom(email, "/welcome");
    assert.equal((await finish(link)).statusCode, 201);
    const expired = address();
    await signUp({ email: expired });
    const late = tokenFrom(expired, "/welcome");
    await pool.query("update email_tokens set expires_at = now() - interval '1 second' where token_hash = $1", [sha256(late)]);
    const hashes = hasher.hashes;
    for (const token of [randomToken(), "short", "", link, late, `${link}x`]) {
      const res = await finish(token);
      assert.equal(res.statusCode, 410, token);
      assert.deepEqual(res.json(), { error: "link_gone" });
    }
    assert.equal(hasher.hashes, hashes);
  });

  test("a sign-up whose address's mail budget is spent answers the same, sends nothing and logs the skip", async () => {
    await setSignupMode(pool, "open");
    const email = address();
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 3)", [`mail:to:${addressHmac(key, email)}`]);
    const fresh = address();
    const from = log.entries().length;
    const answers = [answer(await signUp({ email })), answer(await signUp({ email: fresh }))];
    assert.deepEqual(answers[0], answers[1]);
    assert.equal(lastTo(email), undefined);
    assert.equal(await signupLinks(email), 0, "a skip writes nothing");
    assert.ok(linesSince(from).some((l) => l.msg === "email skipped" && l.kind === "signup" && l.limit === "mail:to"));
  });
});

describe("links and races", () => {
  test("a finish with a name nobody could see or that is not well formed answers 400 invalid_body and spends nothing", async () => {
    const { token } = await invite();
    const email = address();
    assert.equal((await signUp({ email, invite: token })).statusCode, 202);
    const link = tokenFrom(email, "/welcome");
    for (const displayName of ["\u3164", "\u2800", "\u200b\u200b", "\u0301", "Bree\ud800"]) {
      const res = await finish(link, { displayName });
      assert.equal(res.statusCode, 400, JSON.stringify(displayName));
      assert.deepEqual(res.json(), { error: "invalid_body", field: "displayName" });
    }
    assert.equal(await accounts(email), 0);
    assert.equal((await finish(link)).statusCode, 201, "the link still works");
  });

  test("a newer sign-up link to the address voids the older, and spending one deletes every other", async () => {
    await setSignupMode(pool, "open");
    const email = address();
    await signUp({ email });
    const older = tokenFrom(email, "/welcome");
    await signUp({ email });
    const newer = tokenFrom(email, "/welcome");
    assert.notEqual(older, newer);
    assert.equal(await signupLinks(email), 1);
    assert.equal((await post("/api/email-links/check", { token: older, purpose: "signup" })).statusCode, 410);
    assert.equal((await finish(newer)).statusCode, 201);
    assert.equal(await signupLinks(email), 0);
  });

  test("two sign-ups for one address on two instances at once leave one live link", async () => {
    await setSignupMode(pool, "open");
    for (let i = 0; i < 5; i++) {
      const email = address();
      await Promise.all([signUp({ email }), signUp({ email }, { on: other })]);
      assert.equal(await signupLinks(email), 1, `round ${i}`);
    }
  });

  test("two finishes of one link on two instances at once make one account, and the other answers link_gone", async () => {
    await setSignupMode(pool, "open");
    for (let i = 0; i < 4; i++) {
      const email = address();
      await signUp({ email });
      const link = tokenFrom(email, "/welcome");
      const answers = await Promise.all([finish(link), finish(link, { on: other })]);
      assert.deepEqual(answers.map((r) => r.statusCode).sort(), [201, 410], `round ${i}`);
      assert.equal(await accounts(email), 1);
    }
  });

  test("an address that gained an account since its link went out answers 409 email_taken, changing nothing", async () => {
    await setSignupMode(pool, "open");
    const email = address();
    await signUp({ email });
    const link = tokenFrom(email, "/welcome");
    await accountWithPassword(pool, hasher, { email, password: PASSWORD });
    const site = await rows("signup:site");
    const res = await finish(link);
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "email_taken" });
    assert.equal(await rows("signup:site"), site, "the budget's slot rolled back");
    assert.equal(await signupLinks(email), 1);
  });

  test("a device signed in to another account that finishes a sign-up holds only the new session", async () => {
    await setSignupMode(pool, "open");
    const first = address();
    await signUp({ email: first });
    const cookie = cookieOf(await finish(tokenFrom(first, "/welcome")));
    const second = address();
    await signUp({ email: second });
    const res = await finish(tokenFrom(second, "/welcome"), { cookie });
    assert.equal(res.statusCode, 201);
    assert.equal(await count("select 1 from auth_sessions where token_hash = $1", [sha256(cookie)]), 0, "the cookie's old session ended");
  });

  test("a link for one purpose is refused at the check and at the route for any other", async () => {
    await setSignupMode(pool, "open");
    const email = address();
    await signUp({ email });
    const link = tokenFrom(email, "/welcome");
    for (const purpose of ["reset", "confirm"]) assert.equal((await post("/api/email-links/check", { token: link, purpose })).statusCode, 410, purpose);
    assert.equal((await post("/api/password/reset", { token: link, password: PASSWORD })).statusCode, 410);
    assert.equal((await post("/api/email/confirm", { token: link })).statusCode, 410);
    assert.equal(await signupLinks(email), 1, "a refusal elsewhere spends nothing");
  });
});

describe("addresses and the mail budgets", () => {
  test("case and space variants are one address: one link, one mail:to count", async () => {
    await setSignupMode(pool, "open");
    const email = address();
    for (const typed of [email, email.toUpperCase(), ` ${email}\t`]) assert.equal((await signUp({ email: typed })).statusCode, 202);
    assert.equal(transport.sent.filter((m) => m.to === email).length, 3);
    assert.equal(await rows(`mail:to:${addressHmac(key, email)}`), 3);
    assert.equal(await signupLinks(email), 1);
    // The fourth in the hour is skipped, with the same answer.
    assert.equal((await signUp({ email })).statusCode, 202);
    assert.equal(transport.sent.filter((m) => m.to === email).length, 3);
  });

  test("a comma list, CR LF, a quoted local part and a trailing dot answer 400 invalid_body", async () => {
    await setSignupMode(pool, "open");
    for (const email of ["a@example.com, b@example.com", "a@example.com\r\nBcc: b@example.com", '"a b"@example.com', "a@example.com."]) {
      for (const url of ["/api/sign-up", "/api/password/forgot"]) {
        const res = await post(url, { email });
        assert.equal(res.statusCode, 400, `${url} ${JSON.stringify(email)}`);
        assert.deepEqual(res.json(), { error: "invalid_body", field: "email" });
      }
    }
  });

  test("the 21st request in an hour that may queue an email, sign-up or Forgot password, answers 429 mail:ip before any email", async () => {
    await setSignupMode(pool, "open");
    const ip = freshIp();
    for (let i = 0; i < 10; i++) {
      assert.equal((await post("/api/sign-up", { email: address() }, { ip })).statusCode, 202);
      assert.equal((await post("/api/password/forgot", { email: address() }, { ip })).statusCode, 202);
    }
    await mailSettled(app);
    const sent = transport.sent.length;
    const from = log.entries().length;
    for (const url of ["/api/sign-up", "/api/password/forgot"]) {
      const res = await post(url, { email: address() }, { ip });
      assert.equal(res.statusCode, 429, url);
      assert.deepEqual(res.json(), { error: "rate_limited", limit: "mail:ip" });
      assert.ok(Number(res.headers["retry-after"]) > 0);
    }
    await mailSettled(app);
    assert.equal(transport.sent.length, sent);
    assert.deepEqual(limitedSince(from), ["mail:ip", "mail:ip"]);
    assert.equal(await rows(`mail:ip:${ip}`), 20);
  });

  test("every link uses PUBLIC_ORIGIN, whatever Host the request names", async () => {
    await setSignupMode(pool, "open");
    const email = address();
    const taken = address();
    await accountWithPassword(pool, hasher, { email: taken, password: PASSWORD });
    for (const to of [email, taken]) {
      await signUp({ email: to }, { headers: { host: "evil.example", "x-forwarded-host": "evil.example" } });
      await post("/api/password/forgot", { email: to }, { headers: { host: "evil.example" } });
    }
    await mailSettled(app);
    const mails = transport.sent.filter((m) => m.to === email || m.to === taken);
    assert.ok(mails.length >= 3);
    for (const mail of mails) {
      assert.ok(!mail.email.text.includes("evil.example"), mail.email.subject);
      for (const url of mail.email.text.match(/https?:\/\/\S+/g) ?? []) assert.ok(url.startsWith(`${EMAIL_ORIGIN}/`), url);
    }
  });
});

describe("the log", () => {
  test("holds no address, token, name, password or address HMAC from any test above", () => {
    const text = log.text;
    for (const canary of canaries) assert.ok(!text.includes(canary), `the log holds ${canary.slice(0, 12)}…`);
    assert.ok(text.includes('"msg":"email sent"'));
    assert.ok(text.includes('"msg":"account created"'));
  });
});
