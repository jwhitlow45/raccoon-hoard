import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import type { Campaign, CampaignListing } from "#shared/campaigns.ts";
import { buildApp } from "../app.ts";
import { HttpError } from "../auth/http.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { createCampaign, newCampaignsKey } from "../campaigns/campaigns.ts";
import { requireMember } from "../campaigns/membership.ts";
import { withScope } from "../campaigns/scope.ts";
import { loadConfig } from "../config.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { emailConfig, freshIp, insertAccount, ownerPool, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Campaigns through their routes (docs/design/m2-campaigns.md, sections
 * 4, 5.1 and 12: the Campaigns, Every route every role, Other campaigns'
 * IDs, Personal data and Logs rows, as far as creating, listing and
 * opening a campaign reach). Every request runs as the app's own role, and
 * what the routes cannot make yet is seeded as the owner.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** A server with email, where the confirmation gate applies. */
let mailApp: FastifyInstance;
/** A server whose limits are small enough to reach: 1 campaign as a DM and 3 new ones a day. */
let tight: FastifyInstance;
/** A server whose pool runs `afterRead` once, right after a request's first statement that reads the membership. */
let seamed: FastifyInstance;
let afterRead: (() => Promise<void>) | null = null;
const log = new LogCapture();
/** Addresses, display names, campaign names and cookies, none of which may reach the log, and addresses none of which may reach an answer. */
const canaries: string[] = [];
const addresses: string[] = [];
/** Every answer a campaign route gave, for the personal data check. */
const answers: string[] = [];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  const env = { NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE } as const;
  app = await buildApp({ config: loadConfig(env), pool, log, dist: null });
  const transport = new FakeTransport();
  transport.auto = true;
  mailApp = await buildApp({ config: emailConfig(db.url), pool, log, dist: null, transport });
  tight = await buildApp({ config: loadConfig({ ...env, CAMPAIGNS_PER_ACCOUNT: "1", NEW_CAMPAIGNS_PER_DAY: "3" }), pool, log, dist: null });
  seamed = await buildApp({ config: loadConfig(env), pool: seamPool(pool), log, dist: null });
});

/**
 * The pool, with each client it lends running `afterRead`, once it is
 * set, right after the first statement that reads `campaign_members` and
 * before that statement's answer returns, as another request's deletion
 * that commits at that moment would.
 */
function seamPool(base: pg.Pool): pg.Pool {
  const bound = <T extends object>(target: T, prop: string | symbol): unknown => {
    const value = Reflect.get(target, prop, target) as unknown;
    return typeof value === "function" ? value.bind(target) : value;
  };
  const seamed =
    (target: { query: (text: string, values?: unknown[]) => Promise<unknown> }) =>
    async (text: string, values?: unknown[]) => {
      const result = await target.query(text, values);
      const hook = afterRead;
      if (hook && /campaign_members/.test(text)) {
        afterRead = null;
        await hook();
      }
      return result;
    };
  return new Proxy(base, {
    get(target, prop) {
      if (prop !== "connect") return bound(target, prop);
      return async () => {
        const client = await target.connect();
        return new Proxy(client, { get: (c, p) => (p === "query" ? seamed(c as never) : bound(c, p)) });
      };
    },
  });
}

after(async () => {
  await Promise.all([app?.close(), mailApp?.close(), tight?.close(), seamed?.close()]);
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string };

/** An account with a canary address and name, and a signed-in device of it. */
async function member(opts: { confirmed?: boolean } = {}): Promise<Who> {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  const id = await insertAccount(pool, { email, displayName });
  if (opts.confirmed) await pool.query("update users set email_confirmed_at = now() where id = $1", [id]);
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  canaries.push(email, displayName, row.token);
  addresses.push(email);
  return { id, cookie: row.token };
}

/** A campaign name no other test uses, planted in the log check. */
function campaignNameCanary(prefix = "Canary campaign"): string {
  const name = `${prefix} ${randomUUID().slice(0, 8)}`;
  canaries.push(name);
  return name;
}

/** A campaign made as the owner, with its members and their roles, as later commits' routes will make them. */
async function seeded(name: string, members: Array<[string, "dm" | "player" | "viewer"]>, opts: { archived?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  canaries.push(name);
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, $2, $3, case when $4 then now() end)", [id, name, members[0]?.[0] ?? null, opts.archived ?? false]);
  for (const [account, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, account, role]);
  return id;
}

async function call(on: FastifyInstance, method: InjectOptions["method"], url: string, who: Who | null, body?: unknown): Promise<LightMyRequestResponse> {
  const headers = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}` } : {}), ...(await pageSession(owner, who?.cookie)) };
  const res = await on.inject({ method, url, remoteAddress: freshIp(), headers, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
  answers.push(res.body);
  return res;
}

const create = (who: Who, name: string, on: FastifyInstance = app) => call(on, "POST", "/api/campaigns", who, { name });

async function ownerCount(sql: string, values: unknown[]): Promise<number> {
  return (await owner.query<{ n: number }>(`select count(*)::int as n from (${sql}) q`, values)).rows[0]!.n;
}

function linesSince(from: number): Array<Record<string, unknown>> {
  return log.lines
    .slice(from)
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("creating a campaign", () => {
  test("makes it with its creator as its only DM, answers it, and logs its ID and the account's", async () => {
    const a = await member();
    const name = campaignNameCanary();
    const from = log.lines.length;
    const res = await create(a, name);
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.headers["cache-control"], "no-store");
    const { campaign } = res.json<{ campaign: Campaign }>();
    assert.deepEqual(Object.keys(campaign).sort(), ["archived", "createdAt", "id", "memberCount", "name"]);
    assert.match(campaign.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "a random UUID");
    assert.deepEqual({ ...campaign, id: "", createdAt: "" }, { id: "", name, createdAt: "", archived: false, memberCount: 1 });
    assert.ok(Math.abs(Date.parse(campaign.createdAt) - Date.now()) < 60_000);
    const { rows } = await owner.query("select c.name, c.created_by, m.account_id, m.role from campaigns c join campaign_members m on m.campaign_id = c.id where c.id = $1", [campaign.id]);
    assert.deepEqual(rows, [{ name, created_by: a.id, account_id: a.id, role: "dm" }]);
    assert.deepEqual(
      linesSince(from)
        .filter((l) => l.msg === "campaign created")
        .map(({ campaignId, accountId, msg, level }) => ({ campaignId, accountId, msg, level })),
      [{ campaignId: campaign.id, accountId: a.id, msg: "campaign created", level: 30 }],
    );
    const opened = await call(app, "GET", `/api/campaigns/${campaign.id}`, a);
    // With the index's counts, none yet, and the campaign's one DM (docs/design/m3-pages.md, section 4).
    const none = { person: 0, character: 0, creature: 0, place: 0, faction: 0, item: 0, quest: 0, session: 0, lore: 0, handout: 0, map: 0 };
    assert.deepEqual(opened.json(), { campaign, role: "dm", pageCounts: none, dmCount: 1, onlyMePages: 0 });
  });

  test("takes the name trimmed and composed, and refuses a name the rule refuses as the name field, making nothing", async () => {
    const a = await member();
    const made = await create(a, "  Cafe\u0301 of Vel ");
    assert.equal(made.json<{ campaign: Campaign }>().campaign.name, "Caf\u00e9 of Vel");
    for (const name of ["", "   ", "\u3164\u2800", "x".repeat(81), "Vel\u200bNoir", "Vel\ud800", "Vel\u0000"]) {
      const res = await create(a, name);
      assert.equal(res.statusCode, 400, JSON.stringify(name));
      assert.deepEqual(res.json(), { error: "invalid_body", field: "name" });
    }
    assert.equal((await call(app, "POST", "/api/campaigns", a, {})).statusCode, 400);
    assert.equal(await ownerCount("select 1 from campaign_members where account_id = $1", [a.id]), 1);
    assert.equal(await ownerCount("select 1 from rate_events where key = $1", [newCampaignsKey(a.id)]), 1, "a refused name takes no daily slot");
  });

  test("on a server with email, an unconfirmed account answers 403 email_unconfirmed before any budget, and a confirmed one creates", async () => {
    const a = await member();
    const refused = await create(a, campaignNameCanary(), mailApp);
    assert.equal(refused.statusCode, 403);
    assert.deepEqual(refused.json(), { error: "email_unconfirmed" });
    assert.equal(await ownerCount("select 1 from rate_events where key = $1", [newCampaignsKey(a.id)]), 0);
    assert.equal(await ownerCount("select 1 from campaign_members where account_id = $1", [a.id]), 0);
    // The same account on a server without email, which confirms no address, creates.
    assert.equal((await create(a, campaignNameCanary())).statusCode, 201);
    const b = await member({ confirmed: true });
    assert.equal((await create(b, campaignNameCanary(), mailApp)).statusCode, 201);
  });

  test("NEW_CAMPAIGNS_PER_DAY a day, then 429 naming campaigns:new with the server's number, making nothing", async () => {
    const a = await member();
    for (let i = 0; i < 3; i++) {
      // Each one is handed on, so the cap of 1 never answers first.
      const res = await create(a, campaignNameCanary(), tight);
      assert.equal(res.statusCode, 201, res.body);
      await handOn(a.id, res.json<{ campaign: Campaign }>().campaign.id);
    }
    const from = log.lines.length;
    const res = await create(a, campaignNameCanary(), tight);
    assert.equal(res.statusCode, 429);
    assert.deepEqual(res.json(), { error: "rate_limited", limit: "campaigns:new", max: 3 });
    assert.ok(Number(res.headers["retry-after"]) > 0);
    assert.equal(await ownerCount("select 1 from campaign_members where account_id = $1", [a.id]), 3);
    assert.deepEqual(
      linesSince(from)
        .filter((l) => l.msg === "rate limited")
        .map(({ limit }) => limit),
      ["campaigns:new"],
    );
  });

  test("CAMPAIGNS_PER_ACCOUNT counts the campaigns the account is a DM of, so one handed on frees its place, and a refusal takes no daily slot", async () => {
    const a = await member();
    const first = await create(a, campaignNameCanary(), tight);
    assert.equal(first.statusCode, 201);
    const refused = await create(a, campaignNameCanary(), tight);
    assert.equal(refused.statusCode, 409);
    assert.deepEqual(refused.json(), { error: "campaign_limit", max: 1 });
    assert.equal(await ownerCount("select 1 from campaign_members where account_id = $1", [a.id]), 1);
    assert.equal(await ownerCount("select 1 from rate_events where key = $1", [newCampaignsKey(a.id)]), 1);
    // A Player or Viewer of other campaigns still has its place.
    const b = await member();
    await seeded(campaignNameCanary(), [[b.id, "dm"], [a.id, "player"]]);
    await seeded(campaignNameCanary(), [[b.id, "dm"], [a.id, "viewer"]]);
    assert.equal((await create(a, campaignNameCanary(), tight)).statusCode, 409);
    await handOn(a.id, first.json<{ campaign: Campaign }>().campaign.id);
    assert.equal((await create(a, campaignNameCanary(), tight)).statusCode, 201);
  });

  test("creations at once at the cap's last place make one campaign, since the daily budget's lock serializes them", async () => {
    const a = await member();
    const results = await Promise.all(Array.from({ length: 5 }, () => create(a, campaignNameCanary(), tight)));
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [201, 409, 409, 409, 409]);
    assert.equal(await ownerCount("select 1 from campaign_members where account_id = $1 and role = 'dm'", [a.id]), 1);
  });

  test("an account deleted since its session was read answers no_session and makes nothing", async () => {
    const gone = randomUUID();
    await assert.rejects(
      withScope(pool, { account: gone }, (tx) => createCampaign(tx, gone, "Lanterns of Vel")),
      (err: unknown) => err instanceof HttpError && err.status === 401 && err.code === "no_session",
    );
    assert.equal(await ownerCount("select 1 from campaigns where created_by = $1", [gone]), 0);
  });
});

/** Makes another account a DM and the account a Player, as Make DM and a step down will. */
async function handOn(accountId: string, campaignId: string): Promise<void> {
  const other = await insertAccount(pool);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [campaignId, other]);
  await owner.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [campaignId, accountId]);
}

describe("the list", () => {
  test("is the account's campaigns by name, archived ones last, with its role in each, and no other account's", async () => {
    const a = await member();
    const b = await member();
    const bravo = await seeded("Bravo", [[a.id, "dm"]]);
    const alpha = await seeded("Alpha", [[b.id, "dm"], [a.id, "player"]]);
    const aardvark = await seeded("Aardvark", [[b.id, "dm"], [a.id, "viewer"]], { archived: true });
    const charlie = await seeded("Charlie", [[b.id, "dm"], [a.id, "viewer"]]);
    await seeded("Abacus", [[b.id, "dm"]]);
    const res = await call(app, "GET", "/api/campaigns", a);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.deepEqual(res.json<{ campaigns: CampaignListing[] }>().campaigns, [
      { id: alpha, name: "Alpha", role: "player", archived: false },
      { id: bravo, name: "Bravo", role: "dm", archived: false },
      { id: charlie, name: "Charlie", role: "viewer", archived: false },
      { id: aardvark, name: "Aardvark", role: "viewer", archived: true },
    ]);
    const empty = await member();
    assert.deepEqual((await call(app, "GET", "/api/campaigns", empty)).json(), { campaigns: [] });
  });
});

describe("every route, every role", () => {
  test("a DM, a Player and a Viewer open the campaign with their role, and a member of another campaign, a made-up ID and a path that is no ID get one 404", async () => {
    const [dm, player, viewer, outsider] = [await member(), await member(), await member(), await member()];
    const one = await seeded(campaignNameCanary(), [[dm.id, "dm"], [player.id, "player"], [viewer.id, "viewer"]]);
    await seeded(campaignNameCanary(), [[outsider.id, "dm"], [dm.id, "viewer"]]);
    for (const [who, role] of [
      [dm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
    ] as const) {
      const res = await call(app, "GET", `/api/campaigns/${one}`, who);
      assert.equal(res.statusCode, 200, role);
      const body = res.json<{ campaign: Campaign; role: string }>();
      assert.equal(body.role, role);
      assert.equal(body.campaign.id, one);
      assert.equal(body.campaign.memberCount, 3);
    }
    // The ID in another case is the same campaign, as Postgres reads a UUID.
    assert.equal((await call(app, "GET", `/api/campaigns/${one.toUpperCase()}`, viewer)).statusCode, 200);
    const refusals = [await call(app, "GET", `/api/campaigns/${one}`, outsider), await call(app, "GET", `/api/campaigns/${randomUUID()}`, dm), await call(app, "GET", "/api/campaigns/not-a-campaign", dm), await call(app, "GET", "/api/campaigns/new", dm)];
    const shapes = refusals.map((r) => {
      const headers = { ...r.headers };
      delete headers.date;
      return { status: r.statusCode, body: r.body, headers };
    });
    for (const shape of shapes) assert.deepEqual(shape, shapes[0]);
    assert.equal(shapes[0]!.status, 404);
    assert.deepEqual(JSON.parse(shapes[0]!.body), { error: "not_found" });
  });

  test("signed out, every campaign route answers 401 no_session", async () => {
    const dm = await member();
    const one = await seeded(campaignNameCanary(), [[dm.id, "dm"]]);
    for (const [method, url, body] of [
      ["GET", "/api/campaigns", undefined],
      ["POST", "/api/campaigns", { name: "Lanterns of Vel" }],
      ["GET", `/api/campaigns/${one}`, undefined],
      ["GET", `/api/campaigns/${randomUUID()}`, undefined],
    ] as const) {
      for (const who of [null, { id: dm.id, cookie: "not-a-session" }]) {
        const res = await call(app, method, url, who, body);
        assert.equal(res.statusCode, 401, `${method} ${url}`);
        assert.deepEqual(res.json(), { error: "no_session" });
      }
    }
    assert.equal(await ownerCount("select 1 from campaigns where name = 'Lanterns of Vel'", []), 0);
  });

  test("requireMember() answers a member's role, 403 dm_only for a member without the role asked for, and 404 for anyone else", async () => {
    const [dm, player, viewer, outsider] = [await member(), await member(), await member(), await member()];
    const one = await seeded(campaignNameCanary(), [[dm.id, "dm"], [player.id, "player"], [viewer.id, "viewer"]]);
    const as = (who: Who, roles?: readonly ("dm" | "player" | "viewer")[]) => withScope(pool, { account: who.id, campaign: one }, (tx) => requireMember(tx, { account: who.id, campaign: one }, roles));
    assert.equal(await as(dm, ["dm"]), "dm");
    assert.equal(await as(player), "player");
    assert.equal(await as(viewer, ["dm", "player", "viewer"]), "viewer");
    const refused = (status: number, code: string) => (err: unknown) => err instanceof HttpError && err.status === status && err.code === code;
    await assert.rejects(as(player, ["dm"]), refused(403, "dm_only"));
    await assert.rejects(as(viewer, ["dm", "player"]), refused(403, "dm_only"));
    await assert.rejects(as(outsider), refused(404, "not_found"));
    await assert.rejects(as(outsider, ["dm"]), refused(404, "not_found"));
    // The scope's own policies hide a membership read for another campaign than the scope's.
    const other = await seeded(campaignNameCanary(), [[outsider.id, "dm"], [player.id, "dm"]]);
    await assert.rejects(
      withScope(pool, { account: player.id, campaign: one }, (tx) => requireMember(tx, { account: player.id, campaign: other })),
      refused(404, "not_found"),
    );
  });
});

describe("a deletion while a campaign is read", () => {
  test("a campaign deleted right after the route reads the membership answers as that one read saw it, and then 404, never 500", async () => {
    const [dm, player] = [await member(), await member()];
    const name = campaignNameCanary();
    const id = await seeded(name, [
      [dm.id, "dm"],
      [player.id, "player"],
    ]);
    afterRead = async () => {
      await owner.query("delete from campaigns where id = $1", [id]);
    };
    const res = await call(seamed, "GET", `/api/campaigns/${id}`, player);
    assert.equal(afterRead, null, "the deletion ran inside the request");
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json<{ campaign: Campaign; role: string }>().role, "player");
    assert.equal(res.json<{ campaign: Campaign }>().campaign.name, name);
    const after = await call(app, "GET", `/api/campaigns/${id}`, player);
    assert.equal(after.statusCode, 404);
    assert.deepEqual(after.json(), { error: "not_found" });
  });
});

describe("other campaigns' IDs", () => {
  test("a DM of two campaigns opens each as itself, and the list holds both and no third", async () => {
    const dm = await member();
    const b = await member();
    const one = await seeded("One of two", [[dm.id, "dm"]]);
    const two = await seeded("Two of two", [[dm.id, "dm"], [b.id, "player"]]);
    await seeded("Not theirs", [[b.id, "dm"]]);
    const openOne = (await call(app, "GET", `/api/campaigns/${one}`, dm)).json<{ campaign: Campaign }>().campaign;
    const openTwo = (await call(app, "GET", `/api/campaigns/${two}`, dm)).json<{ campaign: Campaign }>().campaign;
    assert.deepEqual([openOne.name, openOne.memberCount, openTwo.name, openTwo.memberCount], ["One of two", 1, "Two of two", 2]);
    const list = (await call(app, "GET", "/api/campaigns", dm)).json<{ campaigns: CampaignListing[] }>().campaigns;
    assert.deepEqual(
      list.map((c) => c.id),
      [one, two],
    );
  });
});

describe("personal data and the log", () => {
  test("no campaign route's answer, to any role, holds an email address", () => {
    assert.ok(answers.length > 20, "the tests above answered");
    for (const body of answers) {
      for (const address of addresses) assert.ok(!body.includes(address), `an address reached an answer: ${address.slice(0, 12)}`);
      assert.ok(!/@example\.com/.test(body), "an address reached an answer");
    }
  });

  test("no address, display name, campaign name or session token reaches the log", () => {
    assert.ok(canaries.length > 20);
    for (const canary of canaries) assert.ok(!log.text.includes(canary), `a canary reached the log: ${canary.slice(0, 10)}`);
  });
});
