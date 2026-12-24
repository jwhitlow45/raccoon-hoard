import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import type { Campaign, CampaignMember, Role } from "#shared/campaigns.ts";
import { buildApp } from "../app.ts";
import { hashPassword } from "../auth/passwords.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { seedCampaign, seedInvite } from "../campaigns/fixtures.ts";
import { onMembershipChanged } from "../campaigns/membership.ts";
import { loadConfig } from "../config.ts";
import { freshIp, ownerPool, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Role changes, removals and leaving through their routes
 * (docs/design/m2-campaigns.md, sections 4, 5.5 and 5.8, and section 12's
 * Membership, Invites (`handTo`), Join (a removed Player's group link),
 * Races, Every route every role, Other campaigns' IDs, Personal data and
 * Logs rows, as far as these routes reach). Every request runs as the
 * app's own role, through two app instances where a race needs them.
 * Campaigns, members and invites are made as the owner, and so are the
 * races' other sides that no route of this milestone makes.
 */

const PASSWORD = "otter-lantern-maple-harbor-kettle";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let pool2: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** A second instance on its own pool, as a second server would be. */
let app2: FastifyInstance;
const hasher = new TestHasher();
let passwordHash: string;
const log = new LogCapture();
/** Addresses, display names, campaign names, tokens and the password, none of which may reach the log. */
const canaries: string[] = [PASSWORD];
const addresses: string[] = [];
/** Every answer a route gave, for the personal data check. */
const answers: string[] = [];
/** Every `membershipChanged()` call, by campaign. */
const changes: Array<{ campaignId: string; accountIds: string[] }> = [];
let stopListening: () => void;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  pool2 = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  const config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE });
  app = await buildApp({ config, pool, log, dist: null, hasher });
  app2 = await buildApp({ config, pool: pool2, log, dist: null, hasher });
  passwordHash = await hashPassword(hasher, PASSWORD);
  stopListening = onMembershipChanged((campaignId, accountIds) => changes.push({ campaignId, accountIds: [...accountIds] }));
});

after(async () => {
  stopListening?.();
  await Promise.all([app?.close(), app2?.close()]);
  await Promise.all([pool?.end(), pool2?.end()]);
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; name: string };

/** An account with a canary address and name, which signs in with PASSWORD, and a signed-in device of it. */
async function account(): Promise<Who> {
  const id = randomUUID();
  const email = `canary-${id.slice(0, 8)}@example.com`;
  const name = `Canary ${randomUUID().slice(0, 8)}`;
  await owner.query("insert into users (id, email, display_name, password_hash) values ($1, $2, $3, $4)", [id, email, name, passwordHash]);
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

/** An invite made as the owner, its token and code kept as canaries. */
async function invite(campaignId: string, by: Who, opts: Parameters<typeof seedInvite>[3] = {}): ReturnType<typeof seedInvite> {
  const made = await seedInvite(owner, campaignId, by.id, opts);
  canaries.push(made.token);
  if (made.code) canaries.push(made.code);
  return made;
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  const headers = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}` } : {}), ...(await pageSession(owner, who?.cookie)) };
  const res = await on.inject({ method, url, remoteAddress: freshIp(), headers, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
  answers.push(res.body);
  return res;
}

const setRole = (who: Who | null, campaignId: string, target: string, role: unknown, on?: FastifyInstance) => call("POST", `/api/campaigns/${campaignId}/members/${target}/role`, who, { role }, on);
const remove = (who: Who | null, campaignId: string, target: string, body: unknown = { endSharedInvites: true }, on?: FastifyInstance) => call("DELETE", `/api/campaigns/${campaignId}/members/${target}`, who, body, on);
const leave = (who: Who | null, campaignId: string, body: unknown = {}, on?: FastifyInstance) => call("POST", `/api/campaigns/${campaignId}/leave`, who, body, on);
const join = (who: Who, campaignId: string, token: string) => call("POST", "/api/campaign-invites/join", who, { invite: token, campaignId });
const check = (token: string) => call("POST", "/api/campaign-invites/check", null, { invite: token });
const opened = (who: Who, campaignId: string) => call("GET", `/api/campaigns/${campaignId}`, who);
const memberList = (who: Who, campaignId: string) => call("GET", `/api/campaigns/${campaignId}/members`, who);
const deleteAccount = (who: Who, on?: FastifyInstance) => call("DELETE", "/api/account", who, { password: PASSWORD }, on);

/** Each member's role, as the owner reads it. */
async function roles(campaignId: string): Promise<Record<string, Role>> {
  const { rows } = await owner.query<{ account_id: string; role: Role }>("select account_id, role from campaign_members where campaign_id = $1", [campaignId]);
  return Object.fromEntries(rows.map((r) => [r.account_id, r.role]));
}

/** Each invite of the campaign, by ID, with when it was revoked, as the owner reads it. */
async function invitesOf(campaignId: string): Promise<Record<string, Date | null>> {
  const { rows } = await owner.query<{ id: string; revoked_at: Date | null }>("select id, revoked_at from campaign_invites where campaign_id = $1", [campaignId]);
  return Object.fromEntries(rows.map((r) => [r.id, r.revoked_at]));
}

/** The member lines written since `from`, with their fields less the logger's own. */
function memberLines(from: number): Array<Record<string, unknown>> {
  return log.lines
    .slice(from)
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => typeof l.msg === "string" && l.msg.startsWith("member "))
    .map(({ level: _level, time: _time, pid: _pid, hostname: _hostname, reqId: _reqId, ...rest }) => rest);
}

/** The accounts each `membershipChanged()` call named for the campaign, in order. */
function changesOf(campaignId: string): string[][] {
  return changes.filter((c) => c.campaignId === campaignId).map((c) => c.accountIds);
}

describe("changing a role", () => {
  test("a DM makes a Player a DM and a Viewer a Player, answering each member as they now are, logging IDs once it commits and naming each to membershipChanged()", async () => {
    const [dm, player, viewer] = [await account(), await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
    ]);
    const from = log.lines.length;
    const made = await setRole(dm, id, player.id, "dm");
    assert.equal(made.statusCode, 200, made.body);
    assert.equal(made.headers["cache-control"], "no-store");
    assert.deepEqual(made.json(), { member: { accountId: player.id, displayName: player.name, role: "dm", you: false } satisfies CampaignMember });
    const moved = await setRole(dm, id, viewer.id.toUpperCase(), "player");
    assert.equal(moved.statusCode, 200, moved.body);
    assert.deepEqual(moved.json<{ member: CampaignMember }>().member.role, "player");
    assert.deepEqual(await roles(id), { [dm.id]: "dm", [player.id]: "dm", [viewer.id]: "player" });
    assert.deepEqual(memberLines(from), [
      { msg: "member role changed", campaignId: id, accountId: player.id, role: "dm", from: "player", by: dm.id },
      { msg: "member role changed", campaignId: id, accountId: viewer.id, role: "player", from: "viewer", by: dm.id },
    ]);
    assert.deepEqual(changesOf(id), [[player.id], [viewer.id]]);
    // The new DM acts as one at their next request.
    assert.equal((await opened(player, id)).json<{ role: Role }>().role, "dm");
    assert.equal((await setRole(player, id, viewer.id, "viewer")).statusCode, 200);
  });

  test("the same role changes nothing, logs nothing and names no one", async () => {
    const [dm, player] = [await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    const from = log.lines.length;
    const same = await setRole(dm, id, player.id, "player");
    assert.equal(same.statusCode, 200);
    assert.equal(same.json<{ member: CampaignMember }>().member.role, "player");
    const self = await setRole(dm, id, dm.id, "dm");
    assert.equal(self.statusCode, 200);
    assert.deepEqual(self.json(), { member: { accountId: dm.id, displayName: dm.name, role: "dm", you: true } });
    assert.deepEqual(memberLines(from), []);
    assert.deepEqual(changesOf(id), []);
  });

  test("a DM made a Player by another DM loses every invite they made in the campaign at once, and nothing else changes", async () => {
    const [a, b] = [await account(), await account()];
    const id = await campaign([
      [a, "dm"],
      [b, "dm"],
    ]);
    const elsewhere = await campaign([[a, "dm"]]);
    const shared = await invite(id, a);
    const forDm = await invite(id, a, { role: "dm" });
    const emailed = await invite(id, a, { byEmail: true });
    const ended = await invite(id, a, { ended: "expired" });
    const bs = await invite(id, b);
    const other = await invite(elsewhere, a);
    const res = await setRole(b, id, a.id, "viewer");
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(Object.keys(await invitesOf(id)), [bs.id]);
    assert.deepEqual(Object.keys(await invitesOf(elsewhere)), [other.id]);
    for (const gone of [shared, forDm, emailed, ended]) assert.equal((await check(gone.token)).statusCode, 410);
    // Narrowed at the next request: the shell reads the new role, and the invite list refuses.
    assert.equal((await opened(a, id)).json<{ role: Role }>().role, "viewer");
    const list = await call("GET", `/api/campaigns/${id}/invites`, a);
    assert.equal(list.statusCode, 403);
    assert.deepEqual(list.json(), { error: "dm_only" });
  });

  test("a DM steps down while another DM remains: their invites go first, then the role, and their next request reads it", async () => {
    const [a, b] = [await account(), await account()];
    const id = await campaign([
      [a, "dm"],
      [b, "dm"],
    ]);
    const mine = [await invite(id, a), await invite(id, a, { role: "viewer", maxUses: 2 })];
    const theirs = await invite(id, b);
    const from = log.lines.length;
    const res = await setRole(a, id, a.id, "player");
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { member: { accountId: a.id, displayName: a.name, role: "player", you: true } });
    assert.deepEqual(await roles(id), { [a.id]: "player", [b.id]: "dm" });
    assert.deepEqual(Object.keys(await invitesOf(id)), [theirs.id]);
    for (const gone of mine) assert.equal((await check(gone.token)).statusCode, 410);
    assert.deepEqual(memberLines(from), [{ msg: "member role changed", campaignId: id, accountId: a.id, role: "player", from: "dm", by: a.id }]);
    assert.equal((await opened(a, id)).json<{ role: Role }>().role, "player");
  });

  test("the last DM cannot become anything else: 409 last_dm, with the roles and the invites as they were, nothing logged and no one named", async () => {
    const [dm, player] = [await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    const kept = await invite(id, dm);
    const before = await invitesOf(id);
    const from = log.lines.length;
    for (const role of ["player", "viewer"] as const) {
      const res = await setRole(dm, id, dm.id, role);
      assert.equal(res.statusCode, 409, res.body);
      assert.deepEqual(res.json(), { error: "last_dm" });
    }
    assert.deepEqual(await roles(id), { [dm.id]: "dm", [player.id]: "player" });
    assert.deepEqual(await invitesOf(id), before);
    assert.equal((await check(kept.token)).statusCode, 200);
    assert.deepEqual(memberLines(from), []);
    assert.deepEqual(changesOf(id), []);
  });

  test("a target that is no member or no UUID answers 404, and a role that is none is malformed, each changing nothing", async () => {
    const [dm, player, outsider] = [await account(), await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    await campaign([[outsider, "dm"]]);
    for (const target of [randomUUID(), outsider.id, "not-a-uuid", "0"]) {
      const res = await setRole(dm, id, target, "viewer");
      assert.equal(res.statusCode, 404, target);
      assert.deepEqual(res.json(), { error: "not_found" });
    }
    for (const role of ["owner", "DM", undefined, 1]) {
      const res = await setRole(dm, id, player.id, role);
      assert.equal(res.statusCode, 400, String(role));
      assert.deepEqual(res.json(), { error: "invalid_body", field: "role" });
    }
    assert.deepEqual(await roles(id), { [dm.id]: "dm", [player.id]: "player" });
  });

  test("an archived campaign's roles still change (D-261201-17)", async () => {
    const [a, b, player] = [await account(), await account(), await account()];
    const id = await campaign(
      [
        [a, "dm"],
        [b, "dm"],
        [player, "player"],
      ],
      { archived: true },
    );
    assert.equal((await setRole(a, id, player.id, "dm")).statusCode, 200);
    assert.equal((await setRole(a, id, b.id, "viewer")).statusCode, 200);
    assert.deepEqual(await roles(id), { [a.id]: "dm", [b.id]: "viewer", [player.id]: "dm" });
  });
});

describe("removing a member", () => {
  test("a DM removes a Player, whose next requests answer 404, logging IDs and the shared invites ended once it commits, and naming them to membershipChanged()", async () => {
    const [dm, player] = [await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    await invite(id, dm);
    const from = log.lines.length;
    const res = await remove(dm, id, player.id);
    assert.equal(res.statusCode, 204, res.body);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.deepEqual(await roles(id), { [dm.id]: "dm" });
    for (const next of [await opened(player, id), await memberList(player, id)]) {
      assert.equal(next.statusCode, 404);
      assert.deepEqual(next.json(), { error: "not_found" });
    }
    assert.deepEqual(memberLines(from), [{ msg: "member removed", campaignId: id, accountId: player.id, by: dm.id, sharedInvitesEnded: 1 }]);
    assert.deepEqual(changesOf(id), [[player.id]]);
    assert.equal((await opened(dm, id)).json<{ campaign: Campaign }>().campaign.memberCount, 1);
  });

  test("ticked, it ends every shared invite that still works and none for one person: DM, email and one-person invites stay, and one that ended keeps its end", async () => {
    const [dm, other, player] = [await account(), await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [other, "dm"],
      [player, "player"],
    ]);
    const shared = [await invite(id, dm), await invite(id, other, { role: "viewer", maxUses: 3, uses: 1 }), await invite(id, other, { maxUses: 2, uses: 1 })];
    const forOne = [await invite(id, dm, { role: "dm" }), await invite(id, other, { byEmail: true }), await invite(id, dm, { maxUses: 1 })];
    const ended = [await invite(id, dm, { ended: "expired" }), await invite(id, dm, { ended: "revoked" }), await invite(id, dm, { ended: "used" })];
    const before = await invitesOf(id);
    const from = log.lines.length;
    const res = await remove(dm, id, player.id, { endSharedInvites: true });
    assert.equal(res.statusCode, 204, res.body);
    const after = await invitesOf(id);
    for (const i of shared) {
      assert.ok(after[i.id] instanceof Date, "a shared invite still works");
      assert.equal((await check(i.token)).statusCode, 410);
    }
    for (const i of forOne) {
      assert.equal(after[i.id], null, "an invite for one person ended");
      assert.equal((await check(i.token)).statusCode, 200);
    }
    for (const i of ended) assert.deepEqual(after[i.id], before[i.id]);
    assert.equal(memberLines(from)[0]?.sharedInvitesEnded, 3);
  });

  test("the box starts ticked: a body without it, and no body at all, end the shared invites too", async () => {
    for (const body of [{}, undefined]) {
      const [dm, player] = [await account(), await account()];
      const id = await campaign([
        [dm, "dm"],
        [player, "player"],
      ]);
      const shared = await invite(id, dm);
      // Through call() itself, since remove()'s default body would stand in for a missing one: no body sends no content type.
      const res = await call("DELETE", `/api/campaigns/${id}/members/${player.id}`, dm, body);
      assert.equal(res.statusCode, 204, res.body);
      assert.ok((await invitesOf(id))[shared.id] instanceof Date, JSON.stringify(body));
    }
  });

  test("unticked, no invite ends, and the log says none did", async () => {
    const [dm, player] = [await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    await invite(id, dm);
    await invite(id, dm, { role: "viewer", maxUses: 3 });
    const before = await invitesOf(id);
    const from = log.lines.length;
    assert.equal((await remove(dm, id, player.id, { endSharedInvites: false })).statusCode, 204);
    assert.deepEqual(await invitesOf(id), before);
    assert.deepEqual(memberLines(from), [{ msg: "member removed", campaignId: id, accountId: player.id, by: dm.id, sharedInvitesEnded: 0 }]);
  });

  test("a removed DM's invites go with them, those for one person included, and the remover's own stay", async () => {
    const [dm, other] = [await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [other, "dm"],
    ]);
    for (const opts of [{}, { role: "dm" as const }, { byEmail: true }, { maxUses: 1 }]) await invite(id, other, opts);
    const mine = await invite(id, dm, { maxUses: 1 });
    assert.equal((await remove(dm, id, other.id, { endSharedInvites: false })).statusCode, 204);
    assert.deepEqual(await invitesOf(id), { [mine.id]: null });
    assert.deepEqual(await roles(id), { [dm.id]: "dm" });
  });

  test("ticked, the count names every shared invite the box ended, the removed DM's own among them, before their invites go", async () => {
    const [dm, other] = [await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [other, "dm"],
    ]);
    await invite(id, other);
    const mine = await invite(id, dm);
    const from = log.lines.length;
    assert.equal((await remove(dm, id, other.id, { endSharedInvites: true })).statusCode, 204);
    assert.deepEqual(Object.keys(await invitesOf(id)), [mine.id]);
    assert.deepEqual(memberLines(from), [{ msg: "member removed", campaignId: id, accountId: other.id, by: dm.id, sharedInvitesEnded: 2 }]);
  });

  test("a removed Player's old group link answers 410 after a ticked Remove, for that account and for a new one, and works after an unticked one", async () => {
    const [dm, player, newcomer] = [await account(), await account(), await account()];
    const ticked = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    const group = await invite(ticked, dm, { uses: 1 });
    assert.equal((await remove(dm, ticked, player.id, { endSharedInvites: true })).statusCode, 204);
    for (const who of [player, newcomer]) {
      const res = await join(who, ticked, group.token);
      assert.equal(res.statusCode, 410, res.body);
      assert.deepEqual(res.json(), { error: "invite_gone" });
    }
    assert.deepEqual(await roles(ticked), { [dm.id]: "dm" });

    const unticked = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    const kept = await invite(unticked, dm, { uses: 1 });
    assert.equal((await remove(dm, unticked, player.id, { endSharedInvites: false })).statusCode, 204);
    for (const who of [player, newcomer]) {
      const res = await join(who, unticked, kept.token);
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json(), { campaignId: unticked, role: "player" });
    }
    assert.deepEqual(await roles(unticked), { [dm.id]: "dm", [player.id]: "player", [newcomer.id]: "player" });
  });

  test("a ticked Remove leaves an unused email invite, which then lets the removed person back, as the confirm step says", async () => {
    const [dm, player] = [await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    const emailed = await invite(id, dm, { byEmail: true, role: "viewer" });
    assert.equal((await remove(dm, id, player.id)).statusCode, 204);
    const back = await join(player, id, emailed.token);
    assert.equal(back.statusCode, 200, back.body);
    assert.deepEqual(back.json(), { campaignId: id, role: "viewer" });
  });

  test("a DM removes themselves only by leaving: 400 cannot_remove_self, in any case of the ID, changing nothing", async () => {
    const [dm, other] = [await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [other, "dm"],
    ]);
    const kept = await invite(id, dm);
    for (const target of [dm.id, dm.id.toUpperCase()]) {
      const res = await remove(dm, id, target);
      assert.equal(res.statusCode, 400, res.body);
      assert.deepEqual(res.json(), { error: "cannot_remove_self" });
    }
    assert.deepEqual(await roles(id), { [dm.id]: "dm", [other.id]: "dm" });
    assert.deepEqual(await invitesOf(id), { [kept.id]: null });
    assert.deepEqual(changesOf(id), []);
  });

  test("a target that is no member or no UUID answers 404, and a box that is no boolean is malformed, each changing nothing", async () => {
    const [dm, player, outsider] = [await account(), await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    await campaign([[outsider, "dm"]]);
    const shared = await invite(id, dm);
    for (const target of [randomUUID(), outsider.id, "not-a-uuid"]) {
      const res = await remove(dm, id, target);
      assert.equal(res.statusCode, 404, target);
      assert.deepEqual(res.json(), { error: "not_found" });
    }
    for (const box of ["yes", 1, null]) {
      const res = await remove(dm, id, player.id, { endSharedInvites: box });
      assert.equal(res.statusCode, 400, String(box));
      assert.deepEqual(res.json(), { error: "invalid_body", field: "endSharedInvites" });
    }
    assert.deepEqual(await roles(id), { [dm.id]: "dm", [player.id]: "player" });
    assert.deepEqual(await invitesOf(id), { [shared.id]: null });
  });

  test("an archived campaign's members are still removed (D-261201-17)", async () => {
    const [dm, player] = [await account(), await account()];
    const id = await campaign(
      [
        [dm, "dm"],
        [player, "player"],
      ],
      { archived: true },
    );
    assert.equal((await remove(dm, id, player.id)).statusCode, 204);
    assert.deepEqual(await roles(id), { [dm.id]: "dm" });
  });
});

describe("leaving", () => {
  test("a Player and a Viewer leave at once, archived or not, logging IDs only, and their next requests answer 404", async () => {
    const [dm, player, viewer] = [await account(), await account(), await account()];
    const open = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    const archived = await campaign(
      [
        [dm, "dm"],
        [viewer, "viewer"],
      ],
      { archived: true },
    );
    const from = log.lines.length;
    for (const [who, id] of [
      [player, open],
      [viewer, archived],
    ] as const) {
      const res = await leave(who, id);
      assert.equal(res.statusCode, 204, res.body);
      assert.equal((await opened(who, id)).statusCode, 404);
      assert.deepEqual(changesOf(id), [[who.id]]);
    }
    assert.deepEqual(memberLines(from), [
      { msg: "member left", campaignId: open, accountId: player.id },
      { msg: "member left", campaignId: archived, accountId: viewer.id },
    ]);
    assert.deepEqual(await roles(open), { [dm.id]: "dm" });
    assert.deepEqual(await roles(archived), { [dm.id]: "dm" });
  });

  test("a DM leaves while another DM remains, and their invites go first", async () => {
    const [a, b] = [await account(), await account()];
    const id = await campaign([
      [a, "dm"],
      [b, "dm"],
    ]);
    await invite(id, a);
    await invite(id, a, { role: "dm" });
    const theirs = await invite(id, b);
    assert.equal((await leave(a, id)).statusCode, 204);
    assert.deepEqual(await roles(id), { [b.id]: "dm" });
    assert.deepEqual(await invitesOf(id), { [theirs.id]: null });
  });

  test("the last DM leaves only by handing the campaign on: without handTo, and as the only member, 409 last_dm, changing nothing", async () => {
    const [dm, player, solo] = [await account(), await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    const kept = await invite(id, dm);
    const alone = await campaign([[solo, "dm"]]);
    for (const [who, c] of [
      [dm, id],
      [solo, alone],
    ] as const) {
      const res = await leave(who, c);
      assert.equal(res.statusCode, 409, res.body);
      assert.deepEqual(res.json(), { error: "last_dm" });
      assert.deepEqual(changesOf(c), []);
    }
    assert.deepEqual(await roles(id), { [dm.id]: "dm", [player.id]: "player" });
    assert.deepEqual(await roles(alone), { [solo.id]: "dm" });
    assert.deepEqual(await invitesOf(id), { [kept.id]: null });
  });

  test("the last DM with handTo makes that member a DM, then leaves, in one transaction, logging handedTo and naming both", async () => {
    const [dm, player, viewer] = [await account(), await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
    ]);
    await invite(id, dm);
    const from = log.lines.length;
    const res = await leave(dm, id, { handTo: viewer.id.toUpperCase() });
    assert.equal(res.statusCode, 204, res.body);
    assert.deepEqual(await roles(id), { [player.id]: "player", [viewer.id]: "dm" });
    assert.deepEqual(await invitesOf(id), {});
    assert.deepEqual(memberLines(from), [{ msg: "member left", campaignId: id, accountId: dm.id, handedTo: viewer.id }]);
    assert.deepEqual(changesOf(id), [[dm.id, viewer.id]]);
    assert.equal((await opened(viewer, id)).json<{ role: Role }>().role, "dm");
    assert.equal((await opened(dm, id)).statusCode, 404);
  });

  test("a handTo that is no member, yourself, no UUID, or from a DM who is not the last, or from a Player, answers 400 invalid_hand_to and changes nothing", async () => {
    const [dm, player, outsider, other] = [await account(), await account(), await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    await campaign([[outsider, "dm"]]);
    const kept = await invite(id, dm);
    const refused = async (who: Who, c: string, handTo: string) => {
      const res = await leave(who, c, { handTo });
      assert.equal(res.statusCode, 400, `${handTo}: ${res.body}`);
      assert.deepEqual(res.json(), { error: "invalid_hand_to" });
    };
    for (const handTo of [randomUUID(), outsider.id, dm.id, dm.id.toUpperCase(), "not-a-uuid", ""]) await refused(dm, id, handTo);
    await refused(player, id, dm.id);
    const two = await campaign([
      [dm, "dm"],
      [other, "dm"],
      [player, "player"],
    ]);
    await refused(dm, two, player.id);
    assert.deepEqual(await roles(id), { [dm.id]: "dm", [player.id]: "player" });
    assert.deepEqual(await roles(two), { [dm.id]: "dm", [other.id]: "dm", [player.id]: "player" });
    assert.deepEqual(await invitesOf(id), { [kept.id]: null });
    const malformed = await leave(dm, id, { handTo: 5 });
    assert.equal(malformed.statusCode, 400);
    assert.deepEqual(malformed.json(), { error: "invalid_body", field: "handTo" });
  });
});

describe("every route, every role", () => {
  /** Each route of this commit, with what a member's own request gets. `who` sends it in the campaign, naming `target` where it names one. */
  const ROUTES: Array<{ name: string; dmOnly: boolean; ok: number; send: (who: Who | null, campaignId: string, target: Who) => Promise<LightMyRequestResponse> }> = [
    { name: "POST members/:accountId/role", dmOnly: true, ok: 200, send: (w, c, t) => setRole(w, c, t.id, "viewer") },
    { name: "DELETE members/:accountId", dmOnly: true, ok: 204, send: (w, c, t) => remove(w, c, t.id) },
    { name: "POST leave", dmOnly: false, ok: 204, send: (w, c) => leave(w, c) },
  ];

  for (const route of ROUTES) {
    test(`${route.name}: a DM gets ${route.ok}, a Player and a Viewer ${route.dmOnly ? "403 dm_only" : "the same"}, everyone else one 404 or 401, and no refusal changes anything`, async () => {
      const [dm, other, player, viewer, target, outsider] = [await account(), await account(), await account(), await account(), await account(), await account()];
      const id = await campaign([
        [dm, "dm"],
        [other, "dm"],
        [player, "player"],
        [viewer, "viewer"],
        [target, "player"],
      ]);
      await campaign([[outsider, "dm"]]);
      await invite(id, dm);
      const snapshot = async () => [await roles(id), await invitesOf(id)];
      const before = await snapshot();
      if (route.dmOnly) {
        for (const who of [player, viewer]) {
          const res = await route.send(who, id, target);
          assert.equal(res.statusCode, 403, `${who === player ? "player" : "viewer"} ${res.body}`);
          assert.deepEqual(res.json(), { error: "dm_only" });
        }
      }
      const gone: LightMyRequestResponse[] = [await route.send(outsider, id, target), await route.send(dm, randomUUID(), target), await route.send(dm, "not-a-uuid", target), await route.send(dm, "new", target)];
      for (const res of gone) {
        assert.equal(res.statusCode, 404, res.body);
        assert.equal(res.body, gone[0]!.body);
        const { date: _a, ...headers } = res.headers;
        const { date: _b, ...first } = gone[0]!.headers;
        assert.deepEqual(headers, first);
      }
      assert.deepEqual(gone[0]!.json(), { error: "not_found" });
      assert.equal((await route.send(null, id, target)).statusCode, 401);
      assert.equal((await route.send({ id: dm.id, cookie: "a".repeat(43), name: "" }, id, target)).statusCode, 401);
      assert.deepEqual(await snapshot(), before);
      assert.equal((await route.send(dm, id, target)).statusCode, route.ok);
      if (!route.dmOnly) for (const who of [player, viewer]) assert.equal((await route.send(who, id, target)).statusCode, route.ok);
    });
  }
});

describe("other campaigns' IDs", () => {
  test("a DM of two campaigns naming, in a route of one, a member of the other gets 404 or 400 invalid_hand_to, and neither changes", async () => {
    const [dm, theirs] = [await account(), await account()];
    const one = await campaign([[dm, "dm"]]);
    const two = await campaign([
      [dm, "dm"],
      [theirs, "player"],
    ]);
    const shared = await invite(two, dm);
    for (const res of [await setRole(dm, one, theirs.id, "dm"), await remove(dm, one, theirs.id)]) {
      assert.equal(res.statusCode, 404, res.body);
      assert.deepEqual(res.json(), { error: "not_found" });
    }
    const handed = await leave(dm, one, { handTo: theirs.id });
    assert.equal(handed.statusCode, 400);
    assert.deepEqual(handed.json(), { error: "invalid_hand_to" });
    assert.deepEqual(await roles(one), { [dm.id]: "dm" });
    assert.deepEqual(await roles(two), { [dm.id]: "dm", [theirs.id]: "player" });
    assert.deepEqual(await invitesOf(two), { [shared.id]: null });
  });
});

describe("a campaign's deletion", () => {
  test("names every member it had, read under the lock, to membershipChanged() once it commits", async () => {
    const [dm, player, viewer] = [await account(), await account(), await account()];
    const name = `Canary campaign ${randomUUID().slice(0, 8)}`;
    canaries.push(name);
    const id = await seedCampaign(
      owner,
      [
        [dm.id, "dm"],
        [player.id, "player"],
        [viewer.id, "viewer"],
      ],
      { name },
    );
    const refused = await call("DELETE", `/api/campaigns/${id}`, dm, { name: "not its name" });
    assert.equal(refused.statusCode, 400);
    assert.deepEqual(changesOf(id), []);
    assert.equal((await call("DELETE", `/api/campaigns/${id}`, dm, { name })).statusCode, 204);
    assert.deepEqual(changesOf(id), [[dm.id, player.id, viewer.id].sort()]);
  });
});

/**
 * Waits until `at` sessions of the test's database wait on a lock: an advisory one, such as a campaign's, or a row's.
 * A row's wait is on a transaction ID, whose lock names no database, so its session's database scopes it, or a wait
 * in another test file's or checkout's database on the same server would count (M4B-FLAKE-5).
 */
async function waiting(at = 1, kind: "advisory" | "row" = "advisory"): Promise<void> {
  const deadline = Date.now() + 10_000;
  const sql =
    kind === "advisory"
      ? "select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())"
      : "select count(*)::int as n from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'transactionid' and not l.granted and a.datname = current_database()";
  for (;;) {
    const { rows } = await owner.query<{ n: number }>(sql);
    if ((rows[0]?.n ?? 0) >= at) return;
    if (Date.now() > deadline) throw new Error(`fewer than ${at} waited on a lock`);
    await delay(10);
  }
}

/** The campaign's lock, held as the owner with `fn` run under it, until `release()` commits. */
async function holdingLock(campaignId: string, fn: (c: pg.PoolClient) => Promise<unknown> = async () => undefined): Promise<{ release: () => Promise<void> }> {
  const client = await owner.connect();
  await client.query("begin");
  try {
    await client.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [campaignId]);
    await fn(client);
  } catch (err) {
    await client.query("rollback");
    client.release();
    throw err;
  }
  let open = true;
  return {
    release: async () => {
      if (!open) return;
      open = false;
      await client.query("commit");
      client.release();
    },
  };
}

/** Whether a promise has settled, without waiting for it. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  const marker = Symbol("pending");
  return (await Promise.race([p.then(() => true, () => true), delay(50).then(() => marker)])) !== marker;
}

/** Sends `first`, waits until it waits on the held lock, then sends `second` and waits for it too, and releases the lock. */
async function inOrder(held: { release: () => Promise<void> }, first: () => Promise<LightMyRequestResponse>, second: () => Promise<LightMyRequestResponse>): Promise<[LightMyRequestResponse, LightMyRequestResponse]> {
  let a: Promise<LightMyRequestResponse> | undefined;
  let b: Promise<LightMyRequestResponse> | undefined;
  try {
    a = first();
    await waiting(1);
    b = second();
    await waiting(2);
  } finally {
    await held.release();
  }
  return [await a!, await b!];
}

/** Sends a request, waits until it waits on the held lock, then releases the lock and waits for the answer. */
async function behindLock(held: { release: () => Promise<void> }, send: () => Promise<LightMyRequestResponse>): Promise<LightMyRequestResponse> {
  let pending: Promise<LightMyRequestResponse> | undefined;
  try {
    pending = send();
    await waiting(1);
  } finally {
    await held.release();
  }
  return pending!;
}

describe("races under the campaign's lock", () => {
  test("each route waits for the campaign's lock before it changes anything", async () => {
    for (const send of [(dm: Who, id: string, t: Who) => setRole(dm, id, t.id, "viewer"), (dm: Who, id: string, t: Who) => remove(dm, id, t.id), (_dm: Who, id: string, t: Who) => leave(t, id)]) {
      const [dm, target] = [await account(), await account()];
      const id = await campaign([
        [dm, "dm"],
        [target, "player"],
      ]);
      const held = await holdingLock(id);
      let pending: Promise<LightMyRequestResponse> | undefined;
      try {
        pending = send(dm, id, target);
        await waiting(1);
        await delay(100);
        assert.equal(await settled(pending), false, "answered while the lock was held");
        assert.deepEqual(await roles(id), { [dm.id]: "dm", [target.id]: "player" });
      } finally {
        await held.release();
      }
      assert.ok((await pending!).statusCode < 300);
    }
  });

  test("an account that is no member, and a Player or Viewer at a DM's route, are refused at once, without waiting on the campaign's lock", async () => {
    const [dm, player, viewer, outsider] = [await account(), await account(), await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
    ]);
    const held = await holdingLock(id);
    try {
      for (const [what, send, status] of [
        ["a Player's role change", () => setRole(player, id, viewer.id, "dm"), 403],
        ["a Viewer's removal", () => remove(viewer, id, player.id), 403],
        ["an outsider's role change", () => setRole(outsider, id, player.id, "viewer"), 404],
        ["an outsider's removal", () => remove(outsider, id, player.id), 404],
        ["an outsider's leave", () => leave(outsider, id), 404],
      ] as const) {
        const pending = send();
        assert.equal(await settled(pending), true, `${what} waited on the lock`);
        assert.equal((await pending).statusCode, status, what);
      }
    } finally {
      await held.release();
    }
    assert.deepEqual(await roles(id), { [dm.id]: "dm", [player.id]: "player", [viewer.id]: "viewer" });
  });

  test("a DM made a Player, or removed, while the request waited is refused, so the role is read again under the lock", async () => {
    const [a, b, player] = [await account(), await account(), await account()];
    const DEMOTE = "update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2";
    const REMOVE = "delete from campaign_members where campaign_id = $1 and account_id = $2";
    // What each route answers once its DM is a Player, then once its DM is gone: a Player's hand-over is no last DM's.
    const cases: Array<[string, (id: string) => Promise<LightMyRequestResponse>, number, number]> = [
      ["role", (id) => setRole(a, id, player.id, "viewer"), 403, 404],
      ["remove", (id) => remove(a, id, player.id), 403, 404],
      ["leave", (id) => leave(a, id, { handTo: player.id }), 400, 404],
    ];
    for (const [what, send, demoted, removed] of cases) {
      for (const [change, expected] of [
        [DEMOTE, demoted],
        [REMOVE, removed],
      ] as const) {
        const id = await campaign([
          [a, "dm"],
          [b, "dm"],
          [player, "player"],
        ]);
        const res = await behindLock(await holdingLock(id, (c) => c.query(change, [id, a.id])), () => send(id));
        assert.equal(res.statusCode, expected, `${what}: ${res.body}`);
        assert.equal((await roles(id))[player.id], "player", what);
      }
    }
  });

  test("two DMs making each other Players at once leave one DM, under the lock and over two app instances", async () => {
    const [a, b] = [await account(), await account()];
    const id = await campaign([
      [a, "dm"],
      [b, "dm"],
    ]);
    const held = await holdingLock(id);
    const [first, second] = await inOrder(
      held,
      () => setRole(a, id, b.id, "player"),
      () => setRole(b, id, a.id, "player", app2),
    );
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(second.statusCode, 403, second.body);
    assert.deepEqual(await roles(id), { [a.id]: "dm", [b.id]: "player" });
    for (let i = 0; i < 20; i++) {
      const c = await campaign([
        [a, "dm"],
        [b, "dm"],
      ]);
      const answers = await Promise.all([setRole(a, c, b.id, "player"), setRole(b, c, a.id, "viewer", app2)]);
      assert.deepEqual(answers.map((r) => r.statusCode).sort(), [200, 403]);
      assert.equal(Object.values(await roles(c)).filter((r) => r === "dm").length, 1);
    }
  });

  test("a leave against a promotion: the last DM's leave behind a promotion goes through, a promotion behind the target's leave answers 404, and a hand-over behind another DM's promotion answers 400", async () => {
    const [dm, player, viewer] = [await account(), await account(), await account()];
    const one = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    const promoted = await holdingLock(one, (c) => c.query("update campaign_members set role = 'dm' where campaign_id = $1 and account_id = $2", [one, player.id]));
    const left = await behindLock(promoted, () => leave(dm, one));
    assert.equal(left.statusCode, 204, left.body);
    assert.deepEqual(await roles(one), { [player.id]: "dm" });

    const two = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    const gone = await holdingLock(two, (c) => c.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [two, player.id]));
    const promotion = await behindLock(gone, () => setRole(dm, two, player.id, "dm"));
    assert.equal(promotion.statusCode, 404, promotion.body);
    assert.deepEqual(await roles(two), { [dm.id]: "dm" });

    const three = await campaign([
      [dm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
    ]);
    const another = await holdingLock(three, (c) => c.query("update campaign_members set role = 'dm' where campaign_id = $1 and account_id = $2", [three, player.id]));
    const handOver = await behindLock(another, () => leave(dm, three, { handTo: viewer.id }));
    assert.equal(handOver.statusCode, 400, handOver.body);
    assert.deepEqual(handOver.json(), { error: "invalid_hand_to" });
    assert.deepEqual(await roles(three), { [dm.id]: "dm", [player.id]: "dm", [viewer.id]: "viewer" });

    // At once, a promotion and the promoted member's own leave always leave the DM who promoted.
    for (let i = 0; i < 10; i++) {
      const c = await campaign([
        [dm, "dm"],
        [player, "player"],
      ]);
      const [made, left2] = await Promise.all([setRole(dm, c, player.id, "dm"), leave(player, c, {}, app2)]);
      assert.equal(left2.statusCode, 204);
      assert.ok([200, 404].includes(made.statusCode), `${made.statusCode}`);
      assert.deepEqual(await roles(c), { [dm.id]: "dm" });
    }
  });

  test("a removal against a join: a join behind a ticked removal answers 410, and a removal behind a join leaves the joiner in and ends the group link", async () => {
    const [dm, player, newcomer, later] = [await account(), await account(), await account(), await account()];
    for (const who of [player, newcomer]) {
      const id = await campaign([
        [dm, "dm"],
        [player, "player"],
      ]);
      const group = await invite(id, dm, { uses: 1 });
      const [removed, joined] = await inOrder(
        await holdingLock(id),
        () => remove(dm, id, player.id),
        () => join(who, id, group.token),
      );
      assert.equal(removed.statusCode, 204, removed.body);
      assert.equal(joined.statusCode, 410, joined.body);
      assert.deepEqual(await roles(id), { [dm.id]: "dm" });
    }

    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    const group = await invite(id, dm, { uses: 1 });
    const [joined, removed] = await inOrder(
      await holdingLock(id),
      () => join(newcomer, id, group.token),
      () => remove(dm, id, player.id),
    );
    assert.equal(joined.statusCode, 200, joined.body);
    assert.equal(removed.statusCode, 204, removed.body);
    assert.deepEqual(await roles(id), { [dm.id]: "dm", [newcomer.id]: "player" });
    assert.equal((await join(later, id, group.token)).statusCode, 410);
  });

  test("a leave racing the other DM's account deletion keeps a DM, whichever takes the lock first, and at once over two app instances", async () => {
    const [a, b] = [await account(), await account()];
    const one = await campaign([
      [a, "dm"],
      [b, "dm"],
    ]);
    const [left, deleted] = await inOrder(
      await holdingLock(one),
      () => leave(a, one),
      () => deleteAccount(b, app2),
    );
    assert.equal(left.statusCode, 204, left.body);
    assert.equal(deleted.statusCode, 409, deleted.body);
    assert.equal(deleted.json<{ error: string }>().error, "only_dm");
    assert.deepEqual(await roles(one), { [b.id]: "dm" });

    const [c, d] = [await account(), await account()];
    const two = await campaign([
      [c, "dm"],
      [d, "dm"],
    ]);
    const [gone, refused] = await inOrder(
      await holdingLock(two),
      () => deleteAccount(d, app2),
      () => leave(c, two),
    );
    assert.equal(gone.statusCode, 204, gone.body);
    assert.equal(refused.statusCode, 409, refused.body);
    assert.deepEqual(refused.json(), { error: "last_dm" });
    assert.deepEqual(await roles(two), { [c.id]: "dm" });

    for (let i = 0; i < 6; i++) {
      const [e, f] = [await account(), await account()];
      const id = await campaign([
        [e, "dm"],
        [f, "dm"],
      ]);
      const [l, del] = await Promise.all([leave(e, id), deleteAccount(f, app2)]);
      assert.deepEqual([l.statusCode, del.statusCode].sort(), [204, 409], `${l.body} ${del.body}`);
      const left2 = await roles(id);
      assert.equal(Object.values(left2).filter((r) => r === "dm").length, 1, JSON.stringify(left2));
    }
  });
});

/**
 * An app whose transactions' clients, once armed, run `then` as soon as a
 * statement with this text answers, so a test can commit a change between
 * a route's read and its write.
 */
async function appWithSeam(text: string, then: () => Promise<void>): Promise<{ app: FastifyInstance; ran: () => boolean }> {
  let armed = true;
  const bound = <T extends object>(target: T, prop: string | symbol): unknown => {
    const value = Reflect.get(target, prop, target) as unknown;
    return typeof value === "function" ? value.bind(target) : value;
  };
  const seamed = new Proxy(pool, {
    get(target, prop) {
      if (prop !== "connect") return bound(target, prop);
      return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get(c, p) {
            if (p !== "query") return bound(c, p);
            return async (sql: string, values?: unknown[]) => {
              const result = await c.query(sql, values);
              if (armed && sql === text) {
                armed = false;
                await then();
              }
              return result;
            };
          },
        });
      };
    },
  });
  const config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE });
  return { app: await buildApp({ config, pool: seamed, log, dist: null, hasher }), ran: () => !armed };
}

const OTHER_DMS = "select count(*)::int as n from campaign_members where campaign_id = $1 and role = 'dm' and account_id <> $2";

/**
 * Demotes a DM as the owner with ordinary triggers off for its
 * transaction, so neither `campaign_keeps_a_dm` nor its lock runs: a
 * change no flow can make, which leaves a route's own read of the DMs
 * stale for the trigger to catch.
 */
async function demoteBehindTheLocks(campaignId: string, accountId: string): Promise<void> {
  const client = await owner.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = replica");
    await client.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [campaignId, accountId]);
    await client.query("commit");
  } finally {
    client.release();
  }
}

describe("the backstops", () => {
  test("campaign_keeps_a_dm refusing a leave or a step-down that the route's own read let through answers 409 last_dm, and nothing changes", async () => {
    for (const send of [(on: FastifyInstance, a: Who, id: string) => call("POST", `/api/campaigns/${id}/leave`, a, {}, on), (on: FastifyInstance, a: Who, id: string) => call("POST", `/api/campaigns/${id}/members/${a.id}/role`, a, { role: "player" }, on)]) {
      const [a, b] = [await account(), await account()];
      const id = await campaign([
        [a, "dm"],
        [b, "dm"],
      ]);
      const seam = await appWithSeam(OTHER_DMS, () => demoteBehindTheLocks(id, b.id));
      try {
        const res = await send(seam.app, a, id);
        assert.ok(seam.ran(), "the other DM was demoted between the read and the write");
        assert.equal(res.statusCode, 409, res.body);
        assert.deepEqual(res.json(), { error: "last_dm" });
      } finally {
        await seam.app.close();
      }
      assert.deepEqual(await roles(id), { [a.id]: "dm", [b.id]: "player" });
      assert.deepEqual(changesOf(id), []);
    }
  });

  test("a deadlock Postgres breaks by ending the route's transaction answers 429 busy, logged by its code alone, and nothing changes", async () => {
    const [dm, player] = [await account(), await account()];
    const id = await campaign([
      [dm, "dm"],
      [player, "player"],
    ]);
    // The owner holds the player's row, then waits for the campaign's lock the route holds while the route waits for the row: a cycle outside section 5.8's order.
    const client = await owner.connect();
    let ownerWait: Promise<unknown> | undefined;
    try {
      await client.query("begin");
      // Longer than the server's default second, so the route's own check finds the cycle and the route's transaction is the one ended.
      await client.query("set local deadlock_timeout = '20s'");
      await client.query("select 1 from campaign_members where campaign_id = $1 and account_id = $2 for update", [id, player.id]);
      const from = log.lines.length;
      const pending = setRole(dm, id, player.id, "viewer");
      await waiting(1, "row");
      ownerWait = client.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [id]);
      const res = await pending;
      assert.equal(res.statusCode, 429, res.body);
      assert.deepEqual(res.json(), { error: "busy" });
      assert.equal(res.headers["retry-after"], "2");
      const lines = log.lines
        .slice(from)
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => l.msg === "request deadlocked");
      assert.equal(lines.length, 1);
      assert.equal(lines[0]!.code, "40P01");
      assert.equal(lines[0]!.err, undefined);
      await ownerWait;
    } finally {
      await ownerWait?.catch(() => undefined);
      await client.query("rollback");
      client.release();
    }
    assert.deepEqual(await roles(id), { [dm.id]: "dm", [player.id]: "player" });
    assert.deepEqual(changesOf(id), []);
  });
});

describe("personal data and logs", () => {
  test("no answer of these routes, to any role, holds an address, and no canary reaches the log", () => {
    assert.ok(answers.length > 100, "the tests above answered");
    for (const body of answers) {
      for (const address of addresses) assert.ok(!body.includes(address), `an answer holds ${address.slice(0, 14)}`);
      assert.ok(!/@example\.com/.test(body), "an address reached an answer");
    }
    const captured = log.text;
    for (const canary of canaries) assert.ok(!captured.includes(canary), `the log holds ${canary.slice(0, 14)}`);
  });
});
