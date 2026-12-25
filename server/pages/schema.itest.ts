import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { deleteAccount } from "../accounts/deleteAccount.ts";
import { deleteCampaign } from "../campaigns/campaigns.ts";
import { lockCampaign, withScope } from "../campaigns/scope.ts";
import { runSchemaOn } from "../db.ts";
import { forgetSchemaRun } from "../schemaRun.ts";
import { insertAccount, insertPage, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";

/**
 * The page tables as db/schema.sql makes them (docs/design/m3-pages.md,
 * section 1, Appendix D, and section 12's Schema row): the run on a fresh
 * database and on milestone 2's, the checks and keys, a deleted target's
 * links, the counted bytes and the trigger that moves them, the cap's lock,
 * and what deleting an account or a campaign leaves.
 */

const CHECK = "23514";
const FOREIGN_KEY = "23503";
const UNIQUE = "23505";

/** Milestone 2's db/schema.sql, word for word: campaigns, before pages. */
async function milestone2Schema(): Promise<string> {
  return readFile(new URL("../fixtures/schema-m2.sql", import.meta.url), "utf8");
}

/** A schema file run as server/db.ts runs one: on one connection that has named the app's role. */
async function runFile(pool: pg.Pool, sql: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("select set_config('hoard.app_role', $1, false)", [TEST_APP_ROLE]);
    await client.query(sql);
  } finally {
    client.release();
  }
}

const PAGE_TABLES = ["page_bytes", "page_fields", "page_links", "page_owner_departures", "pages"];

async function pageTables(pool: pg.Pool): Promise<string[]> {
  const { rows } = await pool.query<{ name: string }>("select relname as name from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relname = any($1) order by 1", [PAGE_TABLES]);
  return rows.map((r) => r.name);
}

async function format(pool: pg.Pool): Promise<number | undefined> {
  return (await pool.query<{ database_format: number }>("select database_format from server_facts")).rows[0]?.database_format;
}

describe("db/schema.sql's page tables", () => {
  test("apply to a fresh database and again cleanly, at format 1", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      // The record of the first run would skip the second, which this test means to make whole (server/schemaRun.ts).
      await forgetSchemaRun(pool);
      await runSchemaOn(pool, TEST_APP_ROLE);
      assert.deepEqual(await pageTables(pool), PAGE_TABLES);
      assert.equal(await format(pool), 1);
      const indexes = await pool.query<{ name: string }>("select indexname as name from pg_indexes where schemaname = 'public' and tablename = any($1) order by 1", [PAGE_TABLES]);
      assert.deepEqual(
        indexes.rows.map((r) => r.name),
        [
          "page_bytes_campaign_id_owner_id_key",
          "page_bytes_owner",
          "page_fields_pkey",
          "page_links_detached",
          "page_links_pkey",
          "page_links_target",
          "page_owner_departures_account",
          "page_owner_departures_id_key",
          "page_owner_departures_pkey",
          "pages_campaign_id_id_key",
          "pages_campaign_trash",
          "pages_campaign_type",
          "pages_created_by",
          "pages_owner",
          "pages_pkey",
          "pages_trashed",
          "pages_trashed_by",
        ],
        "section 1's indexes, and one leading with each column an account's deletion follows",
      );
    } finally {
      await pool.end();
      await db.drop();
    }
  });

  test("compress bodies, Yjs states and secrets with lz4, and set it again at each start on a column that lost it, as a restored dump leaves them (B3-FABLE-9)", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    const methods = async () =>
      (
        await pool.query<{ col: string; method: string }>(
          `select c.relname || '.' || a.attname as col, a.attcompression::text as method from pg_attribute a join pg_class c on c.oid = a.attrelid
            where (c.relname, a.attname) in (('pages', 'body'), ('pages', 'body_ydoc'), ('page_secrets', 'body'), ('page_secrets', 'ydoc')) order by 1`,
        )
      ).rows.map((r) => [r.col, r.method]);
    try {
      const lz4 = [
        ["page_secrets.body", "l"],
        ["page_secrets.ydoc", "l"],
        ["pages.body", "l"],
        ["pages.body_ydoc", "l"],
      ];
      await runSchemaOn(pool, TEST_APP_ROLE);
      assert.deepEqual(await methods(), lz4);
      // A restore's dump names no method, so its tables come back with the default, until the schema runs again.
      await pool.query("alter table pages alter column body set compression default, alter column body_ydoc set compression default");
      await pool.query("alter table page_secrets alter column body set compression default, alter column ydoc set compression default");
      await runSchemaOn(pool, TEST_APP_ROLE);
      assert.deepEqual(await methods(), lz4);
      // A secret's state alone losing it is found too (docs/design/m5-coediting.md, section 1).
      await pool.query("alter table page_secrets alter column ydoc set compression default");
      await runSchemaOn(pool, TEST_APP_ROLE);
      assert.deepEqual(await methods(), lz4);
    } finally {
      await pool.end();
      await db.drop();
    }
  });

  test("join milestone 2's database, keeping its rows and format 1, taking back the trigger function's grant, and milestone 2's file still applies to it, going back", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    const triggerGrant = async () =>
      (await pool.query<{ granted: boolean }>("select has_function_privilege($1, 'public.hoard_keep_a_dm()', 'EXECUTE') as granted", [TEST_APP_ROLE])).rows[0]?.granted;
    try {
      await runFile(pool, await milestone2Schema());
      assert.deepEqual(await pageTables(pool), []);
      assert.equal(await triggerGrant(), true, "milestone 2 granted it");
      const dm = await insertAccount(pool, { displayName: "Bree" });
      const campaign = randomUUID();
      await pool.query("insert into campaigns (id, name, created_by) values ($1, 'One', $2)", [campaign, dm]);
      await pool.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [campaign, dm]);
      await runSchemaOn(pool, TEST_APP_ROLE);
      assert.deepEqual(await pageTables(pool), PAGE_TABLES);
      assert.equal(await format(pool), 1);
      assert.equal(await triggerGrant(), false);
      assert.deepEqual((await pool.query("select account_id, role from campaign_members where campaign_id = $1", [campaign])).rows, [{ account_id: dm, role: "dm" }]);
      await insertPage(pool, { campaign, createdBy: dm });
      await runFile(pool, await milestone2Schema());
      await runSchemaOn(pool, TEST_APP_ROLE);
      assert.equal((await pool.query("select 1 from pages where campaign_id = $1", [campaign])).rowCount, 1);
      assert.equal(await triggerGrant(), false, "and again after going back");
    } finally {
      await pool.end();
      await db.drop();
    }
  });
});

describe("the page tables", () => {
  let db: Awaited<ReturnType<typeof scratchDatabase>>;
  let owner: pg.Pool;
  let app: pg.Pool;

  before(async () => {
    db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    owner = ownerPool(db.url);
    app = testPool({ connectionString: db.url, max: 4 });
  });

  after(async () => {
    await app?.end();
    await owner?.end();
    await db?.drop();
  });

  /** Two campaigns, One and Two, with DM `dm` in both and Player `player` in One. */
  async function world() {
    const [dm, player] = [await insertAccount(owner, { displayName: "Bree" }), await insertAccount(owner, { displayName: "Cael" })];
    const [one, two] = [randomUUID(), randomUUID()];
    await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $3), ($2, 'Two', $3)", [one, two, dm]);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $3, 'dm'), ($2, $3, 'dm'), ($1, $4, 'player')", [one, two, dm, player]);
    return { dm, player, one, two };
  }

  /** The error a statement as the owner fails with, or a failure when it succeeds. */
  async function refusal(sql: string, values: unknown[]): Promise<{ code?: string; constraint?: string }> {
    try {
      await owner.query(sql, values);
    } catch (err) {
      return err as { code?: string; constraint?: string };
    }
    assert.fail(`no refusal: ${sql}`);
  }

  const link = (source: string, handle: string, campaign: string, target: string | null) =>
    owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, 'Mira met Corin.', 0, 4)", [
      source,
      handle,
      campaign,
      target,
    ]);

  test("refuse an only-me page without an owner, a DM page with one, a type outside the eleven, and more than 16 title keys", async () => {
    const w = await world();
    const page = (audience: string, ownerId: string | null, type = "person", keys: string[] = ["mira"]) =>
      refusal("insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, body) values ($1, $2, $3, 'Mira', $4, $5, $6, '{}')", [randomUUID(), w.one, type, keys, audience, ownerId]);
    assert.equal((await page("author", null)).code, CHECK, "an only-me page with no owner");
    assert.equal((await page("dms", w.dm)).code, CHECK, "a DM page with an owner");
    assert.equal((await page("party", w.dm)).code, CHECK, "a shared page with an owner, which milestone 6 brings");
    assert.equal((await page("everyone", null)).code, CHECK, "an audience outside milestone 4's");
    assert.equal((await page("dms", null, "npc")).code, CHECK);
    const keys = Array.from({ length: 17 }, (_, i) => `k${i}`);
    assert.equal((await page("dms", null, "person", keys)).code, CHECK, "17 title keys");
    await owner.query("insert into pages (id, campaign_id, type, title, title_keys, audience, body) values ($1, $2, 'lore', 'Keys', $3, 'dms', '{}')", [randomUUID(), w.one, keys.slice(0, 16)]);
  });

  test("refuse a field or link naming a page of another campaign, a bad key, and more than 160 name keys, and take one handle in two sources", async () => {
    const w = await world();
    const [a, b] = [await insertPage(owner, { campaign: w.one }), await insertPage(owner, { campaign: w.one })];
    const elsewhere = await insertPage(owner, { campaign: w.two });
    const field = (campaign: string, page: string, key: string, keys: string[] | null = null) =>
      owner.query("insert into page_fields (campaign_id, page_id, key, value, match_keys) values ($1, $2, $3, '\"x\"', $4)", [campaign, page, key, keys]);

    assert.equal((await refusal("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"dead\"')", [w.one, elsewhere])).code, FOREIGN_KEY, "a field on another campaign's page");
    for (const key of ["Status", "status!", "", "a".repeat(33), "stat us"]) {
      assert.equal((await refusal("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, $3, '1')", [w.one, a, key])).code, CHECK, JSON.stringify(key));
    }
    const names = Array.from({ length: 161 }, (_, i) => `name${i}`);
    assert.equal((await refusal("insert into page_fields (campaign_id, page_id, key, value, match_keys) values ($1, $2, 'other_names', '[]', $3)", [w.one, a, names])).code, CHECK, "161 name keys");
    await field(w.one, a, "other_names", names.slice(0, 160));

    assert.equal((await refusal("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, '', 0, 0)", [a, randomUUID(), w.one, elsewhere])).code, FOREIGN_KEY, "a target in another campaign");
    assert.equal((await refusal("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, '', 0, 0)", [elsewhere, randomUUID(), w.one, a])).code, FOREIGN_KEY, "a source in another campaign");
    assert.equal((await refusal("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'Body', $4, '', 0, 0)", [a, randomUUID(), w.one, b])).code, CHECK, "a source part outside the key rule");

    const handle = randomUUID();
    await link(a, handle, w.one, b);
    await link(b, handle, w.one, a);
    assert.equal((await refusal("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, '', 0, 0)", [a, handle, w.one, b])).code, UNIQUE, "one handle twice in one source");
  });

  test("deleting a page for good deletes its fields and links and keeps every link to it, with no target", async () => {
    const w = await world();
    const [gone, source, bystander] = [await insertPage(owner, { campaign: w.one }), await insertPage(owner, { campaign: w.one }), await insertPage(owner, { campaign: w.one })];
    const [toGone, fromGone, toBystander] = [randomUUID(), randomUUID(), randomUUID()];
    await link(source, toGone, w.one, gone);
    await link(gone, fromGone, w.one, bystander);
    await link(source, toBystander, w.one, bystander);
    await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"dead\"')", [w.one, gone]);
    await owner.query("delete from pages where id = $1", [gone]);
    const rows = (await owner.query<{ id: string; target_page_id: string | null }>("select id, target_page_id from page_links where campaign_id = $1 order by sentence, id", [w.one])).rows;
    assert.deepEqual(new Map(rows.map((r) => [r.id, r.target_page_id])), new Map([
      [toGone, null],
      [toBystander, bystander],
    ]));
    assert.equal((await owner.query("select 1 from page_fields where page_id = $1", [gone])).rowCount, 0);
  });

  test("hoard_page_bytes() counts the body's text, the field values and each link's sentence with 256 bytes, under the policies", async () => {
    const w = await world();
    const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Mira’s rest, 東京 \u{1F99D}" }] }] };
    const page = await insertPage(owner, { campaign: w.one, createdBy: w.dm, body });
    const mine = await insertPage(owner, { campaign: w.one, owner: w.player });
    await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"dead\"'), ($1, $2, 'other_names', $3)", [w.one, page, JSON.stringify(["Mira Vell", "Ätherin"])]);
    const sentence = "Mira met Corin at the docks, 東京.";
    await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, $5, 0, 4), ($1, $6, $3, 'body', null, '', 0, 0)", [
      page,
      randomUUID(),
      w.one,
      mine,
      sentence,
      randomUUID(),
    ]);
    const stored = (await owner.query<{ body: string; values: string[] }>("select body::text as body, array(select value::text from page_fields where page_id = $1) as values from pages where id = $1", [page])).rows[0]!;
    const expected = Buffer.byteLength(stored.body) + stored.values.reduce((n, v) => n + Buffer.byteLength(v), 0) + Buffer.byteLength(sentence) + 256 + 0 + 256;
    const bytes = async (pool: pg.Pool, scope: { account: string; campaign?: string } | null, id: string) => {
      const run = (q: pg.ClientBase | pg.Pool) => q.query<{ n: number | null }>("select hoard_page_bytes($1) as n", [id]);
      return (scope === null ? await run(pool) : await withScope(pool, scope, run)).rows[0]?.n;
    };
    assert.equal(await bytes(owner, null, page), expected);
    assert.equal(await bytes(app, { account: w.dm, campaign: w.one }, page), expected, "a DM reads every part of a DM page");
    assert.equal(await bytes(app, { account: w.player, campaign: w.one }, page), null, "a Player reads none of it");
    assert.equal(await bytes(app, { account: w.dm, campaign: w.one }, mine), null, "a DM reads none of an only-me page");
    assert.equal(await bytes(app, null, page), null, "nothing without a scope");
  });

  test("the trigger moves each change of text_bytes into its audience's page_bytes row, which the app's role reads but never writes", async () => {
    const w = await world();
    const totals = async (campaign: string) =>
      Object.fromEntries((await owner.query<{ who: string; bytes: string }>("select coalesce(owner_id::text, 'dms') as who, bytes from page_bytes where campaign_id = $1", [campaign])).rows.map((r) => [r.who, Number(r.bytes)]));
    const asMember = (account: string, campaign: string, fn: (tx: pg.PoolClient) => Promise<unknown>) => withScope(app, { account, campaign }, fn);

    const dmPage = await asMember(w.dm, w.one, async (tx) => {
      const id = randomUUID();
      await tx.query("insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body, text_bytes) values ($1, $2, 'place', 'Saltmere', '{saltmere}', 'dms', $3, '{}', 120)", [id, w.one, w.dm]);
      return id;
    });
    const playerPage = await asMember(w.player, w.one, async (tx) => {
      const id = randomUUID();
      await tx.query("insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body, text_bytes) values ($1, $2, 'person', 'Mira', '{mira}', 'author', $3, $3, '{}', 40)", [id, w.one, w.player]);
      return id;
    });
    assert.deepEqual(await totals(w.one), { dms: 120, [w.player]: 40 });
    await insertPage(owner, { campaign: w.one, createdBy: w.dm, textBytes: 0 });
    await insertPage(owner, { campaign: w.two, createdBy: w.dm, textBytes: 0 });
    assert.deepEqual(await totals(w.two), {}, "a page counting nothing makes no row");
    // Rows of Two for the DM and the Player, so a read in One's scope that reached past its campaign would show them.
    await insertPage(owner, { campaign: w.two, createdBy: w.dm, textBytes: 30 });
    await insertPage(owner, { campaign: w.two, owner: w.player, textBytes: 10 });
    assert.deepEqual(await totals(w.two), { dms: 30, [w.player]: 10 });

    await asMember(w.dm, w.one, (tx) => tx.query("update pages set text_bytes = 90 where id = $1", [dmPage]));
    await asMember(w.dm, w.one, (tx) => tx.query("update pages set title = 'Saltmere Bay', trashed_at = now() where id = $1", [dmPage]));
    await asMember(w.player, w.one, (tx) => tx.query("update pages set text_bytes = 400 where id = $1", [playerPage]));
    assert.deepEqual(await totals(w.one), { dms: 90, [w.player]: 400 }, "each audience moves alone, and a change that keeps text_bytes moves nothing");

    const reads = async (account: string) => asMember(account, w.one, async (tx) => (await tx.query<{ who: string }>("select coalesce(owner_id::text, 'dms') as who from page_bytes order by 1")).rows.map((r) => r.who));
    assert.deepEqual(await reads(w.dm), ["dms"], "a DM reads the DMs' row of the scope's campaign alone");
    assert.deepEqual(await reads(w.player), [w.player], "a Player reads their own row of the scope's campaign alone");
    await owner.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", [w.one, w.player]);
    assert.deepEqual(await reads(w.player), [w.player], "and keeps it as a Viewer, while a member");
    await asMember(w.dm, w.one, async (tx) => {
      for (const sql of ["update page_bytes set bytes = 0", "delete from page_bytes", "insert into page_bytes (campaign_id, bytes) values ($1, 1)"]) {
        await tx.query("savepoint s");
        await assert.rejects(tx.query(sql, sql.includes("$1") ? [w.one] : []), (err: unknown) => refusalOf(err) === "no privilege", sql);
        await tx.query("rollback to savepoint s");
      }
    });

    await asMember(w.dm, w.one, (tx) => tx.query("delete from pages where id = $1", [dmPage]));
    assert.deepEqual(await totals(w.one), { dms: 0, [w.player]: 400 }, "a deletion for good takes its count off");
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.one, w.player]);
    assert.deepEqual(await reads(w.player), [], "a former member reads no row");
  });

  test("no trigger function runs for another table: the app's role cannot attach hoard_page_bytes_moved() to a temporary copy of pages, and the function refuses one the owner attaches, so another campaign's count stays (M3-B1-SEC-01)", async () => {
    const w = await world();
    await insertPage(owner, { campaign: w.two, createdBy: w.dm, textBytes: 70 });
    const count = async () => (await owner.query<{ bytes: string }>("select bytes from page_bytes where campaign_id = $1 and owner_id is null", [w.two])).rows.map((r) => Number(r.bytes));
    assert.deepEqual(await count(), [70]);
    const made = "insert into spoof (id, campaign_id, type, title, title_keys, audience, body, text_bytes) values ($1, $2, 'person', 'Spoof', '{}', 'dms', '{}', 1000000)";
    const appClient = await app.connect();
    try {
      // No scope: a temporary table needs none, and the attack needs no membership.
      await appClient.query("create temporary table spoof as select * from public.pages with no data");
      await assert.rejects(appClient.query("create trigger spoof_bytes after insert on spoof for each row execute function public.hoard_page_bytes_moved()"), (err: unknown) => refusalOf(err) === "no privilege");
      await appClient.query(made, [randomUUID(), w.two]);
    } finally {
      // Destroyed rather than returned, so its temporary table goes with it.
      appClient.release(true);
    }
    assert.deepEqual(await count(), [70]);

    // The owner can attach it, as any role with the grant could: the function refuses before it reads the row.
    const ownerClient = await owner.connect();
    try {
      await ownerClient.query("create temporary table spoof as select * from public.pages with no data");
      await ownerClient.query("create trigger spoof_bytes after insert or update or delete on spoof for each row execute function public.hoard_page_bytes_moved()");
      await assert.rejects(ownerClient.query(made, [randomUUID(), w.two]), (err: { code?: string; message?: string }) => err.code === "42501" && /runs only as the trigger on pages/.test(err.message ?? ""));
    } finally {
      ownerClient.release(true);
    }
    assert.deepEqual(await count(), [70]);
  });

  test("the cap's lock is 64 bits of the SHA-256 of its name, one key for a campaign's DM pages and one for each owner, apart from the campaign's lock", async () => {
    const [c, o] = [randomUUID(), randomUUID()];
    const key = (text: string) => createHash("sha256").update(text).digest().readBigInt64BE(0).toString();
    const { rows } = await app.query<{ dms: string; mine: string; campaign: string }>("select hoard_page_cap_lock($1, null)::text as dms, hoard_page_cap_lock($1, $2)::text as mine, hoard_campaign_lock($1)::text as campaign", [c, o]);
    assert.deepEqual(rows[0], { dms: key(`raccoon-hoard page cap ${c} dms`), mine: key(`raccoon-hoard page cap ${c} ${o}`), campaign: key(`raccoon-hoard campaign ${c}`) });
    assert.equal(new Set(Object.values(rows[0]!)).size, 3);
  });

  test("deleting an account deletes its only-me pages with their fields and links, keeps every other page with no author, and leaves links to its pages with no target", async () => {
    const w = await world();
    const stays = await insertAccount(owner);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [w.one, stays]);
    const dmPage = await insertPage(owner, { campaign: w.one, createdBy: w.dm, textBytes: 10 });
    // A page the Player made while a DM, then deleted for the trash by them: it stays for the campaign's DMs.
    const madeByPlayer = await insertPage(owner, { campaign: w.one, createdBy: w.player, textBytes: 5 });
    await owner.query("update pages set trashed_at = now(), trashed_by = $2 where id = $1", [madeByPlayer, w.player]);
    const [mine, trashedMine] = [await insertPage(owner, { campaign: w.one, owner: w.player, textBytes: 30 }), await insertPage(owner, { campaign: w.one, owner: w.player, textBytes: 20, trashedAt: new Date() })];
    const theirs = await insertPage(owner, { campaign: w.one, owner: stays, textBytes: 7 });
    const toMine = randomUUID();
    await link(dmPage, toMine, w.one, mine);
    await link(mine, randomUUID(), w.one, dmPage);
    await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"dead\"')", [w.one, mine]);
    await owner.query("insert into page_owner_departures (campaign_id, account_id, id) values ($1, $2, $3)", [w.two, w.player, randomUUID()]);

    const deleted = await withScope(app, { account: w.player }, (tx) => deleteAccount(tx, w.player, { by: "self", log: { info: () => undefined } }));
    assert.equal(deleted, true);
    assert.deepEqual((await owner.query<{ id: string }>("select id from pages where campaign_id = $1 order by id", [w.one])).rows.map((r) => r.id), [dmPage, madeByPlayer, theirs].sort());
    assert.equal((await owner.query("select 1 from pages where id = any($1)", [[mine, trashedMine]])).rowCount, 0, "its only-me pages, in the trash or not");
    assert.deepEqual((await owner.query("select created_by, trashed_by from pages where id = $1", [madeByPlayer])).rows, [{ created_by: null, trashed_by: null }]);
    assert.deepEqual((await owner.query("select id, target_page_id from page_links where campaign_id = $1", [w.one])).rows, [{ id: toMine, target_page_id: null }]);
    assert.equal((await owner.query("select 1 from page_fields where campaign_id = $1", [w.one])).rowCount, 0);
    assert.equal((await owner.query("select 1 from page_owner_departures where account_id = $1", [w.player])).rowCount, 0);
    const totals = (await owner.query<{ who: string; bytes: string }>("select coalesce(owner_id::text, 'dms') as who, bytes from page_bytes where campaign_id = $1", [w.one])).rows;
    assert.deepEqual(Object.fromEntries(totals.map((r) => [r.who, Number(r.bytes)])), { dms: 15, [stays]: 7 }, "its own row goes, and the rest keep their counts");
  });

  test("deleting a campaign leaves no page, field, link, departure or page_bytes row of it, and another campaign's stay", async () => {
    const w = await world();
    for (const campaign of [w.one, w.two]) {
      const [dms, mine] = [await insertPage(owner, { campaign, createdBy: w.dm, textBytes: 10 }), await insertPage(owner, { campaign, owner: w.dm, createdBy: w.dm, textBytes: 3 })];
      await link(dms, randomUUID(), campaign, mine);
      await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"alive\"')", [campaign, dms]);
      await owner.query("insert into page_owner_departures (campaign_id, account_id, id) values ($1, $2, $3)", [campaign, await insertAccount(owner), randomUUID()]);
    }
    const left = async (campaign: string) => {
      const out: Record<string, number> = {};
      for (const table of PAGE_TABLES) out[table] = (await owner.query(`select 1 from ${table} where campaign_id = $1`, [campaign])).rowCount ?? 0;
      return out;
    };
    const before = await left(w.two);
    await withScope(app, { account: w.dm, campaign: w.one }, async (tx) => {
      await lockCampaign(tx, w.one);
      await deleteCampaign(tx, w.one);
    });
    assert.deepEqual(await left(w.one), Object.fromEntries(PAGE_TABLES.map((t) => [t, 0])));
    assert.deepEqual(await left(w.two), before);
    assert.deepEqual(before, { page_bytes: 2, page_fields: 1, page_links: 1, page_owner_departures: 1, pages: 2 });
  });
});
