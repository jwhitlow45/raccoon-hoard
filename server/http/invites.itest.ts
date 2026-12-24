import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { sha256 } from "#core/server/tokens.ts";
import type { CampaignInvite, CampaignMember, MadeInvite, Role } from "#shared/campaigns.ts";
import { parseInviteCode } from "#shared/inviteCode.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { seedCampaign, seedInvite } from "../campaigns/fixtures.ts";
import { pruneCampaignInvites } from "../campaigns/invites.ts";
import { DEVELOPMENT_ORIGIN, loadConfig } from "../config.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { emailConfig, EMAIL_ORIGIN, freshIp, insertAccount, ownerPool, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * A DM's invites and the member list through their routes
 * (docs/design/m2-campaigns.md, sections 4, 5.1, 5.2 and 7, and section
 * 12's Invites, Every route every role, Other campaigns' IDs, Personal
 * data and Logs rows, as far as making, listing, new codes and revoking
 * reach). Every request runs as the app's own role. Members and the
 * invites a test needs in a given state are made as the owner.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** A server with email, where an unconfirmed address makes no invite. */
let mailApp: FastifyInstance;
const log = new LogCapture();
/** Addresses, display names, campaign names, tokens and codes, none of which may reach the log. */
const canaries: string[] = [];
const addresses: string[] = [];
/** Every answer a route gave, for the personal data check. */
const answers: string[] = [];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log, dist: null });
  const transport = new FakeTransport();
  transport.auto = true;
  mailApp = await buildApp({ config: emailConfig(db.url), pool, log, dist: null, transport });
});

after(async () => {
  await app?.close();
  await mailApp?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; name: string };

/** An account with a canary address and name, confirmed unless asked, and a signed-in device of it. */
async function account(opts: { confirmed?: boolean; name?: string } = {}): Promise<Who> {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  const name = opts.name ?? `Canary ${randomUUID().slice(0, 8)}`;
  const id = await insertAccount(pool, { email, displayName: name });
  if (opts.confirmed !== false) await pool.query("update users set email_confirmed_at = now() where id = $1", [id]);
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  canaries.push(email, name, row.token);
  addresses.push(email);
  return { id, cookie: row.token, name };
}

/** A campaign with a canary name, made as the owner, with its members in their roles. */
async function campaign(members: Array<[Who, Role]>, opts: { archived?: boolean } = {}): Promise<string> {
  const name = `Canary campaign ${randomUUID().slice(0, 8)}`;
  canaries.push(name);
  return seedCampaign(
    owner,
    members.map(([w, r]) => [w.id, r] as const),
    { name, ...opts },
  );
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  const headers = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}` } : {}), ...(await pageSession(owner, who?.cookie)) };
  const res = await on.inject({ method, url, remoteAddress: freshIp(), headers, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
  answers.push(res.body);
  return res;
}

/** Makes an invite through the route, keeping its link and code as canaries. */
async function make(who: Who, campaignId: string, body: { role: Role; uses: number; days: number }, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  const res = await call("POST", `/api/campaigns/${campaignId}/invites`, who, body, on);
  if (res.statusCode === 201) {
    const made = res.json<MadeInvite>();
    canaries.push(made.link, made.link.split("#invite=")[1]!);
    if (made.code) canaries.push(made.code);
  }
  return res;
}

async function newCode(who: Who | null, campaignId: string, inviteId: string, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  const res = await call("POST", `/api/campaigns/${campaignId}/invites/${inviteId}/code`, who, {}, on);
  if (res.statusCode === 200) canaries.push(res.json<{ code: string }>().code);
  return res;
}

const revoke = (who: Who | null, campaignId: string, inviteId: string) => call("DELETE", `/api/campaigns/${campaignId}/invites/${inviteId}`, who);
const list = (who: Who | null, campaignId: string) => call("GET", `/api/campaigns/${campaignId}/invites`, who);
const members = (who: Who | null, campaignId: string) => call("GET", `/api/campaigns/${campaignId}/members`, who);
const check = (body: unknown, who: Who | null = null) => call("POST", "/api/campaign-invites/check", who, body);

async function inviteRow(id: string): Promise<Record<string, unknown> | undefined> {
  return (await owner.query("select * from campaign_invites where id = $1", [id])).rows[0];
}

function linesSince(from: number): Array<Record<string, unknown>> {
  return log.lines
    .slice(from)
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** The invite lines written since `from`, with their fields less the logger's own. */
function inviteLines(from: number): Array<Record<string, unknown>> {
  return linesSince(from)
    .filter((l) => typeof l.msg === "string" && /^campaign invite|^member /.test(l.msg))
    .map(({ level: _level, time: _time, pid: _pid, hostname: _hostname, reqId: _reqId, ...rest }) => rest);
}

const SECONDS = 1_000;
function near(iso: string | Date, msFromNow: number, slack = 30 * SECONDS): boolean {
  return Math.abs(new Date(iso).getTime() - (Date.now() + msFromNow)) < slack;
}
const HOURS = 3_600 * SECONDS;
const DAYS = 24 * HOURS;

describe("making an invite", () => {
  test("a DM makes each role within the bounds, a DM invite for one with no code, and the answer alone carries the link and the code", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const from = log.lines.length;
    for (const [role, uses, days] of [
      ["player", 6, 7],
      ["player", 1, 1],
      ["player", 50, 30],
      ["viewer", 3, 14],
      ["dm", 1, 7],
      ["dm", 1, 30],
    ] as const) {
      const res = await make(dm, id, { role, uses, days });
      assert.equal(res.statusCode, 201, res.body);
      assert.equal(res.headers["cache-control"], "no-store");
      const made = res.json<MadeInvite>();
      const token = /^http:\/\/localhost:5180\/join#invite=([A-Za-z0-9_-]{43})$/.exec(made.link)?.[1];
      assert.ok(token, made.link);
      assert.equal(made.link.startsWith(`${DEVELOPMENT_ORIGIN}/join#invite=`), true);
      assert.deepEqual({ ...made.invite, expiresAt: undefined, codeExpiresAt: undefined }, { id: made.invite.id, role, uses: 0, maxUses: uses, expiresAt: undefined, codeExpiresAt: undefined, byEmail: false, madeBy: dm.name });
      assert.ok(near(made.invite.expiresAt, days * DAYS));
      if (role === "dm") {
        assert.equal(made.code, null);
        assert.equal(made.invite.codeExpiresAt, null);
      } else {
        assert.equal(parseInviteCode(made.code!), made.code);
        assert.ok(near(made.invite.codeExpiresAt!, 24 * HOURS));
      }
      // The row holds the hashes alone, the role, the maker and the bounds.
      const row = (await inviteRow(made.invite.id))!;
      assert.deepEqual(row.token_hash, sha256(token));
      assert.deepEqual(row.code_hash, made.code === null ? null : sha256(made.code));
      assert.deepEqual([row.campaign_id, row.created_by, row.role, row.max_uses, row.uses, row.by_email, row.revoked_at], [id, dm.id, role, uses, 0, false, null]);
      const text = JSON.stringify(row);
      assert.ok(!text.includes(token) && (made.code === null || !text.includes(made.code)));
    }
    const lines = inviteLines(from);
    assert.equal(lines.length, 6);
    for (const line of lines) assert.deepEqual(Object.keys(line).sort(), ["accountId", "campaignId", "days", "emailed", "inviteId", "msg", "role", "uses"]);
    assert.deepEqual(lines[0], { msg: "campaign invite made", campaignId: id, inviteId: lines[0]!.inviteId, accountId: dm.id, role: "player", uses: 6, days: 7, emailed: false });
  });

  test("refuses a role, a number of people or a number of days outside the bounds, and a DM invite for more than one, as invalid_body, making nothing", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const bad: Array<[unknown, string]> = [
      [{ role: "dm", uses: 2, days: 7 }, "uses"],
      [{ role: "player", uses: 0, days: 7 }, "uses"],
      [{ role: "player", uses: 51, days: 7 }, "uses"],
      [{ role: "player", uses: 1.5, days: 7 }, "uses"],
      [{ role: "player", uses: "6", days: 7 }, "uses"],
      [{ role: "player", uses: 6, days: 0 }, "days"],
      [{ role: "player", uses: 6, days: 31 }, "days"],
      [{ role: "owner", uses: 6, days: 7 }, "role"],
      [{ uses: 6, days: 7 }, "role"],
    ];
    for (const [body, field] of bad) {
      const res = await call("POST", `/api/campaigns/${id}/invites`, dm, body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.deepEqual(res.json(), { error: "invalid_body", field });
    }
    assert.equal((await owner.query("select count(*)::int as n from campaign_invites where campaign_id = $1", [id])).rows[0].n, 0);
  });

  test("a 51st invite that still works is refused, while invites that ended do not count", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    for (let i = 0; i < 49; i++) await seedInvite(owner, id, dm.id);
    for (const ended of ["revoked", "expired", "used"] as const) await seedInvite(owner, id, dm.id, { ended });
    assert.equal((await make(dm, id, { role: "player", uses: 6, days: 7 })).statusCode, 201);
    const res = await make(dm, id, { role: "viewer", uses: 1, days: 1 });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "too_many_invites" });
    assert.equal((await owner.query("select count(*)::int as n from campaign_invites where campaign_id = $1", [id])).rows[0].n, 53);
    // Revoking one makes room for one.
    const [first] = (await list(dm, id)).json<{ invites: CampaignInvite[] }>().invites;
    assert.equal((await revoke(dm, id, first!.id)).statusCode, 204);
    assert.equal((await make(dm, id, { role: "viewer", uses: 1, days: 1 })).statusCode, 201);
  });

  test("two DMs making invites at once at the 50th, on two app instances, make one, since each counts under the campaign's lock", async () => {
    const pool2 = testPool({ connectionString: db.url });
    const app2 = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool: pool2, log, dist: null });
    try {
      for (let round = 0; round < 3; round++) {
        const [dm, co] = [await account(), await account()];
        const id = await campaign([
          [dm, "dm"],
          [co, "dm"],
        ]);
        for (let i = 0; i < 49; i++) await seedInvite(owner, id, dm.id);
        const results = await Promise.all([make(dm, id, { role: "player", uses: 6, days: 7 }), make(co, id, { role: "viewer", uses: 2, days: 3 }, app2), make(dm, id, { role: "dm", uses: 1, days: 1 }, app2)]);
        assert.deepEqual(results.map((r) => r.statusCode).sort(), [201, 409, 409]);
        assert.equal((await owner.query("select count(*)::int as n from campaign_invites where campaign_id = $1", [id])).rows[0].n, 50);
      }
    } finally {
      await app2.close();
      await pool2.end();
    }
  });

  test("invites:new takes 100 invites and new codes a day from one account, named in the answer, and the refused one makes nothing", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const other = await campaign([[dm, "dm"]]);
    await owner.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 98)", [`invites:new:${dm.id}`]);
    const made = (await make(dm, id, { role: "player", uses: 6, days: 7 })).json<MadeInvite>();
    assert.equal((await newCode(dm, id, made.invite.id)).statusCode, 200);
    const from = log.lines.length;
    for (const res of [await make(dm, other, { role: "player", uses: 6, days: 7 }), await newCode(dm, id, made.invite.id)]) {
      assert.equal(res.statusCode, 429);
      assert.deepEqual(res.json(), { error: "rate_limited", limit: "invites:new" });
      assert.ok(Number(res.headers["retry-after"]) > 0);
    }
    assert.deepEqual(
      linesSince(from)
        .filter((l) => l.msg === "rate limited")
        .map((l) => [l.msg, l.limit]),
      [
        ["rate limited", "invites:new"],
        ["rate limited", "invites:new"],
      ],
    );
    assert.equal((await owner.query("select count(*)::int as n from campaign_invites where campaign_id = $1", [other])).rows[0].n, 0);
    // Another DM's budget is their own.
    const second = await account();
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [id, second.id]);
    assert.equal((await make(second, id, { role: "viewer", uses: 1, days: 1 })).statusCode, 201);
  });

  test("on a server with email, an unconfirmed DM makes no invite and no code, and a confirmed one does", async () => {
    const dm = await account({ confirmed: false });
    const id = await campaign([[dm, "dm"]]);
    const invite = await seedInvite(owner, id, dm.id);
    for (const res of [await make(dm, id, { role: "player", uses: 6, days: 7 }, mailApp), await newCode(dm, id, invite.id, mailApp)]) {
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json(), { error: "email_unconfirmed" });
    }
    assert.equal((await owner.query("select count(*)::int as n from campaign_invites where campaign_id = $1", [id])).rows[0].n, 1);
    // A server without email confirms no address, so it asks for none.
    assert.equal((await make(dm, id, { role: "player", uses: 6, days: 7 })).statusCode, 201);
    await pool.query("update users set email_confirmed_at = now() where id = $1", [dm.id]);
    assert.equal((await make(dm, id, { role: "player", uses: 6, days: 7 }, mailApp)).statusCode, 201);
    assert.equal((await newCode(dm, id, invite.id, mailApp)).statusCode, 200);
    // The link is the server's own origin's.
    assert.ok((await make(dm, id, { role: "viewer", uses: 1, days: 1 }, mailApp)).json<MadeInvite>().link.startsWith(`${EMAIL_ORIGIN}/join#invite=`));
  });
});

describe("the invite list", () => {
  test("shows a DM the invites that still work, newest first, with no secret, whether each code still works, and who made it", async () => {
    const [dm, co] = [await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [co, "dm"],
    ]);
    const a = (await make(dm, id, { role: "player", uses: 6, days: 7 })).json<MadeInvite>();
    const b = (await make(co, id, { role: "dm", uses: 1, days: 3 })).json<MadeInvite>();
    const lapsed = await seedInvite(owner, id, dm.id, { role: "viewer", codeEnded: true });
    const email = await seedInvite(owner, id, co.id, { byEmail: true });
    for (const ended of ["revoked", "expired", "used"] as const) await seedInvite(owner, id, dm.id, { ended });
    await owner.query("update campaign_invites set created_at = now() - interval '1 hour' where id = any($1)", [[lapsed.id, email.id]]);
    const res = await list(dm, id);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], "no-store");
    const { invites } = res.json<{ invites: CampaignInvite[] }>();
    assert.deepEqual(
      invites.map((i) => [i.id, i.role, i.maxUses, i.byEmail, i.madeBy, i.codeExpiresAt !== null]),
      [
        [b.invite.id, "dm", 1, false, co.name, false],
        [a.invite.id, "player", 6, false, dm.name, true],
        ...[
          [lapsed.id, "viewer", 6, false, dm.name, false],
          [email.id, "player", 1, true, co.name, false],
        ].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
      ],
    );
    for (const secret of [a.link, a.code!, b.link, lapsed.token, lapsed.code!, email.token]) assert.ok(!res.body.includes(secret.split("#invite=").at(-1)!));
  });
});

describe("new codes", () => {
  test("a new code voids the old one at once, works for 24 hours, and leaves the link working", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const made = (await make(dm, id, { role: "viewer", uses: 2, days: 7 })).json<MadeInvite>();
    const from = log.lines.length;
    const res = await newCode(dm, id, made.invite.id);
    assert.equal(res.statusCode, 200, res.body);
    const fresh = res.json<{ invite: CampaignInvite; code: string }>();
    assert.notEqual(fresh.code, made.code);
    assert.equal(parseInviteCode(fresh.code), fresh.code);
    assert.equal(fresh.invite.id, made.invite.id);
    assert.ok(near(fresh.invite.codeExpiresAt!, 24 * HOURS));
    assert.deepEqual((await inviteRow(made.invite.id))!.code_hash, sha256(fresh.code));
    assert.equal((await check({ code: made.code })).statusCode, 410);
    assert.equal((await check({ code: fresh.code })).statusCode, 200);
    assert.equal((await check({ invite: made.link.split("#invite=")[1] })).statusCode, 200);
    assert.deepEqual(inviteLines(from)[0], { msg: "campaign invite code made", campaignId: id, inviteId: made.invite.id, accountId: dm.id });
  });

  test("a new code never outlives its invite", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const invite = await seedInvite(owner, id, dm.id);
    await owner.query("update campaign_invites set expires_at = now() + interval '2 hours' where id = $1", [invite.id]);
    const fresh = (await newCode(dm, id, invite.id)).json<{ invite: CampaignInvite }>();
    assert.equal(fresh.invite.codeExpiresAt, fresh.invite.expiresAt);
    assert.ok(near(fresh.invite.codeExpiresAt!, 2 * HOURS));
  });

  test("a DM invite and an email invite get no code, an invite that ended gets none, and an archived campaign's none, each changing nothing", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const cases: Array<[string, string, number, string]> = [];
    cases.push([(await seedInvite(owner, id, dm.id, { role: "dm" })).id, "a DM invite", 400, "no_code"]);
    cases.push([(await seedInvite(owner, id, dm.id, { byEmail: true })).id, "an email invite", 400, "no_code"]);
    for (const ended of ["revoked", "expired", "used"] as const) cases.push([(await seedInvite(owner, id, dm.id, { ended })).id, `one ${ended}`, 410, "invite_gone"]);
    for (const [inviteId, what, status, error] of cases) {
      const before = await inviteRow(inviteId);
      const res = await newCode(dm, id, inviteId);
      assert.equal(res.statusCode, status, what);
      assert.deepEqual(res.json(), { error }, what);
      assert.deepEqual(await inviteRow(inviteId), before, what);
    }
    const live = await seedInvite(owner, id, dm.id);
    await owner.query("update campaigns set archived_at = now() where id = $1", [id]);
    const res = await newCode(dm, id, live.id);
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "campaign_archived" });
  });
});

describe("revoking", () => {
  test("any DM revokes any invite of the campaign at once, a second revoke keeps the first time, and only the first is logged", async () => {
    const [dm, co] = [await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [co, "dm"],
    ]);
    const made = (await make(dm, id, { role: "player", uses: 6, days: 7 })).json<MadeInvite>();
    const from = log.lines.length;
    const res = await revoke(co, id, made.invite.id);
    assert.equal(res.statusCode, 204);
    assert.equal(res.body, "");
    const first = (await inviteRow(made.invite.id))!.revoked_at as Date;
    assert.ok(first);
    for (const body of [{ invite: made.link.split("#invite=")[1] }, { code: made.code }]) assert.equal((await check(body)).statusCode, 410);
    assert.equal((await list(dm, id)).json<{ invites: CampaignInvite[] }>().invites.length, 0);
    assert.equal((await revoke(dm, id, made.invite.id)).statusCode, 204);
    assert.deepEqual((await inviteRow(made.invite.id))!.revoked_at, first);
    assert.deepEqual(
      inviteLines(from).filter((l) => l.msg === "campaign invite revoked"),
      [{ msg: "campaign invite revoked", campaignId: id, inviteId: made.invite.id, accountId: co.id }],
    );
  });
});

describe("an archived campaign", () => {
  test("makes no invite, its live invites answer as gone, and a DM still lists and revokes them, which work again once it reopens", async () => {
    const [dm, joiner] = [await account(), await account()];
    const id = await campaign([[dm, "dm"]]);
    const made = (await make(dm, id, { role: "player", uses: 6, days: 7 })).json<MadeInvite>();
    const spare = (await make(dm, id, { role: "player", uses: 6, days: 7 })).json<MadeInvite>();
    await owner.query("update campaigns set archived_at = now() where id = $1", [id]);
    const res = await make(dm, id, { role: "player", uses: 6, days: 7 });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "campaign_archived" });
    const token = made.link.split("#invite=")[1]!;
    assert.equal((await check({ invite: token })).statusCode, 410);
    assert.equal((await check({ code: made.code })).statusCode, 410);
    assert.equal((await call("POST", "/api/campaign-invites/join", joiner, { invite: token, campaignId: id })).statusCode, 410);
    assert.equal((await list(dm, id)).json<{ invites: CampaignInvite[] }>().invites.length, 2);
    assert.equal((await revoke(dm, id, spare.invite.id)).statusCode, 204);
    await owner.query("update campaigns set archived_at = null where id = $1", [id]);
    assert.equal((await check({ invite: token })).statusCode, 200);
    assert.equal((await check({ invite: spare.link.split("#invite=")[1] })).statusCode, 410);
  });
});

describe("the member list", () => {
  test("every member reads it, DMs first, then by name, with `you` on the account asking and no address", async () => {
    const zed = await account({ name: `Zed ${randomUUID().slice(0, 4)}` });
    const amy = await account({ name: `Amy ${randomUUID().slice(0, 4)}` });
    const bo = await account({ name: `Bo ${randomUUID().slice(0, 4)}` });
    const cy = await account({ name: `Cy ${randomUUID().slice(0, 4)}` });
    const id = await campaign([
      [zed, "dm"],
      [cy, "viewer"],
      [amy, "player"],
      [bo, "dm"],
    ]);
    for (const who of [zed, amy, bo, cy]) {
      const res = await members(who, id);
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["cache-control"], "no-store");
      assert.deepEqual(res.json<{ members: CampaignMember[] }>().members, [
        { accountId: bo.id, displayName: bo.name, role: "dm", you: who === bo },
        { accountId: zed.id, displayName: zed.name, role: "dm", you: who === zed },
        { accountId: amy.id, displayName: amy.name, role: "player", you: who === amy },
        { accountId: cy.id, displayName: cy.name, role: "viewer", you: who === cy },
      ]);
    }
  });
});

describe("the member list and a removal between its reads", () => {
  test("a member removed after the route's membership check and before the list answers 404, not an empty list", async () => {
    const [dm, player] = [await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    // A pool whose clients, once armed, remove the player as soon as the route's membership check has answered.
    let armed = true;
    const MEMBERSHIP = "select role from campaign_members where campaign_id = $1 and account_id = $2";
    const bound = <T extends object>(target: T, prop: string | symbol): unknown => {
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    };
    // Only the transactions' clients are wrapped: the pool's own queries, such as the session's, go to the real pool.
    const racing = new Proxy(pool, {
      get(target, prop) {
        if (prop !== "connect") return bound(target, prop);
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(c, p) {
              if (p !== "query") return bound(c, p);
              return async (text: string, values?: unknown[]) => {
                const result = await c.query(text, values);
                if (armed && text === MEMBERSHIP) {
                  armed = false;
                  await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [id, player.id]);
                }
                return result;
              };
            },
          });
        };
      },
    });
    const raceApp = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool: racing, log, dist: null });
    try {
      const res = await raceApp.inject({ method: "GET", url: `/api/campaigns/${id}/members`, remoteAddress: freshIp(), headers: { cookie: `hoard=${player.cookie}` } });
      assert.equal(armed, false, "the removal ran between the reads");
      assert.equal(res.statusCode, 404, res.body);
      assert.deepEqual(res.json(), { error: "not_found" });
    } finally {
      await raceApp.close();
    }
  });
});

describe("every route, every role", () => {
  /** Each route of this file, with what a DM's own request gets, made fresh for each try. */
  const ROUTES: Array<{ name: string; dmOnly: boolean; send: (who: Who | null, campaignId: string, inviteId: string) => Promise<LightMyRequestResponse>; ok: number }> = [
    { name: "GET invites", dmOnly: true, send: (w, c) => list(w, c), ok: 200 },
    { name: "POST invites", dmOnly: true, send: (w, c) => make(w as Who, c, { role: "viewer", uses: 1, days: 1 }), ok: 201 },
    { name: "POST invites/:inviteId/code", dmOnly: true, send: (w, c, i) => newCode(w, c, i), ok: 200 },
    { name: "DELETE invites/:inviteId", dmOnly: true, send: (w, c, i) => revoke(w, c, i), ok: 204 },
    { name: "GET members", dmOnly: false, send: (w, c) => members(w, c), ok: 200 },
  ];

  for (const route of ROUTES) {
    test(`${route.name}: a DM gets ${route.ok}, a Player and a Viewer ${route.dmOnly ? "403 dm_only" : "the same"}, everyone else one 404 or 401, and no refusal changes anything`, async () => {
      const [dm, player, viewer, outsider] = [await account(), await account(), await account(), await account()];
      const id = await campaign([
        [dm, "dm"],
        [player, "player"],
        [viewer, "viewer"],
      ]);
      await campaign([[outsider, "dm"]]);
      const snapshot = async () => (await owner.query("select id, code_hash, revoked_at, uses from campaign_invites where campaign_id = $1 order by id", [id])).rows;
      const invite = await seedInvite(owner, id, dm.id);
      const before = await snapshot();
      for (const who of [player, viewer]) {
        const res = await route.send(who, id, invite.id);
        if (route.dmOnly) {
          assert.equal(res.statusCode, 403, `${who === player ? "player" : "viewer"} ${res.body}`);
          assert.deepEqual(res.json(), { error: "dm_only" });
        } else assert.equal(res.statusCode, route.ok);
      }
      const gone: LightMyRequestResponse[] = [
        await route.send(outsider, id, invite.id),
        await route.send(dm, randomUUID(), invite.id),
        await route.send(dm, "not-a-uuid", invite.id),
        await route.send(dm, "new", invite.id),
      ];
      for (const res of gone) {
        assert.equal(res.statusCode, 404, res.body);
        assert.equal(res.body, gone[0]!.body);
        const { date: _a, ...headers } = res.headers;
        const { date: _b, ...first } = gone[0]!.headers;
        assert.deepEqual(headers, first);
      }
      assert.deepEqual(gone[0]!.json(), { error: "not_found" });
      const signedOut = await route.send(null, id, invite.id);
      assert.equal(signedOut.statusCode, 401);
      const badCookie = await route.send({ id: dm.id, cookie: "a".repeat(43), name: "" }, id, invite.id);
      assert.equal(badCookie.statusCode, 401);
      assert.deepEqual(await snapshot(), before);
      assert.equal((await route.send(dm, id, invite.id)).statusCode, route.ok);
    });
  }

  test("an invite ID that is no UUID, or no invite of the campaign, answers 404 to a DM", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    for (const inviteId of ["not-a-uuid", randomUUID(), "0"]) {
      for (const res of [await newCode(dm, id, inviteId), await revoke(dm, id, inviteId)]) {
        assert.equal(res.statusCode, 404, inviteId);
        assert.deepEqual(res.json(), { error: "not_found" });
      }
    }
  });
});

describe("other campaigns' IDs", () => {
  test("a DM of two campaigns naming one's invite in the other's path gets 404 and changes nothing", async () => {
    const dm = await account();
    const a = await campaign([[dm, "dm"]]);
    const b = await campaign([[dm, "dm"]]);
    const theirs = await seedInvite(owner, b, dm.id);
    const before = await inviteRow(theirs.id);
    for (const res of [await newCode(dm, a, theirs.id), await revoke(dm, a, theirs.id)]) {
      assert.equal(res.statusCode, 404);
      assert.deepEqual(res.json(), { error: "not_found" });
    }
    assert.deepEqual(await inviteRow(theirs.id), before);
    assert.deepEqual(
      (await list(dm, a)).json<{ invites: CampaignInvite[] }>().invites.map((i) => i.id),
      [],
    );
  });
});

describe("the hourly cleanup", () => {
  test("deletes invites revoked or expired over 7 days ago, and keeps the rest", async () => {
    const dm = await account();
    const id = await campaign([[dm, "dm"]]);
    const keep = [await seedInvite(owner, id, dm.id), await seedInvite(owner, id, dm.id, { ended: "revoked" }), await seedInvite(owner, id, dm.id, { ended: "used" })];
    const old = [await seedInvite(owner, id, dm.id), await seedInvite(owner, id, dm.id)];
    await owner.query("update campaign_invites set revoked_at = now() - interval '8 days' where id = $1", [old[0]!.id]);
    await owner.query("update campaign_invites set expires_at = now() - interval '8 days', code_expires_at = now() - interval '9 days' where id = $1", [old[1]!.id]);
    assert.ok((await pruneCampaignInvites(pool)) >= 2);
    const left = (await owner.query<{ id: string }>("select id from campaign_invites where campaign_id = $1", [id])).rows.map((r) => r.id).sort();
    assert.deepEqual(left, keep.map((k) => k.id).sort());
  });
});

describe("personal data and logs", () => {
  test("no answer of these routes holds an address, and no canary reaches the log", () => {
    assert.ok(answers.length > 50);
    for (const answer of answers) for (const address of addresses) assert.ok(!answer.includes(address), `an answer holds ${address}`);
    const captured = log.lines.join("");
    for (const canary of canaries) assert.ok(!captured.includes(canary), `the log holds ${canary}`);
  });
});
