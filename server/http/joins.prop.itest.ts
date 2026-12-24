import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import fc from "fast-check";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import type { Role } from "#shared/campaigns.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { seedCampaign, seedInvite, type SeededInvite } from "../campaigns/fixtures.ts";
import { loadConfig } from "../config.ts";
import { freshIp, insertAccount, ownerPool, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Random joins by link and by code, revokes, archives, reopens and
 * campaign deletions, sent at once through two app instances, each with
 * its own pool, on campaigns that hold 4 members at most
 * (docs/design/m2-campaigns.md, section 12, Membership model, as far as
 * joins reach, and Races: the last use, the member cap, and a join against
 * an archive or a deletion). The named invariants, checked after each run:
 *
 * - **Every campaign has a DM**, its maker, whom no join changes.
 * - **Each use is one new member**: a campaign's invites' uses add up to
 *   its members other than its maker, so an existing member's join spent
 *   nothing and no two joins took one last use.
 * - **Roles match the invites**: each member's role is the role of an
 *   invite of the campaign that was used, and every `200` a join got names
 *   the role the account holds.
 * - **The cap holds**: no campaign has more than 4 members, and a `409
 *   campaign_full` came only from a campaign that reached 4.
 * - **A non-member reads nothing**: an account outside a campaign gets one
 *   `404` for it and its member list, and a member reads both.
 */

const { seed, runs } = runSettings(process.env);
const CAP = 4;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
const pools: pg.Pool[] = [];
const apps: FastifyInstance[] = [];
let dm: { id: string; cookie: string };
let people: Array<{ id: string; cookie: string }>;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  const config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, MEMBERS_PER_CAMPAIGN: String(CAP) });
  for (let i = 0; i < 2; i++) {
    const pool = testPool({ connectionString: db.url });
    pools.push(pool);
    apps.push(await buildApp({ config, pool, log: new LogCapture(), dist: null }));
  }
  const store = new SessionStore(pools[0]!, { name: "hoard", secure: false });
  const signedIn = async () => {
    const id = await insertAccount(owner);
    const row = await withTx(pools[0]!, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
    assert.ok(row);
    return { id, cookie: row.token };
  };
  dm = await signedIn();
  people = [];
  for (let i = 0; i < 5; i++) people.push(await signedIn());
});

after(async () => {
  await Promise.all(apps.map((a) => a.close()));
  await Promise.all(pools.map((p) => p.end()));
  await owner?.end();
  await db?.drop();
});

const INVITE_ROLES: readonly Role[] = ["player", "viewer", "dm"];

/** What a run's campaign starts with: two invites, each a role and a number of people. */
const setup = fc.array(fc.record({ role: fc.constantFrom(...INVITE_ROLES), uses: fc.integer({ min: 1, max: 3 }) }), { minLength: 2, maxLength: 2 });

type Op = { kind: "join"; who: number; invite: number; byCode: boolean } | { kind: "revoke"; invite: number } | { kind: "archive" } | { kind: "reopen" } | { kind: "delete" };
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("join" as const), who: fc.nat({ max: 4 }), invite: fc.nat({ max: 1 }), byCode: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("revoke" as const), invite: fc.nat({ max: 1 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("archive" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("reopen" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("delete" as const) }) },
);
const request = fc.record({ op, app: fc.nat({ max: 1 }), wait: fc.nat({ max: 4 }) });

function send(o: Op, on: FastifyInstance, campaignId: string, name: string, invites: SeededInvite[]): Promise<LightMyRequestResponse> {
  const as = async (who: { cookie: string }) => ({ "sec-fetch-site": "same-origin", "content-type": "application/json", cookie: `hoard=${who.cookie}`, ...(await pageSession(owner, who.cookie)) });
  const inject = async (method: "POST" | "DELETE", url: string, who: { cookie: string }, body?: unknown) =>
    on.inject({ method, url, remoteAddress: freshIp(), headers: await as(who), payload: JSON.stringify(body ?? {}) });
  switch (o.kind) {
    case "join": {
      const inv = invites[o.invite]!;
      const secret = o.byCode && inv.code ? { code: inv.code } : { invite: inv.token };
      return inject("POST", "/api/campaign-invites/join", people[o.who]!, { ...secret, campaignId, role: "dm" });
    }
    case "revoke":
      return inject("DELETE", `/api/campaigns/${campaignId}/invites/${invites[o.invite]!.id}`, dm);
    case "archive":
    case "reopen":
      return inject("POST", `/api/campaigns/${campaignId}/${o.kind}`, dm);
    case "delete":
      return inject("DELETE", `/api/campaigns/${campaignId}`, dm, { name });
  }
}

test("joins, revokes, archives, reopens and deletions sent at once through two app instances keep the membership model's invariants", async () => {
  await fc.assert(
    fc.asyncProperty(setup, fc.array(request, { minLength: 3, maxLength: 9 }), async (made, requests) => {
      const name = `Model ${Math.random().toString(36).slice(2, 8)}`;
      const campaignId = await seedCampaign(owner, [[dm.id, "dm"]], { name });
      const invites: SeededInvite[] = [];
      for (const m of made) invites.push(await seedInvite(owner, campaignId, dm.id, { role: m.role, maxUses: m.role === "dm" ? 1 : m.uses }));
      const answers = await Promise.all(
        requests.map(async (r) => {
          await delay(r.wait);
          return send(r.op, apps[r.app]!, campaignId, name, invites);
        }),
      );
      for (const [i, res] of answers.entries()) {
        const kind = requests[i]!.op.kind;
        const allowed = kind === "join" ? [200, 409, 410] : kind === "revoke" ? [204, 404] : kind === "delete" ? [204, 404] : [200, 404];
        assert.ok(allowed.includes(res.statusCode), `${kind}: ${res.statusCode} ${res.body}`);
      }
      const exists = (await owner.query("select 1 from campaigns where id = $1", [campaignId])).rows.length === 1;
      const members = new Map((await owner.query<{ account_id: string; role: Role }>("select account_id, role from campaign_members where campaign_id = $1", [campaignId])).rows.map((r) => [r.account_id, r.role]));
      const used = (await owner.query<{ role: Role; uses: number; max_uses: number }>("select role, uses, max_uses from campaign_invites where campaign_id = $1", [campaignId])).rows;
      if (!exists) {
        assert.equal(members.size, 0);
        return;
      }
      // Every campaign has a DM, its maker.
      assert.equal(members.get(dm.id), "dm");
      // Each use is one new member.
      assert.equal(
        used.reduce((n, r) => n + r.uses, 0),
        members.size - 1,
      );
      // Roles match the invites, and each 200 names the role held.
      const usedRoles = new Set(used.filter((r) => r.uses > 0).map((r) => r.role));
      for (const [account, role] of members) if (account !== dm.id) assert.ok(usedRoles.has(role), `${role} came from no used invite`);
      for (const [i, res] of answers.entries()) {
        const o = requests[i]!.op;
        if (o.kind !== "join" || res.statusCode !== 200) continue;
        assert.equal(res.json<{ role: Role }>().role, members.get(people[o.who]!.id));
      }
      // The cap holds.
      assert.ok(members.size <= CAP);
      if (answers.some((res, i) => requests[i]!.op.kind === "join" && res.statusCode === 409)) assert.equal(members.size, CAP);
      // A non-member reads nothing, and a member reads the campaign and its members.
      for (const who of [dm, ...people]) {
        const headers = { cookie: `hoard=${who.cookie}` };
        const [one, list] = await Promise.all([apps[0]!.inject({ method: "GET", url: `/api/campaigns/${campaignId}`, headers }), apps[1]!.inject({ method: "GET", url: `/api/campaigns/${campaignId}/members`, headers })]);
        const expected = members.has(who.id) ? 200 : 404;
        assert.deepEqual([one.statusCode, list.statusCode], [expected, expected]);
      }
    }),
    { seed, numRuns: runs ?? 60 },
  );
});
