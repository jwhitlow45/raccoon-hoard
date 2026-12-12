import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { withTx } from "../auth/tx.ts";
import { withScope } from "../campaigns/scope.ts";
import { insertAccount, insertPage, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { PURGE_BATCH, purgePages } from "./purge.ts";

/**
 * The purge (docs/design/m3-pages.md, sections 5.7, 5.10, 5.11 and 6,
 * Appendix D): `hoard_purge_due()` and `hoard_purge_campaign()` run as the
 * app's role with no scope, as the hourly cleanup runs them, on rows whose
 * clock the tests shift as the owner, 31 days back for what is due and 29
 * for what is not. Section 12's Trash row's purge, Handles' 30-day purge,
 * Caps and departures' purge clauses, and the Catalog and no scope row
 * for the maintenance functions, and a stop ending a run early
 * (docs/design/m4b-images.md, D-261212-11).
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;
const quiet = { info: () => undefined, warn: () => undefined };

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url, max: 6 });
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

type World = { dm: string; player: string; campaign: string };

async function world(opts: { archived?: boolean } = {}): Promise<World> {
  const [dm, player] = [await insertAccount(owner, { displayName: "Bree" }), await insertAccount(owner, { displayName: "Corin" })];
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, 'One', $2, case when $3 then now() end)", [campaign, dm, opts.archived ?? false]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'player')", [campaign, dm, player]);
  return { dm, player, campaign };
}

/** One `hoard_purge_campaign()` call as the app's role with no scope. */
async function purgeOnce(campaign: string | null): Promise<{ pages: number; links: number }> {
  const { rows } = await withTx(app, (tx) => tx.query<{ pages_deleted: string; links_deleted: string }>("select pages_deleted, links_deleted from hoard_purge_campaign($1)", [campaign]));
  return { pages: Number(rows[0]?.pages_deleted ?? 0), links: Number(rows[0]?.links_deleted ?? 0) };
}

const due = async () => (await app.query<{ id: string }>("select c as id from hoard_purge_due() as c")).rows.map((r) => r.id);
const exists = async (page: string) => (await owner.query("select 1 from pages where id = $1", [page])).rowCount === 1;

/** A link row from `source`, detached `days` ago, with a sentence of `bytes` bytes, as the owner. */
async function detached(campaign: string, source: string, days: number, target: string | null = null): Promise<string> {
  const id = randomUUID();
  await owner.query(
    "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at) values ($1, $2, $3, 'body', $4, '', 0, 0, $5)",
    [source, id, campaign, target, ago(days)],
  );
  return id;
}

/** A pool whose transactions count the purge calls they make for `campaign`. Its own queries pass through uncounted. */
function countingCalls(base: pg.Pool, campaign: string): { pool: pg.Pool; calls: () => number } {
  let calls = 0;
  const hooked = Object.create(base) as pg.Pool;
  hooked.connect = (async (cb?: unknown) => {
    if (cb !== undefined) return (base.connect as (cb: unknown) => void)(cb);
    const client = await base.connect();
    const original = client.query;
    client.query = (async (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].includes("hoard_purge_campaign") && (args[1] as unknown[] | undefined)?.[0] === campaign) calls++;
      return (original as (...a: unknown[]) => Promise<unknown>).apply(client, args);
    }) as typeof client.query;
    const release = client.release;
    client.release = ((err?: Error | boolean) => {
      delete (client as { query?: unknown }).query;
      delete (client as { release?: unknown }).release;
      return release.call(client, err);
    }) as typeof client.release;
    return client;
  }) as pg.Pool["connect"];
  return { pool: hooked, calls: () => calls };
}

/** Every page of the campaign counts its bytes as a write would have stored them, as the owner. */
async function settle(campaign: string): Promise<void> {
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = $1", [campaign]);
}

/** Every page's `text_bytes` equals `hoard_page_bytes()`, and each `page_bytes` row the sum of its audience's. */
async function countsHold(campaign: string): Promise<void> {
  const pages = await owner.query<{ id: string; stored: number; counted: number }>("select id, text_bytes as stored, hoard_page_bytes(id) as counted from pages where campaign_id = $1", [campaign]);
  for (const p of pages.rows) assert.equal(p.stored, p.counted, `text_bytes of ${p.id}`);
  const rows = await owner.query<{ owner_id: string | null; bytes: string; summed: string }>(
    `select b.owner_id, b.bytes, coalesce((select sum(p.text_bytes) from pages p where p.campaign_id = b.campaign_id and p.owner_id is not distinct from b.owner_id), 0) as summed
       from page_bytes b where b.campaign_id = $1`,
    [campaign],
  );
  for (const r of rows.rows) assert.equal(Number(r.bytes), Number(r.summed), `page_bytes of ${r.owner_id ?? "the DMs"}`);
}

describe("the purge", () => {
  test("deletes pages trashed over 30 days ago, in an open and an archived campaign, with their fields and links, keeps the rest, and leaves links to them dead", async () => {
    for (const archived of [false, true]) {
      const w = await world({ archived });
      const old = await insertPage(owner, { campaign: w.campaign, trashedAt: ago(31) });
      const young = await insertPage(owner, { campaign: w.campaign, trashedAt: ago(29) });
      const live = await insertPage(owner, { campaign: w.campaign });
      await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"dead\"')", [w.campaign, old]);
      const toOld = await detached(w.campaign, live, 0, old);
      await owner.query("update page_links set detached_at = null where id = $1", [toOld]);
      await settle(w.campaign);
      assert.ok((await due()).includes(w.campaign));
      assert.deepEqual(await purgeOnce(w.campaign), { pages: 1, links: 0 });
      assert.equal(await exists(old), false, archived ? "archived" : "open");
      assert.equal(await exists(young), true);
      assert.equal(await exists(live), true);
      assert.equal((await owner.query("select 1 from page_fields where page_id = $1", [old])).rowCount, 0);
      const link = await owner.query<{ target_page_id: string | null }>("select target_page_id from page_links where id = $1", [toOld]);
      assert.deepEqual(link.rows, [{ target_page_id: null }], "a dead link keeps its row");
      assert.equal((await due()).includes(w.campaign), false, "nothing more is due");
      await countsHold(w.campaign);
    }
  });

  test("deletes link rows detached over 30 days ago and sets their pages' counted bytes again", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign });
    await detached(w.campaign, page, 31);
    const kept = await detached(w.campaign, page, 29);
    await settle(w.campaign);
    assert.deepEqual(await purgeOnce(w.campaign), { pages: 0, links: 1 });
    assert.deepEqual((await owner.query<{ id: string }>("select id from page_links where source_page_id = $1", [page])).rows.map((r) => r.id), [kept]);
    await countsHold(w.campaign);
  });

  test("deletes a departed owner's only-me pages 30 days on, in the trash or not, then the departure and the owner's count, and nothing after a rejoin", async () => {
    const w = await world();
    const pages = [await insertPage(owner, { campaign: w.campaign, owner: w.player, textBytes: 10 }), await insertPage(owner, { campaign: w.campaign, owner: w.player, trashedAt: ago(1), textBytes: 5 })];
    await withScope(app, { account: w.player, campaign: w.campaign }, (tx) => tx.query("delete from campaign_members where account_id = $1", [w.player]));
    await owner.query("update page_owner_departures set departed_at = $2 where campaign_id = $1", [w.campaign, ago(29)]);
    await purgeOnce(w.campaign);
    assert.equal((await owner.query("select 1 from pages where id = any($1)", [pages])).rowCount, 2, "29 days on, kept");
    await owner.query("update page_owner_departures set departed_at = $2 where campaign_id = $1", [w.campaign, ago(31)]);
    assert.ok((await due()).includes(w.campaign));
    assert.deepEqual(await purgeOnce(w.campaign), { pages: 2, links: 0 });
    assert.equal((await owner.query("select 1 from pages where id = any($1)", [pages])).rowCount, 0);
    assert.equal((await owner.query("select 1 from page_owner_departures where campaign_id = $1", [w.campaign])).rowCount, 0);
    assert.equal((await owner.query("select 1 from page_bytes where campaign_id = $1 and owner_id = $2", [w.campaign, w.player])).rowCount, 0);

    const v = await world();
    const page = await insertPage(owner, { campaign: v.campaign, owner: v.player });
    await owner.query("insert into page_owner_departures (campaign_id, account_id, id, departed_at) values ($1, $2, $3, $4)", [v.campaign, v.player, randomUUID(), ago(31)]);
    assert.ok((await due()).includes(v.campaign), "a departure of a member is due, to be deleted");
    await purgeOnce(v.campaign);
    assert.equal(await exists(page), true, "a member's pages stay");
    assert.equal((await owner.query("select 1 from page_owner_departures where campaign_id = $1", [v.campaign])).rowCount, 0, "and the stale row goes");
  });

  test("deletes a freed departure's pages at the next purge, whatever its age, and leaves another account's alone", async () => {
    const w = await world();
    const other = await insertAccount(owner);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [w.campaign, other]);
    const mine = await insertPage(owner, { campaign: w.campaign, owner: w.player });
    const theirs = await insertPage(owner, { campaign: w.campaign, owner: other });
    await withScope(app, { account: w.dm, campaign: w.campaign }, (tx) => tx.query("delete from campaign_members where account_id = any($1)", [[w.player, other]]));
    const seat = (await owner.query<{ id: string }>("select id from page_owner_departures where account_id = $1", [w.player])).rows[0]!.id;
    await withScope(app, { account: w.dm, campaign: w.campaign }, (tx) => tx.query("select hoard_free_seat($1)", [seat]));
    await purgeOnce(w.campaign);
    assert.equal(await exists(mine), false);
    assert.equal(await exists(theirs), true, "a departure not freed keeps its 30 days");
  });

  test("with no scope as the app's role, a valid campaign purges and a null one touches nothing, and hoard_purge_due() lists the campaigns due in ascending order", async () => {
    const worlds = [await world(), await world(), await world()];
    for (const w of worlds) await insertPage(owner, { campaign: w.campaign, trashedAt: ago(31) });
    const listed = (await due()).filter((id) => worlds.some((w) => w.campaign === id));
    assert.deepEqual(listed, worlds.map((w) => w.campaign).sort());
    assert.deepEqual(await purgeOnce(null), { pages: 0, links: 0 });
    assert.deepEqual((await withTx(app, (tx) => tx.query("select * from hoard_purge_campaign(null)"))).rows, [], "a null campaign returns no row");
    assert.equal((await owner.query("select 1 from pages where campaign_id = any($1)", [worlds.map((w) => w.campaign)])).rowCount, 3);
    assert.deepEqual(await purgeOnce(worlds[0]!.campaign), { pages: 1, links: 0 });
  });

  test("a backlog of more than a batch of expired pages and 5,000 expired detached link rows drains in one cleanup run (M3-ASTRA-12, SEC-13)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign });
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at)
       select $1, gen_random_uuid(), $2, 'body', null, '', 0, 0, $3 from generate_series(1, $4)`,
      [page, w.campaign, ago(31), PURGE_BATCH.links + 7],
    );
    await owner.query(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, body, trashed_at)
       select gen_random_uuid(), $1, 'person', 'Old', '{old}', 'dms', '{"type":"doc","content":[{"type":"paragraph"}]}', $2 from generate_series(1, $3)`,
      [w.campaign, ago(31), PURGE_BATCH.pages + 3],
    );
    await settle(w.campaign);
    const lines: Array<Record<string, unknown>> = [];
    const total = await purgePages(app, { info: (obj: Record<string, unknown>, msg: string) => lines.push({ ...obj, msg }), warn: () => undefined } as never);
    assert.ok(total >= PURGE_BATCH.pages + 3);
    assert.equal((await owner.query("select 1 from page_links where source_page_id = $1", [page])).rowCount, 0);
    assert.equal((await owner.query("select 1 from pages where campaign_id = $1 and trashed_at is not null", [w.campaign])).rowCount, 0);
    assert.deepEqual(lines.filter((l) => l.campaignId === w.campaign), [{ campaignId: w.campaign, count: PURGE_BATCH.pages + 3, msg: "pages purged" }], "one line for the campaign, with its count");
    await countsHold(w.campaign);
  });

  test("a stop ends a run before its next call and its next campaign, and the campaign it stopped in still gets its `then` (D-261212-11)", async () => {
    const [first, second] = [await world(), await world()].sort((x, y) => x.campaign.localeCompare(y.campaign));
    await owner.query(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, body, trashed_at)
       select gen_random_uuid(), $1, 'person', 'Old', '{old}', 'dms', '{"type":"doc","content":[{"type":"paragraph"}]}', $2 from generate_series(1, $3)`,
      [first!.campaign, ago(31), PURGE_BATCH.pages + 3],
    );
    await settle(first!.campaign);
    const kept = await insertPage(owner, { campaign: second!.campaign, trashedAt: ago(31) });
    // The stop comes once the first campaign's first call has run.
    const counted = countingCalls(app, first!.campaign);
    const reached: string[] = [];
    const lines: Array<Record<string, unknown>> = [];
    const total = await purgePages(counted.pool, { info: (obj: Record<string, unknown>, msg: string) => lines.push({ ...obj, msg }), warn: () => undefined } as never, {
      then: async (campaignId) => void reached.push(campaignId),
      stopping: () => counted.calls() > 0,
    });
    assert.equal(counted.calls(), 1);
    assert.equal(total, PURGE_BATCH.pages);
    assert.equal((await owner.query("select 1 from pages where campaign_id = $1", [first!.campaign])).rowCount, 3, "the next call never started");
    assert.deepEqual(lines.filter((l) => l.campaignId === first!.campaign), [{ campaignId: first!.campaign, count: PURGE_BATCH.pages, msg: "pages purged" }]);
    assert.ok(reached.includes(first!.campaign), "the campaign it stopped in gets its `then`");
    assert.ok(!reached.includes(second!.campaign), "and the next campaign is never reached");
    assert.equal(await exists(kept), true);
    await purgePages(app, quiet);
    assert.equal(await exists(kept), false, "the next run purges the rest");
    assert.equal((await owner.query("select 1 from pages where campaign_id = $1", [first!.campaign])).rowCount, 0);
    await countsHold(first!.campaign);
  });

  test("a backlog of more than 5,000 expired detached link rows and no expired page drains in one cleanup run, which logs no page line (M3F-OPUS-1)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign });
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at)
       select $1, gen_random_uuid(), $2, 'body', null, '', 0, 0, $3 from generate_series(1, $4)`,
      [page, w.campaign, ago(31), PURGE_BATCH.links + 7],
    );
    await settle(w.campaign);
    const lines: Array<Record<string, unknown>> = [];
    await purgePages(app, { info: (obj: Record<string, unknown>, msg: string) => lines.push({ ...obj, msg }), warn: () => undefined } as never);
    assert.equal((await owner.query("select 1 from page_links where source_page_id = $1", [page])).rowCount, 0, "none left after one run");
    assert.equal(await exists(page), true);
    assert.deepEqual(lines.filter((l) => l.campaignId === w.campaign), [], "no page went, so no line");
    await countsHold(w.campaign);
  });

  test("a call over a full batch of detached link rows deletes the oldest first, so the newest stay for the next call", async () => {
    const w = await world();
    const pages = [await insertPage(owner, { campaign: w.campaign }), await insertPage(owner, { campaign: w.campaign })];
    // Random handles and two sources, so neither the handles' order nor the sources' is the order of age.
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at)
       select ($1::uuid[])[1 + g % 2], gen_random_uuid(), $2, 'body', null, '', 0, 0, $3::timestamptz - g * interval '1 second' from generate_series(1, $4) g`,
      [pages, w.campaign, ago(31), PURGE_BATCH.links + 7],
    );
    await settle(w.campaign);
    const newest = (await owner.query<{ id: string }>("select id from page_links where campaign_id = $1 order by detached_at desc limit 7", [w.campaign])).rows.map((r) => r.id).sort();
    assert.deepEqual(await purgeOnce(w.campaign), { pages: 0, links: PURGE_BATCH.links });
    const left = (await owner.query<{ id: string }>("select id from page_links where campaign_id = $1", [w.campaign])).rows.map((r) => r.id).sort();
    assert.deepEqual(left, newest, "the 7 newest stay");
    await countsHold(w.campaign);
  });
});
