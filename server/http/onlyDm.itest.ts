import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { deleteAccount } from "../accounts/deleteAccount.ts";
import { mintResetLink } from "../accounts/emailLinks.ts";
import { buildApp } from "../app.ts";
import { withTx } from "../auth/tx.ts";
import { keepsADmViolation } from "../campaigns/membership.ts";
import { lockCampaign, withScope } from "../campaigns/scope.ts";
import { loadConfig } from "../config.ts";
import { accountWithPassword, freshIp, latch, ownerPool, pageSession, prepareTestDatabase, recordingPool, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * **Delete account**'s campaign rule (docs/design/m2-campaigns.md,
 * sections 5.6 and 5.8, and section 12's Delete account and Races rows):
 * the only DM of a campaign is refused before the current password and
 * again under the deletion's locks, every campaign the account is a member
 * of is locked first, a member set that grows between the two reads tries
 * once more and then answers `429 busy`, and `campaign_keeps_a_dm` keeps
 * a DM on Appendix A's schedule with the locks and without them. Races are
 * arranged with row and advisory locks held as the owner, which the app's
 * own transactions wait on.
 */

const PASSWORD = "otter-lantern-maple-harbor-kettle";
const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** The same app over a pool that records each statement's text, to count a deletion's attempts. */
let recorded: FastifyInstance;
const statements: string[] = [];
const hasher = new TestHasher();
const log = new LogCapture();
const canaries: string[] = [PASSWORD];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  const config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE });
  app = await buildApp({ config, pool, log, dist: null, hasher });
  recorded = await buildApp({ config, pool: recordingPool(pool, statements), log, dist: null, hasher });
});

after(async () => {
  await Promise.all([app?.close(), recorded?.close()]);
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; email: string; cookie: string };

async function account(): Promise<Who> {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  canaries.push(email, displayName);
  const id = await accountWithPassword(pool, hasher, { email, password: PASSWORD, displayName });
  const res = await app.inject({ method: "POST", url: "/api/sign-in", remoteAddress: freshIp(), headers: SAME_ORIGIN, payload: JSON.stringify({ email, password: PASSWORD }) });
  assert.equal(res.statusCode, 200, res.body);
  const cookie = res.cookies.find((c) => c.name === "hoard")!.value;
  canaries.push(cookie);
  return { id, email, cookie };
}

async function campaign(name: string, members: Array<[string, "dm" | "player" | "viewer"]>, q: pg.Pool | pg.PoolClient = owner): Promise<string> {
  const id = randomUUID();
  canaries.push(name);
  await q.query("insert into campaigns (id, name, created_by) values ($1, $2, $3)", [id, name, members[0]?.[0] ?? null]);
  for (const [who, role] of members) await q.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who, role]);
  return id;
}

async function deleting(who: Who, password = PASSWORD, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  return on.inject({ method: "DELETE", url: "/api/account", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, cookie: `hoard=${who.cookie}`, ...(await pageSession(owner, who.cookie)) }, payload: JSON.stringify({ password }) });
}

async function exists(accountId: string): Promise<boolean> {
  return (await owner.query("select 1 from users where id = $1", [accountId])).rowCount === 1;
}

async function roles(campaignId: string): Promise<Record<string, string>> {
  const { rows } = await owner.query<{ account_id: string; role: string }>("select account_id, role from campaign_members where campaign_id = $1", [campaignId]);
  return Object.fromEntries(rows.map((r) => [r.account_id, r.role]));
}

/** Waits until some session of the test's database waits on a lock, as a held row or advisory lock makes the app's transaction wait. */
async function someoneWaits(kind: "Lock" | "advisory" = "Lock", at = 1): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } =
      kind === "advisory"
        ? await owner.query<{ n: number }>("select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())")
        : await owner.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
    if ((rows[0]?.n ?? 0) >= at) return;
    if (Date.now() > deadline) throw new Error(`nothing waited on a ${kind} lock`);
    await delay(10);
  }
}

/** A transaction as the owner, held open until `release()`, after `fn` has run in it. */
async function holding(fn: (c: pg.PoolClient) => Promise<unknown>): Promise<{ release: () => Promise<void> }> {
  const client = await owner.connect();
  await client.query("begin");
  try {
    await fn(client);
  } catch (err) {
    await client.query("rollback");
    client.release();
    throw err;
  }
  let open = true;
  return {
    // Once only, since a released client may already be another borrower's.
    release: async () => {
      if (!open) return;
      open = false;
      await client.query("commit");
      client.release();
    },
  };
}

describe("the only DM of a campaign", () => {
  test("is refused before the current password, naming each campaign it alone runs, a solo one included, and nothing changes", async () => {
    const a = await account();
    const b = await account();
    const solo = await campaign("Solo of Vel", [[a.id, "dm"]]);
    const shared = await campaign("Lanterns of Vel", [[a.id, "dm"], [b.id, "player"]]);
    await campaign("Co-run", [[a.id, "dm"], [b.id, "dm"]]);
    await campaign("Played", [[b.id, "dm"], [a.id, "player"]]);
    const verifies = hasher.verifies;
    for (const password of ["not-the-password-at-all", PASSWORD]) {
      const res = await deleting(a, password);
      assert.equal(res.statusCode, 409);
      assert.deepEqual(res.json(), {
        error: "only_dm",
        campaigns: [
          { id: shared, name: "Lanterns of Vel" },
          { id: solo, name: "Solo of Vel" },
        ],
      });
    }
    assert.equal(hasher.verifies, verifies, "no password was checked");
    assert.equal((await owner.query("select 1 from rate_events where key like $1", [`reauth%${a.id}`])).rowCount, 0, "and no check was counted");
    assert.equal(await exists(a.id), true);
    assert.equal((await app.inject({ url: "/api/account", headers: { cookie: `hoard=${a.cookie}` } })).statusCode, 200);
  });

  test("deletes once each campaign is handed on or deleted, and every campaign it was in keeps its DM", async () => {
    const a = await account();
    const b = await account();
    const solo = await campaign("Solo", [[a.id, "dm"]]);
    const shared = await campaign("Shared", [[a.id, "dm"], [b.id, "player"]]);
    const coRun = await campaign("Co-run", [[a.id, "dm"], [b.id, "dm"]]);
    const played = await campaign("Played", [[b.id, "dm"], [a.id, "viewer"]]);
    await owner.query("update campaign_members set role = 'dm' where campaign_id = $1 and account_id = $2", [shared, b.id]);
    await owner.query("delete from campaigns where id = $1", [solo]);
    const res = await deleting(a);
    assert.equal(res.statusCode, 204, res.body);
    assert.equal(await exists(a.id), false);
    for (const id of [shared, coRun, played]) assert.deepEqual(await roles(id), { [b.id]: "dm" });
  });

  test("is read again under the locks: a co-DM who steps down during the password check leaves the account the only DM, and nothing is deleted", async () => {
    const a = await account();
    const b = await account();
    const both = await campaign("Both run it", [[a.id, "dm"], [b.id, "dm"]]);
    const held = latch();
    hasher.hold = held.wait;
    let pending: Promise<LightMyRequestResponse>;
    statements.length = 0;
    try {
      const before = hasher.verifies;
      pending = deleting(a, PASSWORD, recorded);
      while (hasher.verifies === before) await delay(5);
      // B steps down as a DM does, under the campaign's lock.
      await withScope(pool, { account: b.id, campaign: both }, async (tx) => {
        await lockCampaign(tx, both);
        await tx.query("update campaign_members set role = 'player' where account_id = $1", [b.id]);
      });
    } finally {
      hasher.hold = null;
      held.open();
    }
    const res = await pending;
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "only_dm", campaigns: [{ id: both, name: "Both run it" }] });
    // Refused by the route's own check under the locks, before any deletion was tried, not by the trigger after one.
    assert.equal(statements.filter((text) => /delete from users/.test(text)).length, 0);
    assert.equal(await exists(a.id), true);
  });
});

describe("the deletion's locks", () => {
  test("every campaign the account is a member of, in any role, is locked until the deletion ends, so a promotion waits, and the campaign keeps its DM (Appendix A, with the locks)", async () => {
    const a = await account();
    const b = await account();
    const c = await campaign("Where A plays", [[b.id, "dm"], [a.id, "player"]]);
    const watched = await campaign("Where A watches", [[b.id, "dm"], [a.id, "viewer"]]);
    const unrelated = await campaign("Not A's", [[b.id, "dm"]]);
    await withTx(pool, (tx) => mintResetLink(tx, a.id, 30));
    // The deletion stops at its link's delete, after its locks, while this holds the link's row.
    const link = await holding((client) => client.query("select 1 from email_tokens where email = $1 for update", [a.email]));
    const pending = deleting(a);
    await someoneWaits();
    // A lock for its own statement only, which ends with it.
    const free = async (id: string) => (await owner.query<{ got: boolean }>("select pg_try_advisory_xact_lock(hoard_campaign_lock($1)) as got", [id])).rows[0]!.got;
    try {
      assert.deepEqual([await free(c), await free(watched)], [false, false], "both of A's campaigns are locked");
      assert.equal(await free(unrelated), true, "another campaign is not");
      // B makes A a DM, as Make DM will, under the campaign's lock, which waits.
      let promoted = false;
      const promotion = withScope(pool, { account: b.id, campaign: c }, async (tx) => {
        await lockCampaign(tx, c);
        const changed = await tx.query("update campaign_members set role = 'dm' where account_id = $1", [a.id]);
        promoted = true;
        return changed.rowCount;
      });
      await someoneWaits("advisory");
      await delay(100);
      assert.equal(promoted, false, "the promotion waits for the deletion");
      await link.release();
      assert.equal((await pending).statusCode, 204);
      assert.equal(await promotion, 0, "the promotion then finds no one to promote");
    } finally {
      await link.release();
    }
    // B stepping down now would leave no DM, which the trigger refuses.
    await assert.rejects(
      withScope(pool, { account: b.id, campaign: c }, (tx) => tx.query("update campaign_members set role = 'player' where account_id = $1", [b.id])),
      keepsADmViolation,
    );
    assert.deepEqual(await roles(c), { [b.id]: "dm" });
  });

  test("without the route's locks the trigger still keeps a DM: a promotion before the deletion, then a step-down after it, is refused (Appendix A)", async () => {
    const a = await account();
    const b = await account();
    const c = await campaign("Appendix A", [[b.id, "dm"], [a.id, "player"]]);
    // The deletion reads A as a Player and stays open, taking no campaign lock.
    const read = latch();
    const go = latch();
    const deleted = latch();
    const finish = latch();
    const deletion = withScope(pool, { account: a.id }, async (tx) => {
      const { rows } = await tx.query<{ role: string }>("select role from campaign_members where account_id = $1", [a.id]);
      assert.deepEqual(rows, [{ role: "player" }]);
      read.open();
      await go.wait;
      await deleteAccount(tx, a.id, { by: "self", log: { info: () => undefined } });
      deleted.open();
      await finish.wait;
    });
    await read.wait;
    await withScope(pool, { account: b.id, campaign: c }, async (tx) => {
      await lockCampaign(tx, c);
      await tx.query("update campaign_members set role = 'dm' where account_id = $1", [a.id]);
    });
    go.open();
    await deleted.wait;
    // A's DM row is gone with A, but uncommitted, and B steps down meanwhile.
    const stepDown = withScope(pool, { account: b.id, campaign: c }, (tx) => tx.query("update campaign_members set role = 'player' where account_id = $1", [b.id]));
    const outcome = stepDown.then(
      () => "stepped down",
      (err: unknown) => (keepsADmViolation(err) ? "refused" : `failed: ${String(err)}`),
    );
    await someoneWaits("advisory");
    finish.open();
    await deletion;
    assert.equal(await outcome, "refused", "the trigger waited for the deletion's commit, then read");
    assert.deepEqual(await roles(c), { [b.id]: "dm" });
  });

  test("a campaign joined between the deletion's two reads rolls it back, and the second try names it", async () => {
    const a = await account();
    const b = await account();
    // An insert naming A holds a key share of A's row until it commits, so the deletion's row lock waits.
    let joined = "";
    const join = await holding(async (client) => {
      joined = await campaign("Joined late", [[a.id, "dm"], [b.id, "player"]], client);
    });
    statements.length = 0;
    const pending = deleting(a, PASSWORD, recorded);
    try {
      await someoneWaits();
    } finally {
      await join.release();
    }
    const res = await pending;
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual(res.json(), { error: "only_dm", campaigns: [{ id: joined, name: "Joined late" }] });
    const reads = statements.filter((s) => s.includes("select campaign_id as id from campaign_members")).length;
    // The hold's read, before it takes the campaigns' executors (docs/design/m5-coediting.md, section 5.9), then the transaction's two.
    assert.equal(reads, 6, "three reads in each of two tries");
    assert.equal(await exists(a.id), true);
  });

  test("a member set that grows again on the second try answers 429 busy, and deletes nothing", async () => {
    const a = await account();
    const b = await account();
    let first = "";
    // A as a Viewer: a Player's insert takes the campaign's lock (campaign_member_waits), which the blocker below waits
    // for, while a Viewer's holds only the key share of A's row the deletion waits on.
    const join = await holding(async (client) => {
      first = await campaign("First late join", [[b.id, "dm"], [a.id, "viewer"]], client);
    });
    // Holds the first campaign's lock, so the second try waits on it after its first read.
    const blocker = await holding((client) => client.query("select pg_advisory_xact_lock(hoard_campaign_lock($1))", [first]));
    const pending = deleting(a);
    try {
      await someoneWaits();
      await join.release();
      await someoneWaits("advisory");
      await campaign("Second late join", [[b.id, "dm"], [a.id, "viewer"]]);
    } finally {
      await join.release();
      await blocker.release();
    }
    const res = await pending;
    assert.equal(res.statusCode, 429, res.body);
    assert.deepEqual(res.json(), { error: "busy" });
    assert.equal(res.headers["retry-after"], "2");
    assert.equal(await exists(a.id), true);
  });
});

describe("the log", () => {
  test("no password, address, display name, campaign name or token reaches it", () => {
    for (const canary of canaries) assert.ok(!log.text.includes(canary), `a canary reached the log: ${canary.slice(0, 10)}`);
  });
});
