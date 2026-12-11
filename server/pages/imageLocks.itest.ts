import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { deleteAccount } from "../accounts/deleteAccount.ts";
import { HttpError } from "../auth/http.ts";
import { withTx } from "../auth/tx.ts";
import { lockForDeletion } from "../campaigns/membership.ts";
import { lockCampaignShared, withScope, type Scope } from "../campaigns/scope.ts";
import { insertAccount, insertImage, insertPage, insertUse, latch, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { deleteForGood } from "./trash.ts";
import { lockWriter } from "./writer.ts";

/**
 * The locks milestone 4b adds, raced on two connections as the app's role
 * (docs/design/m4b-images.md, sections 5.7 and 6): **Delete now** taking
 * the campaign's lock exclusively in place of the shared one (OPUS-5), so
 * two of them in one campaign wait for each other and for a save in
 * flight, and a save that holds a link row and then locks its images never
 * meets one in a cycle (M4B-ASTRA-10), two saves that swap two images
 * through `hoard_lock_images()`, and the sweep waiting for a save that
 * checked an image before it began, and **Delete account** of a former
 * member whose images alone name a campaign waiting for a write there
 * (section 6, rule 6). The body save's image sync is
 * commit 3's, so a save here is the steps section 5.7 orders, as SQL: the
 * campaign's shared lock and the write right, the page's row, the link
 * rows `applyLinks()` writes, the images locked in ID order, then the
 * uses.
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

type World = { campaign: string; dm: string; dm2: string; pages: string[] };

/** A campaign with two DMs and `count` DM pages, made as the owner. */
async function world(count: number): Promise<World> {
  const [dm, dm2] = [await insertAccount(owner), await insertAccount(owner)];
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $2)", [campaign, dm]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'dm')", [campaign, dm, dm2]);
  const pages: string[] = [];
  for (let i = 0; i < count; i++) pages.push(await insertPage(owner, { campaign, createdBy: dm, title: `Page ${i}` }));
  return { campaign, dm, dm2, pages };
}

/** Resolves with the lock kind the backend `pid` waits on (`pg_stat_activity.wait_event`), or fails after 10 seconds. */
async function waitingOn(pid: number): Promise<string> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await owner.query<{ type: string | null; event: string | null }>("select wait_event_type as type, wait_event as event from pg_stat_activity where pid = $1", [pid]);
    if (rows[0]?.type === "Lock" && rows[0].event) return rows[0].event;
    if (Date.now() > deadline) throw new Error(`backend ${pid} never waited on a lock: ${JSON.stringify(rows[0] ?? null)}`);
    await delay(20);
  }
}

/** What a test left open when it failed, ended after it, so no transaction outlives its test and holds a lock the next one waits on. */
const pending: Array<Promise<unknown>> = [];
const gates: Array<() => void> = [];

afterEach(async () => {
  for (const open of gates.splice(0)) open();
  await Promise.allSettled(pending.splice(0));
});

/** A gate a transaction waits at, opened by the test, or by afterEach should the test fail first. */
function gate(): { wait: Promise<void>; open: () => void } {
  const g = latch();
  gates.push(g.open);
  return g;
}

/**
 * A transaction in `scope`, or with none as the hourly cleanup runs, whose first statement reports its backend, so a
 * test can watch it wait, and which resolves when it ends.
 */
function started<T>(scope: Scope | null, fn: (tx: pg.PoolClient) => Promise<T>): { pid: Promise<number>; result: Promise<T> } {
  const known = latch();
  let pid = 0;
  const run = async (tx: pg.PoolClient) => {
    pid = (await tx.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
    known.open();
    return fn(tx);
  };
  const result = scope === null ? withTx(app, run) : withScope(app, scope, run);
  pending.push(result.catch(() => undefined));
  return { pid: known.wait.then(() => pid), result };
}

/** Resolves once a held transaction reaches its point, or fails at once when the transaction ends first, so a failure in it never hangs the test. */
function reached(point: Promise<void>, ending: Promise<unknown>): Promise<void> {
  return Promise.race([
    point,
    ending.then(() => {
      throw new Error("the transaction ended before it reached its point");
    }),
  ]);
}

/** The uses section 5.7's sync leaves, after `hoard_lock_images()` locked every image it will count: `drop` deleted, then `add` put in. */
async function syncUses(tx: pg.ClientBase, campaign: string, page: string, drop: string[], add: string[]): Promise<void> {
  for (const image of drop) await tx.query("delete from asset_uses where page_id = $1 and asset_id = $2", [page, image]);
  for (const image of add) await tx.query("insert into asset_uses (campaign_id, page_id, asset_id) values ($1, $2, $3)", [campaign, page, image]);
}

const usesOf = async (images: string[]) => (await owner.query<{ id: string; uses: number }>("select id, uses from assets where id = any($1) order by id", [images])).rows;

describe("Delete now's exclusive lock (OPUS-5, M4B-ASTRA-10)", () => {
  test("two Delete now in one campaign wait on the campaign's lock for a page write in flight, then for each other, and each is answered once", async () => {
    const w = await world(3);
    const image = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    for (const page of w.pages.slice(0, 2)) await insertUse(owner, w.campaign, page, image);
    await owner.query("update pages set trashed_at = now() where id = any($1)", [w.pages.slice(0, 2)]);
    // A page write holds the lock shared, as every save does, until the test lets it go.
    const [writing, release] = [latch(), gate()];
    const write = started({ account: w.dm, campaign: w.campaign }, async (tx) => {
      await lockCampaignShared(tx, w.campaign);
      writing.open();
      await release.wait;
    });
    await reached(writing.wait, write.result);
    const deletes = [w.pages[0]!, w.pages[1]!].map((page, i) => {
      const actor = { account: i === 0 ? w.dm : w.dm2, campaign: w.campaign };
      return started(actor, (tx) => deleteForGood(tx, actor, page));
    });
    // Each asks for the lock exclusively, so neither holds it shared beside the write and then waits on the other for more.
    for (const d of deletes) assert.equal(await waitingOn(await d.pid), "advisory");
    release.open();
    await write.result;
    await Promise.all(deletes.map((d) => d.result));
    assert.equal((await owner.query("select 1 from pages where id = any($1)", [w.pages.slice(0, 2)])).rowCount, 0, "both pages deleted");
    assert.deepEqual(await usesOf([image]), [{ id: image, uses: 0 }], "and their image, used by both, unused");
  });

  test("a DM's Delete now that waited on the campaign's lock while she was made a Viewer reads her role again under it and is refused, deleting nothing", async () => {
    const w = await world(1);
    await owner.query("update pages set trashed_at = now() where id = $1", [w.pages[0]]);
    const [demoted, release] = [latch(), gate()];
    // A role change holds the lock exclusively, as changeRole() does, and commits only once Delete now waits behind it.
    const change = (async () => {
      const client = await owner.connect();
      try {
        await client.query("begin");
        await client.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [w.campaign]);
        await client.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", [w.campaign, w.dm]);
        demoted.open();
        await release.wait;
        await client.query("commit");
      } finally {
        client.release();
      }
    })();
    pending.push(change.catch(() => undefined));
    await reached(demoted.wait, change);
    const actor = { account: w.dm, campaign: w.campaign };
    const deleting = started(actor, (tx) => deleteForGood(tx, actor, w.pages[0]!));
    assert.equal(await waitingOn(await deleting.pid), "advisory");
    release.open();
    await change;
    await assert.rejects(deleting.result, (err: unknown) => err instanceof HttpError && err.status === 403 && err.code === "read_only");
    assert.equal((await owner.query("select 1 from pages where id = $1", [w.pages[0]])).rowCount, 1);
  });

  test("a save of P that changes its link to trashed Q and drops image A, racing Delete now of Q, which also uses A, are both answered: Delete now waits for the save rather than taking A and then waiting on P's link (M4B-ASTRA-10)", async () => {
    const w = await world(2);
    const [p, q] = [w.pages[0]!, w.pages[1]!];
    const a = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    await insertUse(owner, w.campaign, p, a);
    await insertUse(owner, w.campaign, q, a);
    const link = randomUUID();
    await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, 'Met at the docks.', 0, 3)", [p, link, w.campaign, q]);
    await owner.query("update pages set trashed_at = now() where id = $1", [q]);

    const saver = { account: w.dm, campaign: w.campaign };
    const [linked, go] = [latch(), gate()];
    const save = started(saver, async (tx) => {
      await lockWriter(tx, saver);
      await tx.query("select 1 from pages where campaign_id = $1 and id = $2 for no key update", [w.campaign, p]);
      // applyLinks() rewrites the link's sentence, which holds its row until the save ends.
      await tx.query("update page_links set sentence = 'Met at the old docks.' where source_page_id = $1 and id = $2", [p, link]);
      linked.open();
      await go.wait;
      await tx.query("select hoard_lock_images($1::uuid[])", [[a]]);
      await syncUses(tx, w.campaign, p, [a], []);
    });
    await reached(linked.wait, save.result);
    const deleter = { account: w.dm2, campaign: w.campaign };
    const deleting = started(deleter, (tx) => deleteForGood(tx, deleter, q));
    assert.equal(await waitingOn(await deleting.pid), "advisory", "Delete now waits on the campaign's lock, holding no row");
    go.open();
    await save.result;
    await deleting.result;
    assert.equal((await owner.query("select 1 from pages where id = $1", [q])).rowCount, 0);
    assert.deepEqual((await owner.query("select target_page_id, sentence from page_links where id = $1", [link])).rows, [{ target_page_id: null, sentence: "Met at the old docks." }], "the save's link, dead once Q went");
    assert.deepEqual(await usesOf([a]), [{ id: a, uses: 0 }]);
  });

  test("a page's delete locks its history total before its images, its triggers firing in name order (section 6, rule 6)", async () => {
    const { rows } = await owner.query<{ name: string }>("select tgname as name from pg_trigger where tgrelid = 'public.pages'::regclass and not tgisinternal and (tgtype & 8) = 8 and (tgtype & 2) = 2 order by tgname");
    assert.deepEqual(rows.map((r) => r.name), ["page_deleting", "page_deleting_images"]);
  });
});

describe("image row locks (section 6, rules 1 and 2)", () => {
  test("page P dropping image A and adding B while page Q drops B and adds A both commit, each locking both images in ID order before any use changes, and every count is exact", async () => {
    const w = await world(2);
    const [p, q] = [w.pages[0]!, w.pages[1]!];
    const [a, b] = [await insertImage(owner, { campaign: w.campaign, createdBy: w.dm }), await insertImage(owner, { campaign: w.campaign, createdBy: w.dm })];
    await insertUse(owner, w.campaign, p, a);
    await insertUse(owner, w.campaign, q, b);
    const [first, second] = [{ account: w.dm, campaign: w.campaign }, { account: w.dm2, campaign: w.campaign }];
    // The images listed in the save's own order, A before B for P and B before A for Q, which hoard_lock_images() puts in ID order.
    const [dropped, firstAdding, secondDeleted] = [latch(), gate(), latch()];
    const pSave = started(first, async (tx) => {
      await lockWriter(tx, first);
      assert.equal((await tx.query<{ n: number }>("select hoard_lock_images($1::uuid[]) as n", [[a, b]])).rows[0]!.n, 2);
      await syncUses(tx, w.campaign, p, [a], []);
      dropped.open();
      await firstAdding.wait;
      await syncUses(tx, w.campaign, p, [], [b]);
    });
    await reached(dropped.wait, pSave.result);
    const qSave = started(second, async (tx) => {
      await lockWriter(tx, second);
      await tx.query("select hoard_lock_images($1::uuid[])", [[b, a]]);
      await syncUses(tx, w.campaign, q, [b], []);
      secondDeleted.open();
      await syncUses(tx, w.campaign, q, [], [a]);
    });
    // Q's save waits for P's at its lock of both images, so it holds neither when P goes on to take B.
    const qWaits = await Promise.race([waitingOn(await qSave.pid), secondDeleted.wait.then(() => "B's use was dropped without waiting")]);
    assert.equal(qWaits, "transactionid");
    firstAdding.open();
    await pSave.result;
    await qSave.result;
    assert.deepEqual((await owner.query("select page_id, asset_id from asset_uses where campaign_id = $1 order by page_id", [w.campaign])).rows.map((r) => [r.page_id, r.asset_id]), [[p, b], [q, a]].sort((x, y) => (x[0]! < y[0]! ? -1 : 1)));
    assert.deepEqual(await usesOf([a, b]), [a, b].sort().map((id) => ({ id, uses: 1 })));
    assert.equal((await owner.query("select 1 from assets where id = any($1) and unused_since is not null", [[a, b]])).rowCount, 0);
  });

  test("the sweep waits on the campaign's lock for a save that checked an unused image before it began, so the save's use goes in and the image stays", async () => {
    const w = await world(1);
    const image = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    await owner.query("update assets set unused_since = now() - interval '49 hours' where id = $1", [image]);
    const saver = { account: w.dm, campaign: w.campaign };
    const [checked, go] = [latch(), gate()];
    const save = started(saver, async (tx) => {
      await lockWriter(tx, saver);
      assert.equal((await tx.query<{ n: number }>("select hoard_lock_images($1::uuid[]) as n", [[image]])).rows[0]!.n, 1);
      checked.open();
      await go.wait;
      await syncUses(tx, w.campaign, w.pages[0]!, [], [image]);
    });
    await reached(checked.wait, save.result);
    const sweep = started(null, async (tx) => (await tx.query<{ image_id: string }>("select image_id from hoard_sweep_images($1)", [w.campaign])).rows);
    assert.equal(await waitingOn(await sweep.pid), "advisory", "the sweep waits on the campaign's lock, before it reads a row");
    go.open();
    await save.result;
    assert.deepEqual(await sweep.result, [], "and then finds the image in use");
    assert.deepEqual(await usesOf([image]), [{ id: image, uses: 1 }]);
  });

  test("Delete account of a former DM whose images alone name a campaign waits for a page write there on the campaign's lock, then deletes her own images and leaves the DMs' she made with no maker", async () => {
    const w = await world(1);
    const former = await insertAccount(owner);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [w.campaign, former]);
    const mine = await insertImage(owner, { campaign: w.campaign, owner: former });
    const made = await insertImage(owner, { campaign: w.campaign, createdBy: former });
    await insertUse(owner, w.campaign, w.pages[0]!, made);
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.campaign, former]);
    // Her departure purged, as 30 days on: only her images name the campaign now.
    await owner.query("delete from page_owner_departures where account_id = $1", [former]);
    const writer = { account: w.dm, campaign: w.campaign };
    const [writing, release] = [latch(), gate()];
    const write = started(writer, async (tx) => {
      await lockWriter(tx, writer);
      writing.open();
      await release.wait;
    });
    await reached(writing.wait, write.result);
    const deleting = started({ account: former }, async (tx) => {
      await lockForDeletion(tx, former, async () => undefined);
      return deleteAccount(tx, former, { by: "self", log: { info: () => undefined } });
    });
    assert.equal(await waitingOn(await deleting.pid), "advisory");
    release.open();
    await write.result;
    assert.equal(await deleting.result, true);
    assert.deepEqual((await owner.query("select id, created_by from assets where campaign_id = $1", [w.campaign])).rows, [{ id: made, created_by: null }]);
    assert.deepEqual((await owner.query("select id from image_files_gone where campaign_id = $1", [w.campaign])).rows, [{ id: mine }]);
  });
});
