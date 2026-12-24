import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import { mintResetLink } from "../accounts/emailLinks.ts";
import { mintInvite } from "../accounts/invites.ts";
import { buildApp, mailQueueOf } from "../app.ts";
import { addressHmac, addressKey } from "../auth/addressKey.ts";
import { withTx } from "../auth/tx.ts";
import { DEVELOPMENT_SECRET_KEY, loadConfig } from "../config.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { accountWithPassword, EMAIL_ORIGIN, emailConfig, freshIp, latch, linkToken, mailSettled, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Forgot password, the reset, confirmation and the confirm banner's
 * **Send link** (docs/design/m1-accounts.md, sections 4.1, 4.5, 4.8 and
 * 5, and section 11's Same answer, Same time, Tokens, Sessions, Races,
 * Limits, Deletion and Logs rows). Two app instances with email share one
 * database, and a third without email shows what such a server offers.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const PASSWORD = "otter-lantern-maple-harbor-kettle";
const NEW_PASSWORD = "harbor-kettle-otter-lantern-maple";
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let app: FastifyInstance;
let other: FastifyInstance;
let plain: FastifyInstance;
let transport: FakeTransport;
let otherTransport: FakeTransport;
const hasher = new TestHasher();
const log = new LogCapture();
const canaries: string[] = [PASSWORD, NEW_PASSWORD];

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
  transport = new FakeTransport();
  otherTransport = new FakeTransport();
  transport.auto = true;
  otherTransport.auto = true;
  app = await buildApp({ config: emailConfig(db.url), pool, log, dist: null, hasher, transport });
  other = await buildApp({ config: emailConfig(db.url), pool, log, dist: null, hasher, transport: otherTransport });
  plain = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, PUBLIC_ORIGIN: EMAIL_ORIGIN }), pool, log, dist: null, hasher });
});

after(async () => {
  await Promise.all([app?.close(), other?.close(), plain?.close()]);
  await pool?.end();
  await db?.drop();
});

afterEach(async () => {
  for (const t of [transport, otherTransport]) {
    t.auto = true;
    while (t.release()) {
      // Every held send goes, so no test leaves a worker waiting.
    }
  }
  await mailSettled(app);
  await mailSettled(other);
});

function address(): string {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  canaries.push(email);
  return email;
}

type Member = { id: string; email: string; displayName: string };

async function member(opts: { confirmed?: boolean } = {}): Promise<Member> {
  const email = address();
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  canaries.push(displayName);
  const id = await accountWithPassword(pool, hasher, { email, password: PASSWORD, displayName });
  if (opts.confirmed) await pool.query("update users set email_confirmed_at = now() where id = $1", [id]);
  return { id, email, displayName };
}

async function post(url: string, body: unknown, opts: { ip?: string; cookie?: string; on?: FastifyInstance } = {}): Promise<LightMyRequestResponse> {
  return (opts.on ?? app).inject({
    method: "POST",
    url,
    remoteAddress: opts.ip ?? freshIp(),
    headers: { ...SAME_ORIGIN, ...(opts.cookie ? { cookie: `hoard=${opts.cookie}` } : {}), ...(await pageSession(pool, opts.cookie)) },
    payload: JSON.stringify(body),
  });
}

async function signIn(email: string, password = PASSWORD, on: FastifyInstance = app): Promise<string> {
  const res = await post("/api/sign-in", { email, password }, { on });
  assert.equal(res.statusCode, 200, res.body);
  const cookie = res.cookies.find((c) => c.name === "hoard")!.value;
  canaries.push(cookie);
  return cookie;
}

async function forgot(email: string, opts: { ip?: string; on?: FastifyInstance } = {}): Promise<LightMyRequestResponse> {
  const res = await post("/api/password/forgot", { email }, opts);
  await mailSettled(opts.on ?? app);
  return res;
}

function lastTo(to: string, from: FakeTransport = transport) {
  return from.sent.filter((m) => m.to === to).at(-1);
}

function tokenFrom(to: string, path: string, from: FakeTransport = transport): string {
  const token = linkToken(lastTo(to, from), path);
  canaries.push(token);
  return token;
}

function reset(token: string, password = NEW_PASSWORD, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  return post("/api/password/reset", { token, password }, { on });
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`select count(*)::int as n from (${sql}) as q`, values);
  return rows[0]?.n ?? 0;
}

const liveSessions = (id: string) => count("select 1 from auth_sessions where user_id = $1", [id]);
const epochOf = async (id: string) => (await pool.query<{ auth_epoch: number }>("select auth_epoch from users where id = $1", [id])).rows[0]?.auth_epoch;

function answer(res: LightMyRequestResponse): { status: number; body: string; headers: Record<string, unknown> } {
  const { date: _date, ...headers } = res.headers;
  return { status: res.statusCode, body: res.body, headers };
}

describe("Forgot password and the reset", () => {
  test("a reset link works once: a new password, a new epoch, every session ended, the notice sent, then sign-in with the new password", async () => {
    const m = await member();
    const cookies = [await signIn(m.email), await signIn(m.email, PASSWORD, other)];
    const res = await forgot(m.email);
    assert.equal(res.statusCode, 202);
    assert.equal(res.body, "{}");
    assert.equal(lastTo(m.email)?.email.subject, "Reset your Raccoon Hoard password");
    const token = tokenFrom(m.email, "/reset");
    const check = await post("/api/email-links/check", { token, purpose: "reset" });
    assert.deepEqual(check.json(), { email: m.email, invite: false });

    const from = log.entries().length;
    const done = await reset(token);
    assert.equal(done.statusCode, 204, done.body);
    assert.equal(done.body, "");
    await mailSettled(app);
    assert.equal(await epochOf(m.id), 2);
    assert.equal(await liveSessions(m.id), 0, "every device is signed out, this one too (D-261129-24)");
    for (const cookie of cookies) assert.equal((await app.inject({ url: "/api/account", remoteAddress: freshIp(), headers: { cookie: `hoard=${cookie}` } })).statusCode, 401);
    assert.equal(lastTo(m.email)?.email.subject, "Your Raccoon Hoard password was reset");
    const lines = log.entries().slice(from);
    assert.ok(lines.some((l) => l.msg === "password reset" && l.accountId === m.id));
    assert.ok(lines.some((l) => l.msg === "sessions ended" && l.accountId === m.id && l.reason === "reset" && l.count === 2));

    assert.equal((await reset(token, PASSWORD)).statusCode, 410, "a used link");
    assert.equal((await post("/api/sign-in", { email: m.email, password: PASSWORD })).statusCode, 401);
    await signIn(m.email, NEW_PASSWORD);
  });

  test("an address with no account answers the same bytes, and nothing is sent or stored", async () => {
    const m = await member();
    const unknown = address();
    const gone = await member();
    await pool.query("delete from users where id = $1", [gone.id]);
    const answers = [answer(await forgot(m.email)), answer(await forgot(unknown)), answer(await forgot(gone.email))];
    assert.deepEqual(answers[1], answers[0]);
    assert.deepEqual(answers[2], answers[0]);
    assert.equal(lastTo(unknown), undefined);
    assert.equal(lastTo(gone.email), undefined);
    assert.equal(await count("select 1 from email_tokens where email = any($1)", [[unknown, gone.email]]), 0);
  });

  test("the answer comes before the job runs: held behind another send, no link is stored yet", async () => {
    const [first, m] = [await member(), await member()];
    transport.auto = false;
    await post("/api/password/forgot", { email: first.email });
    await new Promise((resolve) => setImmediate(resolve));
    await transport.started();
    const res = await post("/api/password/forgot", { email: m.email });
    assert.equal(res.statusCode, 202);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(mailQueueOf(app)?.waiting().anonymous, 1, "the job waits behind the held send");
    assert.equal(await count("select 1 from email_tokens where user_id = $1", [m.id]), 0);
    transport.auto = true;
    while (transport.release()) {
      // Let the held sends go.
    }
    await mailSettled(app);
    assert.equal(await count("select 1 from email_tokens where user_id = $1 and purpose = 'reset'", [m.id]), 1);
  });

  test("four requests in an hour leave the third link working: the fourth is skipped and voids nothing", async () => {
    const m = await member();
    const links: string[] = [];
    for (let i = 0; i < 4; i++) {
      assert.equal((await forgot(m.email)).statusCode, 202);
      const token = linkToken(lastTo(m.email), "/reset");
      canaries.push(token);
      if (!links.includes(token)) links.push(token);
    }
    assert.equal(links.length, 3, "three emails, and the fourth skipped");
    for (const [i, token] of links.entries()) {
      const res = await post("/api/email-links/check", { token, purpose: "reset" });
      assert.equal(res.statusCode, i === 2 ? 200 : 410, `link ${i + 1}`);
    }
    assert.equal((await reset(links[2]!)).statusCode, 204);
  });

  test("a reset link dies with a password change, a newer link, an address change, its expiry and its use", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    await forgot(m.email);
    const beforeChange = tokenFrom(m.email, "/reset");
    const change = await post("/api/account/password", { password: PASSWORD, newPassword: NEW_PASSWORD }, { cookie });
    assert.equal(change.statusCode, 200);
    await mailSettled(app);
    assert.equal(lastTo(m.email)?.email.subject, "Your Raccoon Hoard password was changed", "the password change's notice");
    assert.equal((await reset(beforeChange, PASSWORD)).statusCode, 410, "voided by the password change");

    await forgot(m.email);
    const moved = tokenFrom(m.email, "/reset");
    await pool.query("update users set email = $2 where id = $1", [m.id, address()]);
    assert.equal((await reset(moved, PASSWORD)).statusCode, 410, "voided by an address change");
    await pool.query("update users set email = $2 where id = $1", [m.id, m.email]);

    await forgot(m.email);
    const late = tokenFrom(m.email, "/reset");
    await pool.query("update email_tokens set expires_at = now() - interval '1 second' where token_hash = $1", [sha256(late)]);
    assert.equal((await reset(late, PASSWORD)).statusCode, 410, "expired");
  });

  test("the new password is checked against the account's own address and name, and a made-up token never reaches the hasher", async () => {
    const m = await member();
    await forgot(m.email);
    const token = tokenFrom(m.email, "/reset");
    for (const [password, reason] of [
      [m.email.toUpperCase(), "too_personal"],
      [m.displayName, "too_personal"],
      ["short", "too_short"],
    ] as const) {
      const res = await reset(token, password);
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.json(), { error: "password_rejected", reason }, password);
    }
    const hashes = hasher.hashes;
    for (const bad of [randomToken(), "not-a-token", ""]) assert.equal((await reset(bad)).statusCode, 410);
    assert.equal(hasher.hashes, hashes);
    assert.equal((await reset(token)).statusCode, 204, "the refusals spent nothing");
  });

  test("a sign-in whose verify is held across a reset answers 401 and leaves no session", async () => {
    const m = await member();
    await forgot(m.email);
    const token = tokenFrom(m.email, "/reset");
    const hold = latch();
    const verifies = hasher.verifies;
    hasher.hold = hold.wait;
    const signingIn = post("/api/sign-in", { email: m.email, password: PASSWORD });
    while (hasher.verifies === verifies) await new Promise((resolve) => setTimeout(resolve, 5));
    // The verify in flight keeps waiting. Nothing after it does.
    hasher.hold = null;
    try {
      assert.equal((await reset(token)).statusCode, 204);
    } finally {
      hold.open();
    }
    const res = await signingIn;
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.json(), { error: "wrong_sign_in" });
    assert.equal(await liveSessions(m.id), 0);
  });

  test("two resets at once with one link, on two instances, let one through", async () => {
    for (let i = 0; i < 4; i++) {
      const m = await member();
      await forgot(m.email);
      const token = tokenFrom(m.email, "/reset");
      const answers = await Promise.all([reset(token), reset(token, NEW_PASSWORD, other)]);
      assert.deepEqual(answers.map((r) => r.statusCode).sort(), [204, 410], `round ${i}`);
      assert.equal(await epochOf(m.id), 2);
    }
  });

  test("two Forgot password requests at once on two instances leave one live link", async () => {
    for (let i = 0; i < 4; i++) {
      const m = await member();
      await Promise.all([forgot(m.email), forgot(m.email, { on: other })]);
      assert.equal(await count("select 1 from email_tokens where user_id = $1 and purpose = 'reset' and used_at is null", [m.id]), 1, `round ${i}`);
    }
  });
});

describe("a server without email", () => {
  test("has no Forgot password or Send link, and a reset link the owner printed still works", async () => {
    const m = await member();
    assert.equal((await post("/api/password/forgot", { email: m.email }, { on: plain })).statusCode, 404);
    const cookie = await signIn(m.email, PASSWORD, plain);
    assert.equal((await post("/api/email/confirm/send", {}, { cookie, on: plain })).statusCode, 404);
    const account = await plain.inject({ url: "/api/account", remoteAddress: freshIp(), headers: { cookie: `hoard=${cookie}` } });
    assert.equal(account.json<{ account: { emailConfirmed: unknown } }>().account.emailConfirmed, null, "no address is ever confirmed there");
    const minted = await withTx(pool, (tx) => mintResetLink(tx, m.id, 24 * 60));
    canaries.push(minted!.token);
    assert.equal((await post("/api/email-links/check", { token: minted!.token, purpose: "reset" }, { on: plain })).statusCode, 200);
    assert.equal((await reset(minted!.token, NEW_PASSWORD, plain)).statusCode, 204);
    assert.equal(await liveSessions(m.id), 0);
  });
});

describe("confirmation", () => {
  test("an unconfirmed account's Send link mails a link, and Confirm confirms the address without signing anyone in", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    const me = () => app.inject({ url: "/api/account", remoteAddress: freshIp(), headers: { cookie: `hoard=${cookie}` } });
    assert.equal((await me()).json<{ account: { emailConfirmed: boolean } }>().account.emailConfirmed, false);
    const sent = await post("/api/email/confirm/send", {}, { cookie });
    assert.equal(sent.statusCode, 202);
    await mailSettled(app);
    assert.equal(lastTo(m.email)?.email.subject, "Confirm your email for Raccoon Hoard");
    const token = tokenFrom(m.email, "/confirm");
    assert.deepEqual((await post("/api/email-links/check", { token, purpose: "confirm" })).json(), { email: m.email, invite: false });
    const from = log.entries().length;
    const res = await post("/api/email/confirm", { token });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { email: m.email });
    assert.equal(res.headers["set-cookie"], undefined, "a confirm link signs nobody in");
    assert.equal((await me()).json<{ account: { emailConfirmed: boolean } }>().account.emailConfirmed, true);
    assert.ok(log.entries().slice(from).some((l) => l.msg === "email confirmed" && l.accountId === m.id));
    assert.equal((await post("/api/email/confirm", { token })).statusCode, 410, "once");
  });

  test("a confirmation link dies with an address change and its expiry, and an older one keeps working beside a newer one", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    await post("/api/email/confirm/send", {}, { cookie });
    await mailSettled(app);
    const first = tokenFrom(m.email, "/confirm");
    await post("/api/email/confirm/send", {}, { cookie });
    await mailSettled(app);
    const second = tokenFrom(m.email, "/confirm");
    assert.notEqual(first, second);
    await pool.query("update email_tokens set expires_at = now() - interval '1 second' where token_hash = $1", [sha256(second)]);
    assert.equal((await post("/api/email/confirm", { token: second })).statusCode, 410, "expired");
    await pool.query("update users set email = $2 where id = $1", [m.id, address()]);
    assert.equal((await post("/api/email/confirm", { token: first })).statusCode, 410, "the address moved");
    await pool.query("update users set email = $2 where id = $1", [m.id, m.email]);
    assert.equal((await post("/api/email/confirm", { token: first })).statusCode, 200, "the older link, back at its address");
  });

  test("Send link answers 429 before the answer once the account's 5 an hour are sent, and needs a session", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    for (let i = 0; i < 5; i++) {
      assert.equal((await post("/api/email/confirm/send", {}, { cookie })).statusCode, 202);
      await mailSettled(app);
    }
    const from = log.entries().length;
    const res = await post("/api/email/confirm/send", {}, { cookie });
    assert.equal(res.statusCode, 429);
    assert.equal(res.json<{ error: string }>().error, "rate_limited");
    assert.deepEqual(limitedSince(from), ["mail:account"], "one rate limited line naming the family, never the account");
    assert.equal((await post("/api/email/confirm/send", {})).statusCode, 401);
  });

  test("an account whose address is already confirmed gets no link from Send link", async () => {
    const m = await member({ confirmed: true });
    const cookie = await signIn(m.email);
    const sent = transport.sent.length;
    assert.equal((await post("/api/email/confirm/send", {}, { cookie })).statusCode, 202);
    await mailSettled(app);
    assert.equal(transport.sent.length, sent);
  });
});

describe("the mail budgets under a flood", () => {
  test("a flood of Forgot password from 20 addresses fills its lane, and an invitee's link and a member's Send link still go first", async () => {
    const [first, m] = [await member(), await member()];
    const cookie = await signIn(m.email);
    transport.auto = false;
    await post("/api/password/forgot", { email: first.email });
    await new Promise((resolve) => setImmediate(resolve));
    await transport.started();
    const ips = Array.from({ length: 20 }, () => freshIp());
    for (const ip of ips) for (let i = 0; i < 20; i++) assert.equal((await post("/api/password/forgot", { email: address() }, { ip })).statusCode, 202);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(mailQueueOf(app)?.waiting().anonymous, 100, "the anonymous lane is full, and the rest were dropped");

    const invitee = address();
    const made = await mintInvite(pool, { uses: 1, days: 1, note: null });
    canaries.push(made.token);
    assert.equal((await post("/api/sign-up", { email: invitee, invite: made.token })).statusCode, 202);
    assert.equal((await post("/api/email/confirm/send", {}, { cookie })).statusCode, 202);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(mailQueueOf(app)?.waiting().protected, 2);
    transport.auto = true;
    while (transport.release()) {
      // Let the held send go.
    }
    await mailSettled(app);
    const order = transport.sent.map((mail) => mail.to);
    const at = order.indexOf(first.email);
    assert.deepEqual(new Set(order.slice(at + 1, at + 3)), new Set([invitee, m.email]), "the protected lane went first");
  });

  test("a reset's notice still goes when the address's mail:to budget is spent", async () => {
    const m = await member();
    const minted = await withTx(pool, (tx) => mintResetLink(tx, m.id, 30));
    canaries.push(minted!.token);
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 3)", [`mail:to:${addressHmac(addressKey(DEVELOPMENT_SECRET_KEY), m.email)}`]);
    assert.equal((await reset(minted!.token)).statusCode, 204);
    await mailSettled(app);
    assert.equal(lastTo(m.email)?.email.subject, "Your Raccoon Hoard password was reset");
  });
});

describe("deletion", () => {
  test("deleting an account leaves no email link sent to its address, reset, confirmation and sign-up links included", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    await forgot(m.email);
    await post("/api/email/confirm/send", {}, { cookie });
    await mailSettled(app);
    await pool.query("insert into email_tokens (token_hash, purpose, email, expires_at) values ($1, 'signup', $2, now() + interval '1 day')", [sha256(randomToken()), m.email]);
    assert.equal(await count("select 1 from email_tokens where email = $1", [m.email]), 3);
    const res = await app.inject({ method: "DELETE", url: "/api/account", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, cookie: `hoard=${cookie}`, ...(await pageSession(pool, cookie)) }, payload: JSON.stringify({ password: PASSWORD }) });
    assert.equal(res.statusCode, 204);
    assert.equal(await count("select 1 from email_tokens where email = $1", [m.email]), 0);
  });

  test("a deletion through the instance that queued the mail takes its waiting jobs out at once", async () => {
    const [first, m] = [await member(), await member()];
    const cookie = await signIn(m.email);
    transport.auto = false;
    await post("/api/password/forgot", { email: first.email });
    await new Promise((resolve) => setImmediate(resolve));
    await transport.started();
    await post("/api/email/confirm/send", {}, { cookie });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(mailQueueOf(app)?.waiting().protected, 1);
    const from = log.entries().length;
    const res = await app.inject({ method: "DELETE", url: "/api/account", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, cookie: `hoard=${cookie}`, ...(await pageSession(pool, cookie)) }, payload: JSON.stringify({ password: PASSWORD }) });
    assert.equal(res.statusCode, 204);
    assert.equal(mailQueueOf(app)?.waiting().protected, 0, "gone before the worker reaches it");
    assert.ok(log.entries().slice(from).some((l) => l.msg === "email dropped" && l.accountId === m.id && l.reason === "account_deleted"));
  });

  test("mail queued on one instance is not sent after a deletion through another, or through the admin command", async () => {
    for (const via of ["instance", "admin"] as const) {
      const [first, m] = [await member(), await member()];
      const cookie = await signIn(m.email, PASSWORD, other);
      transport.auto = false;
      await post("/api/password/forgot", { email: first.email });
      await new Promise((resolve) => setImmediate(resolve));
      await transport.started();
      // Queued on the first instance, behind the held send: a reset link and a confirmation link.
      await post("/api/password/forgot", { email: m.email });
      await post("/api/email/confirm/send", {}, { cookie });
      await new Promise((resolve) => setImmediate(resolve));
      if (via === "instance") {
        const res = await other.inject({ method: "DELETE", url: "/api/account", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, cookie: `hoard=${cookie}`, ...(await pageSession(pool, cookie)) }, payload: JSON.stringify({ password: PASSWORD }) });
        assert.equal(res.statusCode, 204);
      } else {
        const child = execFile(process.execPath, ["server/admin.ts", "--no-schema", "delete-account", m.email], { cwd: ROOT, env: { PATH: process.env.PATH ?? "", NODE_ENV: "development", DATABASE_URL: db.url } });
        child.stdin?.end(`${m.email}\n`);
        const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
        assert.equal(code, 0);
      }
      transport.auto = true;
      while (transport.release()) {
        // Let the held send go.
      }
      await mailSettled(app);
      assert.equal(lastTo(m.email), undefined, `nothing reached ${via === "instance" ? "the other instance's" : "the admin command's"} deleted account`);
    }
  });
});

describe("the log", () => {
  test("holds no address, token, name or password from any test above", () => {
    for (const canary of canaries) assert.ok(!log.text.includes(canary), `the log holds ${canary.slice(0, 12)}…`);
    assert.ok(log.text.includes('"msg":"password reset"'));
  });
});

/** The families of the `rate limited` lines written since `from`. */
function limitedSince(from: number): unknown[] {
  return log
    .entries()
    .slice(from)
    .filter((l) => l.msg === "rate limited")
    .map((l) => l.limit);
}
