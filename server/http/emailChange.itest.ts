import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { sha256 } from "#core/server/tokens.ts";
import { DEFAULT_LOOK } from "#shared/accounts.ts";
import { mintResetLink } from "../accounts/emailLinks.ts";
import { buildApp, mailQueueOf } from "../app.ts";
import { limitKey } from "../auth/budgets.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { accountWithPassword, EMAIL_ORIGIN, emailConfig, freshIp, latch, linkToken, mailSettled, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Email change (docs/design/m1-accounts.md, sections 4.1, 4.6, 4.8, 4.9
 * and 5, D-261129-14, and section 11's Email change row, with its parts of
 * the Tokens, Sessions, Same time, Limits, Deletion and Logs rows). Two
 * app instances with email share one database. On them a change mails a
 * link to the new address, and the account moves only when the link's
 * Confirm is tapped. Two instances without email show the change made at
 * once, and its `409 email_taken` counted under the failure count's lock.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const PASSWORD = "otter-lantern-maple-harbor-kettle";
const NEW_PASSWORD = "harbor-kettle-otter-lantern-maple";
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CHANGE_SUBJECT = "Confirm your new email for Raccoon Hoard";
const TAKEN_SUBJECT = "This address already has a Raccoon Hoard account";
const NOTICE_SUBJECT = "Your Raccoon Hoard email was changed";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let app: FastifyInstance;
let other: FastifyInstance;
/** Servers without email, each with a hashing queue wide enough for its share of a burst, so the burst's checks can all answer at once. */
let plains: FastifyInstance[];
let transport: FakeTransport;
let otherTransport: FakeTransport;
const hasher = new TestHasher();
const plainHashers = [0, 1, 2].map(() => new TestHasher({ concurrency: 10, maxQueue: 0 }));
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
  const plainConfig = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, PUBLIC_ORIGIN: EMAIL_ORIGIN });
  plains = await Promise.all(plainHashers.map((h) => buildApp({ config: plainConfig, pool, log, dist: null, hasher: h })));
});

after(async () => {
  await Promise.all([app?.close(), other?.close(), ...(plains ?? []).map((p) => p.close())]);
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

type Member = { id: string; email: string };

async function member(opts: { confirmed?: boolean } = {}): Promise<Member> {
  const email = address();
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  canaries.push(displayName);
  const id = await accountWithPassword(pool, hasher, { email, password: PASSWORD, displayName });
  if (opts.confirmed) await pool.query("update users set email_confirmed_at = now() where id = $1", [id]);
  return { id, email };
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

async function signIn(email: string, on: FastifyInstance = app, password = PASSWORD): Promise<string> {
  const res = await post("/api/sign-in", { email, password }, { on });
  assert.equal(res.statusCode, 200, res.body);
  const cookie = res.cookies.find((c) => c.name === "hoard")!.value;
  canaries.push(cookie);
  return cookie;
}

/** An email change, answered, with its job run when `settle` is set. */
async function change(cookie: string, email: string, opts: { on?: FastifyInstance; password?: string; ip?: string; settle?: boolean } = {}): Promise<LightMyRequestResponse> {
  const res = await post("/api/account/email", { password: opts.password ?? PASSWORD, email }, { cookie, on: opts.on, ip: opts.ip });
  if (opts.settle !== false) await mailSettled(opts.on ?? app);
  return res;
}

function lastTo(to: string, from: FakeTransport = transport) {
  return from.sent.filter((m) => m.to === to).at(-1);
}

/** The change link in the newest email to `to`. */
function changeToken(to: string, from: FakeTransport = transport): string {
  const token = linkToken(lastTo(to, from), "/confirm", "change");
  canaries.push(token);
  return token;
}

const confirm = (token: string, on: FastifyInstance = app) => post("/api/email/confirm", { token }, { on });
const check = (token: string, purpose: "signup" | "reset" | "confirm") => post("/api/email-links/check", { token, purpose });

async function me(cookie: string, on: FastifyInstance = app): Promise<{ status: number; email?: string; emailConfirmed?: boolean | null }> {
  const res = await on.inject({ url: "/api/account", remoteAddress: freshIp(), headers: { cookie: `hoard=${cookie}` } });
  if (res.statusCode !== 200) return { status: res.statusCode };
  const { account } = res.json<{ account: { email: string; emailConfirmed: boolean | null } }>();
  return { status: 200, email: account.email, emailConfirmed: account.emailConfirmed };
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`select count(*)::int as n from (${sql}) as q`, values);
  return rows[0]?.n ?? 0;
}

const epochOf = async (id: string) => (await pool.query<{ auth_epoch: number }>("select auth_epoch from users where id = $1", [id])).rows[0]?.auth_epoch;
const changeLinks = (id: string) => count("select 1 from email_tokens where user_id = $1 and purpose = 'email_change' and used_at is null", [id]);
const liveSessions = (id: string) => count("select 1 from auth_sessions where user_id = $1", [id]);

/** Holds this instance's worker on a send to someone else, so whatever is queued next waits. */
async function holdQueue(t: FakeTransport, on: FastifyInstance): Promise<void> {
  const first = await member();
  const cookie = await signIn(first.email, on);
  t.auto = false;
  await post("/api/email/confirm/send", {}, { cookie, on });
  await new Promise((resolve) => setImmediate(resolve));
  await t.started();
}

async function releaseQueue(t: FakeTransport, on: FastifyInstance): Promise<void> {
  t.auto = true;
  while (t.release()) {
    // Let the held sends go.
  }
  await mailSettled(on);
}

/** The families of the `rate limited` lines written since `from`. */
function limitedSince(from: number): unknown[] {
  return log
    .entries()
    .slice(from)
    .filter((l) => l.msg === "rate limited")
    .map((l) => l.limit);
}

function answer(res: LightMyRequestResponse): { status: number; body: string; headers: Record<string, unknown> } {
  const { date: _date, ...headers } = res.headers;
  return { status: res.statusCode, body: res.body, headers };
}

describe("with email", () => {
  test("Confirm on the link moves the account, confirmed, keeps the device that asked, ends the rest, voids its links and tells the old address", async () => {
    const m = await member();
    const asker = await signIn(m.email);
    const elsewhere = await signIn(m.email, other);
    const reset = await withTx(pool, (tx) => mintResetLink(tx, m.id, 30));
    canaries.push(reset!.token);
    await post("/api/email/confirm/send", {}, { cookie: asker });
    await mailSettled(app);
    const confirmLink = linkToken(lastTo(m.email), "/confirm");
    canaries.push(confirmLink);

    const to = address();
    const from = log.entries().length;
    const res = await change(asker, to.toUpperCase());
    assert.equal(res.statusCode, 202, res.body);
    assert.equal(res.body, "{}");
    assert.equal(lastTo(to)?.email.subject, CHANGE_SUBJECT);
    const token = changeToken(to);
    assert.deepEqual(await me(asker), { status: 200, email: m.email, emailConfirmed: false }, "the account keeps its address until Confirm");
    assert.ok(log.entries().slice(from).some((l) => l.msg === "email change requested" && l.accountId === m.id));

    // The link passes the check for Confirm email's page, and no other.
    assert.deepEqual((await check(token, "confirm")).json(), { email: to, invite: false });
    for (const purpose of ["signup", "reset"] as const) assert.equal((await check(token, purpose)).statusCode, 410, purpose);
    assert.equal((await post("/api/password/reset", { token, password: NEW_PASSWORD })).statusCode, 410);
    assert.equal((await post("/api/sign-up/finish", { token, displayName: "Canary", password: NEW_PASSWORD })).statusCode, 410);

    const tapped = log.entries().length;
    const done = await confirm(token, other);
    assert.equal(done.statusCode, 200, done.body);
    assert.deepEqual(done.json(), { email: to });
    assert.equal(done.headers["set-cookie"], undefined, "a change link signs nobody in");
    await mailSettled(other);
    assert.deepEqual(await me(asker), { status: 200, email: to, emailConfirmed: true }, "the device that asked keeps its session, at the new address");
    assert.equal((await me(elsewhere)).status, 401, "every other device is signed out");
    assert.equal(await epochOf(m.id), 2);
    assert.equal(lastTo(m.email, otherTransport)?.email.subject, NOTICE_SUBJECT, "the notice goes to the old address");
    const lines = log.entries().slice(tapped);
    assert.ok(lines.some((l) => l.msg === "email changed" && l.accountId === m.id));
    assert.ok(lines.some((l) => l.msg === "sessions ended" && l.accountId === m.id && l.reason === "email_change" && l.count === 1));

    assert.equal((await confirm(token)).statusCode, 410, "once");
    assert.equal((await post("/api/password/reset", { token: reset!.token, password: NEW_PASSWORD })).statusCode, 410, "the reset link is void");
    assert.equal((await confirm(confirmLink)).statusCode, 410, "the confirmation link is void");
    assert.equal(await count("select 1 from email_tokens where user_id = $1 and used_at is null", [m.id]), 0, "and every unused link is gone");
    assert.equal((await post("/api/sign-in", { email: m.email, password: PASSWORD })).statusCode, 401, "the old address signs nobody in");
    await signIn(to);
  });

  test("an address that already has an account gets the taken email instead of a link, after the same answer, and nothing moves", async () => {
    const [m, holder] = [await member(), await member()];
    const cookie = await signIn(m.email);
    const free = await change(cookie, address());
    const taken = await change(cookie, holder.email);
    assert.deepEqual(answer(taken), answer(free), "the same status, body and headers either way");
    assert.equal(lastTo(holder.email)?.email.subject, TAKEN_SUBJECT);
    assert.doesNotMatch(lastTo(holder.email)!.email.text, /#(token|change)=/, "and no link");
    assert.equal(await changeLinks(m.id), 0, "no link is stored for a taken address, and it voids the older one as any newer request does");
    assert.equal((await me(cookie)).email, m.email);
  });

  test("the current address, in any case, answers 400 before the password check, as does a malformed one", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    const verifies = hasher.verifies;
    for (const email of [m.email, ` ${m.email.toUpperCase()}\t`, "not an address", "a@b"]) {
      const res = await change(cookie, email);
      assert.equal(res.statusCode, 400, email);
      assert.deepEqual(res.json(), { error: "invalid_body", field: "email" }, email);
    }
    assert.equal(hasher.verifies, verifies, "no verify");
    assert.equal(await count("select 1 from rate_events where key = $1", [limitKey.reauthTry(m.id)]), 0, "and no check spent");
  });

  test("a wrong current password answers 403 wrong_password, counts against the account and the address, and sends nothing", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    const ip = freshIp();
    const to = address();
    const res = await change(cookie, to, { password: "not-the-password-at-all", ip });
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json(), { error: "wrong_password" });
    assert.equal(lastTo(to), undefined);
    assert.equal(await count("select 1 from rate_events where key = any($1)", [[limitKey.reauth(m.id), limitKey.signinIp(ip)]]), 2);
    assert.equal((await post("/api/account/email", { password: PASSWORD, email: address() })).statusCode, 401, "and it needs a session");
  });

  test("the account's 5 an hour: the sixth answers 429 naming mail:account before the password check", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    for (let i = 0; i < 5; i++) assert.equal((await change(cookie, address())).statusCode, 202);
    const verifies = hasher.verifies;
    const from = log.entries().length;
    const res = await change(cookie, address());
    assert.equal(res.statusCode, 429);
    assert.deepEqual(res.json(), { error: "rate_limited", limit: "mail:account" });
    assert.ok(Number(res.headers["retry-after"]) > 0);
    assert.equal(hasher.verifies, verifies, "refused before the verify");
    assert.deepEqual(limitedSince(from), ["mail:account"]);
  });

  test("one address gets at most 3 email change emails an hour from all accounts, taken or not, refused before the answer and skipped at the send", async () => {
    const holder = await member();
    for (const target of [address(), holder.email]) {
      const askers = await Promise.all([0, 1, 2, 3, 4].map(async () => signIn((await member()).email)));
      // Four requests wait while none is sent, so each passes the read before the answer, and only the send's charge holds the fourth back.
      await holdQueue(transport, app);
      for (const cookie of askers.slice(0, 4)) assert.equal((await change(cookie, target, { settle: false })).statusCode, 202);
      const from = log.entries().length;
      await releaseQueue(transport, app);
      assert.equal(transport.sent.filter((m) => m.to === target).length, 3, target === holder.email ? "taken" : "free");
      assert.ok(log.entries().slice(from).some((l) => l.msg === "email skipped" && l.limit === "mail:dest"));

      const verifies = hasher.verifies;
      const refused = log.entries().length;
      const res = await change(askers[4]!, target);
      assert.equal(res.statusCode, 429);
      assert.deepEqual(res.json(), { error: "rate_limited", limit: "mail:dest" });
      assert.ok(Number(res.headers["retry-after"]) > 0);
      assert.equal(hasher.verifies, verifies, "refused before the verify");
      assert.deepEqual(limitedSince(refused), ["mail:dest"]);
      assert.equal(transport.sent.filter((m) => m.to === target).length, 3);
    }
  });

  test("the server's 100 email change emails an hour hold for every address, refused before the answer and skipped at the send", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    const queued = address();
    await holdQueue(transport, app);
    assert.equal((await change(cookie, queued, { settle: false })).statusCode, 202);
    const spent = await count("select 1 from rate_events where key = 'mail:changes'");
    await pool.query("insert into rate_events (key, at) select 'mail:changes', now() from generate_series(1, $1::int)", [100 - spent]);
    try {
      const from = log.entries().length;
      await releaseQueue(transport, app);
      assert.equal(lastTo(queued), undefined);
      assert.ok(log.entries().slice(from).some((l) => l.msg === "email skipped" && l.accountId === m.id && l.limit === "mail:changes"));
      const res = await change(cookie, address());
      assert.equal(res.statusCode, 429);
      assert.deepEqual(res.json(), { error: "rate_limited", limit: "mail:changes" });
    } finally {
      // Server-wide, so the tests after this one start with room.
      await pool.query("delete from rate_events where key = 'mail:changes'");
    }
  });

  test("the answer comes before the job runs, and a job skipped at its send writes nothing, so the last link still works", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    const first = address();
    await change(cookie, first);
    const live = changeToken(first);
    await holdQueue(transport, app);
    const to = address();
    const res = await change(cookie, to, { settle: false });
    assert.equal(res.statusCode, 202);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(mailQueueOf(app)?.waiting().protected, 1, "the job waits behind the held send");
    assert.equal(await count("select 1 from email_tokens where email = $1", [to]), 0, "nothing about the new address is written yet");
    // The account's allowance is spent before the job's turn.
    await pool.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 5)", [`mail:account:${m.id}`]);
    const from = log.entries().length;
    await releaseQueue(transport, app);
    assert.equal(lastTo(to), undefined);
    assert.ok(log.entries().slice(from).some((l) => l.msg === "email skipped" && l.accountId === m.id && l.limit === "mail:account"));
    assert.equal((await check(live, "confirm")).statusCode, 200, "the skipped request voided nothing");
  });

  test("a change link dies with a newer request, a password change, a reset, its asking session ending and its expiry", async () => {
    const m = await member();
    let cookie = await signIn(m.email);
    const ask = async () => {
      // The account's 5 an hour have a test of their own.
      await pool.query("delete from rate_events where key = $1", [`mail:account:${m.id}`]);
      const to = address();
      assert.equal((await change(cookie, to)).statusCode, 202);
      return changeToken(to);
    };

    const older = await ask();
    const newer = await ask();
    assert.equal((await check(older, "confirm")).statusCode, 410, "a newer request");
    assert.equal((await check(newer, "confirm")).statusCode, 200);

    const beforePassword = await ask();
    const changed = await post("/api/account/password", { password: PASSWORD, newPassword: NEW_PASSWORD }, { cookie });
    assert.equal(changed.statusCode, 200);
    cookie = changed.cookies.find((c) => c.name === "hoard")!.value;
    canaries.push(cookie);
    assert.equal((await check(beforePassword, "confirm")).statusCode, 410, "a password change");
    assert.equal((await confirm(beforePassword)).statusCode, 410);

    const beforeReset = await (async () => {
      await pool.query("delete from rate_events where key = $1", [`mail:account:${m.id}`]);
      const to = address();
      assert.equal((await change(cookie, to, { password: NEW_PASSWORD })).statusCode, 202);
      return changeToken(to);
    })();
    const minted = await withTx(pool, (tx) => mintResetLink(tx, m.id, 30));
    canaries.push(minted!.token);
    assert.equal((await post("/api/password/reset", { token: minted!.token, password: PASSWORD })).statusCode, 204);
    assert.equal((await check(beforeReset, "confirm")).statusCode, 410, "a reset");

    for (const end of ["sign-out", "revoke"] as const) {
      cookie = await signIn(m.email);
      const mine = await ask();
      if (end === "sign-out") {
        await app.inject({ method: "DELETE", url: "/api/session", remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", cookie: `hoard=${cookie}` } });
      } else {
        const keeper = await signIn(m.email, other);
        const { rows } = await pool.query<{ id: string }>("select id from auth_sessions where token_hash = $1", [sha256(cookie)]);
        const res = await other.inject({ method: "DELETE", url: `/api/sessions/${rows[0]!.id}`, remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", cookie: `hoard=${keeper}`, ...(await pageSession(pool, keeper)) } });
        assert.equal(res.statusCode, 204);
      }
      assert.equal((await pool.query("select session_id from email_tokens where token_hash = $1", [sha256(mine)])).rows[0]?.session_id, null, "the asking session's row is gone, and the link keeps none");
      assert.equal((await check(mine, "confirm")).statusCode, 410, end);
      assert.equal((await confirm(mine)).statusCode, 410, end);
    }

    cookie = await signIn(m.email);
    const late = await ask();
    await pool.query("update email_tokens set expires_at = now() - interval '1 second' where token_hash = $1", [sha256(late)]);
    assert.equal((await check(late, "confirm")).statusCode, 410, "expired");
    assert.equal((await me(cookie)).email, m.email, "none of them moved the account");
  });

  test("a job delayed across another email change, or whose asking session ended, sends nothing", async () => {
    const [m, holder] = [await member(), await member()];
    const cookie = await signIn(m.email);
    await holdQueue(transport, app);
    const stale = address();
    await change(cookie, stale, { settle: false });
    await change(cookie, holder.email, { settle: false });
    // Meanwhile another instance takes a change all the way through.
    const moved = address();
    assert.equal((await change(cookie, moved, { on: other })).statusCode, 202);
    assert.equal((await confirm(changeToken(moved, otherTransport), other)).statusCode, 200);
    await mailSettled(other);
    await releaseQueue(transport, app);
    assert.equal(lastTo(stale), undefined, "the job checked before the move found its epoch moved");
    assert.equal(lastTo(holder.email), undefined, "and so did the one for a taken address");
    assert.equal(await count("select 1 from email_tokens where email = $1", [stale]), 0);

    const asker = await signIn(moved);
    await holdQueue(transport, app);
    const orphan = address();
    await change(asker, orphan, { settle: false });
    await app.inject({ method: "DELETE", url: "/api/session", remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", cookie: `hoard=${asker}` } });
    const from = log.entries().length;
    await releaseQueue(transport, app);
    assert.equal(lastTo(orphan), undefined, "the asking session ended before the job's turn");
    assert.equal(await count("select 1 from email_tokens where email = $1", [orphan]), 0, "and the job wrote nothing");
    assert.ok(log.entries().slice(from).some((l) => l.msg === "email dropped" && l.kind === "email_change" && l.accountId === m.id), "dropped, not failed");
  });

  test("a job whose asking session ended voids no older link, for a taken address as for a free one", async () => {
    const holder = await member();
    const outcomes: Record<string, unknown> = {};
    for (const [name, target] of [["free", address()], ["taken", holder.email]] as const) {
      const m = await member();
      const keeper = await signIn(m.email);
      const first = address();
      assert.equal((await change(keeper, first)).statusCode, 202);
      const older = changeToken(first);
      const asker = await signIn(m.email);
      await holdQueue(transport, app);
      assert.equal((await change(asker, target, { settle: false })).statusCode, 202);
      await app.inject({ method: "DELETE", url: "/api/session", remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", cookie: `hoard=${asker}` } });
      const sentTo = transport.sent.filter((mail) => mail.to === target).length;
      await releaseQueue(transport, app);
      outcomes[name] = {
        older: (await check(older, "confirm")).statusCode,
        links: await changeLinks(m.id),
        sent: transport.sent.filter((mail) => mail.to === target).length - sentTo,
      };
    }
    assert.deepEqual(outcomes.free, { older: 200, links: 1, sent: 0 });
    assert.deepEqual(outcomes.taken, outcomes.free, "the older link of another live session tells nothing about the address");
  });

  test("a taken address at the tap answers 409 email_taken and changes nothing", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    const elsewhere = await signIn(m.email, other);
    const to = address();
    await change(cookie, to);
    const token = changeToken(to);
    // Someone made an account at the address since the link went out.
    await pool.query("insert into users (id, email, display_name, password_hash) values ($1, $2, 'Someone', 'not-a-hash')", [randomUUID(), to]);
    const sent = otherTransport.sent.length;
    const res = await confirm(token, other);
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "email_taken" });
    await mailSettled(other);
    assert.equal(otherTransport.sent.length, sent, "no notice");
    assert.equal(await epochOf(m.id), 1);
    assert.equal((await me(cookie)).email, m.email);
    assert.equal((await me(elsewhere)).status, 200, "no session ended");
    assert.equal(await count("select 1 from email_tokens where token_hash = $1 and used_at is null", [sha256(token)]), 1, "the link is not spent");
  });

  test("two taps of one link on two instances at once let one through", async () => {
    for (let i = 0; i < 4; i++) {
      const m = await member();
      const cookie = await signIn(m.email);
      const to = address();
      await change(cookie, to);
      const token = changeToken(to);
      const answers = await Promise.all([confirm(token), confirm(token, other)]);
      assert.deepEqual(answers.map((r) => r.statusCode).sort(), [200, 410], `round ${i}`);
      assert.equal(await epochOf(m.id), 2);
    }
  });

  test("a sign-in whose verify is held across an email change answers 401 and leaves no session", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    const to = address();
    await change(cookie, to);
    const token = changeToken(to);
    const hold = latch();
    const verifies = hasher.verifies;
    hasher.hold = hold.wait;
    const signingIn = post("/api/sign-in", { email: m.email, password: PASSWORD });
    while (hasher.verifies === verifies) await new Promise((resolve) => setTimeout(resolve, 5));
    hasher.hold = null;
    try {
      assert.equal((await confirm(token)).statusCode, 200);
    } finally {
      hold.open();
    }
    const res = await signingIn;
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.json(), { error: "wrong_sign_in" });
    assert.equal(await liveSessions(m.id), 1, "only the device that asked");
  });

  test("a change link queued on one instance goes once its worker reads it live, and the old-address notice goes from the tap's instance after the account moves on", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    await holdQueue(transport, app);
    const to = address();
    await change(cookie, to, { settle: false });
    await releaseQueue(transport, app);
    const token = changeToken(to);

    await holdQueue(otherTransport, other);
    assert.equal((await confirm(token, other)).statusCode, 200);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(mailQueueOf(other)?.waiting().protected, 1, "the notice waits");
    // The account changes again through the first instance before the notice's turn.
    assert.equal((await post("/api/account/password", { password: PASSWORD, newPassword: NEW_PASSWORD }, { cookie })).statusCode, 200);
    await releaseQueue(otherTransport, other);
    assert.equal(lastTo(m.email, otherTransport)?.email.subject, NOTICE_SUBJECT, "its recipient is fixed, so it goes while the account exists");
  });
});

describe("deletion", () => {
  test("deleting the account leaves no link row with its old or its new address", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    const to = address();
    await change(cookie, to);
    assert.equal(await count("select 1 from email_tokens where email = $1", [to]), 1);
    const res = await app.inject({ method: "DELETE", url: "/api/account", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, cookie: `hoard=${cookie}`, ...(await pageSession(pool, cookie)) }, payload: JSON.stringify({ password: PASSWORD }) });
    assert.equal(res.statusCode, 204);
    assert.equal(await count("select 1 from email_tokens where email = any($1)", [[m.email, to]]), 0);
  });

  test("a change link and an old-address notice queued on one instance are not sent after a deletion through another, or through the admin command", async () => {
    for (const via of ["instance", "admin"] as const) {
      for (const what of ["link", "notice"] as const) {
        const m = await member();
        const cookie = await signIn(m.email);
        const to = address();
        let at = m.email;
        if (what === "notice") {
          await change(cookie, to);
          const token = changeToken(to);
          await holdQueue(transport, app);
          assert.equal((await confirm(token)).statusCode, 200);
          at = to;
        } else {
          await holdQueue(transport, app);
          await change(cookie, to, { settle: false });
        }
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(mailQueueOf(app)?.waiting().protected, 1, `${what} waits`);
        if (via === "instance") {
          const res = await other.inject({ method: "DELETE", url: "/api/account", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, cookie: `hoard=${cookie}`, ...(await pageSession(pool, cookie)) }, payload: JSON.stringify({ password: PASSWORD }) });
          assert.equal(res.statusCode, 204);
        } else {
          const child = execFile(process.execPath, ["server/admin.ts", "--no-schema", "delete-account", at], { cwd: ROOT, env: { PATH: process.env.PATH ?? "", NODE_ENV: "development", DATABASE_URL: db.url } });
          child.stdin?.end(`${at}\n`);
          const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
          assert.equal(code, 0);
        }
        const sent = transport.sent.length;
        await releaseQueue(transport, app);
        const after = transport.sent.slice(sent).map((mail) => mail.to);
        assert.ok(!after.includes(to) && !after.includes(m.email), `no ${what} after a deletion through ${via === "instance" ? "another instance" : "the admin command"}`);
      }
    }
  });
});

describe("without email", () => {
  const plain = () => plains[0]!;

  test("the change is made at once, unconfirmed, with a new epoch, every other device signed out and every unused link deleted", async () => {
    const m = await member();
    const cookie = await signIn(m.email, plain());
    const elsewhere = await signIn(m.email, plains[1]);
    const minted = await withTx(pool, (tx) => mintResetLink(tx, m.id, 24 * 60));
    canaries.push(minted!.token);
    const to = address();
    const from = log.entries().length;
    const res = await change(cookie, ` ${to.toUpperCase()}`, { on: plain(), settle: false });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { account: { id: m.id, email: to, displayName: res.json<{ account: { displayName: string } }>().account.displayName, emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK } });
    assert.equal(res.headers["set-cookie"], undefined, "this device keeps its token");
    assert.equal((await me(cookie, plain())).email, to);
    assert.equal((await me(elsewhere, plain())).status, 401);
    assert.equal(await epochOf(m.id), 2);
    assert.equal(await count("select 1 from users where id = $1 and email_confirmed_at is null", [m.id]), 1);
    assert.equal(await count("select 1 from email_tokens where user_id = $1", [m.id]), 0, "the reset link the owner printed is gone");
    const lines = log.entries().slice(from);
    assert.ok(lines.some((l) => l.msg === "email changed" && l.accountId === m.id));
    assert.ok(lines.some((l) => l.msg === "sessions ended" && l.accountId === m.id && l.reason === "email_change" && l.count === 1));
    await signIn(to, plain());
  });

  test("an address in use answers 409 email_taken, counted as a failure from the client's address, and changes nothing", async () => {
    const [m, holder] = [await member(), await member()];
    const cookie = await signIn(m.email, plain());
    const ip = freshIp();
    const res = await change(cookie, holder.email.toUpperCase(), { on: plain(), ip, settle: false });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "email_taken" });
    assert.equal(await count("select 1 from rate_events where key = $1", [limitKey.signinIp(ip)]), 1);
    assert.equal(await epochOf(m.id), 1);
    assert.equal((await me(cookie, plain())).email, m.email);
    const same = await change(cookie, m.email, { on: plain(), settle: false });
    assert.deepEqual([same.statusCode, same.json()], [400, { error: "invalid_body", field: "email" }], "the current address");
  });

  test("a burst probing taken addresses from one client address, across three instances, records exactly the free 20 before the delay answers", async () => {
    const ip = freshIp();
    const holders: Member[] = [];
    for (let i = 0; i < 30; i++) holders.push(await member());
    // Three accounts, so no one account's 30 checks an hour run out.
    const askers: Array<{ on: FastifyInstance; cookie: string }> = [];
    for (const on of plains) askers.push({ on, cookie: await signIn((await member()).email, on) });
    const hold = latch();
    for (const h of plainHashers) h.holdAnswers = hold.wait;
    const before = plainHashers.reduce((n, h) => n + h.verifies, 0);
    const answers = Promise.all(holders.map((holder, i) => change(askers[i % 3]!.cookie, holder.email, { on: askers[i % 3]!.on, ip, settle: false })));
    // Every check holds its answer until all have one, so the burst reaches the address check at once.
    while (plainHashers.reduce((n, h) => n + h.verifies, 0) - before < holders.length) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const h of plainHashers) h.holdAnswers = null;
    hold.open();
    const codes = (await answers).map((r) => r.statusCode);
    assert.deepEqual(
      [codes.filter((c) => c === 409).length, codes.filter((c) => c === 429).length],
      [20, 10],
      codes.join(","),
    );
    assert.equal(await count("select 1 from rate_events where key = $1", [limitKey.signinIp(ip)]), 20);
  });

  test("a change whose check is held across a password change answers wrong_password and writes nothing", async () => {
    const m = await member();
    const cookie = await signIn(m.email, plain());
    const second = await signIn(m.email, plain());
    const h = plainHashers[0]!;
    const hold = latch();
    const verifies = h.verifies;
    h.hold = hold.wait;
    const to = address();
    const changing = change(cookie, to, { on: plain(), settle: false });
    while (h.verifies === verifies) await new Promise((resolve) => setTimeout(resolve, 5));
    h.hold = null;
    try {
      assert.equal((await post("/api/account/password", { password: PASSWORD, newPassword: NEW_PASSWORD }, { cookie: second, on: plains[1] })).statusCode, 200);
    } finally {
      hold.open();
    }
    const res = await changing;
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json(), { error: "wrong_password" });
    assert.equal(await count("select 1 from users where email = $1", [to]), 0);
  });

  test("a sign-in whose verify is held across an email change answers 401 and leaves no session", async () => {
    const m = await member();
    const cookie = await signIn(m.email, plain());
    const h = plainHashers[1]!;
    const hold = latch();
    const verifies = h.verifies;
    h.hold = hold.wait;
    const signingIn = post("/api/sign-in", { email: m.email, password: PASSWORD }, { on: plains[1] });
    while (h.verifies === verifies) await new Promise((resolve) => setTimeout(resolve, 5));
    h.hold = null;
    try {
      assert.equal((await change(cookie, address(), { on: plain(), settle: false })).statusCode, 200);
    } finally {
      hold.open();
    }
    const res = await signingIn;
    assert.equal(res.statusCode, 401);
    assert.equal(await liveSessions(m.id), 1, "only the device that changed it");
  });
});

describe("the log", () => {
  test("holds no address, token, name or password from any test above", () => {
    for (const canary of canaries) assert.ok(!log.text.includes(canary), `the log holds ${canary.slice(0, 12)}…`);
    assert.ok(log.text.includes('"msg":"email changed"'));
    assert.ok(log.text.includes('"msg":"email change requested"'));
  });
});
