import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import fc from "fast-check";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import { runSettings } from "#core/testing/property.ts";
import type { Role } from "#shared/campaigns.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { seedCampaign, seedInvite, type SeededInvite } from "../campaigns/fixtures.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { emailConfig, freshIp, insertAccount, ownerPool, pageSession, prepareTestDatabase, scratchDatabase, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Random sign-up finishes from campaign invites, beside joins by link and
 * by code, revokes, archives and reopens, sent at once through two app
 * instances with email, each with its own pool, on campaigns that hold 4
 * members at most (docs/design/m2-campaigns.md, section 12, Races: the
 * last use and the member cap against a sign-up finish, and Sign-up from
 * an invite: an invite that ended and a full campaign making nothing). The
 * named invariants, checked after each run:
 *
 * - **Every campaign has a DM**, its maker, whom nothing here changes.
 * - **Each use is one new member**: a campaign's invites' uses add up to
 *   its members other than its maker and the Players it started with, so
 *   no finish or join took a use without its member, and no two took one
 *   last use.
 * - **An account only with its membership**: each finish that answered
 *   `201` made exactly one account, a member of the campaign with its
 *   invite's role, and every other finish made no account at all.
 * - **The cap holds**: no campaign has more than 4 members, and a `409
 *   campaign_full` came only from a campaign that reached 4.
 */

const { seed, runs } = runSettings(process.env);
const CAP = 4;
const PASSWORD = "otter-lantern-maple-harbor-kettle";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
const pools: pg.Pool[] = [];
const apps: FastifyInstance[] = [];
let dm: { id: string; cookie: string };
let people: Array<{ id: string; cookie: string }>;
/** Accounts a run can seed as Players already in the campaign, so it starts nearer its cap. */
let seated: string[];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  // A queue as wide as a run's requests, so no finish meets a full hashing queue.
  const hasher = new TestHasher({ concurrency: 2, maxQueue: 16 });
  for (let i = 0; i < 2; i++) {
    const pool = testPool({ connectionString: db.url });
    pools.push(pool);
    const transport = new FakeTransport();
    transport.auto = true;
    apps.push(await buildApp({ config: emailConfig(db.url, { MEMBERS_PER_CAMPAIGN: String(CAP) }), pool, log: new LogCapture(), dist: null, hasher, transport }));
  }
  const store = new SessionStore(pools[0]!, { name: "hoard", secure: false });
  const signedIn = async () => {
    const id = await insertAccount(owner);
    await owner.query("update users set email_confirmed_at = now() where id = $1", [id]);
    const row = await withTx(pools[0]!, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
    assert.ok(row);
    return { id, cookie: row.token };
  };
  dm = await signedIn();
  people = [];
  for (let i = 0; i < 3; i++) people.push(await signedIn());
  seated = [await insertAccount(owner), await insertAccount(owner)];
});

after(async () => {
  await Promise.all(apps.map((a) => a.close()));
  await Promise.all(pools.map((p) => p.end()));
  await owner?.end();
  await db?.drop();
});

const INVITE_ROLES: readonly Role[] = ["player", "viewer", "dm"];

/** What a run's campaign starts with: two invites, each a role and a number of people, and up to two Players beside its DM. */
const setup = fc.record({
  invites: fc.array(fc.record({ role: fc.constantFrom(...INVITE_ROLES), uses: fc.integer({ min: 1, max: 4 }) }), { minLength: 2, maxLength: 2 }),
  seated: fc.nat({ max: 2 }),
});

type Op = { kind: "finish"; invite: number } | { kind: "join"; who: number; invite: number; byCode: boolean } | { kind: "revoke"; invite: number } | { kind: "archive" } | { kind: "reopen" };
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("finish" as const), invite: fc.nat({ max: 1 }) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("join" as const), who: fc.nat({ max: 2 }), invite: fc.nat({ max: 1 }), byCode: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("revoke" as const), invite: fc.nat({ max: 1 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("archive" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("reopen" as const) }) },
);
const request = fc.record({ op, app: fc.nat({ max: 1 }), wait: fc.nat({ max: 4 }) });

/** A sign-up link to a fresh address carrying the invite, as the sign-up job stores one. */
async function signupLink(inviteId: string): Promise<{ token: string; email: string }> {
  const token = randomToken();
  const email = `model-${randomUUID().slice(0, 8)}@example.com`;
  await owner.query("insert into email_tokens (token_hash, purpose, email, campaign_invite_id, expires_at) values ($1, 'signup', $2, $3, now() + interval '1 day')", [sha256(token), email, inviteId]);
  return { token, email };
}

test("sign-up finishes, joins, revokes, archives and reopens sent at once through two app instances keep the model's invariants", { timeout: 300_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(setup, fc.array(request, { minLength: 3, maxLength: 9 }), async (start, requests) => {
      const made = start.invites;
      const already = seated.slice(0, start.seated);
      const campaignId = await seedCampaign(owner, [[dm.id, "dm"], ...already.map((id) => [id, "player"] as const)], { name: `Model ${randomUUID().slice(0, 8)}` });
      const invites: SeededInvite[] = [];
      for (const m of made) invites.push(await seedInvite(owner, campaignId, dm.id, { role: m.role, maxUses: m.role === "dm" ? 1 : m.uses }));
      // Each finish has a link of its own, to an address of its own.
      const links = new Map<number, { token: string; email: string; role: Role }>();
      for (const [i, r] of requests.entries()) {
        if (r.op.kind === "finish") links.set(i, { ...(await signupLink(invites[r.op.invite]!.id)), role: made[r.op.invite]!.role });
      }
      const answers = await Promise.all(
        requests.map(async (r, i): Promise<LightMyRequestResponse> => {
          await delay(r.wait);
          const on = apps[r.app]!;
          const inject = async (method: "POST" | "DELETE", url: string, body: unknown, who?: { cookie: string }) =>
            on.inject({ method, url, remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", "content-type": "application/json", ...(who ? { cookie: `hoard=${who.cookie}` } : {}), ...(await pageSession(owner, who?.cookie)) }, payload: JSON.stringify(body) });
          const o = r.op;
          switch (o.kind) {
            case "finish":
              return inject("POST", "/api/sign-up/finish", { token: links.get(i)!.token, displayName: `Model ${i}`, password: PASSWORD });
            case "join": {
              const inv = invites[o.invite]!;
              return inject("POST", "/api/campaign-invites/join", { ...(o.byCode && inv.code ? { code: inv.code } : { invite: inv.token }), campaignId }, people[o.who]!);
            }
            case "revoke":
              return inject("DELETE", `/api/campaigns/${campaignId}/invites/${invites[o.invite]!.id}`, {}, dm);
            case "archive":
            case "reopen":
              return inject("POST", `/api/campaigns/${campaignId}/${o.kind}`, {}, dm);
          }
        }),
      );
      for (const [i, res] of answers.entries()) {
        const kind = requests[i]!.op.kind;
        const allowed = kind === "finish" ? [201, 409, 410] : kind === "join" ? [200, 409, 410] : kind === "revoke" ? [204] : [200];
        assert.ok(allowed.includes(res.statusCode), `${kind}: ${res.statusCode} ${res.body}`);
      }
      const members = new Map((await owner.query<{ account_id: string; role: Role }>("select account_id, role from campaign_members where campaign_id = $1", [campaignId])).rows.map((r) => [r.account_id, r.role]));
      const used = (await owner.query<{ uses: number }>("select uses from campaign_invites where campaign_id = $1", [campaignId])).rows;
      // Every campaign has a DM, its maker.
      assert.equal(members.get(dm.id), "dm");
      // Each use is one new member.
      assert.equal(
        used.reduce((n, r) => n + r.uses, 0),
        members.size - 1 - already.length,
      );
      // An account only with its membership.
      for (const [i, link] of links) {
        const res = answers[i]!;
        const { rows } = await owner.query<{ id: string }>("select id from users where email = $1", [link.email]);
        if (res.statusCode === 201) {
          assert.equal(rows.length, 1, "a 201 made one account");
          assert.equal(res.json<{ campaignId: string }>().campaignId, campaignId);
          assert.equal(members.get(rows[0]!.id), link.role, "a member with its invite's role");
        } else assert.equal(rows.length, 0, `a ${res.statusCode} made no account`);
      }
      // The cap holds.
      assert.ok(members.size <= CAP);
      if (answers.some((res, i) => requests[i]!.op.kind !== "revoke" && res.statusCode === 409)) assert.equal(members.size, CAP);
    }),
    { seed, numRuns: runs ?? 40 },
  );
});
