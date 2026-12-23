import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { PAGE_SESSION_HEADER, SENTENCE_MAX_BYTES } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import type { DiskStats } from "../disk.ts";
import { freshIp, insertAccount, insertPage, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * The free-disk stop of a properties write and of **Change type**
 * (docs/design/m4-audiences.md, section 7, and the As built of milestone
 * 4c's commit 4 review fixes, "Each sentence is cut by its own length
 * alone"), through the routes as the app's own role, on a disk under the
 * 2 GiB floor: what `bytesAfter()` in server/pages/pages.ts takes off and
 * adds for a value only the DMs read, and that a deletion beside a secret
 * whose sentences its mentions cut never grows the page (B3-FABLE-25,
 * M4-READ-BEFORE-WRITE). Campaigns and pages are seeded as the owner.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** A disk with 1 GiB free, under the 2 GiB floor. */
let lowDisk: FastifyInstance;
const log = new LogCapture();

function config() {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url, max: 8 });
  owner = ownerPool(db.url);
  app = await buildApp({ config: config(), pool, log, dist: null });
  const short: DiskStats = { bavail: 1_048_576, bsize: 1_024 };
  lowDisk = await buildApp({ config: config(), pool, log, dist: null, measureDisk: async () => short });
});

after(async () => {
  await app?.close();
  await lowDisk?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; session: string };

/** An account and a signed-in device of it. */
async function member(): Promise<Who> {
  const id = await insertAccount(pool, { email: `disk-${randomUUID().slice(0, 8)}@example.com` });
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  return { id, cookie: row.token, session: row.id };
}

function call(method: InjectOptions["method"], url: string, who: Who, body?: unknown, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  const headers = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session };
  return on.inject({ method, url, remoteAddress: freshIp(), headers, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
}

/** A campaign with a DM and a Player, and a DM page of `type` the party reads. */
async function world(type: string) {
  const [dm, bree] = [await member(), await member()];
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Floor', $2)", [campaign, dm.id]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'player')", [campaign, dm.id, bree.id]);
  const page = await insertPage(owner, { campaign, type, title: "Mira Vell", createdBy: dm.id, audience: "party" });
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
  return { dm, bree, campaign, page };
}

type World = Awaited<ReturnType<typeof world>>;

/** DM pages of `type` the party reads, titled `prefix` and a number. */
async function targets(w: World, type: string, prefix: string, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await insertPage(owner, { campaign: w.campaign, type, title: `${prefix} ${i}`, createdBy: w.dm.id, audience: "party" }));
  return ids;
}

const properties = (w: World, body: unknown, on: FastifyInstance = app) => call("POST", `/api/campaigns/${w.campaign}/pages/${w.page}/properties`, w.dm, body, on);

async function written(w: World, body: unknown): Promise<void> {
  const res = await properties(w, body);
  assert.equal(res.statusCode, 200, res.body);
}

/** The page's counted bytes, which must be what `hoard_page_bytes()` counts after every write. */
async function bytes(page: string): Promise<number> {
  const { rows } = await owner.query<{ text_bytes: number; counted: number }>("select text_bytes, hoard_page_bytes(id)::int as counted from pages where id = $1", [page]);
  assert.equal(rows[0]!.text_bytes, rows[0]!.counted, "the stored count is hoard_page_bytes()");
  return rows[0]!.text_bytes;
}

/** Everything a write could change of the page, read as the owner past the policies. */
async function stored(page: string): Promise<unknown> {
  const row = (await owner.query("select type, title, body, body_rev, updated_at, text_bytes from pages where id = $1", [page])).rows[0];
  const fields = (await owner.query("select key, value from page_fields where page_id = $1 order by key", [page])).rows;
  const values = (await owner.query("select part, value, updated_at from page_true_values where page_id = $1 order by part", [page])).rows;
  const links = (await owner.query("select id, source_part, source_value, sentence, sentence_marks, label from page_links where source_page_id = $1 order by id", [page])).rows;
  return { row, fields, values, links };
}

const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const text = (t: string) => ({ type: "text", text: t });
const mention = (link: string, label: string) => ({ type: "pageMention", attrs: { link, text: label } });

describe("the free-disk stop of a properties write and of Change type", () => {
  test("under the floor, a page-wide pages value deleted beside a secret whose many mentions cut each other's sentences is stored, and so is Change type dropping one, each shrinking the page with every secret sentence and mark as it was (B3-FABLE-25, M4-READ-BEFORE-WRITE)", async () => {
    const w = await world("person");
    const people = await targets(w, "person", "Harbor clerk", 12);
    const [docks] = await targets(w, "place", "The Docks", 1);
    // One secret paragraph of 12 mentions, each 80 bytes of words from the next, so every mention's sentence is cut to
    // its 256 bytes around it, and keeps the marks of the mentions it holds whole.
    const handles = people.map(() => randomUUID());
    const filler = " and then the tide turned against the ledger, the clerks and the old harbor road";
    const id = randomUUID();
    const doc = {
      type: "doc",
      content: [paragraph(text("Open text.")), { type: "secret", attrs: { id }, content: [paragraph(...handles.flatMap((h, i) => [mention(h, `Harbor clerk ${i}`), text(filler)]))] }],
    };
    const rev = (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [w.page])).rows[0]!.body_rev;
    const saved = await call("POST", `/api/campaigns/${w.campaign}/pages/${w.page}/body`, w.dm, { baseRev: rev, saveId: randomUUID(), doc, newLinks: Object.fromEntries(handles.map((h, i) => [h, people[i]!])), deleted: [] });
    assert.equal(saved.statusCode, 200, saved.body);
    const secretRows = async () =>
      (await owner.query<{ id: string; sentence: string; sentence_marks: unknown[] | null; label: string }>("select id, sentence, sentence_marks, label from page_links where source_page_id = $1 and source_secret = $2 order by id", [w.page, id])).rows;
    const cut = await secretRows();
    assert.equal(cut.length, 12);
    assert.ok(
      cut.every((r) => Buffer.byteLength(r.sentence) <= SENTENCE_MAX_BYTES && r.sentence.includes("…")),
      "every sentence is cut",
    );
    assert.ok(
      cut.filter((r) => (r.sentence_marks?.length ?? 0) >= 2).length >= 6,
      "and most keep the marks of two or more other mentions",
    );

    for (const step of ["delete", "change type"] as const) {
      await written(w, { fields: { location: [{ pageId: docks }] } });
      const before = await bytes(w.page);
      const res =
        step === "delete"
          ? await properties(w, { fields: { location: null } }, lowDisk)
          : await call("POST", `/api/campaigns/${w.campaign}/pages/${w.page}/type`, w.dm, { type: "lore" }, lowDisk);
      assert.equal(res.statusCode, 200, `${step}: ${res.body}`);
      assert.ok((await bytes(w.page)) < before, `${step}: the page shrinks`);
      assert.equal((await owner.query("select 1 from page_links where source_page_id = $1 and source_part = 'location'", [w.page])).rowCount, 0, `${step}: the value's row goes`);
      assert.deepEqual(await secretRows(), cut, `${step}: no secret sentence or mark moves`);
    }
  });

  test("under the floor, a write of values only the DMs read is stored when it frees as much as it adds and refused when it grows the page, a text and a pages value alike, alone or beside a page-wide value (M4-READ-BEFORE-WRITE)", async () => {
    const w = await world("character");
    const factions = await targets(w, "faction", "The Tide of the long harbor road", 5);
    const long = "Wizard of the long harbor road, twelfth level, and keeper of the old ledger";
    await written(w, { trueValues: { class: long, factions: factions.slice(0, 3).map((pageId) => ({ pageId })) } });
    const refused = async (body: unknown, what: string) => {
      const before = await stored(w.page);
      const res = await properties(w, body, lowDisk);
      assert.deepEqual([res.statusCode, res.json()], [507, { error: "storage_full" }], what);
      assert.deepEqual(await stored(w.page), before, `${what}: nothing stored`);
    };
    const shrinks = async (body: unknown, what: string) => {
      const before = await bytes(w.page);
      const res = await properties(w, body, lowDisk);
      assert.equal(res.statusCode, 200, `${what}: ${res.body}`);
      assert.ok((await bytes(w.page)) <= before, `${what}: the page does not grow`);
    };

    // The old value's bytes come off before the new one's go on: a shorter text, and fewer entries with their rows.
    await refused({ trueValues: { class: `${long}, and more` } }, "a longer text only the DMs read");
    await shrinks({ trueValues: { class: "Wizard" } }, "a shorter text only the DMs read");
    await refused({ trueValues: { factions: factions.map((pageId) => ({ pageId })) } }, "more entries only the DMs read");
    await shrinks({ trueValues: { factions: [{ pageId: factions[0]! }] } }, "fewer entries only the DMs read");
    // A page-wide value that grows by fewer bytes than a value only the DMs read frees in the same write, and one that
    // grows by more.
    await written(w, { trueValues: { class: long } });
    await shrinks({ fields: { played_by: "Ash" }, trueValues: { class: "Wizard" } }, "a page-wide value beside a larger freeing only the DMs read");
    await written(w, { trueValues: { class: long } });
    await refused(
      { fields: { played_by: "Ash of the long harbor road, who plays on Thursdays" }, trueValues: { class: "Wizard of the long harbor road, twelfth level" } },
      "a page-wide value past what the other frees",
    );
    // A deletion only the DMs read, of a text and of a pages value with its row.
    await shrinks({ trueValues: { class: null, factions: null } }, "both deleted");
    assert.equal((await owner.query("select 1 from page_true_values where page_id = $1", [w.page])).rowCount, 0);
    assert.equal((await owner.query("select 1 from page_links where source_page_id = $1 and source_value is not null", [w.page])).rowCount, 0);
  });

  test("under the floor, the estimate is the stored count to the byte: a write that leaves the page as large as it was is stored, and one byte more is refused, for a pages value only the DMs read beside a text only they read, and a page-wide text beside one (M4-READ-BEFORE-WRITE)", async () => {
    const w = await world("character");
    const [tide, salt] = await targets(w, "faction", "The Tide of the long harbor road", 2);
    /** Text of exactly `n` UTF-8 bytes in at most 200 code points, four-byte characters first. */
    const ofBytes = (n: number) => "\u{1F5DD}".repeat(Math.floor(n / 4)) + "a".repeat(n % 4);
    const full = ofBytes(800);
    const handle = async () => (await owner.query<{ id: string }>("select id from page_links where source_page_id = $1 and source_part = 'factions' and target_page_id = $2", [w.page, tide])).rows[0]!.id;
    await written(w, { fields: { played_by: "a".repeat(100) }, trueValues: { class: full, factions: [{ pageId: tide }] } });
    const kept = await handle();
    // What a second entry only the DMs read adds, its row and the first row's longer sentence, written and taken back.
    const start = await bytes(w.page);
    await written(w, { trueValues: { factions: [{ link: kept }, { pageId: salt }] } });
    const grown = (await bytes(w.page)) - start;
    await written(w, { trueValues: { factions: [{ link: kept }] } });
    assert.equal(await bytes(w.page), start, "taken back to the byte");
    assert.ok(grown > 256 && grown < 800, `a row's worth: ${grown}`);

    const boundary = async (what: string, write: (freed: number) => Record<string, unknown>, grows: number) => {
      const before = await stored(w.page);
      const over = await properties(w, write(grows - 1), lowDisk);
      assert.deepEqual([over.statusCode, over.json()], [507, { error: "storage_full" }], `${what}: one byte past`);
      assert.deepEqual(await stored(w.page), before, `${what}: nothing stored`);
      const even = await properties(w, write(grows), lowDisk);
      assert.equal(even.statusCode, 200, `${what}: ${even.body}`);
      assert.equal(await bytes(w.page), start, `${what}: as large as it was`);
    };
    await boundary("an entry only the DMs read added beside a text only they read", (freed) => ({ trueValues: { factions: [{ link: kept }, { pageId: salt }], class: ofBytes(800 - freed) } }), grown);
    await written(w, { trueValues: { factions: [{ link: kept }], class: full } });
    assert.equal(await bytes(w.page), start);
    await boundary("a page-wide text grown beside a text only the DMs read", (freed) => ({ fields: { played_by: "a".repeat(150) }, trueValues: { class: ofBytes(800 - freed) } }), 50);
  });
});
