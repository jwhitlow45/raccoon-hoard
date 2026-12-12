import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, afterEach, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { deleteAccount } from "../accounts/deleteAccount.ts";
import { HttpError } from "../auth/http.ts";
import { withTx } from "../auth/tx.ts";
import { lockForDeletion } from "../campaigns/membership.ts";
import { lockCampaignShared, withScope, type Scope } from "../campaigns/scope.ts";
import { insertAccount, insertImage, insertPage, insertUse, latch, ownerPool, prepareTestDatabase, scratchDatabase, SMALL_IMAGE_BYTES, testPool } from "../itesting.ts";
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
 * (section 6, rule 6). Then the review's fixes (round 1): the order
 * `hoard_lock_images()` takes its images in whatever the plan, the sweep
 * reading its conditions again on the row it locks, `hoard_keep_image()`
 * waiting for the sweep, **Delete now** refusing without the lock what it
 * would refuse under it, and a page delete's triggers taking the history
 * total and its images before its cascades. The body save's image sync is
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

/**
 * How a transaction first stands: the answer or refusal it settled with, or the lock it waits on, whichever comes
 * first, as `answered`, `<status> <code>` or `waited on <kind>`.
 */
async function answeredOrWaited(d: { pid: Promise<number>; result: Promise<unknown> }): Promise<string> {
  const state: { settled?: string } = {};
  d.result.then(
    () => (state.settled = "answered"),
    (err: unknown) => (state.settled = err instanceof HttpError ? `${err.status} ${err.code}` : String(err)),
  );
  const pid = await d.pid;
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (state.settled !== undefined) return state.settled;
    const { rows } = await owner.query<{ type: string | null; event: string | null }>("select wait_event_type as type, wait_event as event from pg_stat_activity where pid = $1", [pid]);
    if (rows[0]?.type === "Lock" && state.settled === undefined) return `waited on ${rows[0].event}`;
    if (Date.now() > deadline) throw new Error(`backend ${pid} neither answered nor waited`);
    await delay(10);
  }
}

/** An owner's transaction that runs `fn` and stays open until `finish()`, as a test holds a row lock no route takes. */
async function heldAsOwner(fn: (client: pg.PoolClient) => Promise<unknown>): Promise<{ client: pg.PoolClient; finish: (commit: boolean) => Promise<void> }> {
  const client = await owner.connect();
  let done = false;
  const finish = async (commit: boolean) => {
    if (done) return;
    done = true;
    try {
      await client.query(commit ? "commit" : "rollback");
    } finally {
      client.release();
    }
  };
  gates.push(() => void finish(false).catch(() => undefined));
  await client.query("begin");
  await fn(client);
  return { client, finish };
}

/** An owner's statement in a transaction of its own, whose backend a test can watch wait, committed once it ends. */
function startedAsOwner(sql: string, values: unknown[]): { pid: Promise<number>; result: Promise<void> } {
  const known = latch();
  let pid = 0;
  const result = (async () => {
    const client = await owner.connect();
    try {
      await client.query("begin");
      pid = (await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
      known.open();
      await client.query(sql, values);
      await client.query("commit");
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  })();
  pending.push(result.catch(() => undefined));
  return { pid: known.wait.then(() => pid), result };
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

describe("the review's fixes, round 1 (hoard-m4b-build1)", () => {
  test("hoard_lock_images() takes its images in ID order whatever the plan: with the larger ID stored first and a sequential scan forced, a caller held at the smaller ID holds nothing yet, so the larger stays free (FABLE-1, OPUS-1, M4B1-ASTRA-02)", async () => {
    const w = await world(0);
    const [small, large] = [randomUUID(), randomUUID()].sort() as [string, string];
    for (const id of [large, small]) {
      await owner.query("insert into assets (campaign_id, id, sha256, pipeline, width, height, phone, still, bytes, created_by) values ($1, $2, $3, 1, 1, 1, false, false, $4, $5)", [w.campaign, id, randomBytes(32), SMALL_IMAGE_BYTES, w.dm]);
    }
    const stored = await owner.query<{ first: boolean }>("select (select ctid from assets where id = $1) < (select ctid from assets where id = $2) as first", [large, small]);
    assert.equal(stored.rows[0]?.first, true, "the larger ID is stored first, so a scan in storage order meets it first");
    const blocker = await heldAsOwner((c) => c.query("select 1 from assets where id = $1 for no key update", [small]));
    const actor = { account: w.dm, campaign: w.campaign };
    const locker = started(actor, async (tx) => {
      await lockWriter(tx, actor);
      for (const setting of ["enable_indexscan", "enable_indexonlyscan", "enable_bitmapscan"]) await tx.query(`set local ${setting} = off`);
      await tx.query("set local plan_cache_mode = force_custom_plan");
      return (await tx.query<{ n: number }>("select hoard_lock_images($1::uuid[]) as n", [[large, small]])).rows[0]!.n;
    });
    assert.equal(await waitingOn(await locker.pid), "transactionid");
    // A caller that took the larger ID first, in storage order, would hold it now.
    await blocker.client.query("savepoint s");
    const larger = await blocker.client.query("select 1 from assets where id = $1 for no key update nowait", [large]).then(
      () => "free",
      (err: { code?: string }) => err.code ?? String(err),
    );
    await blocker.finish(false);
    assert.equal(larger, "free", "the locker waits at the smaller ID holding nothing");
    assert.equal(await locker.result, 2);
  });

  test("every function that locks several images names ID order in its text, before its lock, so no plan can change the order (FABLE-1, OPUS-1)", async () => {
    for (const fn of ["hoard_lock_images(uuid[])", "hoard_lock_page_images()", "hoard_purge_campaign(uuid)"]) {
      const { rows } = await owner.query<{ def: string }>("select pg_get_functiondef($1::regprocedure) as def", [fn]);
      assert.match(rows[0]!.def, /order by a\.id for no key update/, fn);
    }
  });

  test("the sweep reads its conditions again on the row it locks, so an image a transaction kept while the sweep read it stays (OPUS-2)", async () => {
    const w = await world(0);
    const image = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    await owner.query("update assets set unused_since = now() - interval '49 hours' where id = $1", [image]);
    // A writer that keeps the image without the campaign's lock, which no route is, committing once the sweep has read it.
    const keeper = await heldAsOwner((c) => c.query("update assets set unused_since = now() where id = $1", [image]));
    const sweep = started(null, async (tx) => (await tx.query<{ image_id: string }>("select image_id from hoard_sweep_images($1)", [w.campaign])).rows);
    assert.equal(await waitingOn(await sweep.pid), "transactionid", "the sweep read the image as unused and waits on its row");
    await keeper.finish(true);
    assert.deepEqual(await sweep.result, [], "and then reads it kept");
    assert.equal((await owner.query("select 1 from assets where id = $1", [image])).rowCount, 1);
  });

  test("hoard_keep_image() takes the campaign's lock in shared mode itself, so it waits for a sweep that holds it and answers once it ends, and a caller that holds it shared already goes on at once (OPUS-2)", async () => {
    const w = await world(0);
    const image = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    const sweeping = await heldAsOwner((c) => c.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [w.campaign]));
    const actor = { account: w.dm, campaign: w.campaign };
    const keep = started(actor, async (tx) => (await tx.query<{ kept: boolean }>("select hoard_keep_image($1) as kept", [image])).rows[0]!.kept);
    assert.equal(await waitingOn(await keep.pid), "advisory");
    await sweeping.finish(true);
    assert.equal(await keep.result, true);
    const held = await withScope(app, actor, async (tx) => {
      await lockWriter(tx, actor);
      return (await tx.query<{ kept: boolean }>("select hoard_keep_image($1) as kept", [image])).rows[0]!.kept;
    });
    assert.equal(held, true);
  });

  test("Delete now refuses without the campaign's lock what it would refuse under it, with the same answers in the same order, while a page write holds the lock: a Viewer, a Player at a page she reads and one she does not, a made-up page and a page outside the trash, and an archived campaign before its page (OPUS-4, D-261211-11)", async () => {
    const w = await world(2);
    const [viewer, player] = [await insertAccount(owner), await insertAccount(owner)];
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'viewer'), ($1, $3, 'player')", [w.campaign, viewer, player]);
    const shared = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "party" });
    const [hidden, outside] = [w.pages[0]!, w.pages[1]!];
    await owner.query("update pages set trashed_at = now() where id = $1", [hidden]);
    const [writing, release] = [latch(), gate()];
    const write = started({ account: w.dm, campaign: w.campaign }, async (tx) => {
      await lockCampaignShared(tx, w.campaign);
      writing.open();
      await release.wait;
    });
    await reached(writing.wait, write.result);
    const starting = (account: string, page: string) => {
      const actor = { account, campaign: w.campaign };
      return started(actor, (tx) => deleteForGood(tx, actor, page));
    };
    const deleteNow = (account: string, page: string) => answeredOrWaited(starting(account, page));
    assert.equal(await deleteNow(viewer, hidden), "403 read_only", "a Viewer");
    assert.equal(await deleteNow(player, shared), "403 read_only", "a Player at a page she reads and does not write");
    assert.equal(await deleteNow(player, hidden), "404 not_found", "a Player at a DM page in the trash");
    assert.equal(await deleteNow(w.dm, randomUUID()), "404 not_found", "a made-up page");
    assert.equal(await deleteNow(w.dm, outside), "409 not_in_trash", "a page outside the trash");
    const own = starting(w.dm, hidden);
    assert.equal(await answeredOrWaited(own), "waited on advisory", "and the DM's own Delete now waits for the write");
    release.open();
    await write.result;
    await own.result;
    assert.equal((await owner.query("select 1 from pages where id = $1", [hidden])).rowCount, 0, "then deletes the page");
    await owner.query("update campaigns set archived_at = now() where id = $1", [w.campaign]);
    assert.equal(await deleteNow(w.dm, outside), "409 campaign_archived", "an archived campaign answers before its page");
  });

  test("Delete now's read with no lock answers 409 campaign_archived, not 403 read_only, when an archive commits between its role's read and its page's (M4B1-ASTRA-03)", async () => {
    const w = await world(1);
    const page = w.pages[0]!;
    await owner.query("update pages set trashed_at = now() where id = $1", [page]);
    const actor = { account: w.dm, campaign: w.campaign };
    let archived = false;
    const answer = await withScope(app, actor, async (tx) => {
      // The archive commits on another connection just before the page's read under W, after the role's read.
      const between = {
        query: async (text: string, values?: unknown[]) => {
          if (!archived && text.includes("as trashed from pages p")) {
            await owner.query("update campaigns set archived_at = now() where id = $1", [w.campaign]);
            archived = true;
          }
          return tx.query(text, values);
        },
      } as unknown as pg.PoolClient;
      return deleteForGood(between, actor, page).then(
        () => "answered",
        (err: unknown) => (err instanceof HttpError ? `${err.status} ${err.code}` : String(err)),
      );
    });
    assert.equal(archived, true, "the archive committed between the two reads");
    assert.equal(answer, "409 campaign_archived");
    assert.equal((await owner.query("select 1 from pages where id = $1", [page])).rowCount, 1, "and nothing was deleted");
  });

  test("a page's delete, as the owner, locks the history total before any history row and its images before its uses, so a holder of either finds the page's rows still free while the delete waits (FABLE-2)", async () => {
    const w = await world(0);
    const free = async (sql: string, page: string) => {
      const probe = await heldAsOwner(async () => undefined);
      try {
        return (await probe.client.query(sql, [page])).rowCount;
      } finally {
        await probe.finish(false);
      }
    };
    for (const held of ["history_bytes", "the image"] as const) {
      const page = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm });
      await owner.query("insert into reveals (campaign_id, page_id, id, from_audience, to_audience, by_id, seq) values ($1, $2, $3, 'dms', 'party', $4, 1)", [w.campaign, page, randomUUID(), w.dm]);
      const image = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
      await insertUse(owner, w.campaign, page, image);
      const holding = await heldAsOwner((c) =>
        held === "history_bytes" ? c.query("select 1 from history_bytes where campaign_id = $1 for update", [w.campaign]) : c.query("select 1 from assets where id = $1 for no key update", [image]),
      );
      const gone = startedAsOwner("delete from pages where id = $1", [page]);
      assert.equal(await waitingOn(await gone.pid), "transactionid", `the delete waits on ${held}`);
      assert.equal(await free("select 1 from reveals where page_id = $1 for update nowait", page), 1, `with ${held} held, the page's history is still free`);
      assert.equal(await free("select 1 from asset_uses where page_id = $1 for update nowait", page), 1, `with ${held} held, the page's uses are still free`);
      await holding.finish(false);
      await gone.result;
      assert.equal((await owner.query("select 1 from pages where id = $1", [page])).rowCount, 0, `the delete went on once ${held} was free`);
    }
  });
});
