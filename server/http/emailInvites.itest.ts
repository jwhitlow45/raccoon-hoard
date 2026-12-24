import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { after, afterEach, before, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { sha256 } from "#core/server/tokens.ts";
import { LIVE_INVITES_MAX, type CampaignInvite, type Role } from "#shared/campaigns.ts";
import { buildApp, mailQueueOf } from "../app.ts";
import { addressHmac, addressKey } from "../auth/addressKey.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { seedCampaign, seedInvite } from "../campaigns/fixtures.ts";
import { DEVELOPMENT_SECRET_KEY, loadConfig } from "../config.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { accountWithPassword, emailConfig, freshIp, insertAccount, linkToken, mailSettled, ownerPool, pageSession, prepareTestDatabase, recordingPool, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import type { OutgoingMail } from "../mail/transport.ts";
import { LogCapture } from "../testing.ts";

/**
 * Sending a campaign invite by email (docs/design/m2-campaigns.md,
 * sections 4, 5.4, 5.7, 5.8, 6 and 7, and section 12's Email invites,
 * Same answer, Every route every role, Other campaigns' IDs, Personal
 * data, Races and Logs rows, as far as the email invite reaches): the
 * route's `202 {}` and its email the same for an address with an account
 * and one without, the three budgets read before the answer and charged
 * at the send, the job's checks under the campaign's lock, and a deletion
 * of its DM's account racing it. Every request runs as the app's own
 * role, and members and invites a test needs are made as the owner.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const PASSWORD = "otter-lantern-maple-harbor-kettle";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let mail: FastifyInstance;
let transport: FakeTransport;
/** A second server with email on a pool of its own, with its own mail queue and worker. */
let pool2: pg.Pool;
let mail2: FastifyInstance;
let transport2: FakeTransport;
/** A server without email, which has no such route. */
let plain: FastifyInstance;
/** A server with email whose every statement, the mail job's included, is recorded. */
let recorded: FastifyInstance;
let recordedTransport: FakeTransport;
const statements: string[] = [];
const hasher = new TestHasher();
const log = new LogCapture();
const key = addressKey(DEVELOPMENT_SECRET_KEY);
/** Addresses, their HMACs, display names, campaign names and tokens, none of which may reach the log. */
const canaries: string[] = [];
/** Every address an account or an invite here used, none of which any answer may hold. */
const addresses: string[] = [];
/** Every answer a route gave, for the personal data check. */
const answers: string[] = [];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  transport = new FakeTransport();
  transport.auto = true;
  mail = await buildApp({ config: emailConfig(db.url), pool, log, dist: null, hasher, transport });
  pool2 = testPool({ connectionString: db.url });
  transport2 = new FakeTransport();
  transport2.auto = true;
  mail2 = await buildApp({ config: emailConfig(db.url), pool: pool2, log, dist: null, hasher, transport: transport2 });
  plain = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log, dist: null, hasher });
  recordedTransport = new FakeTransport();
  recordedTransport.auto = true;
  recorded = await buildApp({ config: emailConfig(db.url), pool: recordingPool(pool, statements), log, dist: null, hasher, transport: recordedTransport });
});

after(async () => {
  for (const a of [mail, mail2, plain, recorded]) await a?.close();
  await pool?.end();
  await pool2?.end();
  await owner?.end();
  await db?.drop();
});

/** The owner's transactions still open, so a test that fails while one holds a lock ends it, before anything waits on the jobs it holds up. */
const open = new Set<pg.PoolClient>();

afterEach(async () => {
  for (const client of open) {
    await client.query("rollback").catch(() => undefined);
    client.release();
  }
  open.clear();
  for (const t of [transport, transport2, recordedTransport]) {
    t.auto = true;
    while (t.release()) {
      // Every held send goes, so no test leaves a worker waiting.
    }
  }
  for (const a of [mail, mail2, recorded]) await mailSettled(a);
  // The server-wide count is shared by every test here, so each test empties it again.
  await owner.query("delete from rate_events where key = 'mail:campaign-invites'");
});

/** Letters only, so mailSafeName() passes it and the email names it. */
function letters(n = 8): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
}

function address(): string {
  const email = `canary-${letters()}@example.com`;
  canaries.push(email, addressHmac(key, email));
  addresses.push(email);
  return email;
}

type Who = { id: string; cookie: string; name: string; email: string };

/** An account with a canary address and name, confirmed unless asked, with a password when asked, and a signed-in device of it. */
async function account(opts: { confirmed?: boolean; name?: string; password?: boolean } = {}): Promise<Who> {
  const email = address();
  const name = opts.name ?? `Canary ${letters()}`;
  const id = opts.password ? await accountWithPassword(pool, hasher, { email, password: PASSWORD, displayName: name }) : await insertAccount(pool, { email, displayName: name });
  if (opts.confirmed !== false) await pool.query("update users set email_confirmed_at = now() where id = $1", [id]);
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  canaries.push(name, row.token);
  return { id, cookie: row.token, name, email };
}

/** A campaign with a canary name, made as the owner, with its members in their roles. */
async function campaign(members: Array<[Who, Role]>, opts: { archived?: boolean; name?: string } = {}): Promise<{ id: string; name: string }> {
  const name = opts.name ?? `Canary campaign ${letters()}`;
  canaries.push(name);
  return { id: await seedCampaign(owner, members.map(([w, r]) => [w.id, r] as const), { name, archived: opts.archived ?? false }), name };
}

async function post(who: Who | null, url: string, body: unknown, on: FastifyInstance = mail, cookie?: string): Promise<LightMyRequestResponse> {
  const value = cookie ?? who?.cookie;
  return on.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, ...(value ? { cookie: `hoard=${value}` } : {}), ...(await pageSession(owner, value)) }, payload: JSON.stringify(body) });
}

/** Sends an invite by email through the route, without waiting for its job. */
async function ask(who: Who | null, campaignId: string, body: unknown, opts: { on?: FastifyInstance; cookie?: string } = {}): Promise<LightMyRequestResponse> {
  const res = await post(who, `/api/campaigns/${campaignId}/invites/email`, body, opts.on, opts.cookie);
  answers.push(res.body);
  return res;
}

/** The same, then every job it queued. */
async function send(who: Who | null, campaignId: string, body: unknown, on: FastifyInstance = mail): Promise<LightMyRequestResponse> {
  const res = await ask(who, campaignId, body, { on });
  await mailSettled(on);
  return res;
}

function sentTo(to: string, t: FakeTransport = transport): OutgoingMail[] {
  return t.sent.filter((m) => m.to === to);
}

/** The token of the invite link in the newest email to `to`. */
function inviteToken(to: string, t: FakeTransport = transport): string {
  const token = linkToken(sentTo(to, t).at(-1), "/join", "invite");
  canaries.push(token);
  return token;
}

async function emailInvites(campaignId: string): Promise<Array<Record<string, unknown>>> {
  return (await owner.query("select * from campaign_invites where campaign_id = $1 and by_email order by created_at", [campaignId])).rows;
}

async function rows(key: string): Promise<number> {
  const { rows: r } = await owner.query<{ n: number }>("select count(*)::int as n from rate_events where key = $1", [key]);
  return r[0]?.n ?? 0;
}

async function spend(key: string, n: number, hoursAgo = 0): Promise<void> {
  await owner.query("insert into rate_events (key, at) select $1, now() - make_interval(hours => $3) from generate_series(1, $2)", [key, n, hoursAgo]);
}

/** The log's lines from `from` on, as pino wrote them, less the logger's own fields. */
function linesSince(from: number): Array<Record<string, unknown>> {
  return log
    .entries()
    .slice(from)
    .map(({ level: _level, time: _time, pid: _pid, hostname: _hostname, reqId: _reqId, ...rest }) => rest);
}

function only(lines: Array<Record<string, unknown>>, msg: string): Array<Record<string, unknown>> {
  return lines.filter((l) => l.msg === msg);
}

/** Holds the worker on a send of its own, so jobs queued after it wait. */
async function stallWorker(): Promise<void> {
  transport.auto = false;
  const filler = await account();
  const { id } = await campaign([[filler, "dm"]]);
  assert.equal((await ask(filler, id, { email: address(), role: "player" })).statusCode, 202);
  await Promise.race([
    transport.started(),
    delay(10_000).then(() => {
      throw new Error("the worker never reached a send");
    }),
  ]);
}

function freeWorker(): void {
  transport.auto = true;
  while (transport.release()) {
    // Everything held goes now.
  }
}

describe("sending an invite by email", () => {
  test("makes a one-use invite of the role the DM picked, for 7 days, with no code, and mails its link from PUBLIC_ORIGIN", async () => {
    for (const role of ["player", "viewer", "dm"] as const) {
      const dm = await account();
      const { id, name } = await campaign([[dm, "dm"]]);
      const to = address();
      const res = await send(dm, id, { email: to, role });
      assert.equal(res.statusCode, 202, res.body);
      assert.deepEqual(res.json(), {});
      const [mailed] = sentTo(to);
      assert.ok(mailed, role);
      assert.equal(mailed.email.subject, "You're invited to a campaign on Raccoon Hoard");
      const words = role === "dm" ? "a DM" : `a ${role}`;
      assert.ok(mailed.email.text.startsWith(`${dm.name} invited you to join ${name} as ${words} on Raccoon Hoard at hoard.example.com. Open this link within 7 days`), mailed.email.text);
      const token = inviteToken(to);
      const [row, ...more] = await emailInvites(id);
      assert.equal(more.length, 0);
      assert.ok(row);
      assert.equal(row.role, role);
      assert.equal(row.max_uses, 1);
      assert.equal(row.uses, 0);
      assert.equal(row.code_hash, null);
      assert.equal(row.code_expires_at, null);
      assert.equal(row.created_by, dm.id);
      assert.deepEqual(row.token_hash, sha256(token));
      assert.ok(Math.abs((row.expires_at as Date).getTime() - (Date.now() + 7 * 24 * 3_600_000)) < 60_000);
      // The invite the link carries is the one made, with its role.
      const check = await post(null, "/api/campaign-invites/check", { invite: token });
      assert.equal(check.statusCode, 200);
      assert.equal(check.json<{ role: Role }>().role, role);
    }
  });

  test("lists as sent by email, with no code and no address, and New code refuses it", async () => {
    const dm = await account();
    const { id } = await campaign([[dm, "dm"]]);
    const to = address();
    assert.equal((await send(dm, id, { email: to, role: "player" })).statusCode, 202);
    const listed = await mail.inject({ url: `/api/campaigns/${id}/invites`, headers: { cookie: `hoard=${dm.cookie}` } });
    answers.push(listed.body);
    const [invite] = listed.json<{ invites: CampaignInvite[] }>().invites;
    assert.ok(invite);
    assert.equal(invite.byEmail, true);
    assert.equal(invite.codeExpiresAt, null);
    assert.equal(invite.maxUses, 1);
    assert.ok(!listed.body.includes(to));
    const code = await post(dm, `/api/campaigns/${id}/invites/${invite.id}/code`, {});
    assert.equal(code.statusCode, 400);
    assert.equal(code.json<{ error: string }>().error, "no_code");
  });

  test("stores the address nowhere, in any table, and rate_events only its HMAC", async () => {
    const dm = await account();
    const { id } = await campaign([[dm, "dm"]]);
    const to = address();
    assert.equal((await send(dm, id, { email: to, role: "player" })).statusCode, 202);
    const { rows: tables } = await owner.query<{ name: string }>("select tablename as name from pg_tables where schemaname = 'public'");
    for (const { name } of tables) {
      const { rows: hits } = await owner.query(`select 1 from ${name} t where to_jsonb(t)::text ilike $1`, [`%${to}%`]);
      assert.equal(hits.length, 0, name);
    }
    assert.equal(await rows(`mail:invitee:${addressHmac(key, to)}`), 1);
  });

  test("answers 404 on a server without email, where the route does not exist", async () => {
    const dm = await account();
    const { id } = await campaign([[dm, "dm"]]);
    const res = await ask(dm, id, { email: address(), role: "player" }, { on: plain });
    assert.equal(res.statusCode, 404);
  });

  test("takes an address in its one form, and refuses a body without one or with a role that is none", async () => {
    const dm = await account();
    const { id } = await campaign([[dm, "dm"]]);
    const to = address();
    assert.equal((await send(dm, id, { email: `  ${to.toUpperCase()} `, role: "viewer" })).statusCode, 202);
    assert.equal(sentTo(to).length, 1);
    for (const [body, field] of [
      [{ role: "player" }, "email"],
      [{ email: "not an address", role: "player" }, "email"],
      [{ email: "a@b.example, c@d.example", role: "player" }, "email"],
      [{ email: address() }, "role"],
      [{ email: address(), role: "owner" }, "role"],
    ] as const) {
      const res = await ask(dm, id, body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.deepEqual(res.json(), { error: "invalid_body", field });
    }
    await mailSettled(mail);
    assert.equal((await emailInvites(id)).length, 1);
  });
});

describe("the same answer and the same email for every address (section 5.7)", () => {
  test("an address with an account and one without get the same status, body, headers and email, and the route and the job run the same statements", async () => {
    const dm = await account();
    const { id } = await campaign([[dm, "dm"]]);
    const member = await account();
    const stranger = address();
    const answersOf: Array<{ status: number; body: string; headers: Record<string, unknown>; statements: string[]; text: string; subject: string }> = [];
    for (const to of [member.email, stranger]) {
      statements.length = 0;
      const res = await send(dm, id, { email: to, role: "player" }, recorded);
      const mailed = sentTo(to, recordedTransport).at(-1);
      assert.ok(mailed, to);
      const token = inviteToken(to, recordedTransport);
      const { date: _date, ...headers } = res.headers;
      answersOf.push({ status: res.statusCode, body: res.body, headers, statements: [...statements], text: mailed.email.text.replace(token, "TOKEN"), subject: mailed.email.subject });
    }
    const [withAccount, without] = answersOf;
    assert.ok(withAccount && without);
    assert.equal(withAccount.status, 202);
    assert.deepEqual(withAccount, without);
    assert.ok(withAccount.statements.length > 5, "the statements were recorded");
    // Neither the route nor the job looks the address up.
    assert.ok(!withAccount.statements.some((s) => /from users where email/i.test(s)));
  });
});

describe("who may send", () => {
  test("every role and every stranger: a DM's 202, Players' and Viewers' 403 dm_only, and one 404 for every other, none of which queues mail", async () => {
    const dm = await account();
    const player = await account();
    const viewer = await account();
    const outsider = await account();
    const { id } = await campaign([
      [dm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
    ]);
    await campaign([[outsider, "dm"]]);
    const before = transport.sent.length;
    for (const who of [player, viewer]) {
      const res = await ask(who, id, { email: address(), role: "player" });
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json(), { error: "dm_only" });
    }
    const missing: LightMyRequestResponse[] = [];
    for (const [who, path] of [
      [outsider, id],
      [dm, randomUUID()],
      [dm, "not-a-uuid"],
      [dm, "new"],
    ] as const) {
      const res = await ask(who, path, { email: address(), role: "player" });
      assert.equal(res.statusCode, 404, path);
      missing.push(res);
    }
    const shapes = missing.map((r) => {
      const { date: _date, ...headers } = r.headers;
      return { body: r.body, headers };
    });
    for (const shape of shapes) assert.deepEqual(shape, shapes[0]);
    assert.deepEqual(missing[0]?.json(), { error: "not_found" });
    for (const cookie of [undefined, "made-up-token"]) {
      const res = await ask(null, id, { email: address(), role: "player" }, { ...(cookie ? { cookie } : {}) });
      assert.equal(res.statusCode, 401);
      assert.deepEqual(res.json(), { error: "no_session" });
    }
    await mailSettled(mail);
    assert.equal(transport.sent.length, before);
    assert.equal((await emailInvites(id)).length, 0);
    assert.deepEqual(mailQueueOf(mail)?.waiting(), { protected: 0, anonymous: 0 });
  });

  test("a DM of two campaigns sends an invite of the campaign in the path only", async () => {
    const dm = await account();
    const one = await campaign([[dm, "dm"]]);
    const two = await campaign([[dm, "dm"]]);
    const to = address();
    assert.equal((await send(dm, one.id, { email: to, role: "player" })).statusCode, 202);
    assert.equal((await emailInvites(one.id)).length, 1);
    assert.equal((await emailInvites(two.id)).length, 0);
    assert.ok(sentTo(to)[0]?.email.text.includes(` join ${one.name} as `));
  });

  test("an unconfirmed DM gets 403 email_unconfirmed, and an unconfirmed stranger the one 404", async () => {
    const dm = await account({ confirmed: false });
    const stranger = await account({ confirmed: false });
    const { id } = await campaign([[dm, "dm"]]);
    const res = await ask(dm, id, { email: address(), role: "player" });
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json(), { error: "email_unconfirmed" });
    assert.equal((await ask(stranger, id, { email: address(), role: "player" })).statusCode, 404);
    await mailSettled(mail);
    assert.equal((await emailInvites(id)).length, 0);
  });

  test("an archived campaign answers 409 campaign_archived, and one with 50 live invites 409 too_many_invites, before any budget is read", async () => {
    const dm = await account();
    const archived = await campaign([[dm, "dm"]], { archived: true });
    await spend(`mail:inviter:${dm.id}`, 20);
    let res = await ask(dm, archived.id, { email: address(), role: "player" });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "campaign_archived" });
    const full = await campaign([[dm, "dm"]]);
    for (let i = 0; i < LIVE_INVITES_MAX; i++) await seedInvite(owner, full.id, dm.id);
    res = await ask(dm, full.id, { email: address(), role: "player" });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "too_many_invites" });
    // Ended invites do not count.
    const roomy = await campaign([[dm, "dm"]]);
    for (let i = 0; i < LIVE_INVITES_MAX; i++) await seedInvite(owner, roomy.id, dm.id, { ended: (["revoked", "expired", "used"] as const)[i % 3]! });
    await owner.query("delete from rate_events where key = $1", [`mail:inviter:${dm.id}`]);
    assert.equal((await send(dm, roomy.id, { email: address(), role: "player" })).statusCode, 202);
    assert.equal((await emailInvites(roomy.id)).length, 1);
  });
});

describe("the budgets, read before the answer and charged at the send (section 7)", () => {
  test("each spent budget answers 429 naming it, the DM's before the address's before the server's, and sends nothing", async () => {
    const dm = await account();
    const { id } = await campaign([[dm, "dm"]]);
    const to = address();
    const from = log.entries().length;
    await spend(`mail:inviter:${dm.id}`, 20);
    await spend(`mail:invitee:${addressHmac(key, to)}`, 3);
    await spend("mail:campaign-invites", 100);
    for (const [limit, clear] of [
      ["mail:inviter", `mail:inviter:${dm.id}`],
      ["mail:invitee", `mail:invitee:${addressHmac(key, to)}`],
      ["mail:campaign-invites", "mail:campaign-invites"],
    ] as const) {
      const res = await ask(dm, id, { email: to, role: "player" });
      assert.equal(res.statusCode, 429, limit);
      assert.deepEqual(res.json(), { error: "rate_limited", limit });
      assert.ok(Number(res.headers["retry-after"]) > 0);
      await owner.query("delete from rate_events where key = $1", [clear]);
    }
    assert.deepEqual(
      only(linesSince(from), "rate limited").map((l) => l.limit),
      ["mail:inviter", "mail:invitee", "mail:campaign-invites"],
    );
    await mailSettled(mail);
    assert.equal(sentTo(to).length, 0);
    assert.equal((await emailInvites(id)).length, 0);
  });

  test("the DM's and the address's budgets count a day, and the server's an hour", async () => {
    const dm = await account();
    const { id } = await campaign([[dm, "dm"]]);
    const to = address();
    await spend(`mail:inviter:${dm.id}`, 20, 20);
    assert.deepEqual((await ask(dm, id, { email: to, role: "player" })).json(), { error: "rate_limited", limit: "mail:inviter" });
    await owner.query("delete from rate_events where key = $1", [`mail:inviter:${dm.id}`]);
    await spend(`mail:invitee:${addressHmac(key, to)}`, 3, 20);
    assert.deepEqual((await ask(dm, id, { email: to, role: "player" })).json(), { error: "rate_limited", limit: "mail:invitee" });
    await owner.query("delete from rate_events where key = $1", [`mail:invitee:${addressHmac(key, to)}`]);
    await spend("mail:campaign-invites", 100, 2);
    assert.equal((await send(dm, id, { email: to, role: "player" })).statusCode, 202);
    assert.equal(sentTo(to).length, 1, "the server's sends two hours ago no longer count");
  });

  test("one under each limit still goes: the DM's 20th of the day, the address's 3rd and the server's 100th of the hour", async () => {
    const dm = await account();
    const { id } = await campaign([[dm, "dm"]]);
    const to = address();
    await spend(`mail:inviter:${dm.id}`, 19);
    await spend(`mail:invitee:${addressHmac(key, to)}`, 2);
    await spend("mail:campaign-invites", 99);
    assert.equal((await send(dm, id, { email: to, role: "player" })).statusCode, 202);
    assert.equal(sentTo(to).length, 1);
    const res = await ask(dm, id, { email: to, role: "player" });
    assert.equal(res.statusCode, 429);
  });

  test("the route takes no slot, and the send takes one of each, never mail:to", async () => {
    const dm = await account();
    const { id } = await campaign([[dm, "dm"]]);
    const to = address();
    await stallWorker();
    assert.equal((await ask(dm, id, { email: to, role: "player" })).statusCode, 202);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(mailQueueOf(mail)?.waiting(), { protected: 1, anonymous: 0 });
    assert.equal(await rows(`mail:inviter:${dm.id}`), 0);
    assert.equal(await rows(`mail:invitee:${addressHmac(key, to)}`), 0);
    freeWorker();
    await mailSettled(mail);
    assert.equal(sentTo(to).length, 1);
    assert.equal(await rows(`mail:inviter:${dm.id}`), 1);
    assert.equal(await rows(`mail:invitee:${addressHmac(key, to)}`), 1);
    assert.equal(await rows(`mail:to:${addressHmac(key, to)}`), 0);
  });

  test("a budget spent while the job waited skips the send, makes no invite and takes no slot of the others", async () => {
    for (const which of ["mail:inviter", "mail:invitee", "mail:campaign-invites"] as const) {
      const dm = await account();
      const { id } = await campaign([[dm, "dm"]]);
      const to = address();
      await stallWorker();
      assert.equal((await ask(dm, id, { email: to, role: "player" })).statusCode, 202);
      const keys = { "mail:inviter": `mail:inviter:${dm.id}`, "mail:invitee": `mail:invitee:${addressHmac(key, to)}`, "mail:campaign-invites": "mail:campaign-invites" };
      const limits = { "mail:inviter": 20, "mail:invitee": 3, "mail:campaign-invites": 100 };
      await spend(keys[which], limits[which]);
      const from = log.entries().length;
      freeWorker();
      await mailSettled(mail);
      assert.equal(sentTo(to).length, 0, which);
      assert.equal((await emailInvites(id)).length, 0, which);
      assert.deepEqual(only(linesSince(from), "email skipped"), [{ msg: "email skipped", kind: "campaign_invite", accountId: dm.id, limit: which }]);
      for (const [name, k] of Object.entries(keys)) if (name !== which) assert.equal(await rows(k), name === "mail:campaign-invites" ? 1 : 0, `${which} then ${name}`);
      await owner.query("delete from rate_events where key = 'mail:campaign-invites'");
    }
  });
});

describe("the job's checks (section 5.4)", () => {
  /** A campaign whose DM `dm` shares it with another DM, so `dm` can be demoted or removed while a job waits. */
  async function shared(dm: Who): Promise<{ id: string; name: string }> {
    return campaign([
      [dm, "dm"],
      [await account(), "dm"],
    ]);
  }

  for (const [what, change] of [
    ["removed", (dm: Who, id: string) => owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [id, dm.id])],
    ["made a Player", (dm: Who, id: string) => owner.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [id, dm.id])],
    ["in a campaign archived", (_dm: Who, id: string) => owner.query("update campaigns set archived_at = now() where id = $1", [id])],
    ["in a campaign deleted", (_dm: Who, id: string) => owner.query("delete from campaigns where id = $1", [id])],
  ] as const) {
    test(`a job whose DM was ${what} while it waited returns null before its insert, logs email dropped and charges nothing`, async () => {
      const dm = await account();
      const { id } = await shared(dm);
      const to = address();
      await stallWorker();
      assert.equal((await ask(dm, id, { email: to, role: "player" })).statusCode, 202);
      await change(dm, id);
      const from = log.entries().length;
      freeWorker();
      await mailSettled(mail);
      assert.equal(sentTo(to).length, 0);
      assert.equal((await emailInvites(id)).length, 0);
      const lines = linesSince(from);
      assert.deepEqual(only(lines, "email dropped"), [{ msg: "email dropped", kind: "campaign_invite", accountId: dm.id, reason: "nothing_to_send" }]);
      assert.equal(only(lines, "campaign invite made").length, 0);
      assert.equal(only(lines, "email failed").length, 0);
      assert.equal(await rows(`mail:inviter:${dm.id}`), 0);
    });
  }

  test("a job that finds the campaign holding 50 live invites makes none and sends nothing", async () => {
    const dm = await account();
    const { id } = await campaign([[dm, "dm"]]);
    for (let i = 0; i < LIVE_INVITES_MAX - 1; i++) await seedInvite(owner, id, dm.id);
    const to = address();
    await stallWorker();
    assert.equal((await ask(dm, id, { email: to, role: "player" })).statusCode, 202);
    await seedInvite(owner, id, dm.id);
    freeWorker();
    await mailSettled(mail);
    assert.equal(sentTo(to).length, 0);
    assert.equal((await emailInvites(id)).length, 0);
  });

  test("the email names the inviter and the campaign as they are at the send, and leaves out names mailSafeName() refuses", async () => {
    const dm = await account({ name: "Bree" });
    const { id } = await campaign([[dm, "dm"]], { name: "Lanterns of Vel" });
    let to = address();
    await stallWorker();
    assert.equal((await ask(dm, id, { email: to, role: "player" })).statusCode, 202);
    await owner.query("update campaigns set name = 'Campaign 2026' where id = $1", [id]);
    freeWorker();
    await mailSettled(mail);
    assert.ok(sentTo(to)[0]?.email.text.startsWith("Bree invited you to join Campaign 2026 as a player"));
    await owner.query("update campaigns set name = '(555) 555-0100' where id = $1", [id]);
    await owner.query("update users set display_name = 'bree.example.com' where id = $1", [dm.id]);
    to = address();
    assert.equal((await send(dm, id, { email: to, role: "viewer" })).statusCode, 202);
    const text = sentTo(to)[0]?.email.text ?? "";
    assert.ok(text.startsWith("Someone invited you to join a campaign as a viewer on Raccoon Hoard at hoard.example.com."), text);
    assert.ok(!text.includes("555") && !text.includes("bree.example.com"));
  });
});

/** Waits until some session of the test's database waits for an advisory lock, as a held campaign lock makes the job wait. */
async function someoneWaitsOnAdvisory(): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows: r } = await owner.query<{ n: number }>("select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())");
    if ((r[0]?.n ?? 0) >= 1) return;
    if (Date.now() > deadline) throw new Error("nothing waited on an advisory lock");
    await delay(10);
  }
}

/** A transaction of the owner's that holds `lock` and commits on `release()`. */
async function holding(lock: (c: pg.PoolClient) => Promise<unknown>): Promise<{ client: pg.PoolClient; release: () => Promise<void> }> {
  const client = await owner.connect();
  open.add(client);
  await client.query("begin");
  await lock(client);
  return {
    client,
    release: async () => {
      if (!open.delete(client)) return;
      try {
        await client.query("commit");
      } finally {
        client.release();
      }
    },
  };
}

describe("races under the campaign's lock (section 5.8)", () => {
  for (const [what, change] of [
    ["a demotion of its DM", (c: pg.PoolClient, id: string, dm: Who) => c.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", [id, dm.id])],
    ["an archive", (c: pg.PoolClient, id: string) => c.query("update campaigns set archived_at = now() where id = $1", [id])],
    ["a deletion of the campaign", (c: pg.PoolClient, id: string) => c.query("delete from campaigns where id = $1", [id])],
    ["the 50th live invite", (c: pg.PoolClient, id: string, dm: Who) => c.query("insert into campaign_invites (id, campaign_id, created_by, role, token_hash, max_uses, expires_at) values (gen_random_uuid(), $1, $2, 'player', $3, 6, now() + interval '7 days')", [id, dm.id, sha256(randomUUID())])],
  ] as const) {
    test(`a job waiting on the lock behind ${what} reads it under the lock and makes no invite`, async () => {
      const dm = await account();
      const { id } = await campaign([
        [dm, "dm"],
        [await account(), "dm"],
      ]);
      if (what === "the 50th live invite") for (let i = 0; i < LIVE_INVITES_MAX - 1; i++) await seedInvite(owner, id, dm.id);
      const to = address();
      const held = await holding((c) => c.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [id]));
      assert.equal((await ask(dm, id, { email: to, role: "player" })).statusCode, 202);
      await someoneWaitsOnAdvisory();
      await change(held.client, id, dm);
      const from = log.entries().length;
      await held.release();
      await mailSettled(mail);
      assert.equal(sentTo(to).length, 0);
      const { rows: made } = await owner.query("select 1 from campaign_invites where campaign_id = $1 and by_email", [id]);
      assert.equal(made.length, 0);
      assert.deepEqual(only(linesSince(from), "email dropped"), [{ msg: "email dropped", kind: "campaign_invite", accountId: dm.id, reason: "nothing_to_send" }]);
    });
  }

  test("with nothing changed under the lock, the job waits for it, then makes the invite and sends", async () => {
    const dm = await account();
    const { id } = await campaign([[dm, "dm"]]);
    for (let i = 0; i < LIVE_INVITES_MAX - 1; i++) await seedInvite(owner, id, dm.id);
    const to = address();
    const held = await holding((c) => c.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [id]));
    assert.equal((await ask(dm, id, { email: to, role: "player" })).statusCode, 202);
    await someoneWaitsOnAdvisory();
    assert.equal(sentTo(to).length, 0);
    await held.release();
    await mailSettled(mail);
    assert.equal(sentTo(to).length, 1);
    assert.equal((await emailInvites(id)).length, 1);
  });

  test("a deletion of the DM's account racing a job held before its account recheck waits for the job, then deletes the invite with the account, with no deadlock", async () => {
    const dm = await account({ password: true });
    const { id } = await campaign([
      [dm, "dm"],
      [await account(), "dm"],
    ]);
    const to = address();
    // The job takes the campaign's lock and inserts, and its recheck's row lock then waits on this one.
    const row = await holding((c) => c.query("select 1 from users where id = $1 for no key update", [dm.id]));
    assert.equal((await ask(dm, id, { email: to, role: "player" })).statusCode, 202);
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { rows: waiting } = await owner.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like 'select email from users where id = $1 for update'");
      if (waiting.length > 0) break;
      if (Date.now() > deadline) throw new Error("the job never reached its recheck");
      await delay(10);
    }
    const from = log.entries().length;
    const deletion = mail.inject({ method: "DELETE", url: "/api/account", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, cookie: `hoard=${dm.cookie}`, ...(await pageSession(owner, dm.cookie)) }, payload: JSON.stringify({ password: PASSWORD }) });
    // The deletion locks the account's campaigns first, so it waits on the job's lock, not on the account's row.
    await someoneWaitsOnAdvisory();
    await row.release();
    const deleted = await deletion;
    await mailSettled(mail);
    assert.equal(deleted.statusCode, 204, deleted.body);
    assert.equal(sentTo(to).length, 1, "the job committed before the deletion took the campaign's lock");
    assert.equal((await owner.query("select 1 from users where id = $1", [dm.id])).rows.length, 0);
    assert.equal((await owner.query("select 1 from campaign_invites where campaign_id = $1", [id])).rows.length, 0, "the invite went with its maker");
    const lines = linesSince(from);
    assert.equal(only(lines, "email failed").length, 0);
    // pino writes error lines at level 50 and above.
    assert.ok(!log.entries().slice(from).some((l) => Number(l.level) >= 50));
    assert.equal(only(lines, "email sent").length, 1);
  });

  test("two jobs for one DM in two campaigns, on two app instances at once, both make their invites and send, since the DM's budget lock takes them one at a time", async () => {
    const dm = await account();
    const one = await campaign([[dm, "dm"]]);
    const two = await campaign([[dm, "dm"]]);
    const [a, b] = [address(), address()];
    // Holds the jobs at the recheck's `FOR UPDATE`, which waits on this, so both would hold their insert's key share there together if nothing kept them apart.
    const row = await holding((c) => c.query("select 1 from users where id = $1 for no key update", [dm.id]));
    const from = log.entries().length;
    assert.equal((await ask(dm, one.id, { email: a, role: "player" })).statusCode, 202);
    assert.equal((await ask(dm, two.id, { email: b, role: "player" }, { on: mail2 })).statusCode, 202);
    // One job waits at its recheck, and the other behind the first's `mail:inviter` lock.
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { rows: waiting } = await owner.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
      if ((waiting[0]?.n ?? 0) >= 2) break;
      if (Date.now() > deadline) throw new Error("the two jobs never both waited");
      await delay(10);
    }
    await row.release();
    await mailSettled(mail);
    await mailSettled(mail2);
    assert.equal(sentTo(a).length, 1);
    assert.equal(sentTo(b, transport2).length, 1);
    assert.equal((await emailInvites(one.id)).length, 1);
    assert.equal((await emailInvites(two.id)).length, 1);
    const lines = linesSince(from);
    assert.equal(only(lines, "email failed").length, 0);
    // pino writes error lines at level 50 and above.
    assert.ok(!log.entries().slice(from).some((l) => Number(l.level) >= 50));
  });
});

describe("the places (docs/design/m2-campaigns.md, section 6, D-261201-113)", () => {
  test("with the transport stalled, invite emails wait in at most the campaigns' 25 places, past which one is dropped as lane_full while the answer stays 202", async () => {
    const dms = await Promise.all(Array.from({ length: 2 }, () => account()));
    const campaigns = await Promise.all(dms.map((dm) => campaign([[dm, "dm"]])));
    await stallWorker();
    for (let i = 0; i < 25; i++) assert.equal((await ask(dms[i % 2]!, campaigns[i % 2]!.id, { email: address(), role: "player" })).statusCode, 202, String(i));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(mailQueueOf(mail)?.waiting(), { protected: 25, anonymous: 0 });
    const from = log.entries().length;
    assert.equal((await ask(dms[0]!, campaigns[0]!.id, { email: address(), role: "player" })).statusCode, 202);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(only(linesSince(from), "email dropped"), [{ msg: "email dropped", kind: "campaign_invite", accountId: dms[0]!.id, reason: "lane_full" }]);
    // A member's own link still has its place.
    const member = await account({ confirmed: false });
    const confirm = await post(member, "/api/email/confirm/send", {});
    assert.equal(confirm.statusCode, 202);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(mailQueueOf(mail)?.waiting(), { protected: 26, anonymous: 0 });
  });
});

describe("the log (docs/design/m2-campaigns.md, section 9, Appendix I)", () => {
  test("writes campaign invite made with IDs, the role and emailed, once the job commits, and the queue's lines by kind", async () => {
    const dm = await account();
    const { id } = await campaign([[dm, "dm"]]);
    const from = log.entries().length;
    assert.equal((await send(dm, id, { email: address(), role: "viewer" })).statusCode, 202);
    const [invite] = await emailInvites(id);
    assert.ok(invite);
    const lines = linesSince(from).filter((l) => /^campaign invite|^email /.test(String(l.msg)));
    assert.deepEqual(lines, [
      { msg: "email queued", kind: "campaign_invite", accountId: dm.id },
      { msg: "campaign invite made", campaignId: id, inviteId: invite.id, accountId: dm.id, role: "viewer", uses: 1, days: 7, emailed: true },
      { msg: "email sent", kind: "campaign_invite", accountId: dm.id },
    ]);
  });

  test("holds no address, HMAC, name, token or link of any flow here, and no answer holds an address", () => {
    const text = log.text;
    for (const canary of canaries) assert.ok(!text.includes(canary), canary);
    for (const body of answers) for (const email of addresses) assert.ok(!body.includes(email), email);
  });
});
