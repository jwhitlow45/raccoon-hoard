import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import fc from "fast-check";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import type { CampaignMember, Role } from "#shared/campaigns.ts";
import { buildApp } from "../app.ts";
import { hashPassword } from "../auth/passwords.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { seedCampaign, seedInvite, type SeededInvite } from "../campaigns/fixtures.ts";
import { loadConfig } from "../config.ts";
import { freshIp, ownerPool, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Random joins, role changes, removals, leaves, hand-overs, account
 * deletions and campaign deletions, sent at once by four accounts through
 * two app instances, each with its own pool (docs/design/m2-campaigns.md,
 * section 12, Membership model and Races, as far as these routes reach).
 * The named invariants, checked after each run:
 *
 * - **One order explains every answer**: some order of the requests, run
 *   one at a time on a model of sections 5.3, 5.5, 5.6 and 5.1, gives each
 *   request the answer it got and ends at the campaign's members, roles,
 *   invites and accounts as they are, so no two changes interleave. A
 *   request by an account whose deletion ran first may meet the deletion
 *   at any of its steps, so any refusal that changes nothing explains it,
 *   and an account deletion that met a join twice may answer `429 busy`.
 * - **Every campaign has a DM** while it exists.
 * - **Roles match the model**: the members and their roles are the
 *   model's, through the first invariant.
 * - **A non-member reads nothing**: every account that still exists gets
 *   one `404` for the campaign and its member list unless it is a member,
 *   and a member reads both.
 * - **No invite of a former DM works**: every invite left was made by a
 *   DM of the campaign, and the link of every other one answers `410`.
 */

const { seed, runs } = runSettings(process.env);
const PASSWORD = "otter-lantern-maple-harbor-kettle";
const PEOPLE = 4;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
const pools: pg.Pool[] = [];
const apps: FastifyInstance[] = [];
let passwordHash: string;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  const config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE });
  const hasher = new TestHasher();
  for (let i = 0; i < 2; i++) {
    const pool = testPool({ connectionString: db.url });
    pools.push(pool);
    apps.push(await buildApp({ config, pool, log: new LogCapture(), dist: null, hasher }));
  }
  passwordHash = await hashPassword(hasher, PASSWORD);
});

after(async () => {
  await Promise.all(apps.map((a) => a.close()));
  await Promise.all(pools.map((p) => p.end()));
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string };

/** Fresh accounts for one run, each with a signed-in device, so a deletion in one run never reaches another. */
async function people(): Promise<Who[]> {
  const store = new SessionStore(pools[0]!, { name: "hoard", secure: false });
  const made: Who[] = [];
  for (let i = 0; i < PEOPLE; i++) {
    const id = randomUUID();
    await owner.query("insert into users (id, email, display_name, password_hash) values ($1, $2, $3, $4)", [id, `${id.slice(0, 8)}@example.com`, `Person ${i}`, passwordHash]);
    const row = await withTx(pools[0]!, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
    assert.ok(row);
    made.push({ id, cookie: row.token });
  }
  return made;
}

type Member = Role | "none";
type InviteState = { maker: number; role: Role; max: number; uses: number; revoked: boolean; gone: boolean };
type Model = { exists: boolean; members: Member[]; accounts: boolean[]; invites: InviteState[] };

type Op =
  | { kind: "join"; who: number; invite: number }
  | { kind: "role"; who: number; target: number; role: Role }
  | { kind: "remove"; who: number; target: number; endShared: boolean }
  | { kind: "leave"; who: number; handTo: number | null }
  | { kind: "deleteAccount"; who: number }
  | { kind: "deleteCampaign"; who: number };

const person = fc.nat({ max: PEOPLE - 1 });
const role = fc.constantFrom<Role>("dm", "player", "viewer");
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("join" as const), who: person, invite: fc.nat({ max: 1 }) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("role" as const), who: person, target: person, role }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("remove" as const), who: person, target: person, endShared: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("leave" as const), who: person, handTo: fc.option(person, { nil: null }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("deleteAccount" as const), who: person }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("deleteCampaign" as const), who: person }) },
);
const request = fc.record({ op, app: fc.nat({ max: 1 }), wait: fc.nat({ max: 4 }) });

/** What a run starts with: person 0 a DM, persons 1 and 2 in any role or none, person 3 outside, and two invites made by its DMs. */
const setup = fc.record({
  roles: fc.tuple(fc.constantFrom<Member>("dm", "player", "viewer", "none"), fc.constantFrom<Member>("dm", "player", "viewer", "none")),
  invites: fc.array(fc.record({ maker: fc.nat({ max: 2 }), role, max: fc.integer({ min: 1, max: 3 }) }), { minLength: 2, maxLength: 2 }),
});

/** What a request answered: its status, and for a `200` the role it names. */
type Seen = { status: number; role?: Role };

function isDm(m: Model, who: number): boolean {
  return m.members[who] === "dm";
}

function otherDms(m: Model, who: number): number {
  return m.members.filter((r, i) => i !== who && r === "dm").length;
}

function live(i: InviteState): boolean {
  return !i.gone && !i.revoked && i.uses < i.max;
}

/** The model without the invites a DM made, as their power ends (section 5.5). */
function withoutInvitesOf(m: Model, who: number): InviteState[] {
  return m.invites.map((i) => (i.maker === who ? { ...i, gone: true } : i));
}

function setMember(m: Model, who: number, to: Member): Member[] {
  return m.members.map((r, i) => (i === who ? to : r));
}

/**
 * Every answer one request can give when it runs alone on the model, with
 * the state after it. A request by an account already deleted may meet
 * the deletion at any of its steps, so any of its refusals changes
 * nothing.
 */
function outcomes(m: Model, o: Op): Array<{ seen: Seen; after: Model }> {
  const refuse = (status: number) => [{ seen: { status }, after: m }];
  if (!m.accounts[o.who]) return [401, 404, 410].map((status) => ({ seen: { status }, after: m }));
  const member = m.exists && m.members[o.who] !== "none";
  switch (o.kind) {
    case "join": {
      const inv = m.invites[o.invite]!;
      if (!m.exists || !live(inv)) return refuse(410);
      const had = m.members[o.who]!;
      if (had !== "none") return [{ seen: { status: 200, role: had }, after: m }];
      return [{ seen: { status: 200, role: inv.role }, after: { ...m, members: setMember(m, o.who, inv.role), invites: m.invites.map((i, n) => (n === o.invite ? { ...i, uses: i.uses + 1 } : i)) } }];
    }
    case "role": {
      if (!member) return refuse(404);
      if (!isDm(m, o.who)) return refuse(403);
      const had = m.members[o.target]!;
      if (had === "none") return refuse(404);
      if (had === o.role) return [{ seen: { status: 200, role: o.role }, after: m }];
      let invites = m.invites;
      if (had === "dm") {
        if (otherDms(m, o.target) === 0) return refuse(409);
        invites = withoutInvitesOf(m, o.target);
      }
      return [{ seen: { status: 200, role: o.role }, after: { ...m, members: setMember(m, o.target, o.role), invites } }];
    }
    case "remove": {
      if (!member) return refuse(404);
      if (!isDm(m, o.who)) return refuse(403);
      if (o.target === o.who) return refuse(400);
      if (m.members[o.target] === "none") return refuse(404);
      const ended = o.endShared ? m.invites.map((i) => (live(i) && i.max > 1 ? { ...i, revoked: true } : i)) : m.invites;
      const after = { ...m, invites: ended };
      return [{ seen: { status: 204 }, after: { ...after, invites: withoutInvitesOf(after, o.target), members: setMember(m, o.target, "none") } }];
    }
    case "leave": {
      if (!member) return refuse(404);
      const lastDm = isDm(m, o.who) && otherDms(m, o.who) === 0;
      let members = m.members;
      if (o.handTo !== null) {
        if (!lastDm || o.handTo === o.who || m.members[o.handTo] === "none") return refuse(400);
        members = setMember(m, o.handTo, "dm");
      } else if (lastDm) {
        return refuse(409);
      }
      const invites = isDm(m, o.who) ? withoutInvitesOf(m, o.who) : m.invites;
      return [{ seen: { status: 204 }, after: { ...m, members: members.map((r, i) => (i === o.who ? "none" : r)), invites } }];
    }
    case "deleteAccount": {
      const unchanged = { seen: { status: 429 }, after: m };
      if (m.exists && isDm(m, o.who) && otherDms(m, o.who) === 0) return [{ seen: { status: 409 }, after: m }, unchanged];
      return [{ seen: { status: 204 }, after: { ...m, accounts: m.accounts.map((a, i) => a && i !== o.who), members: setMember(m, o.who, "none"), invites: withoutInvitesOf(m, o.who) } }, unchanged];
    }
    case "deleteCampaign": {
      if (!member) return refuse(404);
      if (!isDm(m, o.who)) return refuse(403);
      return [{ seen: { status: 204 }, after: { ...m, exists: false, members: m.members.map(() => "none"), invites: m.invites.map((i) => ({ ...i, gone: true })) } }];
    }
  }
}

/** The state as far as anything can read it: a deleted invite's uses and revocation are gone with it. */
function readable(m: Model): Model {
  return { ...m, invites: m.invites.map((i) => (i.gone ? { ...i, uses: 0, revoked: false } : i)) };
}

function sameState(a: Model, b: Model): boolean {
  return JSON.stringify(readable(a)) === JSON.stringify(readable(b));
}

/** Whether some order of the requests, each run alone, gives every answer seen and ends at `final`. */
function explained(start: Model, ops: Op[], seen: Seen[], final: Model): boolean {
  const search = (state: Model, left: number[]): boolean => {
    if (left.length === 0) return sameState(state, final);
    return left.some((i, at) =>
      outcomes(state, ops[i]!).some(({ seen: expected, after }) => JSON.stringify(expected) === JSON.stringify(seen[i]) && search(after, [...left.slice(0, at), ...left.slice(at + 1)])),
    );
  };
  return search(start, ops.map((_, i) => i));
}

function send(o: Op, on: FastifyInstance, who: Who[], campaignId: string, name: string, invites: SeededInvite[]): Promise<LightMyRequestResponse> {
  const inject = async (method: "POST" | "DELETE", url: string, body: unknown) =>
    on.inject({ method, url, remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", "content-type": "application/json", cookie: `hoard=${who[o.who]!.cookie}`, ...(await pageSession(owner, who[o.who]!.cookie)) }, payload: JSON.stringify(body) });
  switch (o.kind) {
    case "join":
      return inject("POST", "/api/campaign-invites/join", { invite: invites[o.invite]!.token, campaignId });
    case "role":
      return inject("POST", `/api/campaigns/${campaignId}/members/${who[o.target]!.id}/role`, { role: o.role });
    case "remove":
      return inject("DELETE", `/api/campaigns/${campaignId}/members/${who[o.target]!.id}`, { endSharedInvites: o.endShared });
    case "leave":
      return inject("POST", `/api/campaigns/${campaignId}/leave`, o.handTo === null ? {} : { handTo: who[o.handTo]!.id });
    case "deleteAccount":
      return inject("DELETE", "/api/account", { password: PASSWORD });
    case "deleteCampaign":
      return inject("DELETE", `/api/campaigns/${campaignId}`, { name });
  }
}

function seenOf(o: Op, res: LightMyRequestResponse): Seen {
  if (res.statusCode !== 200) return { status: res.statusCode };
  if (o.kind === "role") return { status: 200, role: res.json<{ member: CampaignMember }>().member.role };
  return { status: 200, role: res.json<{ role: Role }>().role };
}

/** The campaign, its members, its invites and the run's accounts as the owner reads them, in the model's terms. */
async function stateOf(campaignId: string, who: Who[], invites: SeededInvite[], start: Model): Promise<Model> {
  const exists = (await owner.query("select 1 from campaigns where id = $1", [campaignId])).rowCount === 1;
  const ids = who.map((w) => w.id);
  const { rows: memberRows } = await owner.query<{ account_id: string; role: Role }>("select account_id, role from campaign_members where campaign_id = $1", [campaignId]);
  const roleOf = new Map(memberRows.map((r) => [r.account_id, r.role]));
  const { rows: accountRows } = await owner.query<{ id: string }>("select id from users where id = any($1::uuid[])", [ids]);
  const accountsLeft = new Set(accountRows.map((r) => r.id));
  const { rows: inviteRows } = await owner.query<{ id: string; uses: number; revoked: boolean }>("select id, uses, revoked_at is not null as revoked from campaign_invites where campaign_id = $1", [campaignId]);
  const inviteOf = new Map(inviteRows.map((r) => [r.id, r]));
  return {
    exists,
    members: ids.map((id) => roleOf.get(id) ?? "none"),
    accounts: ids.map((id) => accountsLeft.has(id)),
    invites: invites.map((inv, n) => {
      const row = inviteOf.get(inv.id);
      const was = start.invites[n]!;
      return row ? { ...was, uses: row.uses, revoked: row.revoked, gone: false } : { ...was, gone: true };
    }),
  };
}

test("joins, role changes, removals, leaves, hand-overs and account and campaign deletions sent at once through two app instances keep the membership model's invariants", async () => {
  await fc.assert(
    fc.asyncProperty(setup, fc.array(request, { minLength: 2, maxLength: 5 }), async (made, requests) => {
      const who = await people();
      const members: Member[] = ["dm", made.roles[0], made.roles[1], "none"];
      const name = `Model ${randomUUID().slice(0, 8)}`;
      const campaignId = await seedCampaign(
        owner,
        members.flatMap((r, i) => (r === "none" ? [] : [[who[i]!.id, r] as const])),
        { name },
      );
      // Each invite's maker is a DM of the campaign when it is made, person 0 when the one drawn is not.
      const startInvites: InviteState[] = made.invites.map((inv) => ({ maker: members[inv.maker] === "dm" ? inv.maker : 0, role: inv.role, max: inv.role === "dm" ? 1 : inv.max, uses: 0, revoked: false, gone: false }));
      const invites: SeededInvite[] = [];
      for (const inv of startInvites) invites.push(await seedInvite(owner, campaignId, who[inv.maker]!.id, { role: inv.role, maxUses: inv.max }));
      const start: Model = { exists: true, members, accounts: who.map(() => true), invites: startInvites };

      const answers = await Promise.all(
        requests.map(async (r) => {
          await delay(r.wait);
          return send(r.op, apps[r.app]!, who, campaignId, name, invites);
        }),
      );
      for (const [i, res] of answers.entries()) assert.ok([200, 204, 400, 401, 403, 404, 409, 410, 429].includes(res.statusCode), `${requests[i]!.op.kind}: ${res.statusCode} ${res.body}`);
      const ops = requests.map((r) => r.op);
      const seen = ops.map((o, i) => seenOf(o, answers[i]!));
      const final = await stateOf(campaignId, who, invites, start);

      // One order explains every answer, and so the roles match the model.
      assert.ok(explained(start, ops, seen, final), `no order explains ${JSON.stringify({ start, ops, seen, final })}`);
      // Every campaign has a DM.
      if (final.exists) assert.ok(final.members.includes("dm"), "a campaign was left with no DM");
      // A non-member reads nothing, and a member reads the campaign and its members.
      for (const [i, w] of who.entries()) {
        if (!final.accounts[i]) continue;
        const headers = { cookie: `hoard=${w.cookie}` };
        const [one, list] = await Promise.all([apps[0]!.inject({ method: "GET", url: `/api/campaigns/${campaignId}`, headers }), apps[1]!.inject({ method: "GET", url: `/api/campaigns/${campaignId}/members`, headers })]);
        const expected = final.exists && final.members[i] !== "none" ? 200 : 404;
        assert.deepEqual([one.statusCode, list.statusCode], [expected, expected], `person ${i}`);
      }
      // No invite of a former DM works.
      const { rows: left } = await owner.query<{ created_by: string; role: Role | null }>(
        "select i.created_by, m.role from campaign_invites i left join campaign_members m on m.campaign_id = i.campaign_id and m.account_id = i.created_by where i.campaign_id = $1",
        [campaignId],
      );
      for (const row of left) assert.equal(row.role, "dm", "an invite outlived its maker's DM role");
      for (const [n, inv] of startInvites.entries()) {
        if (final.exists && final.members[inv.maker] === "dm") continue;
        const res = await apps[0]!.inject({ method: "POST", url: "/api/campaign-invites/check", remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" }, payload: JSON.stringify({ invite: invites[n]!.token }) });
        assert.equal(res.statusCode, 410, "a former DM's invite still works");
      }
    }),
    { seed, numRuns: runs ?? 60 },
  );
});

test("the model's check refuses answers no order explains", () => {
  const start: Model = {
    exists: true,
    members: ["dm", "dm", "player", "none"],
    accounts: [true, true, true, true],
    invites: [{ maker: 1, role: "player", max: 3, uses: 0, revoked: false, gone: false }],
  };
  // Two DMs making each other Players: one order lets the first through and refuses the second.
  const mutual: Op[] = [
    { kind: "role", who: 0, target: 1, role: "player" },
    { kind: "role", who: 1, target: 0, role: "player" },
  ];
  const oneLeft: Model = { ...start, members: ["dm", "player", "player", "none"], invites: [{ ...start.invites[0]!, gone: true }] };
  assert.equal(explained(start, mutual, [{ status: 200, role: "player" }, { status: 403 }], oneLeft), true);
  // Both going through, which would leave no DM, is explained by no order.
  const noDm: Model = { ...start, members: ["player", "player", "player", "none"], invites: [{ ...start.invites[0]!, gone: true }] };
  assert.equal(explained(start, mutual, [{ status: 200, role: "player" }, { status: 200, role: "player" }], noDm), false);
  // A Player removed while a ticked removal ended the group link cannot then join with it.
  const removeThenJoin: Op[] = [
    { kind: "remove", who: 0, target: 2, endShared: true },
    { kind: "join", who: 2, invite: 0 },
  ];
  const keptOut: Model = { ...start, members: ["dm", "dm", "none", "none"], invites: [{ ...start.invites[0]!, revoked: true }] };
  assert.equal(explained(start, removeThenJoin, [{ status: 204 }, { status: 200, role: "player" }], keptOut), true, "the join ran first, as an existing member's, and the removal after it");
  assert.equal(explained(start, removeThenJoin, [{ status: 204 }, { status: 410 }], keptOut), true);
  const rejoined: Model = { ...start, invites: [{ ...start.invites[0]!, revoked: true }] };
  assert.equal(explained(start, removeThenJoin, [{ status: 204 }, { status: 200, role: "player" }], rejoined), false);
  // A former DM's invite left working is explained by no order.
  const stepDown: Op[] = [{ kind: "role", who: 1, target: 1, role: "viewer" }];
  assert.equal(explained(start, stepDown, [{ status: 200, role: "viewer" }], { ...start, members: ["dm", "viewer", "player", "none"] }), false);
});
