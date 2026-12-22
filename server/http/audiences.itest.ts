import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { PAGE_SESSION_HEADER, type HistoryAnswer, type HistoryChange, type Page, type PageAudience, type TrashRow } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import type { DiskStats } from "../disk.ts";
import { freshIp, insertAccount, insertPage, insertPlayers, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Sharing a page and hiding it again through the routes
 * (docs/design/m4-audiences.md, sections 2, 4, 5.2, 5.3 and 7, and section
 * 12's Sharing, Read only, Trash and Members rows, with Every route every
 * role, History, Logs and CSRF for the audience and history routes). Every
 * request runs as the app's own role. The campaigns, members, pages and
 * history a test starts from are made as the owner. Commit 1's
 * server/pages/history.itest.ts holds the same rows' clauses in SQL, the
 * trim's races among them, which the route reaches through the same
 * statements in the same order.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** The DMs' budget and cap at their least, for the tests that fill them. */
let tight: FastifyInstance;
/** A disk with 1 GiB free, under the 2 GiB floor. */
let lowDisk: FastifyInstance;
const log = new LogCapture();
/** Display names, titles and cookies, none of which may reach the log. */
const canaries: string[] = [];

const TIGHT = { PAGES_PER_CAMPAIGN: 100, PAGES_PER_PLAYER: 2, PAGE_BYTES_DMS: 1_048_576, PAGE_BYTES_PER_PLAYER: 1_048_576 };

function config(env: Record<string, string> = {}) {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, ...env });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url, max: 12 });
  owner = ownerPool(db.url);
  app = await buildApp({ config: config(), pool, log, dist: null });
  tight = await buildApp({ config: config(Object.fromEntries(Object.entries(TIGHT).map(([k, v]) => [k, String(v)]))), pool, log, dist: null });
  const short: DiskStats = { bavail: 1_048_576, bsize: 1_024 };
  lowDisk = await buildApp({ config: config(), pool, log, dist: null, measureDisk: async () => short });
});

after(async () => {
  await app?.close();
  await tight?.close();
  await lowDisk?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; session: string; name: string };
type Role = "dm" | "player" | "viewer";

/** An account with a canary name, and a signed-in device of it. */
async function member(name = `Canary ${randomUUID().slice(0, 8)}`): Promise<Who> {
  const id = await insertAccount(pool, { email: `canary-${randomUUID().slice(0, 8)}@example.com`, displayName: name });
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  canaries.push(name, row.token);
  return { id, cookie: row.token, session: row.id, name };
}

/** Another signed-in device of the same account, for writes past one session's `page:writes`. */
async function device(who: Who): Promise<Who> {
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, who.id));
  assert.ok(row);
  return { ...who, cookie: row.token, session: row.id };
}

async function seeded(members: Array<[Who, Role]>, opts: { archived?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, 'Canary campaign', $2, case when $3 then now() end)", [id, members[0]?.[0].id ?? null, opts.archived ?? false]);
  for (const [who, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

/** A campaign with two DMs, two Players and a Viewer, and a DM page only the DMs read. */
async function table(opts: { archived?: boolean } = {}) {
  const [dm, dm2, bree, corin, viewer] = [await member("Ash"), await member("Wren"), await member("Bree"), await member("Corin"), await member("Vale")];
  const campaign = await seeded(
    [
      [dm, "dm"],
      [dm2, "dm"],
      [bree, "player"],
      [corin, "player"],
      [viewer, "viewer"],
    ],
    opts,
  );
  const title = `Canary page ${randomUUID().slice(0, 8)}`;
  canaries.push(title);
  const page = await insertPage(owner, { campaign, title, createdBy: dm.id, textBytes: 0 });
  // Counted as the routes count it, so a change that ends with `storeBytes()` stores what it found.
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
  return { dm, dm2, bree, corin, viewer, campaign, page };
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, on: FastifyInstance = app, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
  const all = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session } : {}), ...headers };
  return on.inject({ method, url, remoteAddress: freshIp(), headers: all, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
}

const share = (who: Who | null, campaign: string, page: string, body: unknown, on: FastifyInstance = app) => call("POST", `/api/campaigns/${campaign}/pages/${page}/audience`, who, body, on);
const history = (who: Who | null, campaign: string, page: string) => call("GET", `/api/campaigns/${campaign}/pages/${page}/history`, who);
const read = (who: Who | null, campaign: string, page: string) => call("GET", `/api/campaigns/${campaign}/pages/${page}`, who);

/** A change the route must make, answering the page's audience as its DM reads it. */
async function shared(who: Who, campaign: string, page: string, body: unknown, on: FastifyInstance = app): Promise<PageAudience> {
  const res = await share(who, campaign, page, body, on);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ audience: PageAudience }>().audience;
}

async function changes(who: Who, campaign: string, page: string): Promise<HistoryChange[]> {
  return (await answered(who, campaign, page)).changes;
}

/** The history route's whole answer: the changes, and whether the campaign's history was ever trimmed. */
async function answered(who: Who, campaign: string, page: string): Promise<HistoryAnswer> {
  const res = await history(who, campaign, page);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<HistoryAnswer>();
}

/** Everything of a page a write could change, read as the owner past the policies: the row, its fields, its links and its history. */
async function stored(page: string): Promise<unknown> {
  const row = (await owner.query("select audience, readers, title, type, body, body_rev, body_save, updated_at, trashed_at, trashed_by, text_bytes from pages where id = $1", [page])).rows[0];
  const fields = (await owner.query("select key, value, updated_at from page_fields where page_id = $1 order by key", [page])).rows;
  const links = (await owner.query("select id, source_part, target_page_id, sentence, detached_at from page_links where source_page_id = $1 order by id", [page])).rows;
  const reveals = (await owner.query("select * from reveals where page_id = $1 order by seq", [page])).rows;
  return { row, fields, links, reveals };
}

/** The campaign's history total as its trigger keeps it. */
async function historyBytes(campaign: string): Promise<number> {
  const { rows } = await owner.query<{ bytes: string }>("select bytes::text from history_bytes where campaign_id = $1", [campaign]);
  return Number(rows[0]?.bytes ?? 0);
}

function linesSince(from: number): Array<Record<string, unknown>> {
  return log.lines
    .slice(from)
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const party = { audience: "party" } as const;
const only = { audience: "dms" } as const;
const chosen = (...who: Who[]) => ({ audience: "chosen", readers: who.map((w) => w.id) });

describe("sharing a page", () => {
  test("a DM widens, narrows and does both, each change answered in the DM's shape, recorded once with its time and who, and logged by IDs and a count", async () => {
    const { dm, dm2, bree, corin, campaign, page } = await table();
    const before = (await owner.query<{ updated_at: Date; body_rev: number }>("select updated_at, body_rev from pages where id = $1", [page])).rows[0]!;
    const from = log.lines.length;
    assert.deepEqual(await shared(dm, campaign, page, party), { kind: "party", readers: [] });
    assert.deepEqual(await shared(dm2, campaign, page, chosen(corin, bree)), {
      kind: "chosen",
      readers: [
        { id: bree.id, displayName: "Bree" },
        { id: corin.id, displayName: "Corin" },
      ],
    });
    // Bree to Corin takes one away and adds none: a narrowing. Corin alone to Bree alone does both.
    assert.deepEqual(await shared(dm, campaign, page, chosen(corin)), { kind: "chosen", readers: [{ id: corin.id, displayName: "Corin" }] });
    assert.deepEqual(await shared(dm, campaign, page, chosen(bree)), { kind: "chosen", readers: [{ id: bree.id, displayName: "Bree" }] });
    assert.deepEqual(await shared(dm, campaign, page, only), { kind: "dms", readers: [] });
    const list = await changes(dm, campaign, page);
    const [ids] = [[bree.id, corin.id].sort()];
    assert.deepEqual(
      list.map((c) => [c.item, c.by, c.from.kind, c.from.readers.map((r) => r.displayName), c.to.kind, c.to.readers.map((r) => r.displayName)]),
      [
        ["page", "Ash", "chosen", ["Bree"], "dms", []],
        ["page", "Ash", "chosen", ["Corin"], "chosen", ["Bree"]],
        ["page", "Ash", "chosen", bree.id < corin.id ? ["Bree", "Corin"] : ["Corin", "Bree"], "chosen", ["Corin"]],
        ["page", "Wren", "party", [], "chosen", bree.id < corin.id ? ["Bree", "Corin"] : ["Corin", "Bree"]],
        ["page", "Ash", "dms", [], "party", []],
      ],
    );
    assert.deepEqual(list[1]!.to.readers, [{ id: bree.id, displayName: "Bree" }]);
    assert.ok(ids.length === 2);
    const times = list.map((c) => Date.parse(c.at));
    assert.ok(times.every((t, i) => i === 0 || t <= times[i - 1]!), "newest first");
    // Sharing changes nothing a reader reads in the page, so neither its time nor its revision moves (section 5.2).
    const after = (await owner.query<{ updated_at: Date; body_rev: number }>("select updated_at, body_rev from pages where id = $1", [page])).rows[0]!;
    assert.deepEqual(after, before);
    const lines = linesSince(from).filter((l) => l.msg === "audience changed");
    assert.deepEqual(
      lines.map(({ campaignId, pageId, accountId, item, from: was, to, readers }) => ({ campaignId, pageId, accountId, item, from: was, to, readers })),
      [
        { campaignId: campaign, pageId: page, accountId: dm.id, item: "page", from: "dms", to: "party", readers: 0 },
        { campaignId: campaign, pageId: page, accountId: dm2.id, item: "page", from: "party", to: "chosen", readers: 2 },
        { campaignId: campaign, pageId: page, accountId: dm.id, item: "page", from: "chosen", to: "chosen", readers: 1 },
        { campaignId: campaign, pageId: page, accountId: dm.id, item: "page", from: "chosen", to: "chosen", readers: 1 },
        { campaignId: campaign, pageId: page, accountId: dm.id, item: "page", from: "chosen", to: "dms", readers: 0 },
      ],
    );
  });

  test("the same audience twice records one change, readers in any order and case read as one list, and Undo is a change of its own", async () => {
    const { dm, bree, corin, campaign, page } = await table();
    await shared(dm, campaign, page, chosen(bree, corin));
    const once = await stored(page);
    const from = log.lines.length;
    await shared(dm, campaign, page, { audience: "chosen", readers: [corin.id.toUpperCase(), bree.id, corin.id] });
    assert.deepEqual(await stored(page), once, "nothing written");
    assert.deepEqual(linesSince(from).filter((l) => l.msg === "audience changed"), []);
    assert.deepEqual((await owner.query<{ readers: string[] }>("select readers from pages where id = $1", [page])).rows[0]!.readers, [bree.id, corin.id].sort());
    // Hide again, then Undo, which sends the audience before.
    await shared(dm, campaign, page, only);
    await shared(dm, campaign, page, chosen(corin, bree));
    const list = await changes(dm, campaign, page);
    assert.deepEqual(
      list.map((c) => [c.from.kind, c.to.kind]),
      [
        ["dms", "chosen"],
        ["chosen", "dms"],
        ["dms", "chosen"],
      ],
    );
    const seqs = (await owner.query<{ seq: number }>("select seq from reveals where page_id = $1 order by seq", [page])).rows.map((r) => r.seq);
    assert.deepEqual(seqs, [1, 2, 3]);
  });

  test("a reader list naming anyone but a current Player answers 409 readers_changed with those IDs, changing nothing", async () => {
    const { dm, dm2, bree, corin, viewer, campaign, page } = await table();
    const stranger = await member();
    const elsewhere = await member();
    await seeded([
      [stranger, "dm"],
      [elsewhere, "player"],
    ]);
    const left = await member();
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, left.id]);
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, left.id]);
    const madeUp = randomUUID();
    const before = await stored(page);
    for (const who of [viewer, dm2, stranger, elsewhere, left]) {
      const res = await share(dm, campaign, page, chosen(bree, who));
      assert.equal(res.statusCode, 409, res.body);
      assert.deepEqual(res.json(), { error: "readers_changed", ids: [who.id] });
    }
    const res = await share(dm, campaign, page, { audience: "chosen", readers: [madeUp, corin.id, viewer.id] });
    assert.deepEqual(res.json(), { error: "readers_changed", ids: [madeUp, viewer.id].sort() });
    assert.deepEqual(await stored(page), before);
  });

  test("a change that says which audience it read is made only while the page still has it, else 409 audience_changed with nothing changed (D-261207-7)", async () => {
    const { dm, dm2, bree, corin, campaign, page } = await table();
    await shared(dm, campaign, page, chosen(bree, corin));
    // The same audience, its readers in any order and case: the change is made, as it is with no audience sent.
    const read = { kind: "chosen", readers: [corin.id.toUpperCase(), bree.id] };
    assert.deepEqual(await shared(dm, campaign, page, { ...chosen(corin), from: read }), { kind: "chosen", readers: [{ id: corin.id, displayName: "Corin" }] });
    // Another DM hid it from Corin since this asker read it: Bree's share built on the old read is refused, and nothing is written.
    await shared(dm2, campaign, page, only);
    const before = await stored(page);
    const from = log.lines.length;
    const stale = await share(dm, campaign, page, { ...chosen(corin, bree), from: { kind: "chosen", readers: [corin.id] } });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.deepEqual(stale.json(), { error: "audience_changed" });
    assert.deepEqual(await stored(page), before);
    assert.deepEqual(linesSince(from).filter((l) => l.msg === "audience changed"), []);
    // Even when the page already has the audience asked for, a stale read is refused rather than answered as done.
    const already = await share(dm, campaign, page, { ...only, from: { kind: "party", readers: [] } });
    assert.equal(already.statusCode, 409);
    assert.deepEqual(await stored(page), before);
    // With no audience read, the last writer wins, as the picker's change does (section 5.2).
    assert.deepEqual(await shared(dm, campaign, page, chosen(bree)), { kind: "chosen", readers: [{ id: bree.id, displayName: "Bree" }] });
    // Chosen Players other than those read are another audience too.
    const others = await share(dm, campaign, page, { ...chosen(bree, corin), from: { kind: "chosen", readers: [corin.id] } });
    assert.equal(others.statusCode, 409);
    assert.deepEqual(others.json(), { error: "audience_changed" });
    // A Player, who writes no DM page, meets read_only whatever audience they say they read, so the check tells them nothing.
    for (const kind of ["chosen", "dms"]) {
      const res = await share(bree, campaign, page, { ...party, from: { kind, readers: kind === "chosen" ? [bree.id] : [] } });
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json(), { error: "read_only" });
    }
    for (const body of [{ ...party, from: { kind: "everyone", readers: [] } }, { ...party, from: { kind: "dms" } }, { ...party, from: { kind: "chosen", readers: ["not-an-id"] } }]) {
      const res = await share(dm, campaign, page, body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
    }
  });

  test("a request that is no audience answers 400 invalid_body, and an only-me page keeps its audience, a promoted DM's included", async () => {
    const { dm, bree, campaign, page } = await table();
    for (const body of [{}, { audience: "author" }, { audience: "everyone" }, { audience: "chosen" }, { audience: "chosen", readers: [] }, { audience: "party", readers: [bree.id] }, { audience: "chosen", readers: ["not-an-id"] }, { audience: "chosen", readers: Array.from({ length: 501 }, () => randomUUID()) }]) {
      const res = await share(dm, campaign, page, body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.equal(res.json<{ error: string }>().error, "invalid_body");
    }
    const mine = await insertPage(owner, { campaign, owner: bree.id });
    const promoted = await insertPage(owner, { campaign, owner: dm.id });
    for (const [who, id] of [
      [bree, mine],
      [dm, promoted],
    ] as const) {
      const before = await stored(id);
      const res = await share(who, campaign, id, party);
      assert.equal(res.statusCode, 400, res.body);
      assert.deepEqual(res.json(), { error: "invalid_body", field: "audience" });
      assert.deepEqual(await stored(id), before);
    }
  });

  test("an archived campaign answers 409 campaign_archived and writes nothing", async () => {
    const { dm, campaign, page } = await table({ archived: true });
    const before = await stored(page);
    const res = await share(dm, campaign, page, party);
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "campaign_archived" });
    assert.deepEqual(await stored(page), before);
  });

  test("a page in the trash takes a change, so a DM can hide it before restoring it", async () => {
    const { dm, bree, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party", trashedAt: new Date() });
    assert.deepEqual(await shared(dm, campaign, page, chosen(bree)), { kind: "chosen", readers: [{ id: bree.id, displayName: "Bree" }] });
    assert.equal((await read(bree, campaign, page)).statusCode, 404, "still in the trash");
  });

  test("a widening meets the free-disk stop and a narrowing never does, and neither meets the DMs' budget, which history never counts against", async () => {
    const { dm, bree, campaign, page } = await table();
    const refused = await share(dm, campaign, page, party, lowDisk);
    assert.equal(refused.statusCode, 507);
    assert.deepEqual(refused.json(), { error: "storage_full" });
    assert.equal((await owner.query("select 1 from reveals where page_id = $1", [page])).rowCount, 0);
    await shared(dm, campaign, page, party);
    assert.deepEqual(await shared(dm, campaign, page, chosen(bree), lowDisk), { kind: "chosen", readers: [{ id: bree.id, displayName: "Bree" }] });
    assert.deepEqual(await shared(dm, campaign, page, only, lowDisk), { kind: "dms", readers: [] });
    // The DMs' budget full: every change passes, since history counts against no page budget (D-261206-44).
    await insertPage(owner, { campaign, textBytes: TIGHT.PAGE_BYTES_DMS });
    const budget = (await owner.query<{ bytes: string }>("select bytes::text from page_bytes where campaign_id = $1 and owner_id is null", [campaign])).rows[0]!.bytes;
    assert.ok(Number(budget) >= TIGHT.PAGE_BYTES_DMS);
    await shared(dm, campaign, page, party, tight);
    await shared(dm, campaign, page, chosen(bree), tight);
    assert.equal((await owner.query<{ bytes: string }>("select bytes::text from page_bytes where campaign_id = $1 and owner_id is null", [campaign])).rows[0]!.bytes, budget);
  });

  test("a change counts 256 bytes and 16 for each reader on both sides toward the campaign's history, 500 readers a side included, and nothing toward the DMs' pages", async () => {
    const { dm, campaign, page } = await table();
    const readers = await insertPlayers(owner, campaign, 500);
    const pages = (await owner.query<{ bytes: string }>("select coalesce(sum(bytes), 0)::text as bytes from page_bytes where campaign_id = $1", [campaign])).rows[0]!.bytes;
    await shared(dm, campaign, page, { audience: "chosen", readers });
    assert.equal(await historyBytes(campaign), 256 + 16 * 500);
    await shared(dm, campaign, page, { audience: "chosen", readers: readers.slice(0, 499) });
    assert.equal(await historyBytes(campaign), 256 + 16 * 500 + 256 + 16 * 999);
    assert.equal((await owner.query<{ bytes: string }>("select coalesce(sum(bytes), 0)::text as bytes from page_bytes where campaign_id = $1", [campaign])).rows[0]!.bytes, pages);
    const res = await read(dm, campaign, page);
    assert.equal(res.json<{ page: Page }>().page.audience.readers?.length, 499);
  });

  test("a page below 500 changes trims nothing, the 501st deletes its oldest, and the history lists the newest 500, the campaign's history called trimmed from then on for every page (B4-FABLE-20)", async () => {
    const { dm, campaign, page } = await table();
    const quiet = await insertPage(owner, { campaign, createdBy: dm.id });
    assert.deepEqual(await answered(dm, campaign, quiet), { changes: [], trimmed: false }, "no history, whole");
    await owner.query(
      `insert into reveals (campaign_id, page_id, id, from_audience, to_audience, seq, at)
       select $1, $2, gen_random_uuid(), case when g % 2 = 0 then 'party' else 'dms' end, case when g % 2 = 0 then 'dms' else 'party' end, g, now() - make_interval(secs => 1000 - g)
         from generate_series(1, 499) g`,
      [campaign, page],
    );
    await shared(dm, campaign, page, party);
    const seqs = async () => (await owner.query<{ seq: number }>("select seq from reveals where page_id = $1 order by seq", [page])).rows.map((r) => r.seq);
    assert.equal((await seqs()).length, 500);
    assert.equal((await seqs())[0], 1);
    assert.equal((await answered(dm, campaign, page)).trimmed, false, "500 kept, none trimmed");
    await shared(dm, campaign, page, only);
    const now = await seqs();
    assert.equal(now.length, 500);
    assert.equal(now[0], 2, "the oldest went");
    assert.equal(now.at(-1), 501);
    const { changes: list, trimmed } = await answered(dm, campaign, page);
    assert.equal(list.length, 500);
    assert.deepEqual([list[0]!.from.kind, list[0]!.to.kind, list[0]!.by], ["party", "dms", "Ash"]);
    assert.equal(list.at(-1)!.by, null, "a change seeded with no DM reads as a former member's");
    assert.equal(trimmed, true);
    assert.deepEqual(await answered(dm, campaign, quiet), { changes: [], trimmed: true }, "the mark is the campaign's, so a page with no change kept reads it too");
  });

  test("narrowing at the campaign's full 32 MiB deletes its oldest changes and keeps every member's access", async () => {
    const { dm, bree, corin, viewer, campaign, page } = await table();
    const others: string[] = [];
    for (let i = 0; i < 5; i++) others.push(await insertPage(owner, { campaign, audience: "chosen", readers: [bree.id] }));
    const many = await insertPlayers(owner, campaign, 120);
    // 2,064 changes of 16,256 bytes over the other pages, under 500 each, 33,552,384 bytes, 2,048 short of the allowance.
    await owner.query(
      `with list as (select array(select gen_random_uuid() from generate_series(1, 500)) as ids)
       insert into reveals (campaign_id, page_id, id, from_audience, from_readers, to_audience, to_readers, seq, at)
       select $1, ($2::uuid[])[1 + (g - 1) % 5], gen_random_uuid(), 'chosen', l.ids, 'chosen', l.ids, 1 + (g - 1) / 5, now() - make_interval(secs => 5000 - g)
         from generate_series(1, 2064) g cross join list l`,
      [campaign, others],
    );
    assert.equal(await historyBytes(campaign), 2064 * 16_256);
    const access = async () => {
      const out: number[] = [];
      for (const who of [bree, corin, viewer]) for (const id of [page, ...others]) out.push((await read(who, campaign, id)).statusCode);
      return out;
    };
    await shared(dm, campaign, page, party);
    assert.equal(await historyBytes(campaign), 2064 * 16_256 + 256, "a widening that fits deletes nothing");
    assert.equal((await answered(dm, campaign, page)).trimmed, false);
    const before = await access();
    const oldest = (await owner.query<{ id: string }>("select id from reveals where campaign_id = $1 order by at, id limit 1", [campaign])).rows[0]!.id;
    // The party to 120 chosen Players widens for no one, and its 2,176 bytes pass the 1,792 left.
    await shared(dm, campaign, page, { audience: "chosen", readers: many }, lowDisk);
    assert.ok((await historyBytes(campaign)) <= 33_554_432);
    assert.equal((await owner.query("select 1 from reveals where id = $1", [oldest])).rowCount, 0, "the campaign's oldest change went");
    assert.equal((await answered(dm, campaign, page)).trimmed, true, "and the history says it was trimmed (B4-FABLE-20)");
    const sum = (await owner.query<{ n: string }>("select sum(256 + 16 * (cardinality(from_readers) + cardinality(to_readers)))::text as n from reveals where campaign_id = $1", [campaign])).rows[0]!.n;
    assert.equal(await historyBytes(campaign), Number(sum), "the total is the sum of the rows kept");
    const after = await access();
    // Only the change itself moved anyone: no one here reads the page now, and every other page reads as before.
    assert.deepEqual(
      after.filter((_, i) => i % 6 !== 0),
      before.filter((_, i) => i % 6 !== 0),
    );
    assert.deepEqual([before[0], before[6], before[12]], [200, 200, 200]);
    assert.deepEqual([after[0], after[6], after[12]], [404, 404, 404]);
  });

  test("changes sent at once take the page's lock one at a time, and the page ends as the replay of its history by seq", async () => {
    const { dm, dm2, bree, corin, campaign, page } = await table();
    const devices: Who[] = [];
    for (let i = 0; i < 4; i++) devices.push(await device(i % 2 ? dm : dm2));
    const bodies = [party, chosen(bree), chosen(corin), only, chosen(bree, corin), party, only, chosen(corin)];
    const answers = await Promise.all(bodies.map((body, i) => share(devices[i % devices.length]!, campaign, page, body)));
    for (const res of answers) assert.equal(res.statusCode, 200, res.body);
    const rows = (await owner.query<{ from_audience: string; from_readers: string[]; to_audience: string; to_readers: string[]; seq: number }>("select from_audience, from_readers, to_audience, to_readers, seq from reveals where page_id = $1 order by seq", [page])).rows;
    assert.deepEqual(
      rows.map((r) => r.seq),
      rows.map((_, i) => i + 1),
    );
    let at = { audience: "dms", readers: [] as string[] };
    for (const r of rows) {
      assert.deepEqual({ audience: r.from_audience, readers: r.from_readers }, at, "each change starts where the one before left the page");
      at = { audience: r.to_audience, readers: r.to_readers };
    }
    const now = (await owner.query<{ audience: string; readers: string[] }>("select audience, readers from pages where id = $1", [page])).rows[0]!;
    assert.deepEqual(now, at);
  });

  test("the DMs' cap counts shared pages, and a Player who reads shared pages counts only their own", async () => {
    const { dm, bree, campaign } = await table();
    for (let i = 1; i < TIGHT.PAGES_PER_CAMPAIGN; i++) await insertPage(owner, { campaign, audience: i % 2 ? "party" : "dms" });
    const shareable = await insertPage(owner, { campaign });
    void shareable;
    await shared(dm, campaign, (await owner.query<{ id: string }>("select id from pages where campaign_id = $1 and audience = 'dms' limit 1", [campaign])).rows[0]!.id, chosen(bree), tight);
    const full = await call("POST", `/api/campaigns/${campaign}/pages`, dm, { type: "person", title: "One past the cap" }, tight);
    assert.equal(full.statusCode, 409);
    assert.deepEqual(full.json(), { error: "page_limit", max: TIGHT.PAGES_PER_CAMPAIGN, cap: "campaign" });
    for (let i = 0; i < TIGHT.PAGES_PER_PLAYER; i++) assert.equal((await call("POST", `/api/campaigns/${campaign}/pages`, bree, { type: "person", title: `Mine ${i}` }, tight)).statusCode, 201);
    assert.deepEqual((await call("POST", `/api/campaigns/${campaign}/pages`, bree, { type: "person", title: "Mine again" }, tight)).json(), { error: "page_limit", max: TIGHT.PAGES_PER_PLAYER, cap: "player" });
  });
});

describe("every route, every role", () => {
  test("the audience route answers a DM, refuses a Player at a page they read 403 read_only and one they cannot 404, a Viewer 403, another campaign's member, a made-up page and a path that is no page 404, and no session 401", async () => {
    const { dm, bree, viewer, campaign, page } = await table();
    const outsider = await member();
    await seeded([[outsider, "dm"]]);
    const shared1 = await insertPage(owner, { campaign, audience: "party" });
    const theirs = await insertPage(owner, { campaign, audience: "chosen", readers: [bree.id] });
    const cases: Array<[Who | null, string, number, string]> = [
      [bree, page, 404, "not_found"],
      [bree, shared1, 403, "read_only"],
      [bree, theirs, 403, "read_only"],
      [viewer, shared1, 403, "read_only"],
      [viewer, page, 403, "read_only"],
      [viewer, randomUUID(), 403, "read_only"],
      [outsider, page, 404, "not_found"],
      [dm, randomUUID(), 404, "not_found"],
      [dm, "not-a-page", 404, "not_found"],
      [null, page, 401, "no_session"],
    ];
    for (const [who, id, status, error] of cases) {
      const before = id.length === 36 ? await stored(id) : null;
      const res = await share(who, campaign, id, party);
      assert.equal(res.statusCode, status, `${who?.name ?? "no session"} at ${id}: ${res.body}`);
      assert.deepEqual(res.json(), { error });
      if (before) assert.deepEqual(await stored(id), before);
    }
    assert.equal((await share(dm, campaign, page, party)).statusCode, 200);
  });

  test("a page's history reads to its DMs alone: 403 dm_only to a Player and a Viewer, 404 for a page a DM cannot read or another campaign's, 401 with no session", async () => {
    const { dm, bree, viewer, campaign, page } = await table();
    await shared(dm, campaign, page, party);
    const outsider = await member();
    await seeded([[outsider, "dm"]]);
    const other = await insertPage(owner, { campaign, owner: bree.id });
    for (const [who, id, status, error] of [
      [bree, page, 403, "dm_only"],
      [viewer, page, 403, "dm_only"],
      [dm, other, 404, "not_found"],
      [dm, randomUUID(), 404, "not_found"],
      [outsider, page, 404, "not_found"],
      [null, page, 401, "no_session"],
    ] as const) {
      const res = await history(who, campaign, id);
      assert.equal(res.statusCode, status, res.body);
      assert.deepEqual(res.json(), { error });
    }
    assert.equal((await changes(dm, campaign, page)).length, 1);
  });

  test("the page's audience answers each reader in their shape: a DM the Players by name, a chosen Player only that it is shared with them, the party and a Viewer the kind, and no revision or trash state to a reader", async () => {
    const { dm, bree, corin, viewer, campaign, page } = await table();
    await shared(dm, campaign, page, chosen(bree, corin));
    const of = async (who: Who) => (await read(who, campaign, page)).json<{ page: Page }>().page;
    const asDm = await of(dm);
    assert.deepEqual(asDm.audience, { kind: "chosen", readers: [{ id: bree.id, displayName: "Bree" }, { id: corin.id, displayName: "Corin" }] });
    assert.equal(asDm.bodyRev, 0);
    const asBree = await of(bree);
    assert.deepEqual(asBree.audience, { kind: "chosen", you: true });
    assert.deepEqual([asBree.bodyRev, asBree.canEdit, asBree.trash], [null, false, null]);
    assert.ok(!JSON.stringify(asBree).includes(corin.id), "Bree never learns who else reads it");
    await shared(dm, campaign, page, party);
    for (const who of [bree, viewer]) assert.deepEqual((await of(who)).audience, { kind: "party" });
    const mine = await insertPage(owner, { campaign, owner: bree.id });
    assert.deepEqual((await read(bree, campaign, mine)).json<{ page: Page }>().page.audience, { kind: "author" });
  });
});

describe("read only", () => {
  /** Every write route of a page, each with a body it would take from its writer. */
  const writes = (campaign: string, page: string, baseRev: number, saveId: string): Array<[InjectOptions["method"], string, unknown]> => [
    ["POST", `/api/campaigns/${campaign}/pages/${page}/body`, { baseRev, saveId, doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Canary written" }] }] }, newLinks: {} }],
    ["POST", `/api/campaigns/${campaign}/pages/${page}/properties`, { title: "Canary retitled" }],
    ["POST", `/api/campaigns/${campaign}/pages/${page}/type`, { type: "place" }],
    ["POST", `/api/campaigns/${campaign}/pages/${page}/audience`, { audience: "dms" }],
    ["DELETE", `/api/campaigns/${campaign}/pages/${page}`, undefined],
    ["POST", `/api/campaigns/${campaign}/pages/${page}/restore`, {}],
    ["DELETE", `/api/campaigns/${campaign}/trash/${page}`, undefined],
    ["POST", `/api/campaigns/${campaign}/pages/${page}/duplicate`, undefined],
  ];

  test("a Player meets 403 read_only at every write route of a page they read, the body save at its revision, past it and already applied included, with no revision in the answer and nothing of the page changed", async () => {
    const { dm, bree, corin, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party" });
    const theirs = await insertPage(owner, { campaign, audience: "chosen", readers: [bree.id] });
    await shared(dm, campaign, page, party);
    for (const id of [page, theirs]) {
      // A save ID the page holds at the revision past the save's base reads as applied to its writer: the O check comes first (OPUS-26).
      const saveId = randomUUID();
      await owner.query("update pages set body_save = $2, body_rev = 3 where id = $1", [id, saveId]);
      for (const baseRev of [3, 2, 7]) {
        const before = await stored(id);
        for (const [method, url, body] of writes(campaign, id, baseRev, baseRev === 2 ? saveId : randomUUID())) {
          const res = await call(method, url, bree, body);
          assert.equal(res.statusCode, 403, `${method} ${url} at ${baseRev}: ${res.body}`);
          assert.deepEqual(res.json(), { error: "read_only" });
        }
        assert.deepEqual(await stored(id), before);
      }
    }
    // A page Corin cannot read answers him as missing, at every route.
    for (const [method, url, body] of writes(campaign, theirs, 3, randomUUID())) {
      const res = await call(method, url, corin, body);
      assert.equal(res.statusCode, 404, `${method} ${url}: ${res.body}`);
      assert.deepEqual(res.json(), { error: "not_found" });
    }
  });

  test("a Viewer meets 403 read_only at every write route whatever the page", async () => {
    const { viewer, campaign, page } = await table();
    const shared1 = await insertPage(owner, { campaign, audience: "party" });
    for (const id of [page, shared1, randomUUID()]) {
      for (const [method, url, body] of writes(campaign, id, 0, randomUUID())) {
        const res = await call(method, url, viewer, body);
        assert.equal(res.statusCode, 403, `${method} ${url}: ${res.body}`);
        assert.deepEqual(res.json(), { error: "read_only" });
      }
    }
  });

  test("a DM's save already applied still answers 200 in an archived campaign on a shared page, and one not applied 409 campaign_archived", async () => {
    const { dm, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party" });
    const saveId = randomUUID();
    await owner.query("update pages set body_save = $2, body_rev = 5 where id = $1", [page, saveId]);
    await owner.query("update campaigns set archived_at = now() where id = $1", [campaign]);
    const body = (save: string) => ({ baseRev: 4, saveId: save, doc: { type: "doc", content: [{ type: "paragraph" }] }, newLinks: {} });
    const done = await call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, dm, body(saveId));
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.json<{ bodyRev: number }>().bodyRev, 5);
    const refused = await call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, dm, body(randomUUID()));
    assert.equal(refused.statusCode, 409);
    assert.deepEqual(refused.json(), { error: "campaign_archived" });
  });
});

describe("the trash", () => {
  test("a shared page in the trash is missing to its Players and Viewers, leaves their lists, counts and menu and stays out of their trash, while the DMs' trash shows it", async () => {
    const { dm, bree, viewer, campaign } = await table();
    const title = `Canary trashed ${randomUUID().slice(0, 8)}`;
    canaries.push(title);
    const page = await insertPage(owner, { campaign, title, audience: "party", type: "place" });
    await shared(dm, campaign, page, chosen(bree));
    await shared(dm, campaign, page, party);
    const seen = async (who: Who) => ({
      page: (await read(who, campaign, page)).statusCode,
      preview: (await call("GET", `/api/campaigns/${campaign}/pages/${page}/preview`, who)).statusCode,
      linked: (await call("GET", `/api/campaigns/${campaign}/pages/${page}/linked-from`, who)).statusCode,
      list: (await call("GET", `/api/campaigns/${campaign}/pages?type=place`, who)).json<{ pages: Array<{ id: string }> }>().pages.map((p) => p.id),
      count: (await call("GET", `/api/campaigns/${campaign}`, who)).json<{ pageCounts: Record<string, number> }>().pageCounts.place,
      menu: (await call("POST", `/api/campaigns/${campaign}/pages/match`, who, { q: title })).json<{ pages: Array<{ id: string }> }>().pages.map((p) => p.id),
      trash: (await call("GET", `/api/campaigns/${campaign}/trash`, who)).json<{ pages: TrashRow[] }>().pages.map((p) => p.id),
    });
    for (const who of [bree, viewer]) assert.deepEqual(await seen(who), { page: 200, preview: 200, linked: 200, list: [page], count: 1, menu: [page], trash: [] });
    assert.equal((await call("DELETE", `/api/campaigns/${campaign}/pages/${page}`, dm)).statusCode, 204);
    for (const who of [bree, viewer]) assert.deepEqual(await seen(who), { page: 404, preview: 404, linked: 404, list: [], count: 0, menu: [], trash: [] });
    const asDm = (await read(dm, campaign, page)).json<{ page: Page }>().page;
    assert.equal(asDm.trashed, true);
    assert.equal(asDm.trash?.by, "Ash");
    assert.deepEqual(
      (await call("GET", `/api/campaigns/${campaign}/trash`, dm)).json<{ pages: TrashRow[] }>().pages.map((p) => [p.id, p.trashedBy]),
      [[page, "Ash"]],
    );
    // A Player's trash route on it answers as a missing page, before its trash state is read.
    for (const [method, url] of [
      ["POST", `/api/campaigns/${campaign}/pages/${page}/restore`],
      ["DELETE", `/api/campaigns/${campaign}/trash/${page}`],
    ] as const) {
      const res = await call(method, url, bree, method === "POST" ? {} : undefined);
      assert.deepEqual([res.statusCode, res.json()], [404, { error: "not_found" }]);
    }
  });
});

describe("members", () => {
  test("a removal, a role change and a leave through their routes take the account out of every reader list, writing no history and raising no time", async () => {
    const { dm, bree, corin, viewer, campaign, page } = await table();
    const page2 = await insertPage(owner, { campaign });
    await shared(dm, campaign, page, chosen(bree, corin));
    await shared(dm, campaign, page2, chosen(corin));
    const promoted = await member("Pip");
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, promoted.id]);
    await shared(dm, campaign, page, chosen(bree, corin, promoted));
    const times = async () => (await owner.query<{ updated_at: Date }>("select updated_at from pages where id = any($1) order by id", [[page, page2]])).rows;
    const rows = async () => (await owner.query("select count(*)::int as n from reveals where campaign_id = $1", [campaign])).rows[0];
    const [t0, r0] = [await times(), await rows()];
    const readers = async (id: string) => (await read(dm, campaign, id)).json<{ page: Page }>().page.audience;
    assert.equal((await call("DELETE", `/api/campaigns/${campaign}/members/${bree.id}`, dm, {})).statusCode, 204);
    assert.deepEqual((await readers(page)).readers?.map((r) => r.displayName), ["Corin", "Pip"]);
    assert.equal((await call("POST", `/api/campaigns/${campaign}/members/${promoted.id}/role`, dm, { role: "viewer" })).statusCode, 200);
    assert.deepEqual((await readers(page)).readers?.map((r) => r.displayName), ["Corin"]);
    assert.equal((await call("POST", `/api/campaigns/${campaign}/leave`, corin, {})).statusCode, 204);
    assert.deepEqual(await readers(page), { kind: "dms", readers: [] });
    assert.deepEqual(await readers(page2), { kind: "dms", readers: [] });
    assert.deepEqual([await times(), await rows()], [t0, r0]);
    // The Viewer read neither page throughout.
    assert.equal((await read(viewer, campaign, page)).statusCode, 404);
    // History still names who read it before: as "a former member" once they left, by name while still a member.
    const last = (await changes(dm, campaign, page))[0]!;
    assert.deepEqual(
      last.to.readers.map((r) => r.displayName).sort(),
      [null, null, "Pip"].sort(),
    );
  });

  test("a share waiting for the campaign's lock is refused once a removal of its Player commits (OPUS-9)", async () => {
    const { dm, bree, corin, campaign, page } = await table();
    const holder = await owner.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [campaign]);
      await holder.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, bree.id]);
      const pending = share(dm, campaign, page, chosen(bree, corin));
      // The share waits for the lock in shared mode, behind the removal: a wait of this database's, never another test
      // file's or checkout's on the same server (M4B-FLAKE-5).
      for (let i = 0; i < 200; i++) {
        const { rowCount } = await owner.query("select 1 from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())");
        if (rowCount) break;
        await delay(10);
      }
      await holder.query("commit");
      const res = await pending;
      assert.equal(res.statusCode, 409, res.body);
      assert.deepEqual(res.json(), { error: "readers_changed", ids: [bree.id] });
    } finally {
      holder.release();
    }
    assert.deepEqual((await owner.query("select audience, readers from pages where id = $1", [page])).rows[0], { audience: "dms", readers: [] });
    assert.equal((await owner.query("select 1 from reveals where page_id = $1", [page])).rowCount, 0);
  });
});

describe("CSRF and logs", () => {
  test("the audience route refuses a cross-site request and text/plain, changing nothing", async () => {
    const { dm, campaign, page } = await table();
    const url = `/api/campaigns/${campaign}/pages/${page}/audience`;
    const before = await stored(page);
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }]) {
      const res = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "content-type": "application/json", cookie: `hoard=${dm.cookie}`, [PAGE_SESSION_HEADER]: dm.session, ...headers }, payload: JSON.stringify(party) });
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json(), { error: "cross_origin" });
    }
    const plain = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", "content-type": "text/plain", cookie: `hoard=${dm.cookie}`, [PAGE_SESSION_HEADER]: dm.session }, payload: JSON.stringify(party) });
    assert.equal(plain.statusCode, 415);
    assert.deepEqual(await stored(page), before);
  });

  test("the audience route counts against page:writes and names the session it was sent under", async () => {
    const { dm, campaign, page } = await table();
    const other = await device(dm);
    const res = await call("POST", `/api/campaigns/${campaign}/pages/${page}/audience`, dm, party, app, { [PAGE_SESSION_HEADER]: other.session });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "session_changed" });
    let n = 0;
    for (; n < 130; n++) {
      const sent = await share(dm, campaign, page, n % 2 ? party : only);
      if (sent.statusCode === 429) break;
      assert.equal(sent.statusCode, 200, sent.body);
    }
    assert.equal(n, 120);
  });

  test("no log line holds a title, a display name or a cookie", () => {
    const text = log.text;
    for (const canary of canaries) assert.ok(!text.includes(canary), canary);
  });
});
