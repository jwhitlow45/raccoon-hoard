import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { MockAgent } from "undici";
import type { InvitePreview, Role } from "#shared/campaigns.ts";
import { formatInviteCode } from "#shared/inviteCode.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { seedCampaign, seedInvite, type SeededInvite } from "../campaigns/fixtures.ts";
import { newInviteCode } from "../campaigns/invites.ts";
import { loadConfig } from "../config.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { emailConfig, freshIp, insertAccount, ownerPool, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * The preview and joining through their routes (docs/design/m2-campaigns.md,
 * sections 4, 5.3, 5.7, 5.8 and 7, and section 12's Join, Code guessing,
 * Races, Personal data and Logs rows, as far as a signed-in join reaches).
 * Every request runs as the app's own role, and two app instances, each
 * with its own pool, stand for two servers. Cloudflare is a stub the
 * Turnstile app takes in place of the strict egress port: `solved` passes,
 * `refused` fails, `down` answers 502 and `stall` answers after a while.
 */

const KEYS = { TURNSTILE_SITE_KEY: "1x00000000000000000000AA", TURNSTILE_SECRET: "test-secret" };
const STALL_MS = 1_500;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let pool2: pg.Pool;
/** The Turnstile app's own small pool, so a connection it holds shows. */
let turnstilePool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** A second instance on its own pool, as a second server would be. */
let app2: FastifyInstance;
let mailApp: FastifyInstance;
/** A server whose campaigns hold 2 members at most. */
let capApp: FastifyInstance;
let turnstileApp: FastifyInstance;
let cloudflare: MockAgent;
const verified: string[] = [];
const log = new LogCapture();
const canaries: string[] = [];
const addresses: string[] = [];
const answers: string[] = [];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  pool2 = testPool({ connectionString: db.url });
  turnstilePool = testPool({ connectionString: db.url, max: 2 });
  owner = ownerPool(db.url);
  const env = { NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE } as const;
  app = await buildApp({ config: loadConfig(env), pool, log, dist: null });
  app2 = await buildApp({ config: loadConfig(env), pool: pool2, log, dist: null });
  capApp = await buildApp({ config: loadConfig({ ...env, MEMBERS_PER_CAMPAIGN: "2" }), pool, log, dist: null });
  const transport = new FakeTransport();
  transport.auto = true;
  mailApp = await buildApp({ config: emailConfig(db.url), pool, log, dist: null, transport });
  cloudflare = new MockAgent();
  cloudflare.disableNetConnect();
  const site = cloudflare.get("https://challenges.cloudflare.com");
  const answer = (opts: { body?: unknown }) => {
    const token = new URLSearchParams(String(opts.body)).get("response");
    verified.push(token ?? "");
    if (token?.startsWith("down")) return { statusCode: 502, data: "" };
    return { statusCode: 200, data: { success: token?.startsWith("solved") === true || token?.startsWith("stall") === true, hostname: "hoard.example.com" }, responseOptions: { headers: { "content-type": "application/json" } } };
  };
  site
    .intercept({ path: "/turnstile/v0/siteverify", method: "POST", body: (b: string) => b.includes("response=stall") })
    .reply(answer)
    .delay(STALL_MS)
    .persist();
  site.intercept({ path: "/turnstile/v0/siteverify", method: "POST" }).reply(answer).persist();
  turnstileApp = await buildApp({ config: loadConfig({ ...env, ...KEYS }), pool: turnstilePool, log, dist: null, strict: cloudflare });
});

after(async () => {
  for (const a of [app, app2, capApp, mailApp, turnstileApp]) await a?.close();
  await cloudflare?.close();
  for (const p of [pool, pool2, turnstilePool, owner]) await p?.end();
  await db?.drop();
});

// The server-wide count is shared by every test here, so each test that fills it empties it again.
afterEach(async () => {
  await owner.query("delete from rate_events where key = 'invite:site'");
});

type Who = { id: string; cookie: string; name: string };

async function account(opts: { confirmed?: boolean } = {}): Promise<Who> {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  const name = `Canary ${randomUUID().slice(0, 8)}`;
  const id = await insertAccount(pool, { email, displayName: name });
  if (opts.confirmed !== false) await pool.query("update users set email_confirmed_at = now() where id = $1", [id]);
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  canaries.push(email, name, row.token);
  addresses.push(email);
  return { id, cookie: row.token, name };
}

async function campaign(members: Array<[Who, Role]>, opts: { archived?: boolean } = {}): Promise<string> {
  const name = `Canary campaign ${randomUUID().slice(0, 8)}`;
  canaries.push(name);
  return seedCampaign(
    owner,
    members.map(([w, r]) => [w.id, r] as const),
    { name, ...opts },
  );
}

async function invite(campaignId: string, maker: Who, opts: Parameters<typeof seedInvite>[3] = {}): Promise<SeededInvite> {
  const made = await seedInvite(owner, campaignId, maker.id, opts);
  canaries.push(made.token);
  if (made.code) canaries.push(made.code);
  return made;
}

async function post(url: string, who: Who | null, body: unknown, opts: { on?: FastifyInstance; ip?: string } = {}): Promise<LightMyRequestResponse> {
  const headers = { "sec-fetch-site": "same-origin", "content-type": "application/json", ...(who ? { cookie: `hoard=${who.cookie}` } : {}), ...(await pageSession(owner, who?.cookie)) };
  const res = await (opts.on ?? app).inject({ method: "POST", url, remoteAddress: opts.ip ?? freshIp(), headers, payload: JSON.stringify(body) });
  answers.push(res.body);
  return res;
}

const check = (body: unknown, who: Who | null = null, opts: { on?: FastifyInstance; ip?: string } = {}) => post("/api/campaign-invites/check", who, body, opts);
const join = (who: Who | null, body: unknown, opts: { on?: FastifyInstance; ip?: string } = {}) => post("/api/campaign-invites/join", who, body, opts);

async function rows(key: string): Promise<number> {
  return (await owner.query<{ n: number }>("select count(*)::int as n from rate_events where key = $1", [key])).rows[0]!.n;
}

async function fill(key: string, n: number, ago = "0 seconds"): Promise<void> {
  await owner.query("insert into rate_events (key, at) select $1, now() - $3::interval from generate_series(1, $2)", [key, n, ago]);
}

async function roleIn(campaignId: string, accountId: string): Promise<Role | undefined> {
  return (await owner.query<{ role: Role }>("select role from campaign_members where campaign_id = $1 and account_id = $2", [campaignId, accountId])).rows[0]?.role;
}

async function usesOf(inviteId: string): Promise<number> {
  return (await owner.query<{ uses: number }>("select uses from campaign_invites where id = $1", [inviteId])).rows[0]!.uses;
}

function linesSince(from: number): Array<Record<string, unknown>> {
  return log.lines
    .slice(from)
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("the preview", () => {
  test("shows the campaign, the role, who made the invite and until when, to anyone, with the signed-in account's own role, and spends nothing", async () => {
    const [dm, player, stranger] = [await account(), await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    const made = await invite(id, dm, { role: "viewer" });
    const { rows: expiry } = await owner.query<{ expires_at: Date; name: string }>("select i.expires_at, c.name from campaign_invites i join campaigns c on c.id = i.campaign_id where i.id = $1", [made.id]);
    for (const [who, member] of [
      [null, null],
      [stranger, null],
      [player, "player"],
      [dm, "dm"],
    ] as const) {
      for (const body of [{ invite: made.token }, { code: made.code }, { code: formatInviteCode(made.code!).toLowerCase().replaceAll(" ", "-") }]) {
        const res = await check(body, who);
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(res.headers["cache-control"], "no-store");
        assert.deepEqual(res.json<InvitePreview>(), { campaign: { id, name: expiry[0]!.name }, role: "viewer", invitedBy: dm.name, expiresAt: expiry[0]!.expires_at.toISOString(), member });
      }
    }
    assert.equal(await usesOf(made.id), 0);
    assert.equal(await roleIn(id, stranger.id), undefined);
  });
});

describe("joining", () => {
  test("joins with the invite's own role whatever the body says, by link or by code, spends one use, and logs IDs only", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const made = await invite(id, dm, { role: "viewer", maxUses: 3 });
    const [a, b] = [await account(), await account()];
    const from = log.lines.length;
    const byLink = await join(a, { invite: made.token, campaignId: id, role: "dm" });
    assert.equal(byLink.statusCode, 200, byLink.body);
    assert.deepEqual(byLink.json(), { campaignId: id, role: "viewer" });
    const byCode = await join(b, { code: formatInviteCode(made.code!), campaignId: id.toUpperCase(), role: "dm" });
    assert.deepEqual(byCode.json(), { campaignId: id, role: "viewer" });
    assert.equal(await roleIn(id, a.id), "viewer");
    assert.equal(await roleIn(id, b.id), "viewer");
    assert.equal(await usesOf(made.id), 2);
    // The campaign opens for its new member.
    const open = await app.inject({ method: "GET", url: `/api/campaigns/${id}`, headers: { cookie: `hoard=${a.cookie}` } });
    assert.equal(open.json<{ role: Role }>().role, "viewer");
    const joined = linesSince(from).filter((l) => l.msg === "member joined");
    assert.deepEqual(
      joined.map(({ campaignId, accountId, role, inviteId }) => ({ campaignId, accountId, role, inviteId })),
      [
        { campaignId: id, accountId: a.id, role: "viewer", inviteId: made.id },
        { campaignId: id, accountId: b.id, role: "viewer", inviteId: made.id },
      ],
    );
    for (const line of joined) assert.deepEqual(Object.keys(line).filter((k) => !["level", "time", "pid", "hostname", "reqId"].includes(k)).sort(), ["accountId", "campaignId", "inviteId", "msg", "role"]);
  });

  test("an existing member keeps their role and spends nothing: no use, no join slot and no line", async () => {
    const [dm, player] = [await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    const made = await invite(id, dm, { role: "dm" });
    const ip = freshIp();
    const from = log.lines.length;
    for (const [who, role] of [
      [dm, "dm"],
      [player, "player"],
    ] as const) {
      const res = await join(who, { invite: made.token, campaignId: id }, { ip });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { campaignId: id, role });
      assert.equal(await roleIn(id, who.id), role);
    }
    assert.equal(await usesOf(made.id), 0);
    assert.equal(await rows(`join:ip:${ip}`), 0);
    assert.equal(await rows(`join:campaign:${id}`), 0);
    assert.equal(
      linesSince(from).filter((l) => l.msg === "member joined").length,
      0,
    );
  });

  test("two joins at an invite's last use make one member and one 410, on two app instances", async () => {
    for (let round = 0; round < 5; round++) {
      const dm = await account();
      const id = await campaign([[dm, "dm"]]);
      const made = await invite(id, dm, { maxUses: 2, uses: 1 });
      const [a, b] = [await account(), await account()];
      const [ra, rb] = await Promise.all([join(a, { invite: made.token, campaignId: id }), join(b, { code: made.code, campaignId: id }, { on: app2 })]);
      assert.deepEqual([ra.statusCode, rb.statusCode].sort(), [200, 410], `${ra.body} ${rb.body}`);
      assert.equal(await usesOf(made.id), 2);
      assert.equal((await owner.query("select count(*)::int as n from campaign_members where campaign_id = $1", [id])).rows[0].n, 2);
    }
  });

  test("a campaign at MEMBERS_PER_CAMPAIGN answers 409 campaign_full and changes nothing, and two joins at its last place make one member", async () => {
    const [dm, player, late] = [await account(), await account(), await account()];
    const full = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    const made = await invite(full, dm);
    const ip = freshIp();
    const res = await join(late, { invite: made.token, campaignId: full }, { on: capApp, ip });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "campaign_full", max: 2 });
    assert.equal(await usesOf(made.id), 0);
    assert.equal(await roleIn(full, late.id), undefined);
    assert.equal(await rows(`join:ip:${ip}`), 0);
    assert.equal(await rows(`invite:ip:${ip}`), 0);
    for (let round = 0; round < 3; round++) {
      const owner1 = await account();
      const id = await campaign([[owner1, "dm"]]);
      const open = await invite(id, owner1);
      const [a, b] = [await account(), await account()];
      const both = await Promise.all([join(a, { invite: open.token, campaignId: id }, { on: capApp }), join(b, { invite: open.token, campaignId: id }, { on: capApp })]);
      assert.deepEqual(both.map((r) => r.statusCode).sort(), [200, 409]);
      assert.equal(await usesOf(open.id), 1);
    }
  });

  test("join:ip takes 30 joins an hour from one address and join:campaign 60 to one campaign, each named, refusing before the use", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const made = await invite(id, dm, { maxUses: 50 });
    const ip = freshIp();
    await fill(`join:ip:${ip}`, 30);
    const a = await account();
    let res = await join(a, { invite: made.token, campaignId: id }, { ip });
    assert.equal(res.statusCode, 429);
    assert.deepEqual(res.json(), { error: "rate_limited", limit: "join:ip" });
    assert.ok(Number(res.headers["retry-after"]) > 0);
    await fill(`join:campaign:${id}`, 60);
    res = await join(a, { invite: made.token, campaignId: id });
    assert.deepEqual(res.json(), { error: "rate_limited", limit: "join:campaign" });
    assert.equal(await usesOf(made.id), 0);
    assert.equal(await roleIn(id, a.id), undefined);
    assert.equal(await rows(`invite:ip:${ip}`), 0);
  });

  test("a spent join:campaign of the body's campaign still answers 410 for another campaign's invite, whose own budget is never read", async () => {
    const dm = await account();
    const spent = await campaign([[dm, "dm"]]);
    const other = await campaign([[dm, "dm"]]);
    await fill(`join:campaign:${spent}`, 60);
    await fill(`join:campaign:${other}`, 60);
    const made = await invite(other, dm);
    const a = await account();
    const ip = freshIp();
    const res = await join(a, { invite: made.token, campaignId: spent }, { ip });
    assert.equal(res.statusCode, 410);
    assert.deepEqual(res.json(), { error: "invite_gone" });
    assert.equal(await rows(`invite:ip:${ip}`), 1);
    assert.equal(await rows(`join:ip:${ip}`), 0);
  });

  test("on a server with email, an unconfirmed account joins nothing and counts nothing, and a signed-out device joins nothing", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const made = await invite(id, dm);
    const a = await account({ confirmed: false });
    const ip = freshIp();
    const res = await join(a, { invite: made.token, campaignId: id }, { on: mailApp, ip });
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json(), { error: "email_unconfirmed" });
    assert.equal(await rows(`invite:ip:${ip}`), 0);
    assert.equal((await join(null, { invite: made.token, campaignId: id })).statusCode, 401);
    assert.equal(await roleIn(id, a.id), undefined);
    await pool.query("update users set email_confirmed_at = now() where id = $1", [a.id]);
    assert.equal((await join(a, { invite: made.token, campaignId: id }, { on: mailApp })).statusCode, 200);
  });

  test("a body with both an invite and a code, or neither, is malformed", async () => {
    const a = await account();
    for (const body of [{ invite: "x", code: "y" }, {}, { campaignId: randomUUID() }]) {
      assert.deepEqual((await check(body)).json(), { error: "invalid_body", field: "invite" });
      assert.deepEqual((await join(a, { ...body, campaignId: randomUUID() })).json(), { error: "invalid_body", field: "invite" });
    }
  });
});

describe("code guessing", () => {
  test("invite:ip lets 20 refused invites through in 10 minutes, then a growing delay, for links and codes alike, and links still work from other addresses", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const made = await invite(id, dm);
    const ip = freshIp();
    for (let i = 0; i < 20; i++) {
      const res = await check(i % 2 === 0 ? { code: newInviteCode() } : { invite: "x".repeat(43) }, null, { ip });
      assert.equal(res.statusCode, 410, `try ${i + 1}`);
    }
    assert.equal(await rows(`invite:ip:${ip}`), 20);
    for (const body of [{ code: made.code }, { invite: made.token }]) {
      const res = await check(body, null, { ip });
      assert.equal(res.statusCode, 429);
      assert.deepEqual(res.json(), { error: "rate_limited", limit: "invite:ip" });
      assert.equal(res.headers["retry-after"], "1");
    }
    // The delay grows with each failure past the free 20, up to 15 minutes.
    await fill(`invite:ip:${ip}`, 5);
    assert.equal(Number((await check({ invite: made.token }, null, { ip })).headers["retry-after"]), 32);
    await fill(`invite:ip:${ip}`, 30);
    assert.ok(Number((await check({ invite: made.token }, null, { ip })).headers["retry-after"]) > 890);
    // The join reads the same count before it looks anything up.
    const a = await account();
    assert.equal((await join(a, { invite: made.token, campaignId: id }, { ip })).statusCode, 429);
    assert.equal((await check({ invite: made.token })).statusCode, 200);
  });

  test("past invite:site's 1,000 refused codes an hour, a server without Turnstile refuses every code while links keep working", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const made = await invite(id, dm);
    await fill("invite:site", 1_000);
    const a = await account();
    const ip = freshIp();
    for (const res of [await check({ code: made.code }, null, { ip }), await join(a, { code: made.code, campaignId: id }, { ip })]) {
      assert.equal(res.statusCode, 429);
      assert.deepEqual(res.json(), { error: "rate_limited", limit: "invite:site" });
    }
    assert.equal(await rows(`invite:ip:${ip}`), 0);
    assert.equal(await rows("invite:site"), 1_000);
    assert.equal((await check({ invite: made.token })).statusCode, 200);
    assert.equal((await join(a, { invite: made.token, campaignId: id })).statusCode, 200);
    // Rows older than the hour no longer count.
    await owner.query("update rate_events set at = now() - interval '61 minutes' where key = 'invite:site'");
    assert.equal((await check({ code: made.code })).statusCode, 200);
  });

  test("with Turnstile, a code past invite:site needs a solved check of its own at the check and again at the join, verified before any lookup", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const made = await invite(id, dm);
    const a = await account();
    // Below the limit, a code needs no check.
    assert.equal((await check({ code: made.code }, null, { on: turnstileApp })).statusCode, 200);
    await fill("invite:site", 1_000);
    const before = verified.length;
    const refusals: Array<[unknown, number, string]> = [
      [{ code: made.code }, 403, "turnstile_required"],
      [{ code: made.code, turnstileToken: "refused-1" }, 403, "turnstile_failed"],
      [{ code: made.code, turnstileToken: "down-1" }, 503, "turnstile_unavailable"],
    ];
    const ip = freshIp();
    for (const [body, status, error] of refusals) {
      const res = await check(body, null, { on: turnstileApp, ip });
      assert.equal(res.statusCode, status);
      assert.deepEqual(res.json(), { error });
    }
    assert.equal(await rows(`invite:ip:${ip}`), 0);
    const ok = await check({ code: made.code, turnstileToken: "solved-1" }, null, { on: turnstileApp });
    assert.equal(ok.statusCode, 200);
    // A wrong code with a solved check is looked up, refused and counted.
    assert.equal((await check({ code: newInviteCode(), turnstileToken: "solved-2" }, null, { on: turnstileApp })).statusCode, 410);
    assert.equal(await rows("invite:site"), 1_001);
    // The join asks again, with a fresh token, and then joins.
    assert.deepEqual((await join(a, { code: made.code, campaignId: id }, { on: turnstileApp })).json(), { error: "turnstile_required" });
    assert.equal((await join(a, { code: made.code, campaignId: id, turnstileToken: "solved-3" }, { on: turnstileApp })).statusCode, 200);
    // A link needs no check.
    assert.equal((await check({ invite: made.token }, null, { on: turnstileApp })).statusCode, 200);
    assert.deepEqual(verified.slice(before), ["refused-1", "down-1", "solved-1", "solved-2", "solved-3"]);
  });

  test("parallel refused codes at 19 over two app instances let exactly one more through, at the check and at the join", async () => {
    for (const via of ["check", "join"] as const) {
      const ip = freshIp();
      await fill(`invite:ip:${ip}`, 19);
      const a = await account();
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => {
          const body = { code: newInviteCode(), campaignId: randomUUID() };
          const on = i % 2 === 0 ? app : app2;
          return via === "check" ? check(body, null, { on, ip }) : join(a, body, { on, ip });
        }),
      );
      assert.deepEqual(
        results.map((r) => r.statusCode).sort(),
        [410, 429, 429, 429, 429, 429, 429, 429],
        via,
      );
      assert.equal(await rows(`invite:ip:${ip}`), 20, via);
    }
  });

  test("parallel refused codes at 999 let through no more than the requests in flight, and the next needs the check", async () => {
    await fill("invite:site", 999);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => check({ code: newInviteCode() }, null, { on: i % 2 === 0 ? app : app2 })));
    const through = results.filter((r) => r.statusCode === 410).length;
    assert.ok(through >= 1 && through <= 8, `${through}`);
    for (const r of results) assert.ok([410, 429].includes(r.statusCode));
    const n = await rows("invite:site");
    assert.equal(n, 999 + through);
    assert.ok(n <= 999 + 8);
    assert.deepEqual((await check({ code: newInviteCode() })).json(), { error: "rate_limited", limit: "invite:site" });
  });

  test("a stalled Turnstile verifier holds no lock and no pooled connection while other code checks and link joins go on", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const made = await invite(id, dm, { maxUses: 10 });
    await fill("invite:site", 1_000);
    const before = verified.length;
    const ip = freshIp();
    const stalled = Array.from({ length: 4 }, (_, i) => check({ code: made.code, turnstileToken: `stall-${i}` }, null, { on: turnstileApp, ip }));
    const started = Date.now();
    while (verified.slice(before).filter((t) => t.startsWith("stall")).length < 4) await delay(5);
    // Four requests wait on Cloudflare, and none holds one of the pool's two connections or the address's lock.
    assert.equal(turnstilePool.totalCount - turnstilePool.idleCount, 0);
    const locks = await owner.query<{ n: number }>("select count(*)::int as n from pg_locks l join pg_database d on d.oid = l.database where l.locktype = 'advisory' and l.granted and d.datname = current_database()");
    assert.equal(locks.rows[0]!.n, 0);
    const joiners = [await account(), await account(), await account()];
    const others = await Promise.all([
      check({ code: made.code, turnstileToken: "solved-other" }, null, { on: turnstileApp, ip }),
      ...joiners.map((j) => join(j, { invite: made.token, campaignId: id }, { on: turnstileApp, ip })),
    ]);
    assert.deepEqual(
      others.map((r) => r.statusCode),
      [200, 200, 200, 200],
    );
    assert.ok(Date.now() - started < STALL_MS, "the other requests finished while the verifier stalled");
    for (const res of await Promise.all(stalled)) assert.equal(res.statusCode, 200);
  });
});

describe("races under the campaign's lock", () => {
  /** Holds the campaign's lock as the owner until `release`, then runs `then` in the same transaction and commits. */
  async function holdLock(campaignId: string): Promise<{ release: (then: string, values: unknown[]) => Promise<void> }> {
    const client = await owner.connect();
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hoard_campaign_lock($1))", [campaignId]);
    return {
      release: async (then, values) => {
        try {
          await client.query(then, values);
          await client.query("commit");
        } finally {
          client.release();
        }
      },
    };
  }

  async function waitingOnLock(): Promise<void> {
    for (;;) {
      const { rows: waiting } = await owner.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory' and query like '%hoard_redeem_invite%'");
      if (waiting.length > 0) return;
      await delay(5);
    }
  }

  for (const [what, sql] of [
    ["an archive", "update campaigns set archived_at = now() where id = $1"],
    ["a deletion", "delete from campaigns where id = $1"],
    ["a revoke of the invite", "update campaign_invites set revoked_at = now() where campaign_id = $1"],
  ] as const) {
    test(`a join waiting on the lock behind ${what} answers 410 and joins nothing`, async () => {
      const dm = await account();
      const id = await campaign([[dm, "dm"]]);
      const made = await invite(id, dm);
      const a = await account();
      const ip = freshIp();
      const held = await holdLock(id);
      const pending = join(a, { invite: made.token, campaignId: id }, { ip });
      await waitingOnLock();
      await held.release(sql, [id]);
      const res = await pending;
      assert.equal(res.statusCode, 410, res.body);
      assert.deepEqual(res.json(), { error: "invite_gone" });
      assert.equal(await roleIn(id, a.id), undefined);
      assert.equal(await rows(`invite:ip:${ip}`), 1);
      assert.equal(await rows(`join:ip:${ip}`), 0);
    });
  }

  test("a join waiting on the lock behind a join that takes the last use answers 410", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const made = await invite(id, dm, { maxUses: 1 });
    const a = await account();
    const held = await holdLock(id);
    const pending = join(a, { invite: made.token, campaignId: id });
    await waitingOnLock();
    await held.release("update campaign_invites set uses = max_uses where id = $1", [made.id]);
    assert.equal((await pending).statusCode, 410);
  });
});

describe("personal data and logs", () => {
  test("a refused invite logs its kind alone, and no answer holds an address, and no canary reaches the log", async () => {
    const from = log.lines.length;
    const code = newInviteCode();
    canaries.push(code, formatInviteCode(code));
    await check({ code: formatInviteCode(code) });
    await check({ invite: "canary-token-".padEnd(43, "x") });
    canaries.push("canary-token-".padEnd(43, "x"));
    const refused = linesSince(from).filter((l) => l.msg === "campaign invite refused");
    assert.deepEqual(
      refused.map(({ msg, kind, ...rest }) => [msg, kind, Object.keys(rest).filter((k) => !["level", "time", "pid", "hostname", "reqId"].includes(k))]),
      [
        ["campaign invite refused", "code", []],
        ["campaign invite refused", "link", []],
      ],
    );
    for (const answer of answers) for (const address of addresses) assert.ok(!answer.includes(address), `an answer holds ${address}`);
    const captured = log.lines.join("");
    for (const canary of canaries) assert.ok(!captured.includes(canary), `the log holds ${canary}`);
  });
});
