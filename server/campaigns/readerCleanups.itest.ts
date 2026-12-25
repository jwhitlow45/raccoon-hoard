import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import type pg from "pg";
import { PAGE_SESSION_HEADER, type Page } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { deleteAccount } from "../accounts/deleteAccount.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx, type Queryable } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { asShown } from "../fixtures/asShown.ts";
import { insertAccount, freshIp, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { seedInvite } from "./fixtures.ts";
import { lockForDeletion } from "./membership.ts";
import { CLEANUP_BATCH, ReaderCleanups, readerCleanupsOf } from "./readerCleanups.ts";
import { projectWhoKnows, WHO_KNOWS_SQL } from "../pages/project.ts";
import { withScope } from "./scope.ts";

/*
 * A leave in two steps (docs/design/m4-audiences.md, section 2,
 * D-261223-44): the leave's own call of `hoard_clean_readers()`, the batches
 * after its commit, the wait a rejoin meets while a cleanup is open, an
 * account's deletion, which only opens its cleanups, the races of rules 3
 * and 9 on two connections, each with the second already waiting on the
 * campaign's lock when the first commits, and every answer read through
 * the current Players while a cleanup is open (rules 4, 7 and 10). Requests
 * run as the app's own role. Campaigns, members and lists are seeded as the
 * owner, and so is a cleanup cut off between batches, whose lists no write
 * of the app's role can make.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** An app whose queue is closed, so what a leave's own transaction did stays to be read. */
let paused: FastifyInstance;
const log = new LogCapture();
const QUIET = { warn: () => undefined, error: () => undefined };

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url, max: 12 });
  owner = ownerPool(db.url);
  const config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE });
  app = await buildApp({ config, pool, log, dist: null });
  paused = await buildApp({ config, pool, log, dist: null });
  await readerCleanupsOf(paused).close();
});

after(async () => {
  await app?.close();
  await paused?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; session: string };
type Role = "dm" | "player" | "viewer";

async function member(name = "Member"): Promise<Who> {
  const id = await insertAccount(pool, { email: `${randomUUID()}@example.com`, displayName: name });
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  return { id, cookie: row.token, session: row.id };
}

async function campaign(members: Array<[Who, Role]>): Promise<string> {
  const id = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Campaign', $2)", [id, members[0]![0].id]);
  for (const [who, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

function call(method: InjectOptions["method"], url: string, who: Who, body?: unknown, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  const headers = { "sec-fetch-site": "same-origin", cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session, ...(body === undefined ? {} : { "content-type": "application/json" }) };
  return on.inject({ method, url, remoteAddress: freshIp(), headers, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
}

const DOC = '{"type":"doc","content":[{"type":"paragraph"}]}';

/**
 * Lists in a campaign naming `readers`, seeded as the owner: pages shared
 * with them, secrets on DM pages of their own, a hundred to a page, and
 * real names, each a DM page of its own, and for each account in `stamps`
 * a deleted secret's stamp on a page of its own, counted in that page's
 * bytes. Answers the stamped pages.
 */
async function lists(c: string, dm: Who, readers: string[], n: { pages?: number; secrets?: number; values?: number; stamps?: string[] }): Promise<string[]> {
  const sorted = [...readers].sort();
  const tag = randomUUID().slice(0, 8);
  if (n.pages) {
    await owner.query(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, readers, created_by, body, text_bytes)
       select gen_random_uuid(), $1, 'person', 'Shared', '{shared}', 'chosen', $3::uuid[], $2, $4, 0 from generate_series(1, $5)`,
      [c, dm.id, sorted, DOC, n.pages],
    );
  }
  if (n.secrets) {
    await owner.query(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body, text_bytes)
       select gen_random_uuid(), $1, 'person', $3, '{holder}', 'dms', $2, $4, 0 from generate_series(1, $5)`,
      [c, dm.id, `Holder ${tag}`, DOC, Math.ceil(n.secrets / 100)],
    );
    await owner.query(
      `insert into page_secrets (campaign_id, page_id, id, audience, readers, body, anchor, at, place)
       select $1, p.id, gen_random_uuid(), 'chosen', $3::uuid[], $4, '\\x01', 0, s.place
         from (select id, row_number() over (order by id) - 1 as k from pages where campaign_id = $1 and title = $2) p
         cross join generate_series(0, 99) as s (place)
        where p.k * 100 + s.place < $5`,
      [c, `Holder ${tag}`, sorted, DOC, n.secrets],
    );
  }
  if (n.values) {
    await owner.query(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body, text_bytes)
       select gen_random_uuid(), $1, 'person', $3, '{alias}', 'party', $2, $4, 0 from generate_series(1, $5)`,
      [c, dm.id, `Alias ${tag}`, DOC, n.values],
    );
    await owner.query(
      `insert into page_true_values (campaign_id, page_id, id, part, value, audience, readers)
       select $1, p.id, gen_random_uuid(), 'title', '"Real name"', 'chosen', $3::uuid[] from pages p where p.campaign_id = $1 and p.title = $2`,
      [c, `Alias ${tag}`, sorted],
    );
  }
  const stamped: string[] = [];
  for (const account of n.stamps ?? []) {
    const { rows } = await owner.query<{ id: string }>(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body, text_bytes)
       values (gen_random_uuid(), $1, 'person', 'Stamped', '{stamped}', 'party', $2, $3, 0) returning id`,
      [c, dm.id, DOC],
    );
    const page = rows[0]!.id;
    await owner.query("insert into secret_stamps (campaign_id, page_id, reader) values ($1, $2, $3)", [c, page, account]);
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
    stamped.push(page);
  }
  return stamped;
}

/** How many rows of the campaign still name the account, by kind. */
async function naming(c: string, account: string): Promise<{ pages: number; secrets: number; values: number; stamps: number }> {
  const { rows } = await owner.query<{ pages: number; secrets: number; values: number; stamps: number }>(
    `select (select count(*) from pages where campaign_id = $1 and $2 = any(readers))::int as pages,
            (select count(*) from page_secrets where campaign_id = $1 and $2 = any(readers))::int as secrets,
            (select count(*) from page_true_values where campaign_id = $1 and $2 = any(readers))::int as values,
            (select count(*) from secret_stamps where campaign_id = $1 and reader = $2)::int as stamps`,
    [c, account],
  );
  return rows[0]!;
}
const total = (n: Awaited<ReturnType<typeof naming>>) => n.pages + n.secrets + n.values + n.stamps;
const NONE = { pages: 0, secrets: 0, values: 0, stamps: 0 };

/** One call of the cleanup in a transaction of its own, as the queue makes it, and its answer. */
async function cleanOnce(c: string, account: string): Promise<{ taken: number; left_open: boolean }> {
  return (await withTx(pool, (tx) => tx.query<{ taken: number; left_open: boolean }>("select taken, left_open from hoard_clean_readers($1, $2)", [c, account]))).rows[0]!;
}

async function isOpen(c: string, account: string): Promise<boolean> {
  return (await owner.query("select 1 from reader_cleanups where campaign_id = $1 and account_id = $2", [c, account])).rowCount === 1;
}

/** Runs the cleanups of these accounts in a campaign to their end, as the app's queue does after a commit. */
async function cleanUp(c: string, accounts: string[]): Promise<void> {
  const cleanups = new ReaderCleanups({ pool, log: QUIET, pauseMs: 0 });
  cleanups.after(c, accounts);
  await cleanups.drained();
}

/** The account leaves the campaign as the app's role in its own scope, with no route around it, so the trigger alone acts. */
async function leaveBySql(c: string, account: string): Promise<void> {
  await withScope(pool, { account, campaign: c }, (tx) => tx.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [c, account]));
}

/** Resolves once the backend `pid` waits for a lock it was not granted, so the test knows the order of the two connections. */
async function waitsOnLock(pid: number): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if ((await owner.query("select 1 from pg_locks where pid = $1 and not granted", [pid])).rowCount! > 0) return;
    await delay(10);
  }
  throw new Error(`backend ${pid} never waited on a lock`);
}

/** Resolves once some backend waits on a campaign's lock, for a request whose backend the test cannot name. */
async function someoneWaitsOnAdvisory(): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if ((await owner.query("select 1 from pg_locks where locktype = 'advisory' and not granted")).rowCount! > 0) return;
    await delay(10);
  }
  throw new Error("nobody waited on a campaign's lock");
}

/** Resolves once a backend of this database waits on a row another transaction holds, for a request whose backend the test cannot name. */
async function someoneWaitsOnRow(): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const waiting = await owner.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event in ('transactionid', 'tuple')");
    if (waiting.rowCount! > 0) return;
    await delay(10);
  }
  throw new Error("nobody waited on a row");
}

/**
 * Puts `account` back into these rows' lists, its row open, as a cleanup
 * cut off between batches leaves them. The checks that refuse a name of
 * somebody who is no Player are off for this alone, since no write of the
 * app's role makes such a list.
 */
async function cutOff(c: string, account: string, rows: { pages?: string[]; secrets?: string[]; values?: string[] }): Promise<void> {
  await withTx(owner, async (tx) => {
    for (const [table, ids] of [
      ["pages", rows.pages],
      ["page_secrets", rows.secrets],
      ["page_true_values", rows.values],
    ] as const) {
      if (!ids?.length) continue;
      await tx.query(`alter table ${table} disable trigger ${table}_readers_players`);
      await tx.query(`update ${table} set audience = 'chosen', readers = array(select distinct r from unnest(readers || $2::uuid) r order by r) where id = any($1::uuid[])`, [ids, account]);
      await tx.query(`alter table ${table} enable trigger ${table}_readers_players`);
    }
    await tx.query("insert into reader_cleanups (campaign_id, account_id) values ($1, $2) on conflict do nothing", [c, account]);
  });
}

describe("a leave in two steps (D-261223-44)", () => {
  test("hoard_clean_readers() refuses a missing campaign or account and a preview by raising, never answering 0, hoard_open_reader_cleanups() answers nothing in a preview, and the app's role reads no reader_cleanups row", async () => {
    const [dm, l] = [await member(), await member()];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
    ]);
    await owner.query("insert into reader_cleanups (campaign_id, account_id) values ($1, $2)", [c, l.id]);
    const refused = (err: { code?: string }) => err.code === "42501";
    for (const args of [
      [null, l.id],
      [c, null],
    ]) {
      await assert.rejects(
        withTx(pool, (tx) => tx.query("select hoard_clean_readers($1, $2)", args)),
        refused,
      );
    }
    const inPreview = (preview: string, sql: string) =>
      withScope(pool, { account: dm.id, campaign: c }, async (tx) => {
        await tx.query("select set_config('hoard.preview', $1, true)", [preview]);
        return (await tx.query(sql, [c, l.id])).rows;
      });
    for (const preview of ["party", l.id]) {
      await assert.rejects(inPreview(preview, "select hoard_clean_readers($1, $2)"), refused, `a call in a preview of ${preview}`);
      assert.deepEqual(await inPreview(preview, "select campaign_id from hoard_open_reader_cleanups() where $1::uuid is not null and $2::uuid is not null"), [], `the open cleanups in a preview of ${preview}`);
    }
    assert.ok(await isOpen(c, l.id), "no call in a preview ended it");
    const open = (await withTx(pool, (tx) => tx.query<{ campaign_id: string; account_id: string }>("select campaign_id, account_id from hoard_open_reader_cleanups()"))).rows;
    assert.ok(open.some((r) => r.campaign_id === c && r.account_id === l.id));
    await assert.rejects(
      withTx(pool, (tx) => tx.query("select * from reader_cleanups")),
      refused,
    );
  });

  test("a leave of under 2,000 rows takes the Player out of every list and their stamps in its own transaction, opens no cleanup anyone sees, writes no history and no time, and puts hoard.forgetting back", async () => {
    const [dm, l, y] = [await member(), await member(), await member()];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
      [y, "player"],
    ]);
    await lists(c, dm, [l.id, y.id], { pages: 3, secrets: 3 });
    const [stamped] = await lists(c, dm, [l.id], { secrets: 2, values: 2, stamps: [l.id] });
    const bytes = async (page: string | undefined) => (await owner.query<{ text_bytes: number }>("select text_bytes from pages where id = $1", [page])).rows[0]!.text_bytes;
    const stampedBytes = await bytes(stamped);
    const times = async () => (await owner.query("select id, updated_at from pages where campaign_id = $1 union all select id, updated_at from page_secrets where campaign_id = $1 order by 1", [c])).rows;
    const timesBefore = await times();
    const history = async () => (await owner.query<{ n: number }>("select count(*)::int as n from reveals where campaign_id = $1", [c])).rows[0]!.n;
    const historyBefore = await history();
    const res = await call("POST", `/api/campaigns/${c}/leave`, l, {}, paused);
    assert.equal(res.statusCode, 204, res.body);
    assert.deepEqual(await naming(c, l.id), NONE, "the leave's own call took every row");
    assert.equal(await isOpen(c, l.id), false);
    assert.equal((await naming(c, y.id)).secrets, 3, "the other Player stays");
    assert.deepEqual((await owner.query("select distinct audience from page_secrets where campaign_id = $1 and not $2 = any(readers)", [c, y.id])).rows, [{ audience: "dms" }], "an emptied list is the DMs'");
    assert.deepEqual(await times(), timesBefore, "no time moved");
    assert.equal(await history(), historyBefore, "no history");
    assert.equal(await bytes(stamped), stampedBytes - 64, "a stamp leaves its page's count");
    // The setting the batches pass hoard_check_readers() with goes back before the call returns (rule 7).
    const settings = await withScope(pool, { account: y.id, campaign: c }, async (tx) => {
      await tx.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [c, y.id]);
      return (await tx.query<{ forgetting: string | null }>("select current_setting('hoard.forgetting', true) as forgetting")).rows[0];
    });
    assert.deepEqual(settings, { forgetting: "" });
    assert.deepEqual(await naming(c, y.id), NONE);
  });

  test("a leave past 2,000 rows takes 2,000 in its own transaction and the queue the rest after its commit, in calls of 2,000, each with no history and no time, an emptied list falling back to the DMs", async () => {
    const [dm, l, y] = [await member(), await member(), await member()];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
      [y, "player"],
    ]);
    await lists(c, dm, [l.id, y.id], { pages: 30 });
    const stamped = await lists(c, dm, [l.id], { secrets: 2_100, values: 5, stamps: [l.id] });
    const all = total(await naming(c, l.id));
    assert.equal(all, 30 + 2_100 + 5 + 1);
    const bytesBefore = (await owner.query<{ text_bytes: number }>("select text_bytes from pages where id = $1", [stamped[0]])).rows[0]!.text_bytes;
    const times = async () => (await owner.query("select id, updated_at from pages where campaign_id = $1 union all select id, updated_at from page_secrets where campaign_id = $1 union all select id, updated_at from page_true_values where campaign_id = $1 order by 1", [c])).rows;
    const timesBefore = await times();
    const res = await call("POST", `/api/campaigns/${c}/leave`, l, {}, paused);
    assert.equal(res.statusCode, 204, res.body);
    assert.equal(total(await naming(c, l.id)), all - CLEANUP_BATCH, "one call of 2,000 in the leave's transaction");
    assert.deepEqual((await naming(c, l.id)).pages, 0, "pages first");
    assert.ok(await isOpen(c, l.id));
    // One call as the queue makes it, which takes the rest and ends the cleanup.
    assert.deepEqual(await cleanOnce(c, l.id), { taken: all - CLEANUP_BATCH, left_open: false });
    assert.deepEqual(await naming(c, l.id), NONE);
    assert.equal(await isOpen(c, l.id), false);
    assert.deepEqual(await cleanOnce(c, l.id), { taken: 0, left_open: false }, "a call on an ended cleanup does nothing");
    assert.deepEqual((await owner.query("select distinct audience from page_secrets where campaign_id = $1", [c])).rows, [{ audience: "dms" }]);
    assert.deepEqual((await owner.query("select distinct audience, readers from page_true_values where campaign_id = $1", [c])).rows, [{ audience: "dms", readers: [] }]);
    assert.deepEqual((await owner.query("select distinct readers from pages where campaign_id = $1 and audience = 'chosen'", [c])).rows, [{ readers: [y.id] }]);
    assert.equal((await owner.query<{ text_bytes: number }>("select text_bytes from pages where id = $1", [stamped[0]])).rows[0]!.text_bytes, bytesBefore - 64);
    assert.deepEqual(await times(), timesBefore, "no time moved");
    assert.equal((await owner.query("select 1 from reveals where campaign_id = $1", [c])).rowCount, 0, "no history");
  });

  test("the queue runs a removal's and a demotion's cleanups after their commits, and the leave's own call opens no cleanup for a Viewer or a DM", async () => {
    const [dm, l, r, v] = [await member(), await member(), await member(), await member()];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
      [r, "player"],
      [v, "viewer"],
    ]);
    await lists(c, dm, [l.id], { secrets: 2_050 });
    await lists(c, dm, [r.id], { secrets: 2_050 });
    const demoted = await call("POST", `/api/campaigns/${c}/members/${l.id}/role`, dm, { role: "viewer" });
    assert.equal(demoted.statusCode, 200, demoted.body);
    await readerCleanupsOf(app).drained();
    assert.deepEqual(await naming(c, l.id), NONE);
    assert.equal(await isOpen(c, l.id), false);
    // Only the removal's own commit queues it: the next sweep is an hour off.
    const removed = await call("DELETE", `/api/campaigns/${c}/members/${r.id}`, dm, {});
    assert.equal(removed.statusCode, 204, removed.body);
    await readerCleanupsOf(app).drained();
    assert.deepEqual(await naming(c, r.id), NONE);
    assert.equal(await isOpen(c, r.id), false);
    const viewer = await call("DELETE", `/api/campaigns/${c}/members/${v.id}`, dm, {});
    assert.equal(viewer.statusCode, 204, viewer.body);
    assert.equal((await owner.query("select 1 from reader_cleanups where campaign_id = $1", [c])).rowCount, 0, "no cleanup for a Viewer");
  });

  test("nobody becomes a Player while their cleanup is open: a role change and a rejoin answer 429 busy with Retry-After, saying nothing of why, move the cleanup to the front, and go through once it ends, in no list", async () => {
    const [dm, l, j] = [await member(), await member(), await member()];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
      [j, "player"],
    ]);
    await lists(c, dm, [l.id, j.id], { secrets: 2_100 });
    // Each change on the paused app, so the cleanup stays open until the refused request starts it.
    assert.equal((await call("POST", `/api/campaigns/${c}/members/${l.id}/role`, dm, { role: "viewer" }, paused)).statusCode, 200);
    assert.ok(await isOpen(c, l.id));
    const again = await call("POST", `/api/campaigns/${c}/members/${l.id}/role`, dm, { role: "player" });
    assert.equal(again.statusCode, 429, again.body);
    assert.deepEqual(again.json(), { error: "busy" });
    assert.equal(again.headers["retry-after"], "2");
    await readerCleanupsOf(app).drained();
    assert.equal(await isOpen(c, l.id), false, "the refusal ran the cleanup");
    assert.equal((await call("POST", `/api/campaigns/${c}/members/${l.id}/role`, dm, { role: "player" })).statusCode, 200);
    assert.deepEqual(await naming(c, l.id), NONE, "a Player again in no list");

    assert.equal((await call("POST", `/api/campaigns/${c}/leave`, j, {}, paused)).statusCode, 204);
    assert.ok(await isOpen(c, j.id));
    const invite = await seedInvite(owner, c, dm.id, { role: "player", maxUses: 5 });
    const join = () => call("POST", "/api/campaign-invites/join", j, { invite: invite.token, campaignId: c });
    const refused = await join();
    assert.equal(refused.statusCode, 429, refused.body);
    assert.deepEqual(refused.json(), { error: "busy" });
    assert.equal(refused.headers["retry-after"], "2");
    assert.equal((await owner.query("select 1 from campaign_members where campaign_id = $1 and account_id = $2", [c, j.id])).rowCount, 0);
    await readerCleanupsOf(app).drained();
    const joined = await join();
    assert.equal(joined.statusCode, 200, joined.body);
    assert.deepEqual(await naming(c, j.id), NONE, "a rejoin starts in no list");
  });

  test("a call that finds the account a Player again, which only a write past the wait can make, leaves the cleanup open and its lists as they are, and the queue logs it as an error with both IDs", async () => {
    const [dm, l] = [await member(), await member()];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
    ]);
    await lists(c, dm, [l.id], { secrets: 2_010 });
    assert.equal((await call("POST", `/api/campaigns/${c}/leave`, l, {}, paused)).statusCode, 204);
    await withTx(owner, async (tx) => {
      await tx.query("alter table campaign_members disable trigger campaign_member_waits");
      await tx.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [c, l.id]);
      await tx.query("alter table campaign_members enable trigger campaign_member_waits");
    });
    const lines: Array<{ fields: Record<string, unknown>; msg: string }> = [];
    const cleanups = new ReaderCleanups({ pool, log: { warn: () => undefined, error: (fields, msg) => void lines.push({ fields, msg }) }, pauseMs: 0 });
    cleanups.after(c, [l.id]);
    await cleanups.drained();
    assert.deepEqual(lines, [{ fields: { campaignId: c, accountId: l.id }, msg: "reader cleanup left open: the account is a Player there again" }]);
    assert.ok(await isOpen(c, l.id));
    assert.equal((await naming(c, l.id)).secrets, 10);
  });

  test("an account's deletion opens a cleanup in each campaign and cleans no list itself, however short, and the queue cleans them after its commit, as the sweep does for finish-restore's deletions, which leave no users row", async () => {
    const [dm, l, m] = [await member(), await member(), await member()];
    const big = await campaign([
      [dm, "dm"],
      [l, "player"],
      [m, "player"],
    ]);
    const small = await campaign([
      [dm, "dm"],
      [l, "player"],
    ]);
    await lists(big, dm, [l.id, m.id], { secrets: 2_050 });
    await lists(small, dm, [l.id], { secrets: 5 });
    const locked = await withScope(pool, { account: l.id }, async (tx) => {
      const campaigns = await lockForDeletion(tx, l.id, async () => {
        await tx.query("select 1 from users where id = $1 for update", [l.id]);
      });
      assert.equal(await deleteAccount(tx, l.id, { by: "self", log: { info: () => undefined } }), true);
      return campaigns;
    });
    assert.deepEqual(locked, [big, small].sort());
    assert.equal((await naming(big, l.id)).secrets, 2_050);
    assert.equal((await naming(small, l.id)).secrets, 5, "the deletion cleaned no list, so it held no lock past its commit for one");
    assert.ok((await isOpen(big, l.id)) && (await isOpen(small, l.id)));
    for (const c of locked) await cleanUp(c, [l.id]);
    assert.deepEqual(await naming(big, l.id), NONE);
    assert.deepEqual(await naming(small, l.id), NONE);
    assert.equal((await owner.query("select 1 from reader_cleanups where account_id = $1", [l.id])).rowCount, 0);

    // finish-restore deletes an account by its row, as the owner, whose memberships go with it in the same query.
    await owner.query("delete from users where id = $1", [m.id]);
    assert.equal((await naming(big, m.id)).secrets, 2_050);
    assert.ok(await isOpen(big, m.id));
    const cleanups = new ReaderCleanups({ pool, log: QUIET, pauseMs: 0 });
    await cleanups.sweep();
    await cleanups.drained();
    assert.deepEqual(await naming(big, m.id), NONE);
    assert.equal(await isOpen(big, m.id), false);
  });

  test("a campaign's deletion takes its open cleanups with it", async () => {
    const [dm, l] = [await member(), await member()];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
    ]);
    await lists(c, dm, [l.id], { secrets: 2_010 });
    assert.equal((await call("POST", `/api/campaigns/${c}/leave`, l, {}, paused)).statusCode, 204);
    assert.ok(await isOpen(c, l.id));
    await owner.query("delete from campaigns where id = $1", [c]);
    assert.equal(await isOpen(c, l.id), false);
  });
});

describe("two connections, the second waiting on the campaign's lock when the first commits (rules 3 and 9)", () => {
  /** A campaign whose Player `l` is named in `rows` secrets, and its DM. */
  async function setUp(rows: number) {
    const [dm, l, y] = [await member(), await member(), await member()];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
      [y, "player"],
    ]);
    await lists(c, dm, [l.id], { secrets: rows });
    return { dm, l, y, c };
  }

  /** Runs `first` in a transaction on its own connection and leaves it open until `commit()`. */
  async function holding(q: pg.Pool, first: (client: pg.PoolClient) => Promise<void>) {
    const client = await q.connect();
    await client.query("begin");
    await first(client);
    return {
      commit: async () => {
        await client.query("commit");
        client.release();
      },
    };
  }

  /** Runs `first` in a transaction of the app's role in `account`'s scope in `c`, and keeps it open until `commit()`. */
  async function holdingScope(account: string, c: string, first: (tx: pg.PoolClient) => Promise<void>) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    const done = withScope(pool, { account, campaign: c }, async (tx) => {
      await first(tx);
      ready();
      await held;
    });
    await Promise.race([started, done]);
    return {
      commit: async () => {
        release();
        await done;
      },
    };
  }

  async function pidOf(client: pg.PoolClient): Promise<number> {
    return (await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
  }

  test("a rejoin waiting on the leave's own commit is refused, since the cleanup's row is read after the lock", async () => {
    const { l, c } = await setUp(2_010);
    const leave = await holdingScope(l.id, c, async (tx) => {
      await tx.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [c, l.id]);
    });
    const second = await owner.connect();
    try {
      const pid = await pidOf(second);
      const rejoin = second.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [c, l.id]).then(
        () => "joined",
        (err: { constraint?: string }) => err.constraint,
      );
      await waitsOnLock(pid);
      await leave.commit();
      assert.equal(await rejoin, "campaign_member_waits");
    } finally {
      second.release();
    }
    assert.equal((await naming(c, l.id)).secrets, 10);
  });

  test("a rejoin waiting on the last batch goes through once it commits, since the ended cleanup's row is read after the lock", async () => {
    const { l, c } = await setUp(2_010);
    await leaveBySql(c, l.id);
    const last = await holding(pool, async (tx) => {
      assert.equal((await tx.query<{ taken: number }>("select taken from hoard_clean_readers($1, $2)", [c, l.id])).rows[0]!.taken, 10);
    });
    const second = await owner.connect();
    try {
      const pid = await pidOf(second);
      const rejoin = second.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [c, l.id]).then(
        () => "joined",
        (err: { constraint?: string }) => err.constraint,
      );
      await waitsOnLock(pid);
      await last.commit();
      assert.equal(await rejoin, "joined");
    } finally {
      second.release();
    }
    assert.deepEqual(await naming(c, l.id), NONE);
  });

  test("a second runner waiting while the first ends the cleanup, rejoins the account and shares a page with it does nothing, so the share stays", async () => {
    const { l, c } = await setUp(2_010);
    await leaveBySql(c, l.id);
    const page = (await owner.query<{ id: string }>("select id from pages where campaign_id = $1 limit 1", [c])).rows[0]!.id;
    const first = await holding(owner, async (tx) => {
      assert.equal((await tx.query<{ taken: number }>("select taken from hoard_clean_readers($1, $2)", [c, l.id])).rows[0]!.taken, 10);
      await tx.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [c, l.id]);
      await tx.query("update pages set audience = 'chosen', readers = array[$2::uuid] where id = $1", [page, l.id]);
    });
    const second = await pool.connect();
    try {
      const pid = await pidOf(second);
      const run = second.query<{ taken: number }>("select taken from hoard_clean_readers($1, $2)", [c, l.id]).then(
        (r) => r.rows[0]!.taken,
        (err: { constraint?: string }) => err.constraint,
      );
      await waitsOnLock(pid);
      await first.commit();
      assert.equal(await run, 0, "the second runner found the cleanup ended");
    } finally {
      second.release();
    }
    assert.deepEqual((await owner.query("select audience, readers from pages where id = $1", [page])).rows, [{ audience: "chosen", readers: [l.id] }]);
  });

  test("an audience change waiting on a batch compares what the DM's screen shows once the batch commits, and records no name the batch had not reached", async () => {
    const { dm, l, y, c } = await setUp(2_010);
    const shared = (await owner.query<{ id: string; page_id: string }>("select id, page_id from page_secrets where campaign_id = $1 order by id limit 1", [c])).rows[0]!;
    await owner.query("update page_secrets set readers = $2 where id = $1", [shared.id, [l.id, y.id].sort()]);
    await leaveBySql(c, l.id);
    await cutOff(c, l.id, { secrets: [shared.id] });
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [shared.page_id]);
    const batch = await holding(pool, async (tx) => {
      await tx.query("select hoard_clean_readers($1, $2)", [c, l.id]);
    });
    // The DM read the secret as shared with Y alone, and hides it from Y.
    const change = call("POST", `/api/campaigns/${c}/pages/${shared.page_id}/audience`, dm, { audience: "dms", from: { kind: "chosen", readers: [y.id] }, item: { kind: "secret", id: shared.id } });
    await someoneWaitsOnAdvisory();
    await batch.commit();
    const res = await change;
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual((await owner.query("select from_audience, from_readers, to_audience from reveals where secret_id = $1", [shared.id])).rows, [{ from_audience: "chosen", from_readers: [y.id], to_audience: "dms" }]);
  });

  test("a secret that a writer without the campaign's lock changes while the leave waits on it is still taken out, so the account rejoins to read nothing of it", async () => {
    const { l, c } = await setUp(3);
    const edited = (await owner.query<{ id: string; page_id: string }>("select id, page_id from page_secrets where campaign_id = $1 order by id limit 1", [c])).rows[0]!;
    await owner.query("update pages set audience = 'party' where id = $1", [edited.page_id]);
    // A direct write of the secret's text holds its row and no campaign lock, and commits while the leave waits on that row.
    const edit = await holding(owner, async (tx) => {
      await tx.query("update page_secrets set body = $2 where id = $1", [edited.id, '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Edited"}]}]}']);
    });
    const leave = call("POST", `/api/campaigns/${c}/leave`, l, {}, paused);
    await someoneWaitsOnRow();
    await edit.commit();
    const res = await leave;
    assert.equal(res.statusCode, 204, res.body);
    assert.deepEqual(await naming(c, l.id), NONE, "the leave's own call took the edited secret too");
    assert.equal(await isOpen(c, l.id), false);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [c, l.id]);
    const read = await call("GET", `/api/campaigns/${c}/pages/${edited.page_id}`, l);
    assert.equal(read.statusCode, 200, read.body);
    assert.deepEqual(read.json<{ page: Page }>().page.secrets, [], "the rejoined Player reads no secret shared before the leave");
  });

  test("the last look finds a stamp that a writer without the campaign's lock added while the last batch waited, and keeps the cleanup open for the next call", async () => {
    const { dm, l, c } = await setUp(2_010);
    const [stamped] = await lists(c, dm, [], { stamps: [l.id] });
    await leaveBySql(c, l.id);
    assert.deepEqual(await naming(c, l.id), { ...NONE, secrets: 10, stamps: 1 });
    const late = (await owner.query<{ id: string }>(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body, text_bytes)
       values (gen_random_uuid(), $1, 'person', 'Stamped late', '{stamped}', 'party', $2, $3, 0) returning id`,
      [c, dm.id, DOC],
    )).rows[0]!.id;
    // Holds the stamp the batch deletes last, so the batch waits on it after its search, then adds one it never saw.
    const writer = await holding(owner, async (tx) => {
      await tx.query("select 1 from secret_stamps where page_id = $1 and reader = $2 for update", [stamped, l.id]);
      await tx.query("insert into secret_stamps (campaign_id, page_id, reader) values ($1, $2, $3)", [c, late, l.id]);
      await tx.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [late]);
    });
    const second = await pool.connect();
    try {
      const pid = await pidOf(second);
      const run = second.query<{ taken: number; left_open: boolean }>("select taken, left_open from hoard_clean_readers($1, $2)", [c, l.id]);
      await waitsOnLock(pid);
      await writer.commit();
      assert.deepEqual((await run).rows[0], { taken: 11, left_open: true }, "a short call that the last look keeps open");
    } finally {
      second.release();
    }
    assert.deepEqual(await naming(c, l.id), { ...NONE, stamps: 1 });
    assert.ok(await isOpen(c, l.id));
    assert.deepEqual(await cleanOnce(c, l.id), { taken: 1, left_open: false });
    assert.deepEqual(await naming(c, l.id), NONE);
    assert.equal(await isOpen(c, l.id), false);
  });

  test("a removal waiting on an account's deletion finds the member gone, and the deletion's cleanups end in no list", async () => {
    const { dm, l, c } = await setUp(30);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const locking = new Promise<void>((resolve) => (started = resolve));
    const deletion = withScope(pool, { account: l.id }, async (tx) => {
      await lockForDeletion(tx, l.id, async () => {
        await tx.query("select 1 from users where id = $1 for update", [l.id]);
      });
      await deleteAccount(tx, l.id, { by: "self", log: { info: () => undefined } });
      started();
      await held;
    });
    await locking;
    const removal = call("DELETE", `/api/campaigns/${c}/members/${l.id}`, dm, {});
    await someoneWaitsOnAdvisory();
    release();
    await deletion;
    const res = await removal;
    assert.equal(res.statusCode, 404, res.body);
    await cleanUp(c, [l.id]);
    assert.deepEqual(await naming(c, l.id), NONE);
    assert.equal(await isOpen(c, l.id), false);
  });
});

describe("every answer reads a list through the current Players while a cleanup is open (rules 4, 7 and 10)", () => {
  test("a DM reads a list without the name a cleanup has not reached, an emptied one as the DMs', in the page, its secrets, its values and Who knows what, a chosen Player reads `you`, and a change compares and records what the DM read", async () => {
    const [dm, l, y] = [await member("Ash"), await member("Lark"), await member("Yew")];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
      [y, "player"],
    ]);
    const page = (await owner.query<{ id: string }>(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, readers, created_by, body, text_bytes)
       values (gen_random_uuid(), $1, 'person', 'Mira Vell', '{mira,vell}', 'chosen', $3, $2, $4, 0) returning id`,
      [c, dm.id, [l.id, y.id].sort(), DOC],
    )).rows[0]!.id;
    const both = randomUUID();
    const alone = randomUUID();
    for (const [id, readers] of [
      [both, [l.id, y.id].sort()],
      [alone, [l.id]],
    ] as const) {
      await owner.query("insert into page_secrets (campaign_id, page_id, id, audience, readers, body, anchor, at, place) values ($1, $2, $3, 'chosen', $4, $5, '\\x01', 0, 0)", [c, page, id, readers, DOC]);
    }
    await owner.query("insert into page_true_values (campaign_id, page_id, id, part, value, audience, readers) values ($1, $2, gen_random_uuid(), 'status', '\"dead\"', 'chosen', $3)", [c, page, [l.id]]);
    await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"alive\"')", [c, page]);
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
    assert.equal((await call("DELETE", `/api/campaigns/${c}/members/${l.id}`, dm, {}, paused)).statusCode, 204);
    const value = (await owner.query<{ id: string }>("select id from page_true_values where page_id = $1", [page])).rows[0]!.id;
    await cutOff(c, l.id, { pages: [page], secrets: [both, alone], values: [value] });
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);

    const read = await call("GET", `/api/campaigns/${c}/pages/${page}`, dm);
    assert.equal(read.statusCode, 200, read.body);
    assert.ok(!read.body.includes(l.id), "no answer to the DM names the leaver");
    const answer = read.json<{ page: Page }>().page;
    assert.deepEqual(answer.audience, { kind: "chosen", readers: [{ id: y.id, displayName: "Yew" }] });
    const secrets = new Map(answer.secrets.map((s) => [s.id, { audience: s.audience, readers: s.readers }]));
    assert.deepEqual(secrets.get(both), { audience: "chosen", readers: [{ id: y.id, displayName: "Yew" }] });
    assert.deepEqual(secrets.get(alone), { audience: "dms", readers: [] });
    assert.deepEqual(
      answer.values?.parts.map((p) => [p.part, p.audience, p.readers]),
      [["status", "dms", []]],
    );
    const knows = await call("GET", `/api/campaigns/${c}/who-knows-what?member=${y.id}`, dm);
    assert.equal(knows.statusCode, 200, knows.body);
    assert.ok(!knows.body.includes(l.id), "Who knows what names no leaver");
    const players = await call("GET", `/api/campaigns/${c}/who-knows-what`, dm);
    assert.ok(!players.body.includes(l.id), "nor does its list of members");
    const asY = (await call("GET", `/api/campaigns/${c}/pages/${page}`, y)).json<{ page: Page }>().page;
    assert.deepEqual(asY.audience, { kind: "chosen", you: true });

    // The page as the DM read it changes nothing and records nothing, and the secret hidden from Y records what the DM read.
    const same = await call("POST", `/api/campaigns/${c}/pages/${page}/audience`, dm, { audience: "chosen", readers: [y.id], from: { kind: "chosen", readers: [y.id] } });
    assert.equal(same.statusCode, 200, same.body);
    const hidden = await call("POST", `/api/campaigns/${c}/pages/${page}/audience`, dm, { audience: "dms", from: { kind: "chosen", readers: [y.id] }, item: { kind: "secret", id: both } });
    assert.equal(hidden.statusCode, 200, hidden.body);
    const kept = await call("POST", `/api/campaigns/${c}/pages/${page}/audience`, dm, { audience: "dms", from: { kind: "dms", readers: [] }, item: { kind: "secret", id: alone } });
    assert.equal(kept.statusCode, 200, kept.body);
    assert.deepEqual((await owner.query("select item, secret_id, from_audience, from_readers, to_audience, to_readers from reveals where page_id = $1 order by seq", [page])).rows, [
      { item: "secret", secret_id: both, from_audience: "chosen", from_readers: [y.id], to_audience: "dms", to_readers: [] },
    ]);
  });

  test("Who knows what for a Player whose leave commits just before the list is read answers not_a_player, never the lists its cleanup has not reached", async () => {
    const [dm, l, y] = [await member("Ash"), await member("Lark"), await member("Yew")];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
      [y, "player"],
    ]);
    const page = (await owner.query<{ id: string }>(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, readers, created_by, body, text_bytes)
       values (gen_random_uuid(), $1, 'person', 'Mira Vell', '{mira,vell}', 'chosen', $3, $2, $4, 0) returning id`,
      [c, dm.id, [l.id, y.id].sort(), DOC],
    )).rows[0]!.id;
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
    // The DM's request, with the leave and a cleanup cut off committed on other connections just before the list's statement.
    // The leave is sent from the test, as a request of its own, not from inside the DM's transaction, which a live hold
    // refuses to run in.
    const atList = Promise.withResolvers<void>();
    const leftFirst = Promise.withResolvers<void>();
    const reading = withScope(pool, { account: dm.id, campaign: c }, (tx) => {
      const racing: Queryable = {
        async query(text, values) {
          if (text === WHO_KNOWS_SQL) {
            atList.resolve();
            await leftFirst.promise;
          }
          return tx.query(text, values);
        },
      };
      return projectWhoKnows(racing, c, l.id);
    });
    await atList.promise;
    assert.equal((await call("POST", `/api/campaigns/${c}/leave`, l, {}, paused)).statusCode, 204);
    await cutOff(c, l.id, { pages: [page] });
    leftFirst.resolve();
    assert.equal(await reading, "not_a_player");
  });

  test("a DM reads a list without a Player who became a DM or a Viewer, whose cleanup has not reached it", async () => {
    const [dm, d, v, y] = [await member("Ash"), await member("Dell"), await member("Vale"), await member("Yew")];
    const c = await campaign([
      [dm, "dm"],
      [d, "player"],
      [v, "player"],
      [y, "player"],
    ]);
    const readers = [d.id, v.id, y.id].sort();
    const page = (await owner.query<{ id: string }>(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, readers, created_by, body, text_bytes)
       values (gen_random_uuid(), $1, 'person', 'Mira Vell', '{mira,vell}', 'chosen', $3, $2, $4, 0) returning id`,
      [c, dm.id, readers, DOC],
    )).rows[0]!.id;
    const secret = randomUUID();
    await owner.query("insert into page_secrets (campaign_id, page_id, id, audience, readers, body, anchor, at, place) values ($1, $2, $3, 'chosen', $4, $5, '\\x01', 0, 0)", [c, page, secret, readers, DOC]);
    for (const [who, role] of [
      [d, "dm"],
      [v, "viewer"],
    ] as const) {
      const changed = await call("POST", `/api/campaigns/${c}/members/${who.id}/role`, dm, { role }, paused);
      assert.equal(changed.statusCode, 200, changed.body);
      await cutOff(c, who.id, { pages: [page], secrets: [secret] });
    }
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
    assert.deepEqual((await owner.query<{ readers: string[] }>("select readers from page_secrets where id = $1", [secret])).rows[0]!.readers, readers, "both still named");

    const read = await call("GET", `/api/campaigns/${c}/pages/${page}`, dm);
    assert.equal(read.statusCode, 200, read.body);
    const answer = read.json<{ page: Page }>().page;
    const yew = [{ id: y.id, displayName: "Yew" }];
    assert.deepEqual(answer.audience, { kind: "chosen", readers: yew });
    assert.deepEqual(answer.secrets.find((s) => s.id === secret)?.readers, yew);
  });

  test("Use an alias and Remove alias on a page whose one reader's cleanup has not reached it record no history, since only the DMs read the page", async () => {
    const [dm, l] = [await member(), await member()];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
    ]);
    const page = (await owner.query<{ id: string }>(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, readers, created_by, body, text_bytes)
       values (gen_random_uuid(), $1, 'person', 'Mira Vell', '{mira,vell}', 'chosen', $3, $2, $4, 0) returning id`,
      [c, dm.id, [l.id], DOC],
    )).rows[0]!.id;
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
    assert.equal((await call("DELETE", `/api/campaigns/${c}/members/${l.id}`, dm, {}, paused)).statusCode, 204);
    await cutOff(c, l.id, { pages: [page] });
    const props = (body: unknown) => call("POST", `/api/campaigns/${c}/pages/${page}/properties`, dm, body);
    for (const alias of ["The Harbormaster", null]) {
      const res = await props(asShown(((await call("GET", `/api/campaigns/${c}/pages/${page}`, dm)).json() as { page: Page }).page, { alias }));
      assert.equal(res.statusCode, 200, res.body);
    }
    assert.equal((await owner.query("select 1 from reveals where page_id = $1", [page])).rowCount, 0, "no history");
  });

  test("Remove alias records the real name's reveal from the readers the DM read, without a name its cleanup has not reached", async () => {
    const [dm, l, y] = [await member(), await member(), await member()];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
      [y, "player"],
    ]);
    const page = (await owner.query<{ id: string }>(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body, text_bytes)
       values (gen_random_uuid(), $1, 'person', 'Mira Vell', '{mira,vell}', 'party', $2, $3, 0) returning id`,
      [c, dm.id, DOC],
    )).rows[0]!.id;
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
    const read = async () => (await call("GET", `/api/campaigns/${c}/pages/${page}`, dm)).json<{ page: Page }>().page;
    const props = (body: unknown, on: FastifyInstance = app) => call("POST", `/api/campaigns/${c}/pages/${page}/properties`, dm, body, on);
    assert.equal((await props({ alias: "The Harbormaster" })).statusCode, 200);
    const shared = await call("POST", `/api/campaigns/${c}/pages/${page}/audience`, dm, asShown(await read(), { audience: "chosen", readers: [l.id, y.id], item: { kind: "title" } }));
    assert.equal(shared.statusCode, 200, shared.body);
    assert.equal((await call("DELETE", `/api/campaigns/${c}/members/${l.id}`, dm, {}, paused)).statusCode, 204);
    const value = (await owner.query<{ id: string }>("select id from page_true_values where page_id = $1 and part = 'title'", [page])).rows[0]!.id;
    await cutOff(c, l.id, { values: [value] });
    assert.equal((await props(asShown(await read(), { alias: null }))).statusCode, 200);
    const { rows } = await owner.query("select from_audience, from_readers, to_audience from reveals where page_id = $1 order by seq desc limit 1", [page]);
    assert.deepEqual(rows, [{ from_audience: "chosen", from_readers: [y.id], to_audience: "party" }]);
  });

  test("Remove of a field value shared by name stamps the Players the DM read, and no name its cleanup has not reached", async () => {
    const [dm, l, y] = [await member(), await member(), await member()];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
      [y, "player"],
    ]);
    const page = (await owner.query<{ id: string }>(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body, text_bytes)
       values (gen_random_uuid(), $1, 'person', 'Mira Vell', '{mira,vell}', 'party', $2, $3, 0) returning id`,
      [c, dm.id, DOC],
    )).rows[0]!.id;
    await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"alive\"')", [c, page]);
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
    const read = async () => (await call("GET", `/api/campaigns/${c}/pages/${page}`, dm)).json<{ page: Page }>().page;
    const props = (body: unknown) => call("POST", `/api/campaigns/${c}/pages/${page}/properties`, dm, body);
    assert.equal((await props({ trueValues: { status: "dead" } })).statusCode, 200);
    const shared = await call("POST", `/api/campaigns/${c}/pages/${page}/audience`, dm, asShown(await read(), { audience: "chosen", readers: [l.id, y.id], item: { kind: "field", key: "status" } }));
    assert.equal(shared.statusCode, 200, shared.body);
    assert.equal((await call("DELETE", `/api/campaigns/${c}/members/${l.id}`, dm, {}, paused)).statusCode, 204);
    const value = (await owner.query<{ id: string }>("select id from page_true_values where page_id = $1 and part = 'status'", [page])).rows[0]!.id;
    await cutOff(c, l.id, { values: [value] });
    await owner.query("delete from secret_stamps where page_id = $1", [page]);
    assert.equal((await props({ trueValues: { status: null } })).statusCode, 200);
    const { rows } = await owner.query<{ reader: string | null }>("select reader from secret_stamps where page_id = $1 order by reader nulls first", [page]);
    assert.deepEqual(
      rows.map((r) => r.reader),
      [null, y.id],
    );
  });
});

describe("every list of account IDs is cleaned or stands on a list with its reason (rule 6)", () => {
  /** Each column of type uuid[] the cleanup takes the account out of, with a row naming the account and a Player who stays. */
  const CLEANED: Record<string, (c: string, dm: Who, l: string, y: string) => Promise<void>> = {
    "pages.readers": async (c, dm, l, y) => void (await lists(c, dm, [l, y], { pages: 1 })),
    "page_secrets.readers": async (c, dm, l, y) => void (await lists(c, dm, [l, y], { secrets: 1 })),
    "page_true_values.readers": async (c, dm, l, y) => void (await lists(c, dm, [l, y], { values: 1 })),
  };
  /** Each column of type uuid[] the cleanup leaves, and why. */
  const KEPT: Record<string, string> = {
    "reveals.from_readers": "history: who could read an item before a change, which Who knows what and the page's history read, and its trim deletes",
    "reveals.to_readers": "history: who could read an item after a change, as from_readers",
  };

  test("the catalog's uuid[] columns are exactly those the cleanup takes the account out of and those it keeps for a reason, and a cleanup leaves none of the first naming the account", async () => {
    const { rows } = await owner.query<{ name: string }>(
      `select c.relname || '.' || a.attname as name from pg_attribute a join pg_class c on c.oid = a.attrelid
        where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped
          and a.atttypid = 'uuid[]'::regtype order by 1`,
    );
    assert.deepEqual(
      rows.map((r) => r.name),
      [...Object.keys(CLEANED), ...Object.keys(KEPT)].sort(),
    );
    const [dm, l, y] = [await member(), await member(), await member()];
    const c = await campaign([
      [dm, "dm"],
      [l, "player"],
      [y, "player"],
    ]);
    for (const seed of Object.values(CLEANED)) await seed(c, dm, l.id, y.id);
    await leaveBySql(c, l.id);
    for (const name of Object.keys(CLEANED)) {
      const [table, column] = name.split(".") as [string, string];
      const count = async (who: string) => (await owner.query<{ n: number }>(`select count(*)::int as n from ${table} where campaign_id = $1 and $2 = any(${column})`, [c, who])).rows[0]!.n;
      assert.equal(await count(l.id), 0, `${name} names the leaver`);
      assert.equal(await count(y.id), 1, `${name} keeps the Player who stays`);
    }
  });
});
