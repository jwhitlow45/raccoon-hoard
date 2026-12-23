import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import pg from "pg";
import { withScope, type Scope } from "../campaigns/scope.ts";
import { provisionLogin, runSchemaOn } from "../db.ts";
import { forgetSchemaRun } from "../schemaRun.ts";
import { insertAccount, insertPage, insertPlayers, ownerPool, scratchDatabase, TEST_APP_ROLE, testPool, testSettings } from "../itesting.ts";

/**
 * Milestone 4's tables, checks and change from milestone 3 as db/schema.sql
 * makes them (docs/design/m4-audiences.md, section 1, D-261206-9, and
 * section 12's Schema and Migration rows): the run on a fresh database and
 * on milestone 3's, the audience and history checks, every member of a
 * milestone 3 campaign reading after the run exactly what they read
 * before, and a milestone 3 build run afterwards giving a shared page to
 * no one.
 */

const CHECK = "23514";
const FOREIGN_KEY = "23503";
const UNIQUE = "23505";

/** Milestone 3's db/schema.sql, word for word. */
function milestone3Schema(): Promise<string> {
  return readFile(new URL("../fixtures/schema-m3.sql", import.meta.url), "utf8");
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

/** The app's login on a database whose schema a test ran itself, as the boot's step after the schema. */
async function login(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await provisionLogin(client, testSettings(url));
  } finally {
    await client.end();
  }
}

async function errorOf(pool: pg.Pool, sql: string, values: unknown[]): Promise<{ code?: string; constraint?: string }> {
  try {
    await pool.query(sql, values);
  } catch (err) {
    return err as { code?: string; constraint?: string };
  }
  assert.fail(`no refusal: ${sql}`);
}

describe("milestone 4's tables and checks", () => {
  test("apply to a fresh database twice and to milestone 3's once, at format 1, with section 1's checks and indexes", async () => {
    for (const from of ["fresh", "milestone 3"] as const) {
      const db = await scratchDatabase();
      const pool = ownerPool(db.url);
      try {
        if (from === "milestone 3") await runFile(pool, await milestone3Schema());
        await runSchemaOn(pool, TEST_APP_ROLE);
        if (from === "fresh") {
          // The do block replaces milestone 3's audience check once: a second run leaves both checks as they are.
          const checkIds = async () => (await pool.query<{ id: string }>("select oid::text as id from pg_constraint where conrelid = 'pages'::regclass and conname in ('pages_audience_check', 'pages_readers_check') order by conname")).rows.map((r) => r.id);
          const first = await checkIds();
          assert.equal(first.length, 2);
          // The record of the first run would skip the second, which this test means to make whole (server/schemaRun.ts).
          await forgetSchemaRun(pool);
          await runSchemaOn(pool, TEST_APP_ROLE);
          assert.deepEqual(await checkIds(), first, "the second run rebuilds neither check");
        }
        assert.equal((await pool.query("select database_format from server_facts")).rows[0]?.database_format, 1, from);
        const checks = await pool.query<{ name: string; def: string }>("select conname as name, pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'pages'::regclass and conname in ('pages_audience_check', 'pages_readers_check') order by 1");
        assert.deepEqual(checks.rows, [
          { name: "pages_audience_check", def: "CHECK ((audience = ANY (ARRAY['author'::text, 'dms'::text, 'party'::text, 'chosen'::text])))" },
          { name: "pages_readers_check", def: "CHECK ((((audience = 'chosen'::text) = (cardinality(readers) > 0)) AND (cardinality(readers) <= 500)))" },
        ], from);
        const indexes = await pool.query<{ name: string }>("select indexname as name from pg_indexes where schemaname = 'public' and tablename in ('reveals', 'history_bytes') order by 1");
        assert.deepEqual(indexes.rows.map((r) => r.name), ["history_bytes_pkey", "reveals_by", "reveals_campaign", "reveals_page_id_seq_key", "reveals_pkey"], from);
      } finally {
        await pool.end();
        await db.drop();
      }
    }
  });

  test("refuse an only-me page with readers, a chosen one without, readers on an only-you or party page, 501 readers, a reader who is no Player of the page's campaign on an insert or a move (D-261207-2), a history row of another campaign's page or past 500 readers, and two rows of one page with one seq", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const dm = await insertAccount(pool);
      const [one, two] = [randomUUID(), randomUUID()];
      await pool.query("insert into campaigns (id, name, created_by) values ($1, 'One', $3), ($2, 'Two', $3)", [one, two, dm]);
      await pool.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $3, 'dm'), ($2, $3, 'dm')", [one, two, dm]);
      // Every reader here is a Player of One, so each refusal below is the check's and not the trigger's.
      const many = await insertPlayers(pool, one, 501);
      const player = many[0]!;
      const page = (audience: string, owner: string | null, readers: string[]) =>
        errorOf(pool, "insert into pages (id, campaign_id, type, title, title_keys, audience, readers, owner_id, body) values ($1, $2, 'person', 'Mira', '{mira}', $3, $4, $5, '{}')", [randomUUID(), one, audience, readers, owner]);
      assert.equal((await page("author", player, [player])).constraint, "pages_readers_check", "an only-me page with readers");
      assert.equal((await page("chosen", null, [])).constraint, "pages_readers_check", "a chosen page without readers");
      assert.equal((await page("dms", null, [player])).constraint, "pages_readers_check", "readers on an only-you page");
      assert.equal((await page("party", null, [player])).constraint, "pages_readers_check", "readers on a party page");
      assert.equal((await page("chosen", null, many)).constraint, "pages_readers_check", "501 readers");
      assert.equal((await page("chosen", player, [player])).code, CHECK, "a shared page with an owner");
      assert.equal((await page("chosen", null, [dm])).constraint, "pages_readers_players", "a DM named as a reader, by the owner too");
      const ok = await insertPage(pool, { campaign: one, createdBy: dm, audience: "chosen", readers: many.slice(0, 500) });
      const elsewhere = await insertPage(pool, { campaign: two, createdBy: dm });
      assert.equal((await errorOf(pool, "update pages set campaign_id = $2 where id = $1", [ok, two])).constraint, "pages_readers_players", "a move to a campaign its readers are not Players of");

      const reveal = (campaign: string, pageId: string, seq: number, readers: string[] = []) =>
        pool.query("insert into reveals (campaign_id, page_id, id, from_audience, from_readers, to_audience, seq) values ($1, $2, $3, 'dms', $4, 'party', $5)", [campaign, pageId, randomUUID(), readers, seq]);
      assert.equal((await errorOf(pool, "insert into reveals (campaign_id, page_id, id, from_audience, to_audience, seq) values ($1, $2, $3, 'dms', 'party', 1)", [one, elsewhere, randomUUID()])).code, FOREIGN_KEY, "a history row of another campaign's page");
      await reveal(one, ok, 1, many.slice(0, 500));
      assert.equal((await errorOf(pool, "insert into reveals (campaign_id, page_id, id, from_audience, to_audience, seq) values ($1, $2, $3, 'dms', 'party', 1)", [one, ok, randomUUID()])).code, UNIQUE, "two rows of one page with one seq");
      assert.equal((await errorOf(pool, "insert into reveals (campaign_id, page_id, id, from_audience, from_readers, to_audience, seq) values ($1, $2, $3, 'dms', $4, 'party', 2)", [one, ok, randomUUID(), many])).code, CHECK, "501 readers before");
      assert.equal((await errorOf(pool, "insert into reveals (campaign_id, page_id, id, item, from_audience, to_audience, seq) values ($1, $2, $3, 'note', 'dms', 'party', 2)", [one, ok, randomUUID()])).code, CHECK, "an item outside the four");
      await reveal(one, ok, 2);
      assert.equal((await pool.query("select count(*)::int as n from reveals")).rows[0].n, 2);
    } finally {
      await pool.end();
      await db.drop();
    }
  });
});

describe("the change from milestone 3 (D-261206-9)", () => {
  test("every member of a milestone 3 database, a departed one included, reads exactly the pages, fields and links they read before, and a milestone 3 build run afterwards gives a shared page to no one", async () => {
    const db = await scratchDatabase();
    const owner = ownerPool(db.url);
    let app: pg.Pool | undefined;
    try {
      await runFile(owner, await milestone3Schema());
      await login(db.url);
      app = testPool({ connectionString: db.url, max: 2 });
      const account = () => insertAccount(owner);
      const [dm1, dm2, p1, p2, viewer, departed, dm3] = [await account(), await account(), await account(), await account(), await account(), await account(), await account()];
      const [one, two] = [randomUUID(), randomUUID()];
      await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $3), ($2, 'Two', $4)", [one, two, dm1, dm3]);
      await owner.query(
        `insert into campaign_members (campaign_id, account_id, role) values ($1, $3, 'dm'), ($1, $4, 'dm'), ($1, $5, 'player'), ($1, $6, 'player'),
                ($1, $7, 'viewer'), ($1, $8, 'player'), ($2, $9, 'dm'), ($2, $5, 'player')`,
        [one, two, dm1, dm2, p1, p2, viewer, departed, dm3],
      );
      const pages: Array<{ campaign: string; id: string }> = [];
      const add = async (campaign: string, opts: { owner?: string; createdBy?: string; trashed?: boolean }) => {
        const id = await insertPage(owner, { campaign, owner: opts.owner, createdBy: opts.createdBy, trashedAt: opts.trashed ? new Date() : null, title: `Page ${pages.length}` });
        await owner.query(`insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '"alive"')`, [campaign, id]);
        pages.push({ campaign, id });
        return id;
      };
      const dmPages = [await add(one, { createdBy: dm1 }), await add(one, { createdBy: dm2 }), await add(one, { createdBy: dm1, trashed: true })];
      const mine = [await add(one, { owner: p1 }), await add(one, { owner: p1, trashed: true }), await add(one, { owner: p2 }), await add(one, { owner: viewer }), await add(one, { owner: departed })];
      const twos = [await add(two, { createdBy: dm3 }), await add(two, { owner: p1 })];
      const link = (campaign: string, source: string, target: string | null, detached = false) =>
        owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at) values ($1, $2, $3, 'body', $4, 'Mira met Corin.', 0, 4, $5)", [
          source,
          randomUUID(),
          campaign,
          target,
          detached ? new Date() : null,
        ]);
      await link(one, dmPages[0]!, mine[0]!);
      await link(one, dmPages[1]!, dmPages[0]!);
      await link(one, dmPages[0]!, null);
      await link(one, mine[0]!, dmPages[0]!);
      await link(one, mine[0]!, mine[2]!, true);
      await link(one, mine[4]!, dmPages[1]!);
      await link(two, twos[1]!, twos[0]!);
      // The departed Player leaves as a route would, through the trigger that records a departure.
      await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [one, departed]);
      // Each page counts its bytes as milestone 3 stored them, as its saves would have, so milestone 4c's recount
      // (db/schema.sql's label run) finds nothing to move and every budget row reads as before.
      await owner.query("update pages set text_bytes = hoard_page_bytes(id)");

      const scopes: Scope[] = [];
      for (const accountId of [dm1, dm2, p1, p2, viewer, departed, dm3]) {
        scopes.push({ account: accountId });
        for (const campaign of [one, two]) scopes.push({ account: accountId, campaign });
      }
      const reads = async () => {
        const out: Record<string, unknown> = {};
        for (const scope of scopes) {
          out[JSON.stringify(scope)] = await withScope(app!, scope, async (tx) => ({
            pages: (await tx.query("select id, audience, owner_id, trashed_at is not null as trashed from pages order by id")).rows,
            fields: (await tx.query("select page_id, key, value from page_fields order by page_id, key")).rows,
            links: (await tx.query("select source_page_id, id, target_page_id, detached_at is not null as detached from page_links order by source_page_id, id")).rows,
            budgets: (await tx.query("select owner_id from page_bytes order by owner_id")).rows,
          }));
        }
        return out;
      };
      const before = await reads();
      assert.ok(Object.values(before).some((r) => (r as { pages: unknown[] }).pages.length > 0), "the scopes read something to compare");

      await runSchemaOn(owner, TEST_APP_ROLE);
      assert.deepEqual(await reads(), before, "milestone 4's policies read every stored page as milestone 3's did");
      assert.deepEqual((await owner.query("select distinct readers from pages")).rows, [{ readers: [] }]);

      // A page shared with the party, then a milestone 3 build's schema run: no one reads it, its DMs included, and every other read stays.
      await owner.query("update pages set audience = 'party' where id = $1", [dmPages[1]]);
      const party = async () => {
        const out: string[] = [];
        for (const scope of scopes) {
          const n = await withScope(app!, scope, async (tx) => (await tx.query("select 1 from pages where id = $1", [dmPages[1]])).rowCount);
          if (n) out.push(JSON.stringify(scope));
        }
        return out;
      };
      assert.deepEqual(await party(), [{ account: dm1, campaign: one }, { account: dm2, campaign: one }, { account: p1, campaign: one }, { account: p2, campaign: one }, { account: viewer, campaign: one }].map((s) => JSON.stringify(s)));
      await runFile(owner, await milestone3Schema());
      assert.deepEqual(await party(), [], "going back fails closed");
      const back = await reads();
      for (const [scope, read] of Object.entries(before)) {
        const was = read as { pages: Array<{ id: string }> };
        const now = back[scope] as { pages: Array<{ id: string }> };
        assert.deepEqual(now.pages, was.pages.filter((p) => p.id !== dmPages[1]), scope);
      }
      await runSchemaOn(owner, TEST_APP_ROLE);
      assert.equal((await party()).length, 5, "and coming forward again reads it as before");
    } finally {
      await app?.end();
      await owner.end();
      await db.drop();
    }
  });
});
