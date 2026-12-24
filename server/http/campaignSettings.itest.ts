import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import type { Campaign, CampaignListing } from "#shared/campaigns.ts";
import { buildApp } from "../app.ts";
import { withTx } from "../auth/tx.ts";
import { SessionStore } from "../auth/sessions.ts";
import { loadConfig } from "../config.ts";
import { freshIp, insertAccount, ownerPool, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * A DM's changes to a campaign through their routes
 * (docs/design/m2-campaigns.md, sections 4, 5.1 and 5.8, and section 12's
 * Campaigns, Every route every role, Other campaigns' IDs, Names, Races,
 * Personal data and Logs rows, as far as rename, archive, reopen and
 * delete reach). Every request runs as the app's own role. Members,
 * invites and the races' other side are made as the owner, since their
 * routes arrive in later commits.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
const log = new LogCapture();
/** Addresses, display names, campaign names, typed names and cookies, none of which may reach the log. */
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
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string };
type Role = "dm" | "player" | "viewer";

/** An account with a canary address and name, and a signed-in device of it. */
async function member(): Promise<Who> {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  const id = await insertAccount(pool, { email, displayName });
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  canaries.push(email, displayName, row.token);
  addresses.push(email);
  return { id, cookie: row.token };
}

/** A campaign name no other test uses, planted in the log check. */
function canaryName(prefix = "Canary campaign"): string {
  const name = `${prefix} ${randomUUID().slice(0, 8)}`;
  canaries.push(name);
  return name;
}

/** A campaign made as the owner, with its members and their roles. */
async function seeded(members: Array<[Who, Role]>, opts: { name?: string; archived?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  const name = opts.name ?? canaryName();
  canaries.push(name);
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, $2, $3, case when $4 then now() end)", [id, name, members[0]?.[0].id ?? null, opts.archived ?? false]);
  for (const [who, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  const headers = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}` } : {}), ...(await pageSession(owner, who?.cookie)) };
  const res = await on.inject({ method, url, remoteAddress: freshIp(), headers, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
  answers.push(res.body);
  return res;
}

const rename = (who: Who | null, id: string, name: string) => {
  canaries.push(name);
  return call("POST", `/api/campaigns/${id}/name`, who, { name });
};
const archive = (who: Who | null, id: string) => call("POST", `/api/campaigns/${id}/archive`, who, {});
const reopen = (who: Who | null, id: string) => call("POST", `/api/campaigns/${id}/reopen`, who, {});
const remove = (who: Who | null, id: string, name: string) => {
  canaries.push(name);
  return call("DELETE", `/api/campaigns/${id}`, who, { name });
};

/** The campaign's row as the owner reads it, or undefined once it is gone, or for a path's ID that is none. */
async function row(id: string): Promise<{ name: string; archived_at: Date | null } | undefined> {
  return (await owner.query<{ name: string; archived_at: Date | null }>("select name, archived_at from campaigns where id::text = lower($1)", [id])).rows[0];
}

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

/** The campaign lines written since `from`, by message, with only the fields every one of them may carry. */
function campaignLines(from: number): Array<Record<string, unknown>> {
  return linesSince(from)
    .filter((l) => typeof l.msg === "string" && l.msg.startsWith("campaign "))
    .map(({ msg, level, campaignId, accountId }) => ({ msg, level, campaignId, accountId }));
}

describe("rename", () => {
  test("a DM renames an open campaign, which answers it with the name in its stored form, shows it to every member, and logs IDs only", async () => {
    const [dm, player] = [await member(), await member()];
    const id = await seeded([
      [dm, "dm"],
      [player, "player"],
    ]);
    const from = log.lines.length;
    const name = canaryName("  Cafe\u0301 of");
    const stored = name.normalize("NFC").trim();
    canaries.push(stored);
    const res = await rename(dm, id, name);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.headers["cache-control"], "no-store");
    const { campaign } = res.json<{ campaign: Campaign }>();
    assert.deepEqual(Object.keys(campaign).sort(), ["archived", "createdAt", "id", "memberCount", "name"]);
    assert.deepEqual({ id: campaign.id, name: campaign.name, archived: campaign.archived, memberCount: campaign.memberCount }, { id, name: stored, archived: false, memberCount: 2 });
    assert.equal((await row(id))?.name, stored);
    assert.equal((await call("GET", `/api/campaigns/${id}`, player)).json<{ campaign: Campaign }>().campaign.name, stored);
    assert.ok((await call("GET", "/api/campaigns", player)).json<{ campaigns: CampaignListing[] }>().campaigns.some((c) => c.id === id && c.name === stored));
    assert.deepEqual(campaignLines(from), [{ msg: "campaign renamed", level: 30, campaignId: id, accountId: dm.id }]);
  });

  test("refuses a name the rule refuses as the name field, and changes nothing", async () => {
    const dm = await member();
    const before = canaryName();
    const id = await seeded([[dm, "dm"]], { name: before });
    const from = log.lines.length;
    for (const name of ["", "   ", "\u3164\u2800", "x".repeat(81), "Vel\u200bNoir", "Vel\ud800", "Vel\u0000"]) {
      const res = await rename(dm, id, name);
      assert.equal(res.statusCode, 400, JSON.stringify(name));
      assert.deepEqual(res.json(), { error: "invalid_body", field: "name" });
    }
    assert.equal((await call("POST", `/api/campaigns/${id}/name`, dm, {})).statusCode, 400);
    assert.equal((await row(id))?.name, before);
    assert.deepEqual(campaignLines(from), []);
  });

  test("an archived campaign's name is read only: 409 campaign_archived, and the name stays", async () => {
    const dm = await member();
    const before = canaryName();
    const id = await seeded([[dm, "dm"]], { name: before, archived: true });
    const from = log.lines.length;
    const res = await rename(dm, id, canaryName());
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "campaign_archived" });
    assert.equal((await row(id))?.name, before);
    assert.deepEqual(campaignLines(from), []);
  });
});

describe("archive and reopen", () => {
  test("archive makes the campaign read only and puts it last in each member's list, and a second archive keeps the first time and logs nothing", async () => {
    const [dm, viewer] = [await member(), await member()];
    const id = await seeded(
      [
        [dm, "dm"],
        [viewer, "viewer"],
      ],
      { name: "Aaa first by name" },
    );
    await seeded([[viewer, "dm"]], { name: "Zzz last by name" });
    const from = log.lines.length;
    const res = await archive(dm, id);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json<{ campaign: Campaign }>().campaign.archived, true);
    const first = (await row(id))?.archived_at;
    assert.ok(first instanceof Date);
    // Members still read an archived campaign, and see it as one.
    const opened = (await call("GET", `/api/campaigns/${id}`, viewer)).json<{ campaign: Campaign; role: string }>();
    assert.deepEqual([opened.campaign.archived, opened.role], [true, "viewer"]);
    assert.deepEqual(
      (await call("GET", "/api/campaigns", viewer)).json<{ campaigns: CampaignListing[] }>().campaigns.map((c) => [c.name, c.archived]),
      [
        ["Zzz last by name", false],
        ["Aaa first by name", true],
      ],
    );
    const again = await archive(dm, id);
    assert.equal(again.statusCode, 200);
    assert.equal(again.json<{ campaign: Campaign }>().campaign.archived, true);
    assert.deepEqual((await row(id))?.archived_at, first, "the first time stays");
    assert.deepEqual(campaignLines(from), [{ msg: "campaign archived", level: 30, campaignId: id, accountId: dm.id }]);
  });

  test("reopen clears it, so the name changes again, and reopening an open campaign changes nothing and logs nothing", async () => {
    const [dm, other] = [await member(), await member()];
    const id = await seeded(
      [
        [dm, "dm"],
        [other, "dm"],
      ],
      { archived: true },
    );
    const from = log.lines.length;
    // Any DM reopens it, not only the one who archived it.
    const res = await reopen(other, id);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json<{ campaign: Campaign }>().campaign.archived, false);
    assert.equal((await row(id))?.archived_at, null);
    const again = await reopen(dm, id);
    assert.equal(again.statusCode, 200);
    assert.equal(again.json<{ campaign: Campaign }>().campaign.archived, false);
    const name = canaryName();
    assert.equal((await rename(dm, id, name)).statusCode, 200);
    assert.deepEqual(campaignLines(from), [
      { msg: "campaign reopened", level: 30, campaignId: id, accountId: other.id },
      { msg: "campaign renamed", level: 30, campaignId: id, accountId: dm.id },
    ]);
  });
});

/** A live invite of the campaign, and a sign-up link that carries it, as the owner, since invites arrive in a later commit. */
async function inviteWithLink(campaignId: string, by: Who): Promise<{ invite: string; link: Buffer }> {
  const invite = randomUUID();
  await owner.query("insert into campaign_invites (id, campaign_id, created_by, role, token_hash, max_uses, expires_at) values ($1, $2, $3, 'player', $4, 6, now() + interval '7 days')", [invite, campaignId, by.id, randomBytes(32)]);
  const link = randomBytes(32);
  await owner.query("insert into email_tokens (token_hash, purpose, email, campaign_invite_id, expires_at) values ($1, 'signup', $2, $3, now() + interval '1 day')", [link, `invited-${randomUUID().slice(0, 8)}@example.com`, invite]);
  return { invite, link };
}

describe("delete", () => {
  test("a name that is not the campaign's answers 400 name_mismatch, with nothing deleted and nothing logged", async () => {
    const dm = await member();
    const name = canaryName("Caf\u00e9 of Vel");
    const id = await seeded([[dm, "dm"]], { name });
    const from = log.lines.length;
    for (const typed of ["", name.toLowerCase(), name.toUpperCase(), name.slice(0, -1), `${name}.`, name.replace(" ", "  "), name.replace(" ", "\u00a0"), name.replace("\u00e9", "e"), `\u200b${name}`]) {
      const res = await remove(dm, id, typed);
      assert.equal(res.statusCode, 400, JSON.stringify(typed));
      assert.deepEqual(res.json(), { error: "name_mismatch" });
    }
    assert.deepEqual(await row(id), { name, archived_at: null });
    assert.equal(await ownerCount("select 1 from campaign_members where campaign_id = $1", [id]), 1);
    assert.deepEqual(campaignLines(from), []);
  });

  test("a name typed as the admin command prints it, escapes and all, answers 400 name_mismatch, since only the owner's command takes that form", async () => {
    const dm = await member();
    // A private-use character, which the app takes in a name and the admin command prints as an escape.
    const name = canaryName("Gold\ue000 Road");
    const id = await seeded([[dm, "dm"]], { name });
    const from = log.lines.length;
    const res = await remove(dm, id, name.replace("\ue000", "\\u{e000}"));
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: "name_mismatch" });
    assert.deepEqual(await row(id), { name, archived_at: null });
    assert.deepEqual(campaignLines(from), []);
    assert.equal((await remove(dm, id, name)).statusCode, 204, "the name as stored deletes it");
    assert.equal(await row(id), undefined);
  });

  test("the name typed with spaces around it, or decomposed, deletes it, and the cascade leaves no row of it anywhere", async () => {
    const [dm, player, viewer] = [await member(), await member(), await member()];
    const name = canaryName("Caf\u00e9 of Vel");
    const id = await seeded(
      [
        [dm, "dm"],
        [player, "player"],
        [viewer, "viewer"],
      ],
      { name },
    );
    const kept = await seeded([
      [player, "dm"],
      [dm, "viewer"],
    ]);
    const mine = await inviteWithLink(id, dm);
    const theirs = await inviteWithLink(kept, player);
    const from = log.lines.length;
    const res = await remove(dm, id, `  ${name.replace("\u00e9", "e\u0301")}\t`);
    assert.equal(res.statusCode, 204, res.body);
    assert.equal(res.body, "");
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(await row(id), undefined);
    assert.equal(await ownerCount("select 1 from campaign_members where campaign_id = $1", [id]), 0);
    assert.equal(await ownerCount("select 1 from campaign_invites where campaign_id = $1 or id = $2", [id, mine.invite]), 0);
    assert.equal(await ownerCount("select 1 from email_tokens where token_hash = $1 or campaign_invite_id = $2", [mine.link, mine.invite]), 0);
    // Nothing of any other campaign goes, and every member keeps their account.
    assert.equal(await ownerCount("select 1 from campaign_members where campaign_id = $1", [kept]), 2);
    assert.equal(await ownerCount("select 1 from campaign_invites where id = $1", [theirs.invite]), 1);
    assert.equal(await ownerCount("select 1 from email_tokens where token_hash = $1", [theirs.link]), 1);
    assert.equal(await ownerCount("select 1 from users where id = any($1::uuid[])", [[dm.id, player.id, viewer.id]]), 3);
    for (const who of [dm, player, viewer]) {
      const gone = await call("GET", `/api/campaigns/${id}`, who);
      assert.equal(gone.statusCode, 404);
      assert.ok(!(await call("GET", "/api/campaigns", who)).json<{ campaigns: CampaignListing[] }>().campaigns.some((c) => c.id === id));
    }
    assert.deepEqual(campaignLines(from), [{ msg: "campaign deleted", level: 30, campaignId: id, accountId: dm.id }]);
    // A second deletion finds no campaign.
    assert.equal((await remove(dm, id, name)).statusCode, 404);
  });

  test("an archived campaign is still deleted, by any of its DMs", async () => {
    const [dm, other] = [await member(), await member()];
    const name = canaryName();
    const id = await seeded(
      [
        [dm, "dm"],
        [other, "dm"],
      ],
      { name, archived: true },
    );
    assert.equal((await remove(other, id, name)).statusCode, 204);
    assert.equal(await row(id), undefined);
  });
});

/** Each route of this commit, as a request that would act if it got through, for a campaign first named `name`. */
function routes(name: string): Array<{ what: string; send: (who: Who | null, id: string) => Promise<LightMyRequestResponse> }> {
  return [
    { what: "rename", send: (who, id) => call("POST", `/api/campaigns/${id}/name`, who, { name: `${name} renamed` }) },
    { what: "archive", send: (who, id) => archive(who, id) },
    { what: "reopen", send: (who, id) => reopen(who, id) },
    // The campaign's name as it is when the request goes, so a rename before it leaves the deletion able to act.
    { what: "delete", send: async (who, id) => call("DELETE", `/api/campaigns/${id}`, who, { name: (await row(id))?.name ?? name }) },
  ];
}

describe("every route, every role", () => {
  test("a Player and a Viewer get 403 dm_only, a member of another campaign, a made-up ID and a path that is no ID one 404, and signed out 401, each changing nothing", async () => {
    const [dm, player, viewer, outsider] = [await member(), await member(), await member(), await member()];
    const name = canaryName();
    const id = await seeded(
      [
        [dm, "dm"],
        [player, "player"],
        [viewer, "viewer"],
      ],
      { name },
    );
    await seeded([
      [outsider, "dm"],
      [player, "viewer"],
    ]);
    const from = log.lines.length;
    for (const route of routes(name)) {
      for (const who of [player, viewer]) {
        const res = await route.send(who, id);
        assert.equal(res.statusCode, 403, route.what);
        assert.deepEqual(res.json(), { error: "dm_only" });
      }
      const refusals = [await route.send(outsider, id), await route.send(dm, randomUUID()), await route.send(dm, "not-a-campaign"), await route.send(dm, "new")];
      const shapes = refusals.map((r) => {
        const headers = { ...r.headers };
        delete headers.date;
        return { status: r.statusCode, body: r.body, headers };
      });
      for (const shape of shapes) assert.deepEqual(shape, shapes[0], route.what);
      assert.equal(shapes[0]!.status, 404, route.what);
      assert.deepEqual(JSON.parse(shapes[0]!.body), { error: "not_found" });
      for (const who of [null, { id: dm.id, cookie: "not-a-session" }]) {
        const res = await route.send(who, id);
        assert.equal(res.statusCode, 401, route.what);
        assert.deepEqual(res.json(), { error: "no_session" });
      }
    }
    assert.deepEqual(await row(id), { name, archived_at: null });
    assert.equal(await ownerCount("select 1 from campaign_members where campaign_id = $1", [id]), 3);
    assert.deepEqual(campaignLines(from), []);
    // The same requests, from the DM, act.
    for (const route of routes(name)) assert.ok((await route.send(dm, id)).statusCode < 300, route.what);
    assert.equal(await row(id), undefined);
  });
});

describe("other campaigns' IDs", () => {
  test("a DM of two campaigns changes only the one in the path, and the other's name does not delete it", async () => {
    const [dm, player] = [await member(), await member()];
    const oneName = canaryName();
    const twoName = canaryName();
    const one = await seeded([[dm, "dm"]], { name: oneName });
    const two = await seeded(
      [
        [dm, "dm"],
        [player, "player"],
      ],
      { name: twoName },
    );
    const mismatch = await remove(dm, one, twoName);
    assert.equal(mismatch.statusCode, 400);
    assert.deepEqual(mismatch.json(), { error: "name_mismatch" });
    assert.equal((await rename(dm, one, canaryName())).statusCode, 200);
    assert.equal((await archive(dm, one)).statusCode, 200);
    assert.deepEqual(await row(two), { name: twoName, archived_at: null });
    assert.equal((await reopen(dm, one)).statusCode, 200);
    assert.equal((await archive(dm, two)).statusCode, 200);
    assert.equal((await row(one))?.archived_at, null);
    const oneNow = (await row(one))!.name;
    assert.equal((await remove(dm, one, oneNow)).statusCode, 204);
    assert.equal((await row(two))?.name, twoName);
    assert.equal(await ownerCount("select 1 from campaign_members where campaign_id = $1", [two]), 2);
  });
});

/** Waits until some session of the test's database waits for an advisory lock, as a held campaign lock makes the app's transaction wait. */
async function someoneWaits(): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await owner.query<{ n: number }>("select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())");
    if ((rows[0]?.n ?? 0) >= 1) return;
    if (Date.now() > deadline) throw new Error("nothing waited on the campaign's lock");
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

describe("races under the campaign's lock", () => {
  test("each route waits for the campaign's lock before it changes anything", async () => {
    const dm = await member();
    const name = canaryName();
    const id = await seeded([[dm, "dm"]], { name });
    for (const route of routes(name)) {
      const held = await holdingLock(id);
      let pending: Promise<LightMyRequestResponse> | undefined;
      try {
        pending = route.send(dm, id);
        await someoneWaits();
        await delay(100);
        assert.equal(await settled(pending), false, `${route.what} answered while the lock was held`);
      } finally {
        await held.release();
      }
      assert.ok((await pending!).statusCode < 300, route.what);
    }
  });

  test("an account that is no member, and a Player, are refused at once, without waiting on the campaign's lock", async () => {
    const [dm, player, outsider] = [await member(), await member(), await member()];
    const name = canaryName();
    const id = await seeded(
      [
        [dm, "dm"],
        [player, "player"],
      ],
      { name },
    );
    await seeded([[outsider, "dm"]]);
    const held = await holdingLock(id);
    const waiting: Array<Promise<unknown>> = [];
    // The answer, or null when none came within 2 seconds, so a request that waits on the lock fails rather than hangs.
    const soon = (sent: Promise<LightMyRequestResponse>) => {
      waiting.push(sent);
      return Promise.race([sent.then((res) => res.statusCode), delay(2_000).then(() => null)]);
    };
    try {
      for (const route of routes(name)) {
        assert.equal(await soon(route.send(outsider, id)), 404, route.what);
        assert.equal(await soon(route.send(player, id)), 403, route.what);
      }
    } finally {
      await held.release();
      await Promise.all(waiting);
    }
  });

  test("a rename that waited while another DM archived answers 409 campaign_archived, and the name stays", async () => {
    const [dm, other] = [await member(), await member()];
    const name = canaryName();
    const id = await seeded(
      [
        [dm, "dm"],
        [other, "dm"],
      ],
      { name },
    );
    const held = await holdingLock(id, (c) => c.query("update campaigns set archived_at = now() where id = $1", [id]));
    let pending: Promise<LightMyRequestResponse> | undefined;
    try {
      pending = rename(dm, id, canaryName());
      await someoneWaits();
    } finally {
      await held.release();
    }
    const res = await pending!;
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual(res.json(), { error: "campaign_archived" });
    assert.equal((await row(id))?.name, name);
  });

  test("a deletion that waited while the campaign was renamed compares with the new name, so the old one answers name_mismatch", async () => {
    const dm = await member();
    const name = canaryName();
    const id = await seeded([[dm, "dm"]], { name });
    const held = await holdingLock(id, (c) => c.query("update campaigns set name = $2 where id = $1", [id, canaryName()]));
    let pending: Promise<LightMyRequestResponse> | undefined;
    try {
      pending = remove(dm, id, name);
      await someoneWaits();
    } finally {
      await held.release();
    }
    const res = await pending!;
    assert.equal(res.statusCode, 400, res.body);
    assert.deepEqual(res.json(), { error: "name_mismatch" });
    assert.ok(await row(id));
  });

  test("an archive, a reopen and a rename that waited while the campaign was deleted answer 404 not_found", async () => {
    const dm = await member();
    for (const what of ["archive", "reopen", "rename"] as const) {
      const id = await seeded([[dm, "dm"]]);
      const held = await holdingLock(id, (c) => c.query("delete from campaigns where id = $1", [id]));
      let pending: Promise<LightMyRequestResponse> | undefined;
      try {
        pending = what === "archive" ? archive(dm, id) : what === "reopen" ? reopen(dm, id) : rename(dm, id, canaryName());
        await someoneWaits();
      } finally {
        await held.release();
      }
      const res = await pending!;
      assert.equal(res.statusCode, 404, `${what}: ${res.body}`);
      assert.deepEqual(res.json(), { error: "not_found" });
    }
  });

  test("a DM made a Player while the request waited is refused 403 dm_only, so the role is read again under the lock", async () => {
    const [dm, other] = [await member(), await member()];
    const name = canaryName();
    for (const route of routes(name)) {
      const id = await seeded(
        [
          [dm, "dm"],
          [other, "dm"],
        ],
        { name },
      );
      const held = await holdingLock(id, (c) => c.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [id, dm.id]));
      let pending: Promise<LightMyRequestResponse> | undefined;
      try {
        pending = route.send(dm, id);
        await someoneWaits();
      } finally {
        await held.release();
      }
      const res = await pending!;
      assert.equal(res.statusCode, 403, `${route.what}: ${res.body}`);
      assert.deepEqual(res.json(), { error: "dm_only" });
      assert.deepEqual(await row(id), { name, archived_at: null });
    }
  });

  test("the routes at once against each other: a rename racing an archive is refused only when the archive ran first, and a deletion racing a reopen leaves no campaign", async () => {
    const [dm, other] = [await member(), await member()];
    for (let i = 0; i < 20; i++) {
      const name = canaryName();
      const id = await seeded(
        [
          [dm, "dm"],
          [other, "dm"],
        ],
        { name },
      );
      const renamedTo = canaryName();
      const [renamed, archived] = await Promise.all([rename(dm, id, renamedTo), archive(other, id)]);
      assert.equal(archived.statusCode, 200);
      if (renamed.statusCode === 200) {
        // The rename ran first, on an open campaign.
        assert.equal(renamed.json<{ campaign: Campaign }>().campaign.archived, false);
        assert.deepEqual(await row(id).then((r) => r?.name), renamedTo);
      } else {
        assert.equal(renamed.statusCode, 409);
        assert.equal((await row(id))?.name, name);
      }
      const [deleted, again] = await Promise.all([remove(dm, id, (await row(id))!.name), reopen(other, id)]);
      if (deleted.statusCode === 204) assert.ok([200, 404].includes(again.statusCode), `${again.statusCode}`);
      else assert.fail(`${deleted.statusCode} ${deleted.body}`);
      assert.equal(await row(id), undefined);
    }
  });
});

describe("personal data and the log", () => {
  test("no answer of these routes, to any role, holds an email address", () => {
    assert.ok(answers.length > 50, "the tests above answered");
    for (const body of answers) {
      for (const address of addresses) assert.ok(!body.includes(address), `an address reached an answer: ${address.slice(0, 12)}`);
      assert.ok(!/@example\.com/.test(body), "an address reached an answer");
    }
  });

  test("no address, display name, campaign name, typed name or session token reaches the log", () => {
    assert.ok(canaries.length > 50);
    for (const canary of canaries) {
      // Short typed names such as "" or "Vel" say nothing, and turn up in any log.
      if (canary.trim().length < 8) continue;
      assert.ok(!log.text.includes(canary), `a canary reached the log: ${canary.slice(0, 10)}`);
    }
  });
});
