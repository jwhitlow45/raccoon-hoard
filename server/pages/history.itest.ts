import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { deleteAccount } from "../accounts/deleteAccount.ts";
import { withTx } from "../auth/tx.ts";
import { deleteCampaign } from "../campaigns/campaigns.ts";
import { changeRole, leaveCampaign, lockForDeletion, removeMember } from "../campaigns/membership.ts";
import { lockCampaign, lockCampaignShared, setPreview, withReadOnlyScope, withScope, type Scope } from "../campaigns/scope.ts";
import { insertAccount, insertPage, insertPlayers, insertSecret, insertTrueValue, latch, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, testPool } from "../itesting.ts";
import { deleteForGood } from "./trash.ts";

/**
 * A page's history and the reader lists, as SQL under the app's own role
 * (docs/design/m4-audiences.md, sections 1, 2 and 6, Appendix B and
 * Appendix I): who records and reads a change, the trim that keeps each
 * page's newest 500 changes and each campaign's 32 MiB at every commit,
 * the mark it leaves once it takes a change and `hoard_history_trimmed()`
 * reading it (B4-FABLE-20), the lock order every path that touches
 * history takes, raced on two connections, `hoard_named_campaigns()`
 * finding a former DM named only in
 * history, and `hoard_forget_reader()` taking a departing Player out of
 * every reader list, a secret's and a real name's too since milestone 4c,
 * in the leave's own call of `hoard_clean_readers()` (D-261223-44),
 * whose deletion of a secret keeps the same lock order. Milestone 4's audience route comes in commit 3, so a
 * change here is the steps section 5.2 gives it, run as SQL: the campaign's
 * shared lock, the page's row under W, `seq` one past the page's highest,
 * the update and the history row. Campaigns, members and pages are seeded
 * as the owner, and so is history a test needs older or larger than a
 * route would make it.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url, max: 8 });
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

/** The campaign's history allowance, 32 MiB (section 7). */
const ALLOWANCE = 33_554_432;
/** What a change counts: 256 bytes, and 16 for each ID in its two reader lists (section 1). */
const bytesOf = (from: number, to: number) => 256 + 16 * (from + to);

type World = { campaign: string; dm: string; dm2: string; p1: string; p2: string; viewer: string; pages: string[] };

/** A campaign with two DMs, two Players and a Viewer, and `count` DM pages, made as the owner. */
async function world(count = 3): Promise<World> {
  const [dm, dm2, p1, p2, viewer] = [await insertAccount(owner), await insertAccount(owner), await insertAccount(owner), await insertAccount(owner), await insertAccount(owner)];
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $2)", [campaign, dm]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'dm'), ($1, $4, 'player'), ($1, $5, 'player'), ($1, $6, 'viewer')", [campaign, dm, dm2, p1, p2, viewer]);
  const pages: string[] = [];
  for (let i = 0; i < count; i++) pages.push(await insertPage(owner, { campaign, createdBy: dm, title: `Page ${i}` }));
  return { campaign, dm, dm2, p1, p2, viewer, pages };
}

/**
 * One change of a page's audience as section 5.2 orders it, on `tx` in the
 * actor's campaign scope: the campaign's lock in shared mode, the page's
 * row under W, `seq` one past the page's highest read under that lock, the
 * update, then the history row, whose trigger trims. Its `seq`.
 */
async function change(tx: pg.ClientBase, actor: { account: string; campaign: string }, pageId: string, to: string, readers: string[] = []): Promise<number> {
  await lockCampaignShared(tx, actor.campaign);
  const { rows } = await tx.query<{ audience: string; readers: string[] }>("select audience, readers from pages where campaign_id = $1 and id = $2 for no key update", [actor.campaign, pageId]);
  const from = rows[0];
  assert.ok(from, "the page is one the actor writes");
  const seq = (await tx.query<{ seq: number }>("select coalesce(max(seq), 0) + 1 as seq from reveals where page_id = $1", [pageId])).rows[0]!.seq;
  await tx.query("update pages set audience = $3, readers = $4 where campaign_id = $1 and id = $2", [actor.campaign, pageId, to, [...readers].sort()]);
  await tx.query(
    `insert into reveals (campaign_id, page_id, id, item, from_audience, from_readers, to_audience, to_readers, by_id, seq)
     values ($1, $2, gen_random_uuid(), 'page', $3, $4, $5, $6, $7, $8)`,
    [actor.campaign, pageId, from.audience, from.readers, to, [...readers].sort(), actor.account, seq],
  );
  return seq;
}

/** History rows seeded as the owner, oldest first: `count` changes of `pages` in turn, each with `readers` IDs on both sides, numbered on from each page's highest. */
async function seedHistory(w: World, pages: string[], count: number, readers: number): Promise<void> {
  await owner.query(
    `with list as (select array(select gen_random_uuid() from generate_series(1, $4)) as ids),
          start as (select p.id, p.n, coalesce((select max(r.seq) from reveals r where r.page_id = p.id), 0) as top
                      from unnest($2::uuid[]) with ordinality as p(id, n))
     insert into reveals (campaign_id, page_id, id, from_audience, from_readers, to_audience, to_readers, seq)
     select $1, s.id, gen_random_uuid(), 'chosen', l.ids, 'chosen', l.ids, s.top + 1 + (g - 1) / cardinality($2::uuid[])
       from generate_series(1, $3) g
       join start s on s.n = 1 + (g - 1) % cardinality($2::uuid[])
       cross join list l
      order by g`,
    [w.campaign, pages, count, readers],
  );
}

/** The campaign's total as the trigger keeps it, and the sum of its rows' counted bytes, read as the owner. */
async function totals(campaign: string): Promise<{ kept: number; sum: number; rows: number }> {
  const { rows } = await owner.query<{ kept: string | null; sum: string; rows: number }>(
    `select (select bytes from history_bytes where campaign_id = $1) as kept,
            coalesce(sum(256 + 16 * (cardinality(from_readers) + cardinality(to_readers))), 0) as sum, count(*)::int as rows
       from reveals where campaign_id = $1`,
    [campaign],
  );
  const row = rows[0]!;
  return { kept: Number(row.kept ?? 0), sum: Number(row.sum), rows: row.rows };
}

/** Whether the scope's campaign's history was ever trimmed, as `hoard_history_trimmed()` answers the app's role there. */
async function trimmedFor(scope: Scope): Promise<boolean> {
  return withScope(app, scope, async (tx) => (await tx.query<{ t: boolean }>("select hoard_history_trimmed() as t")).rows[0]!.t);
}

/** The campaign's mark as the owner reads it, null with no row. */
async function markOf(campaign: string): Promise<boolean | null> {
  return (await owner.query<{ trimmed: boolean }>("select trimmed from history_bytes where campaign_id = $1", [campaign])).rows[0]?.trimmed ?? null;
}

/** `fn` in `scope`, rolled back after. */
async function rolledBack<T>(scope: Scope, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const rollback = new Error("roll back");
  let out: T | undefined;
  await withScope(app, scope, async (tx) => {
    out = await fn(tx);
    throw rollback;
  }).catch((err: unknown) => {
    if (err !== rollback) throw err;
  });
  return out as T;
}

async function attempt(tx: pg.ClientBase, sql: string, values: unknown[] = []): Promise<number | string> {
  await tx.query("savepoint a");
  try {
    const n = (await tx.query(sql, values)).rowCount ?? 0;
    await tx.query("release savepoint a");
    return n;
  } catch (err) {
    await tx.query("rollback to savepoint a");
    return refusalOf(err) ?? (err as { code?: string }).code ?? String(err);
  }
}

/** Resolves once the backend `pid` waits on a lock of `kind` (`pg_stat_activity.wait_event`), or fails after 10 seconds. */
async function waiting(pid: number, kind: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await owner.query<{ type: string | null; event: string | null }>("select wait_event_type as type, wait_event as event from pg_stat_activity where pid = $1", [pid]);
    if (rows[0]?.type === "Lock" && rows[0].event === kind) return;
    if (Date.now() > deadline) throw new Error(`backend ${pid} never waited on a ${kind} lock: ${JSON.stringify(rows[0] ?? null)}`);
    await delay(20);
  }
}

/** What a test left open when it failed, ended after it, so no transaction outlives its test and holds a lock the next one waits on. */
const holds: Array<(commit: boolean) => Promise<void>> = [];
const pending: Array<Promise<unknown>> = [];

afterEach(async () => {
  for (const finish of holds.splice(0)) await finish(false).catch(() => undefined);
  await Promise.allSettled(pending.splice(0));
});

/** A transaction held open: `pid` once `fn` has run, then `finish(commit)` ends it, once, and resolves when it has. */
function holdOpen(scope: Scope, fn: (tx: pg.PoolClient) => Promise<unknown>): { pid: Promise<number>; finish: (commit: boolean) => Promise<void> } {
  const ran = latch();
  const done = latch();
  let commit = true;
  let finished = false;
  let pid = 0;
  const rollback = new Error("roll back");
  const running = withScope(app, scope, async (tx) => {
    pid = (await tx.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
    await fn(tx);
    ran.open();
    await done.wait;
    if (!commit) throw rollback;
  }).catch((err: unknown) => {
    if (err !== rollback) throw err;
  });
  const finish = async (yes: boolean) => {
    if (!finished) {
      finished = true;
      commit = yes;
      done.open();
    }
    await running;
  };
  holds.push(finish);
  pending.push(running.catch(() => undefined));
  return { pid: Promise.race([ran.wait.then(() => pid), running.then(() => pid)]), finish };
}

/** A transaction whose first statement reports its backend, so a test can watch it wait, and which resolves when it ends. */
function started<T>(scope: Scope, fn: (tx: pg.PoolClient) => Promise<T>): { pid: Promise<number>; result: Promise<T> } {
  const known = latch();
  let pid = 0;
  const result = withScope(app, scope, async (tx) => {
    pid = (await tx.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
    known.open();
    return fn(tx);
  });
  pending.push(result.catch(() => undefined));
  return { pid: known.wait.then(() => pid), result };
}

describe("who records and reads a change (Appendix B)", () => {
  test("a DM who writes a DM page records a change as themselves, and no one else records one, and no one changes or deletes one or reads a total (OPUS-25)", async () => {
    const w = await world();
    const mine = await insertPage(owner, { campaign: w.campaign, owner: w.p1 });
    // A promoted DM's own only-me page, which the DM reads and writes and which has no audience to change.
    const kept = await insertPage(owner, { campaign: w.campaign, owner: w.dm });
    const party = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "party" });
    const other = await world();
    const REVEAL = "insert into reveals (campaign_id, page_id, id, from_audience, to_audience, by_id, seq) values ($1, $2, gen_random_uuid(), 'dms', 'party', $3, 1)";
    const insert = (by: string, page: string, campaign = w.campaign): [string, unknown[]] => [REVEAL, [campaign, page, by]];
    await rolledBack({ account: w.dm, campaign: w.campaign }, async (tx) => {
      assert.equal(await attempt(tx, ...insert(w.dm, w.pages[0]!)), 1);
      assert.equal(await attempt(tx, ...insert(w.dm2, w.pages[1]!)), "refused", "in another's name");
      assert.equal(await attempt(tx, ...insert(w.dm, mine)), "refused", "of an only-me page");
      assert.equal(await attempt(tx, ...insert(w.dm, kept)), "refused", "of the DM's own only-me page");
      assert.equal(await attempt(tx, ...insert(w.dm, other.pages[0]!, other.campaign)), "refused", "in another campaign");
      assert.equal(await attempt(tx, "insert into reveals (campaign_id, page_id, id, from_audience, to_audience, seq) values ($1, $2, gen_random_uuid(), 'dms', 'party', 2)", [w.campaign, w.pages[0]]), "refused", "in no one's name");
      for (const sql of ["update reveals set seq = seq", "update reveals set at = at", "delete from reveals", "select 1 from history_bytes", "update history_bytes set bytes = 0", "delete from history_bytes"]) {
        assert.equal(await attempt(tx, sql), "no privilege", sql);
      }
    });
    for (const account of [w.p1, w.viewer]) {
      await rolledBack({ account, campaign: w.campaign }, async (tx) => {
        assert.equal(await attempt(tx, ...insert(account, party)), "refused", "a Player or Viewer of a page they read");
        assert.equal(await attempt(tx, ...insert(account, w.pages[0]!)), "refused");
      });
    }
    await owner.query("update campaigns set archived_at = now() where id = $1", [w.campaign]);
    await rolledBack({ account: w.dm, campaign: w.campaign }, async (tx) => {
      assert.equal(await attempt(tx, ...insert(w.dm, w.pages[0]!)), "refused", "an archived campaign");
    });
  });
});

describe("the trim (D-261206-38, D-261206-44)", () => {
  test("a page below 500 changes keeps them all, and its 501st change deletes its oldest by seq in the change's own transaction, which marks the campaign's history trimmed (B4-FABLE-20)", async () => {
    const w = await world();
    const actor = { account: w.dm, campaign: w.campaign };
    assert.deepEqual([await markOf(w.campaign), await trimmedFor(actor)], [null, false], "no history has no row, which reads as whole");
    await seedHistory(w, [w.pages[0]!], 498, 0);
    await seedHistory(w, [w.pages[1]!], 3, 0);
    await withScope(app, actor, (tx) => change(tx, actor, w.pages[0]!, "party"));
    const seqs = async (page: string) => (await owner.query<{ min: number; max: number; n: number }>("select min(seq), max(seq), count(*)::int as n from reveals where page_id = $1", [page])).rows[0];
    assert.deepEqual(await seqs(w.pages[0]!), { min: 1, max: 499, n: 499 }, "nothing trimmed below 500");
    await withScope(app, actor, (tx) => change(tx, actor, w.pages[0]!, "dms"));
    assert.deepEqual(await seqs(w.pages[0]!), { min: 1, max: 500, n: 500 });
    assert.deepEqual([await markOf(w.campaign), await trimmedFor(actor)], [false, false], "500 changes kept, none trimmed");
    const inside = await withScope(app, actor, async (tx) => {
      await change(tx, actor, w.pages[0]!, "party");
      const kept = (await tx.query<{ min: number; n: number }>("select min(seq), count(*)::int as n from reveals where page_id = $1", [w.pages[0]])).rows[0];
      return { ...kept, trimmed: (await tx.query<{ t: boolean }>("select hoard_history_trimmed() as t")).rows[0]!.t };
    });
    assert.deepEqual(inside, { min: 2, n: 500, trimmed: true }, "the 501st deleted the oldest and marked the history before its transaction ended");
    assert.deepEqual(await seqs(w.pages[0]!), { min: 2, max: 501, n: 500 });
    assert.deepEqual([await markOf(w.campaign), await trimmedFor(actor)], [true, true]);
    assert.deepEqual(await seqs(w.pages[1]!), { min: 1, max: 3, n: 3 }, "and no other page's");
    const t = await totals(w.campaign);
    assert.deepEqual(t, { kept: t.sum, sum: 503 * bytesOf(0, 0), rows: 503 });
  });

  test("a change counts 256 bytes and 16 for each reader ID in its two lists toward the campaign's 32 MiB, and never toward a page budget", async () => {
    const w = await world();
    const actor = { account: w.dm, campaign: w.campaign };
    const budgets = async () => (await owner.query("select (select json_agg(b order by b.owner_id) from page_bytes b where b.campaign_id = $1) as bytes, (select json_agg(p.text_bytes order by p.id) from pages p where p.campaign_id = $1) as pages", [w.campaign])).rows[0];
    const before = await budgets();
    // At 500 readers a side, as the largest lists may be, each a Player of the campaign (D-261207-2).
    const players = await insertPlayers(owner, w.campaign, 500);
    await withScope(app, actor, (tx) => change(tx, actor, w.pages[0]!, "chosen", players));
    await withScope(app, actor, (tx) => change(tx, actor, w.pages[0]!, "chosen", players.slice(0, 10)));
    assert.deepEqual(await totals(w.campaign), { kept: bytesOf(0, 500) + bytesOf(500, 10), sum: bytesOf(0, 500) + bytesOf(500, 10), rows: 2 });
    assert.deepEqual(await budgets(), before, "no page_bytes row or text_bytes moved");
  });

  test("past 32 MiB a change deletes the campaign's oldest changes, across its pages, until the total fits, marking its history trimmed, and every page's audience stays as it was", async () => {
    const w = await world(8);
    const actor = { account: w.dm, campaign: w.campaign };
    const audiences = async () => (await owner.query("select id, audience, readers from pages where campaign_id = $1 order by id", [w.campaign])).rows;
    // 2,064 changes of 16,256 bytes, under 500 a page, fill the allowance to within 2,048 bytes of it.
    await seedHistory(w, w.pages, 2_064, 500);
    const full = await totals(w.campaign);
    assert.deepEqual(full, { kept: 2_064 * bytesOf(500, 500), sum: 2_064 * bytesOf(500, 500), rows: 2_064 });
    assert.ok(ALLOWANCE - full.kept < bytesOf(0, 500));
    const oldest = (await owner.query<{ id: string }>("select id from reveals where campaign_id = $1 order by at, id limit 2", [w.campaign])).rows.map((r) => r.id);
    const before = await audiences();

    // A change that fits leaves every row, and one that does not deletes the oldest until the total fits, which marks
    // the campaign's history trimmed (B4-FABLE-20).
    await withScope(app, actor, (tx) => change(tx, actor, w.pages[1]!, "party"));
    assert.equal((await totals(w.campaign)).rows, 2_065);
    assert.equal(await trimmedFor(actor), false, "nothing trimmed at the full allowance");
    const crowd = await insertPlayers(owner, w.campaign, 500);
    await withScope(app, actor, (tx) => change(tx, actor, w.pages[2]!, "chosen", crowd));
    assert.equal(await trimmedFor(actor), true);
    const after = await totals(w.campaign);
    assert.equal(after.kept, after.sum);
    assert.ok(after.kept <= ALLOWANCE, `${after.kept} bytes`);
    assert.equal(after.rows, 2_065, "the oldest change went for the new one");
    assert.equal((await owner.query("select 1 from reveals where id = $1", [oldest[0]])).rowCount, 0);
    assert.equal((await owner.query("select 1 from reveals where id = $1", [oldest[1]])).rowCount, 1, "and no more than it");

    // Narrowings from 500 readers at the full allowance, the second past it: each changes its own page alone, and every member's current
    // access stays as the pages hold it, whatever history the trim took.
    const wide = crowd.slice(0, 498);
    const hidden = (rows: Array<{ id: string }>) => rows.map((p) => (p.id === w.pages[0] ? { ...p, audience: "dms", readers: [] } : p));
    for (let i = 0; i < 2; i++) {
      await owner.query("update pages set audience = 'chosen', readers = $2 where id = $1", [w.pages[0], [...wide, w.p1, w.p2].sort()]);
      const now = await audiences();
      assert.notDeepEqual(now, before);
      await withScope(app, actor, (tx) => change(tx, actor, w.pages[0]!, "dms"));
      assert.deepEqual(await audiences(), hidden(now));
    }
    const narrowed = await totals(w.campaign);
    assert.equal(narrowed.kept, narrowed.sum);
    assert.ok(narrowed.kept <= ALLOWANCE, `${narrowed.kept} bytes`);
    assert.equal(narrowed.rows, 2_066, "the second narrowing took the oldest change left");
    assert.equal((await owner.query("select 1 from reveals where id = $1", [oldest[1]])).rowCount, 0);
  });

  test("a page's deletion and a campaign's take their changes' bytes off the total, and the purge leaves it equal to the rows", async () => {
    const w = await world();
    await seedHistory(w, w.pages, 30, 3);
    await owner.query("update pages set trashed_at = now() - interval '31 days' where id = $1", [w.pages[0]]);
    await owner.query("update pages set trashed_at = now() where id = $1", [w.pages[1]]);
    await withScope(app, { account: w.dm, campaign: w.campaign }, (tx) => deleteForGood(tx, { account: w.dm, campaign: w.campaign }, w.pages[1]!));
    assert.deepEqual(await totals(w.campaign), { kept: 20 * bytesOf(3, 3), sum: 20 * bytesOf(3, 3), rows: 20 });
    await withTx(app, (tx) => tx.query("select * from hoard_purge_campaign($1)", [w.campaign]));
    assert.deepEqual(await totals(w.campaign), { kept: 10 * bytesOf(3, 3), sum: 10 * bytesOf(3, 3), rows: 10 });
    await withScope(app, { account: w.dm, campaign: w.campaign }, async (tx) => {
      await lockCampaign(tx, w.campaign);
      await deleteCampaign(tx, w.campaign);
    });
    assert.equal((await owner.query("select 1 from history_bytes where campaign_id = $1 union all select 1 from reveals where campaign_id = $1", [w.campaign])).rowCount, 0);
  });

  test("Delete now's trigger locks the total and nothing else, and the deletion returns the page as it was", async () => {
    const w = await world();
    await seedHistory(w, [w.pages[0]!], 2, 0);
    await owner.query("update pages set trashed_at = now() where id = $1", [w.pages[0]]);
    const row = (await owner.query("select * from pages where id = $1", [w.pages[0]])).rows[0];
    const gone = await withScope(app, { account: w.dm, campaign: w.campaign }, async (tx) => (await tx.query("delete from pages where id = $1 returning *", [w.pages[0]])).rows);
    assert.deepEqual(gone, [row]);
  });

  test("a deletion that takes an item's or a page's own changes with it marks nothing, a secret's, a value's, Delete now's and the purge's alike, the trim's mark stays through each, and hoard_history_trimmed() answers it to the campaign's DMs alone, outside a preview (B4-FABLE-20)", async () => {
    for (const trimmed of [false, true]) {
      const w = await world();
      const actor = { account: w.dm, campaign: w.campaign };
      if (trimmed) {
        // Another page's 501st change trims its oldest first.
        await seedHistory(w, [w.pages[2]!], 500, 0);
        await withScope(app, actor, (tx) => change(tx, actor, w.pages[2]!, "party"));
      }
      const [page, other] = [w.pages[0]!, w.pages[1]!];
      const secret = await insertSecret(owner, { campaign: w.campaign, page });
      const value = await insertTrueValue(owner, { campaign: w.campaign, page, part: "status", value: "dead" });
      const reveal = "insert into reveals (campaign_id, page_id, id, item, from_audience, to_audience, secret_id, field_key, value_id, seq) values ($1, $2, gen_random_uuid(), $3, 'dms', 'party', $4, $5, $6, $7)";
      for (const [seq, item, secretId, key, valueId] of [
        [1, "secret", secret, null, null],
        [2, "field", null, "status", value],
        [3, "page", null, null, null],
      ] as const) {
        await owner.query(reveal, [w.campaign, page, item, secretId, key, valueId, seq]);
      }
      await seedHistory(w, [other], 3, 0);
      assert.equal(await trimmedFor(actor), trimmed);
      const kept = async () => (await totals(w.campaign)).rows;
      const start = await kept();
      await withScope(app, actor, (tx) => tx.query("delete from page_secrets where campaign_id = $1 and page_id = $2 and id = $3", [w.campaign, page, secret]));
      await withScope(app, actor, (tx) => tx.query("delete from page_true_values where campaign_id = $1 and page_id = $2 and id = $3", [w.campaign, page, value]));
      assert.equal(await kept(), start - 2, "the secret's and the value's changes went with them");
      await owner.query("update pages set trashed_at = now() where id = $1", [page]);
      await withScope(app, actor, (tx) => deleteForGood(tx, actor, page));
      await owner.query("update pages set trashed_at = now() - interval '31 days' where id = $1", [other]);
      await withTx(app, (tx) => tx.query("select * from hoard_purge_campaign($1)", [w.campaign]));
      assert.equal(await kept(), start - 6, "and the pages' with them");
      assert.deepEqual([await markOf(w.campaign), await trimmedFor(actor)], [trimmed, trimmed], trimmed ? "the trim's mark stays" : "no deletion marks it");
      if (!trimmed) continue;
      // It reads to a DM of the campaign alone, outside a preview, as the changes do.
      for (const account of [w.p1, w.viewer]) assert.equal(await trimmedFor({ account, campaign: w.campaign }), false, "a Player or a Viewer");
      for (const preview of [w.p1, "party"]) {
        const previewed = await withReadOnlyScope(app, actor, async (tx) => {
          await setPreview(tx, preview);
          return (await tx.query<{ t: boolean }>("select hoard_history_trimmed() as t")).rows[0]!.t;
        });
        assert.equal(previewed, false, `a DM's preview as ${preview === "party" ? "the party" : "a Player"}`);
      }
      const outsider = await world();
      assert.equal(await trimmedFor({ account: outsider.dm, campaign: w.campaign }), false, "a DM of another campaign");
      assert.equal(await trimmedFor({ account: w.dm }), false, "a scope with no campaign");
    }
  });
});

describe("the lock order of section 6, rule 6, on two connections", () => {
  test("two changes that begin in one order and take the page's lock in the other are numbered, and replay, in the order they took it (M4-SEC-14)", async () => {
    const w = await world();
    const page = w.pages[0]!;
    const [first, second] = [{ account: w.dm, campaign: w.campaign }, { account: w.dm2, campaign: w.campaign }];
    const firstBegun = latch();
    const go = latch();
    // The first begins and takes the campaign's shared lock, then waits while the second takes the page.
    const early = withScope(app, first, async (tx) => {
      await lockCampaignShared(tx, w.campaign);
      firstBegun.open();
      await go.wait;
      return change(tx, first, page, "party");
    });
    pending.push(early.catch(() => undefined));
    let seqFirst: number;
    try {
      await firstBegun.wait;
      const late = holdOpen(second, (tx) => change(tx, second, page, "chosen", [w.p1]));
      await late.pid;
      go.open();
      await late.finish(true);
      seqFirst = await early;
    } finally {
      go.open();
    }
    const { rows } = await owner.query<{ seq: number; by_id: string; from_audience: string; to_audience: string; to_readers: string[] }>("select seq, by_id, from_audience, to_audience, to_readers from reveals where page_id = $1 order by seq", [page]);
    assert.deepEqual(rows.map((r) => r.by_id), [w.dm2, w.dm], "the second took the lock first");
    assert.equal(seqFirst, 2);
    // Replaying from the page's first audience by seq gives the audience it has.
    let audience = "dms";
    for (const r of rows) {
      assert.equal(r.from_audience, audience, "each change starts where the one before it ended");
      audience = r.to_audience;
    }
    assert.equal((await owner.query<{ audience: string }>("select audience from pages where id = $1", [page])).rows[0]?.audience, audience);
    const order = (await owner.query<{ by_id: string }>("select by_id from reveals where page_id = $1 order by at, id", [page])).rows.map((r) => r.by_id);
    assert.deepEqual(order, [w.dm2, w.dm], "and its time is taken after the lock");
  });

  test("a change at the full allowance waits on a Delete now that holds history rows, and after its rollback commits within 32 MiB with no later write (M4D-ASTRA-11, M4-SEC-04)", async () => {
    const w = await world(8);
    const [deleter, sharer] = [{ account: w.dm, campaign: w.campaign }, { account: w.dm2, campaign: w.campaign }];
    // The trashed page's changes are the oldest, so the trim reaches them first once the deletion rolls back.
    await seedHistory(w, [w.pages[0]!], 400, 500);
    await seedHistory(w, w.pages.slice(1), 1_664, 500);
    await owner.query("update pages set trashed_at = now() where id = $1", [w.pages[0]]);
    const crowd = await insertPlayers(owner, w.campaign, 500);
    const deleting = holdOpen(deleter, (tx) => deleteForGood(tx, deleter, w.pages[0]!));
    await deleting.pid;
    const sharing = started(sharer, (tx) => change(tx, sharer, w.pages[1]!, "chosen", crowd));
    // Delete now holds the campaign's lock exclusively (docs/design/m4b-images.md, OPUS-5), so the change waits there.
    await waiting(await sharing.pid, "advisory");
    await deleting.finish(false);
    await sharing.result;
    const t = await totals(w.campaign);
    assert.equal(t.kept, t.sum);
    assert.ok(t.kept <= ALLOWANCE, `${t.kept} bytes`);
    assert.equal((await owner.query("select 1 from pages where id = $1", [w.pages[0]])).rowCount, 1, "the deletion rolled back");
    assert.equal((await owner.query("select count(*)::int as n from reveals where page_id = $1", [w.pages[0]])).rows[0].n, 399, "and the trim took its oldest change");
  });

  test("Delete now beside a change of audience waits for it on the campaign's lock, holding no row, so neither waits on the other's rows (M4D-ASTRA-16, docs/design/m4b-images.md, OPUS-5)", async () => {
    const w = await world(8);
    const [sharer, deleter] = [{ account: w.dm, campaign: w.campaign }, { account: w.dm2, campaign: w.campaign }];
    await seedHistory(w, [w.pages[0]!], 50, 500);
    await seedHistory(w, w.pages.slice(1), 2_014, 500);
    await owner.query("update pages set trashed_at = now() where id = $1", [w.pages[0]]);
    const crowd = await insertPlayers(owner, w.campaign, 500);
    // The change holds the total from its first change on, then makes a second change that the full allowance trims.
    const [first, second] = [latch(), latch()];
    const sharing = holdOpen(sharer, async (tx) => {
      await change(tx, sharer, w.pages[1]!, "party");
      first.open();
      await second.wait;
      await change(tx, sharer, w.pages[2]!, "chosen", crowd);
    });
    try {
      await first.wait;
      const deleting = started(deleter, (tx) => deleteForGood(tx, deleter, w.pages[0]!));
      await waiting(await deleting.pid, "advisory");
      // The deletion waits on the campaign's lock with no row: the trim can still lock each of the trashed page's changes.
      const free = await owner.connect();
      try {
        await free.query("begin");
        const { rowCount } = await free.query("select 1 from reveals where page_id = $1 for update nowait", [w.pages[0]]);
        assert.equal(rowCount, 50);
      } finally {
        await free.query("rollback");
        free.release();
      }
      second.open();
      await sharing.pid;
      await sharing.finish(true);
      await deleting.result;
    } finally {
      // A failure above still lets the held change end, so it holds nothing past this test.
      second.open();
    }
    const t = await totals(w.campaign);
    assert.equal(t.kept, t.sum);
    assert.ok(t.kept <= ALLOWANCE);
    assert.equal((await owner.query("select 1 from reveals where page_id = $1", [w.pages[0]])).rowCount, 0);
  });

  /**
   * A save's deletion of a secret, as SQL in commit 2's order: the campaign's lock in shared mode, the page's row, then the
   * delete, whose trigger locks the campaign's total before its cascade reaches the secret's history (docs/design/m4-audiences.md,
   * section 6, rule 6, M4D-ASTRA-16).
   */
  const deleteSecret = (actor: { account: string; campaign: string }, page: string, secret: string) => async (tx: pg.PoolClient) => {
    await lockCampaignShared(tx, actor.campaign);
    await tx.query("select 1 from pages where campaign_id = $1 and id = $2 for no key update", [actor.campaign, page]);
    const { rowCount } = await tx.query("delete from page_secrets where page_id = $1 and id = $2", [page, secret]);
    assert.equal(rowCount, 1);
  };

  /** `count` changes of a secret's audience, seeded as the owner, numbered on from its page's highest, each with `readers` IDs on both sides. */
  const seedSecretHistory = (w: World, page: string, secret: string, count: number, readers: number) =>
    owner.query(
      `with list as (select array(select gen_random_uuid() from generate_series(1, $5)) as ids)
       insert into reveals (campaign_id, page_id, id, item, secret_id, from_audience, from_readers, to_audience, to_readers, seq)
       select $1, $2, gen_random_uuid(), 'secret', $3, 'chosen', l.ids, 'chosen', l.ids, coalesce((select max(seq) from reveals where page_id = $2), 0) + g
         from generate_series(1, $4) g cross join list l order by g`,
      [w.campaign, page, secret, count, readers],
    );

  test("a change at the full allowance waits on a save's deletion of a secret that holds its history rows, and after its rollback commits within 32 MiB with no later write (milestone 4c, M4D-ASTRA-11, M4-SEC-04)", async () => {
    const w = await world(8);
    const [deleter, sharer] = [{ account: w.dm, campaign: w.campaign }, { account: w.dm2, campaign: w.campaign }];
    const secret = await insertSecret(owner, { campaign: w.campaign, page: w.pages[0]! });
    // The secret's changes are the oldest, so the trim reaches them first once the deletion rolls back.
    await seedSecretHistory(w, w.pages[0]!, secret, 400, 500);
    await seedHistory(w, w.pages.slice(1), 1_664, 500);
    const crowd = await insertPlayers(owner, w.campaign, 500);
    const deleting = holdOpen(deleter, deleteSecret(deleter, w.pages[0]!, secret));
    await deleting.pid;
    const sharing = started(sharer, (tx) => change(tx, sharer, w.pages[1]!, "chosen", crowd));
    // Both hold the campaign's lock in shared mode, so the change waits on the total the deletion's trigger locked.
    await waiting(await sharing.pid, "transactionid");
    await deleting.finish(false);
    await sharing.result;
    const t = await totals(w.campaign);
    assert.equal(t.kept, t.sum);
    assert.ok(t.kept <= ALLOWANCE, `${t.kept} bytes`);
    assert.equal((await owner.query("select 1 from page_secrets where id = $1", [secret])).rowCount, 1, "the deletion rolled back");
    assert.equal((await owner.query("select count(*)::int as n from reveals where secret_id = $1", [secret])).rows[0].n, 399, "and the trim took the secret's oldest change");
  });

  test("a save's deletion of a secret beside a change of audience waits on the total before its cascade, holding no history row, so the change's trim takes the secret's oldest changes and neither waits on the other's rows (milestone 4c, M4D-ASTRA-16)", async () => {
    const w = await world(8);
    const [sharer, deleter] = [{ account: w.dm, campaign: w.campaign }, { account: w.dm2, campaign: w.campaign }];
    const secret = await insertSecret(owner, { campaign: w.campaign, page: w.pages[0]! });
    await seedSecretHistory(w, w.pages[0]!, secret, 50, 500);
    await seedHistory(w, w.pages.slice(1), 2_014, 500);
    const crowd = await insertPlayers(owner, w.campaign, 500);
    const [first, second] = [latch(), latch()];
    const sharing = holdOpen(sharer, async (tx) => {
      await change(tx, sharer, w.pages[1]!, "party");
      first.open();
      await second.wait;
      await change(tx, sharer, w.pages[2]!, "chosen", crowd);
    });
    try {
      await first.wait;
      const deleting = started(deleter, deleteSecret(deleter, w.pages[0]!, secret));
      await waiting(await deleting.pid, "transactionid");
      // The deletion waits in its trigger with no history row: the trim can still lock each of the secret's changes.
      const free = await owner.connect();
      try {
        await free.query("begin");
        const { rowCount } = await free.query("select 1 from reveals where secret_id = $1 for update nowait", [secret]);
        assert.equal(rowCount, 50);
      } finally {
        await free.query("rollback");
        free.release();
      }
      second.open();
      await sharing.pid;
      await sharing.finish(true);
      await deleting.result;
    } finally {
      second.open();
    }
    const t = await totals(w.campaign);
    assert.equal(t.kept, t.sum);
    assert.ok(t.kept <= ALLOWANCE);
    assert.equal((await owner.query("select 1 from reveals where secret_id = $1 union all select 1 from page_secrets where id = $1", [secret])).rowCount, 0, "the secret went with its history");
  });

  test("a value's deletion beside a change of audience waits on the total before its cascade takes the value's history, holding no history row (milestone 4c's commit 4's review fixes, M4C4-FABLE-4)", async () => {
    const w = await world(3);
    const [sharer, remover] = [{ account: w.dm, campaign: w.campaign }, { account: w.dm2, campaign: w.campaign }];
    const value = await insertTrueValue(owner, { campaign: w.campaign, page: w.pages[0]!, part: "status", value: "dead" });
    await owner.query(
      `insert into reveals (campaign_id, page_id, id, item, field_key, value_id, from_audience, to_audience, seq)
       select $1, $2, gen_random_uuid(), 'field', 'status', $3, 'dms', 'party', g from generate_series(1, 50) g`,
      [w.campaign, w.pages[0], value],
    );
    // Remove as the properties route orders it: the campaign's lock in shared mode, the page's row, then the delete.
    const removing = async (tx: pg.PoolClient) => {
      await lockCampaignShared(tx, remover.campaign);
      await tx.query("select 1 from pages where campaign_id = $1 and id = $2 for no key update", [remover.campaign, w.pages[0]]);
      const { rowCount } = await tx.query("delete from page_true_values where page_id = $1 and id = $2", [w.pages[0], value]);
      assert.equal(rowCount, 1);
    };
    const sharing = holdOpen(sharer, (tx) => change(tx, sharer, w.pages[1]!, "party"));
    await sharing.pid;
    const deleting = started(remover, removing);
    await waiting(await deleting.pid, "transactionid");
    // The deletion waits in its trigger with no history row: each of the value's changes can still be locked.
    const free = await owner.connect();
    try {
      await free.query("begin");
      const { rowCount } = await free.query("select 1 from reveals where value_id = $1 for update nowait", [value]);
      assert.equal(rowCount, 50);
    } finally {
      await free.query("rollback");
      free.release();
    }
    await sharing.finish(true);
    await deleting.result;
    const t = await totals(w.campaign);
    assert.equal(t.kept, t.sum);
    assert.equal((await owner.query("select 1 from reveals where value_id = $1 union all select 1 from page_true_values where id = $1", [value])).rowCount, 0, "the value went with its history");
  });

  test("Delete account of a former DM named only in history waits for a change there under the campaign's lock, then clears its name (OPUS-34)", async () => {
    const w = await world();
    const former = await insertAccount(owner);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [w.campaign, former]);
    await withScope(app, { account: former, campaign: w.campaign }, (tx) => change(tx, { account: former, campaign: w.campaign }, w.pages[0]!, "party"));
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.campaign, former]);
    // Its departure purged, as 30 days on: only history names the campaign now.
    await owner.query("delete from page_owner_departures where account_id = $1", [former]);
    const sharer = { account: w.dm, campaign: w.campaign };
    const sharing = holdOpen(sharer, (tx) => change(tx, sharer, w.pages[1]!, "party"));
    await sharing.pid;
    const deleting = started({ account: former }, async (tx) => {
      await lockForDeletion(tx, former, async () => undefined);
      return deleteAccount(tx, former, { by: "self", log: { info: () => undefined } });
    });
    await waiting(await deleting.pid, "advisory");
    await sharing.finish(true);
    assert.equal(await deleting.result, true);
    assert.deepEqual((await owner.query("select by_id, seq from reveals where page_id = $1", [w.pages[0]])).rows, [{ by_id: null, seq: 1 }]);
    const t = await totals(w.campaign);
    assert.deepEqual(t, { kept: 2 * bytesOf(0, 0), sum: 2 * bytesOf(0, 0), rows: 2 });
  });

  test("hoard_named_campaigns() names a campaign whose history alone names an account to that account and the owner, and to no one else (M4D-ASTRA-15)", async () => {
    const w = await world();
    const other = await world();
    const former = await insertAccount(owner);
    await owner.query("insert into reveals (campaign_id, page_id, id, from_audience, to_audience, by_id, seq) values ($1, $2, gen_random_uuid(), 'dms', 'party', $3, 1)", [w.campaign, w.pages[0], former]);
    const named = (scope: Scope | null, account: string | null) =>
      (scope === null ? withTx(app, (tx) => tx.query<{ c: string }>("select c from hoard_named_campaigns($1) as c", [account])) : withScope(app, scope, (tx) => tx.query<{ c: string }>("select c from hoard_named_campaigns($1) as c", [account]))).then((r) => r.rows.map((x) => x.c));
    assert.deepEqual(await named({ account: former }, former), [w.campaign], "to the account itself");
    assert.deepEqual(await named({ account: former, campaign: other.campaign }, former), [w.campaign], "whatever campaign its scope names");
    assert.deepEqual(await named({ account: w.dm }, former), [], "never to another account, a DM of that campaign included");
    assert.deepEqual(await named({ account: w.dm, campaign: w.campaign }, former), []);
    assert.deepEqual(await named(null, former), [], "nor with no scope");
    assert.deepEqual((await owner.query<{ c: string }>("select c from hoard_named_campaigns($1) as c", [former])).rows.map((r) => r.c), [w.campaign], "to the owner's own login");
  });
});

describe("reader lists follow the members (Appendix I)", () => {
  /**
   * A campaign whose pages are shared with each of its Players alone and with both, each holding a secret and a real name
   * shared with the same Players (milestone 4c), read back as the owner. Each read checks that every secret and real name
   * holds the same list as its page, its time unmoved, so each test here holds the three tables to one rule.
   */
  async function shared() {
    const w = await world();
    const page = async (readers: string[]) => {
      const id = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "chosen", readers });
      await insertSecret(owner, { campaign: w.campaign, page: id, audience: "chosen", readers });
      await insertTrueValue(owner, { campaign: w.campaign, page: id, part: "title", value: "Real name", audience: "chosen", readers });
      return id;
    };
    const [onlyP1, onlyP2, both] = [await page([w.p1]), await page([w.p2]), await page([w.p1, w.p2])];
    for (const table of ["pages", "page_secrets", "page_true_values"]) await owner.query(`update ${table} set updated_at = now() - interval '1 day' where campaign_id = $1`, [w.campaign]);
    const read = async () => {
      const pages = Object.fromEntries(
        (await owner.query<{ id: string; audience: string; readers: string[]; updated: boolean }>("select id, audience, readers, updated_at > now() - interval '1 hour' as updated from pages where id = any($1)", [[onlyP1, onlyP2, both]])).rows.map((r) => [
          r.id,
          { audience: r.audience, readers: r.readers, updated: r.updated },
        ]),
      );
      const items = await owner.query<{ page_id: string; audience: string; readers: string[]; updated: boolean }>(
        `select page_id, audience, readers, updated_at > now() - interval '1 hour' as updated from page_secrets where page_id = any($1)
         union all select page_id, audience, readers, updated_at > now() - interval '1 hour' as updated from page_true_values where page_id = any($1)`,
        [[onlyP1, onlyP2, both]],
      );
      assert.equal(items.rowCount, 6, "every secret and real name is still there");
      for (const item of items.rows) assert.deepEqual({ audience: item.audience, readers: item.readers, updated: item.updated }, pages[item.page_id], "a secret and a real name leave lists as their page does");
      return { onlyP1: pages[onlyP1], onlyP2: pages[onlyP2], both: pages[both] };
    };
    return { w, read };
  }
  const kept = (audience: string, readers: string[]) => ({ audience, readers, updated: false });

  test("a Player removed, leaving, made a Viewer or made a DM leaves every list at once, a deleted one once the queue runs its cleanup, an emptied list falls back to only you, and no history or updated_at moves", async () => {
    const dm = (w: World) => ({ account: w.dm, campaign: w.campaign });
    const steps: Array<[string, (w: World) => Promise<unknown>]> = [
      ["removed", (w) => withScope(app, dm(w), (tx) => removeMember(tx, dm(w), w.p1, false))],
      ["leaving", (w) => withScope(app, { account: w.p1, campaign: w.campaign }, (tx) => leaveCampaign(tx, { account: w.p1, campaign: w.campaign }, undefined))],
      ["made a Viewer", (w) => withScope(app, dm(w), (tx) => changeRole(tx, dm(w), w.p1, "viewer"))],
      ["made a DM", (w) => withScope(app, dm(w), (tx) => changeRole(tx, dm(w), w.p1, "dm"))],
      [
        "deleted",
        (w) =>
          withScope(app, { account: w.p1 }, async (tx) => {
            await lockForDeletion(tx, w.p1, async () => undefined);
            await deleteAccount(tx, w.p1, { by: "self", log: { info: () => undefined } });
          }),
      ],
      // finish-restore deletes an account deleted after the dump as the owner, by its row (docs/design/m4b-images.md, Appendix J).
      ["deleted again by finish-restore", (w) => owner.query("delete from public.users u where u.id = $1", [w.p1])],
    ];
    for (const [label, step] of steps) {
      const { w, read } = await shared();
      await step(w);
      if (label.startsWith("deleted")) {
        // A deletion only opens the account's cleanup, which the app's queue runs after its commit (D-261223-44).
        assert.deepEqual(await read(), { onlyP1: kept("chosen", [w.p1]), onlyP2: kept("chosen", [w.p2]), both: kept("chosen", [w.p1, w.p2].sort()) }, `${label}, before the queue`);
        await withTx(app, (tx) => tx.query("select hoard_clean_readers($1, $2)", [w.campaign, w.p1]));
      }
      assert.deepEqual(await read(), { onlyP1: kept("dms", []), onlyP2: kept("chosen", [w.p2]), both: kept("chosen", [w.p2]) }, label);
      assert.deepEqual(await totals(w.campaign), { kept: 0, sum: 0, rows: 0 }, `${label} writes no history`);
    }
  });

  test("a hand-over takes the heir out of every list, and a Viewer's, a DM's or a same-role change moves none", async () => {
    const { w, read } = await shared();
    const all = (x: World) => ({ onlyP1: kept("chosen", [x.p1]), onlyP2: kept("chosen", [x.p2]), both: kept("chosen", [x.p1, x.p2].sort()) });
    const dm = { account: w.dm, campaign: w.campaign };
    await withScope(app, dm, (tx) => changeRole(tx, dm, w.p1, "player"));
    await withScope(app, dm, (tx) => removeMember(tx, dm, w.viewer, false));
    await withScope(app, dm, (tx) => changeRole(tx, dm, w.dm2, "player"));
    assert.deepEqual(await read(), all(w), "a same role, a Viewer removed and a DM made a Player");
    await withScope(app, dm, (tx) => removeMember(tx, dm, w.dm2, false));
    // dm2 left as a Player: one more Player gone, in no list.
    assert.deepEqual(await read(), all(w));
    await withScope(app, { account: w.dm, campaign: w.campaign }, (tx) => leaveCampaign(tx, { account: w.dm, campaign: w.campaign }, w.p2));
    assert.deepEqual(await read(), { onlyP1: kept("chosen", [w.p1]), onlyP2: kept("dms", []), both: kept("chosen", [w.p1]) }, "the heir, now a DM, reads them all as one");
  });

  test("a rejoin or a Viewer made a Player starts in no list, and a campaign deleted with chosen pages leaves no row of them", async () => {
    const { w, read } = await shared();
    const dm = { account: w.dm, campaign: w.campaign };
    await withScope(app, dm, (tx) => removeMember(tx, dm, w.p1, false));
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [w.campaign, w.p1]);
    await withScope(app, dm, (tx) => changeRole(tx, dm, w.viewer, "player"));
    assert.deepEqual(await read(), { onlyP1: kept("dms", []), onlyP2: kept("chosen", [w.p2]), both: kept("chosen", [w.p2]) }, "a list is never put back");
    await withScope(app, dm, async (tx) => {
      await lockCampaign(tx, w.campaign);
      await deleteCampaign(tx, w.campaign);
    });
    assert.equal((await owner.query("select 1 from pages where campaign_id = $1 union all select 1 from page_secrets where campaign_id = $1 union all select 1 from page_true_values where campaign_id = $1", [w.campaign])).rowCount, 0);
  });

  test("another campaign's lists stay when a Player leaves this one", async () => {
    const a = await shared();
    const b = await world();
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [b.campaign, a.w.p1]);
    const there = await insertPage(owner, { campaign: b.campaign, createdBy: b.dm, audience: "chosen", readers: [a.w.p1] });
    await withScope(app, { account: a.w.p1, campaign: a.w.campaign }, (tx) => leaveCampaign(tx, { account: a.w.p1, campaign: a.w.campaign }, undefined));
    assert.deepEqual((await owner.query("select audience, readers from pages where id = $1", [there])).rows, [{ audience: "chosen", readers: [a.w.p1] }]);
  });

  test("a reader write and a removal or demotion of its reader, in either order on two connections, never leave a non-Player listed, through a rejoin or promotion after (D-261207-2)", async () => {
    type Actor = { account: string; campaign: string };
    type Change = { label: string; change: (w: World, dm: Actor) => (tx: pg.PoolClient) => Promise<unknown>; back: (w: World, dm: Actor) => Promise<unknown> };
    const changes: Change[] = [
      {
        label: "removed, then rejoined",
        change: (w, dm) => (tx) => removeMember(tx, dm, w.p1, false),
        back: (w) => owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [w.campaign, w.p1]),
      },
      {
        label: "made a Viewer, then a Player again",
        change: (w, dm) => (tx) => changeRole(tx, dm, w.p1, "viewer"),
        back: (w, dm) => withScope(app, dm, (tx) => changeRole(tx, dm, w.p1, "player")),
      },
    ];
    // Direct SQL as the app's role, without the route's lock, so only the trigger's own lock orders the two.
    const share = (w: World) => (tx: pg.PoolClient) => tx.query("update pages set audience = 'chosen', readers = $2 where id = $1", [w.pages[0], [w.p1]]);
    const listed = async (w: World) => (await owner.query("select audience, readers from pages where id = $1", [w.pages[0]])).rows[0];
    const hidden = { audience: "dms", readers: [] };
    for (const { label, change, back } of changes) {
      // The write first: the change waits for its commit, then takes the new reader out.
      const first = await world();
      const firstDm = { account: first.dm, campaign: first.campaign };
      const writing = holdOpen({ account: first.dm2, campaign: first.campaign }, share(first));
      await writing.pid;
      const changing = started(firstDm, change(first, firstDm));
      await waiting(await changing.pid, "advisory");
      await writing.finish(true);
      await changing.result;
      assert.deepEqual(await listed(first), hidden, `${label}: after the write`);
      await back(first, firstDm);
      assert.deepEqual(await listed(first), hidden, `${label}: after the write, then back`);

      // The change first: the write is refused at once, to retry, and lists no one.
      const second = await world();
      const secondDm = { account: second.dm, campaign: second.campaign };
      const held = holdOpen(secondDm, change(second, secondDm));
      await held.pid;
      const code = await withScope(app, { account: second.dm2, campaign: second.campaign }, share(second)).then(
        () => null,
        (err: unknown) => (err as { code?: string }).code,
      );
      assert.equal(code, "55P03", `${label}: the write meets the change's lock without waiting`);
      await held.finish(true);
      await back(second, secondDm);
      assert.deepEqual(await listed(second), hidden, `${label}: before the write, then back`);
    }
  });

  test("two Players made Viewers in one statement leave every list, since a list's check reads only the IDs a write adds (D-261207-2)", async () => {
    const { w, read } = await shared();
    // No route changes two roles at once, so the owner does, as a statement outside the app could.
    await owner.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = any($2)", [w.campaign, [w.p1, w.p2]]);
    assert.deepEqual(await read(), { onlyP1: kept("dms", []), onlyP2: kept("dms", []), both: kept("dms", []) });
  });
});
