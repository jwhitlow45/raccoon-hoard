import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import pg from "pg";
import { checkBody, checkDocument, type BodyJson } from "#shared/editor/check.ts";
import { spliceDocument } from "#shared/editor/secrets.ts";
import { PropertiesBody } from "#shared/pages.ts";
import { HttpError } from "../auth/http.ts";
import { SlowLimits } from "../auth/ratelimit.ts";
import { withScope, type Scope } from "../campaigns/scope.ts";
import { provisionLogin, runSchemaOn } from "../db.ts";
import { forgetSchemaRun } from "../schemaRun.ts";
import { FreeDisk } from "../disk.ts";
import { insertAccount, insertImage, insertPage, insertPlayers, insertSecret, insertTrueValue, insertUse, ownerPool, scratchDatabase, TEST_APP_ROLE, testPool, testSettings } from "../itesting.ts";
import { saveBody } from "./body.ts";
import { setProperties, type PageDeps } from "./pages.ts";

/**
 * Milestone 4c's tables, keys and checks as db/schema.sql makes them
 * (docs/design/m4-audiences.md, section 1 and Appendix K, and section 12's
 * Schema row as 4c's commit 1 grows it): the run on a fresh database and on
 * milestone 4b's, the checks of the three new tables, a pair of secrets out
 * of order among them, the link rows', history's and image uses' new
 * columns and keys, `hoard_page_bytes()` counting what 4c adds, with the
 * hooks milestone 4b's notes leave for 4c: a use inside a secret and a true
 * cover (docs/design/m4b-images.md and docs/design/m4b-covers.md, section
 * 11). On milestone 4b's database, and on one of 4c's first commits, the
 * label run (commit 3) labels each row from its own body, gives each
 * rowless mention a dead row, clears every detached row's label and counts
 * every page again, once, so the free-disk stop's estimates still match
 * what a write stores, and every member reads what they read before. Rows
 * are made as the owner, past the policies, so each refusal here is the
 * table's own.
 */

const FOREIGN_KEY = "23503";
const UNIQUE = "23505";

/** Milestone 4b's db/schema.sql, word for word: main's schema before this milestone. */
function milestone4bSchema(): Promise<string> {
  return readFile(new URL("../fixtures/schema-m4b.sql", import.meta.url), "utf8");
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

/** The tables this milestone makes or changes, with their columns, indexes and constraints, so a second run that rebuilt one, or a missing one, shows. */
const TABLES = ["page_secrets", "page_true_values", "secret_order_changes", "secret_stamps", "page_links", "reveals", "history_bytes", "asset_uses", "pages"];

async function shapeOf(pool: pg.Pool): Promise<{ columns: string[]; indexes: string[]; constraints: string[]; triggers: string[]; oids: string[] }> {
  const columns = await pool.query<{ line: string }>(
    `select c.relname || ' ' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || case when a.attnotnull then ' not null' else '' end as line
       from pg_attribute a join pg_class c on c.oid = a.attrelid
      where c.relnamespace = 'public'::regnamespace and c.relname = any($1) and a.attnum > 0 and not a.attisdropped order by 1`,
    [TABLES],
  );
  const indexes = await pool.query<{ line: string; oid: string }>(
    "select tablename || ' ' || indexdef as line, (indexname::regclass)::oid::text as oid from pg_indexes where schemaname = 'public' and tablename = any($1) order by 1",
    [TABLES],
  );
  const constraints = await pool.query<{ line: string; oid: string }>(
    "select conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) as line, oid::text as oid from pg_constraint where conrelid = any($1::regclass[]) order by 1",
    [TABLES],
  );
  const triggers = await pool.query<{ line: string }>(
    "select tgrelid::regclass::text || ' ' || pg_get_triggerdef(oid) as line from pg_trigger where not tgisinternal and tgrelid = any($1::regclass[]) order by 1",
    [TABLES],
  );
  return {
    columns: columns.rows.map((r) => r.line),
    indexes: indexes.rows.map((r) => r.line),
    constraints: constraints.rows.map((r) => r.line),
    triggers: triggers.rows.map((r) => r.line),
    oids: [...indexes.rows, ...constraints.rows].map((r) => r.oid),
  };
}

/** A campaign with a DM, two Players and a Viewer, made as the owner. */
async function world(pool: pg.Pool): Promise<{ campaign: string; dm: string; p1: string; p2: string; viewer: string }> {
  const [dm, p1, p2, viewer] = [await insertAccount(pool), await insertAccount(pool), await insertAccount(pool), await insertAccount(pool)];
  const campaign = randomUUID();
  await pool.query("insert into campaigns (id, name, created_by) values ($1, 'One', $2)", [campaign, dm]);
  await pool.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'player'), ($1, $4, 'player'), ($1, $5, 'viewer')", [campaign, dm, p1, p2, viewer]);
  return { campaign, dm, p1, p2, viewer };
}

describe("milestone 4c's tables and checks", () => {
  test("apply to a fresh database twice and to milestone 4b's once, at format 1, with Appendix K's columns, keys, checks, indexes and triggers, a second run rebuilding none", async () => {
    let fresh: Awaited<ReturnType<typeof shapeOf>> | undefined;
    for (const from of ["fresh", "milestone 4b"] as const) {
      const db = await scratchDatabase();
      const pool = ownerPool(db.url);
      try {
        if (from === "milestone 4b") await runFile(pool, await milestone4bSchema());
        await runSchemaOn(pool, TEST_APP_ROLE);
        const shape = await shapeOf(pool);
        if (from === "fresh") {
          // The record of the first run would skip the second, which this test means to make whole (server/schemaRun.ts).
          await forgetSchemaRun(pool);
          await runSchemaOn(pool, TEST_APP_ROLE);
          assert.deepEqual((await shapeOf(pool)).oids, shape.oids, "the second run rebuilds no index or constraint");
          fresh = shape;
        } else {
          assert.deepEqual({ ...shape, oids: [] }, { ...fresh, oids: [] }, "milestone 4b's database ends with the same tables");
        }
        assert.equal((await pool.query("select database_format from server_facts")).rows[0]?.database_format, 1, from);
        for (const column of [
          "pages body_ydoc bytea",
          "page_links source_secret uuid",
          "page_links source_value uuid",
          "page_links sentence_marks jsonb",
          "page_links label text",
          "reveals secret_id uuid",
          "reveals field_key text",
          "reveals value_id uuid",
          "asset_uses source_secret uuid",
          "page_secrets anchor bytea not null",
          "page_true_values keys text[]",
          "secret_order_changes changed_at timestamp with time zone not null",
          "secret_stamps reader uuid",
          "secret_stamps stamped_at timestamp with time zone not null",
          "history_bytes trimmed boolean not null",
        ]) {
          assert.ok(shape.columns.includes(column), `${from}: ${column}`);
        }
        for (const constraint of [
          "page_secrets page_secrets_pkey PRIMARY KEY (page_id, id)",
          "page_secrets page_secrets_campaign_id_page_id_fkey FOREIGN KEY (campaign_id, page_id) REFERENCES pages(campaign_id, id) ON DELETE CASCADE",
          "page_secrets page_secrets_check CHECK ((((audience = 'chosen'::text) = (cardinality(readers) > 0)) AND (cardinality(readers) <= 500)))",
          "page_true_values page_true_values_pkey PRIMARY KEY (page_id, part)",
          "page_true_values page_true_values_page_id_id_key UNIQUE (page_id, id)",
          "page_true_values page_true_values_part_id_key UNIQUE (page_id, part, id)",
          "page_true_values page_true_values_part_check CHECK ((part ~ '^[a-z_]{1,32}$'::text))",
          "secret_order_changes secret_order_changes_check CHECK ((second_id > first_id))",
          "secret_order_changes secret_order_changes_page_id_first_id_fkey FOREIGN KEY (page_id, first_id) REFERENCES page_secrets(page_id, id) ON DELETE CASCADE",
          "secret_order_changes secret_order_changes_page_id_second_id_fkey FOREIGN KEY (page_id, second_id) REFERENCES page_secrets(page_id, id) ON DELETE CASCADE",
          "page_links page_links_label_check CHECK (((char_length(label) >= 1) AND (char_length(label) <= 200)))",
          "page_links page_links_source_check CHECK (((source_secret IS NULL) OR (source_value IS NULL)))",
          "page_links page_links_source_secret_fkey FOREIGN KEY (source_page_id, source_secret) REFERENCES page_secrets(page_id, id) ON DELETE CASCADE",
          "page_links page_links_source_value_fkey FOREIGN KEY (source_page_id, source_value) REFERENCES page_true_values(page_id, id) ON DELETE CASCADE",
          "reveals reveals_key_check CHECK ((((item = 'secret'::text) = (secret_id IS NOT NULL)) AND ((item = 'field'::text) = (field_key IS NOT NULL))))",
          "reveals reveals_secret_fkey FOREIGN KEY (page_id, secret_id) REFERENCES page_secrets(page_id, id) ON DELETE CASCADE",
          "reveals reveals_value_check CHECK (((item = 'field'::text) = (value_id IS NOT NULL)))",
          "reveals reveals_value_fkey FOREIGN KEY (page_id, field_key, value_id) REFERENCES page_true_values(page_id, part, id) ON DELETE CASCADE",
          "asset_uses asset_uses_key UNIQUE NULLS NOT DISTINCT (page_id, part, source_secret, asset_id)",
          "asset_uses asset_uses_part_check CHECK ((part = ANY (ARRAY['body'::text, 'cover'::text, 'true_cover'::text])))",
          "asset_uses asset_uses_source_check CHECK (((source_secret IS NULL) OR (part = 'body'::text)))",
          "asset_uses asset_uses_source_secret_fkey FOREIGN KEY (page_id, source_secret) REFERENCES page_secrets(page_id, id) ON DELETE CASCADE",
          "secret_stamps secret_stamps_key UNIQUE NULLS NOT DISTINCT (page_id, reader)",
          "secret_stamps secret_stamps_campaign_id_page_id_fkey FOREIGN KEY (campaign_id, page_id) REFERENCES pages(campaign_id, id) ON DELETE CASCADE",
        ]) {
          assert.ok(shape.constraints.includes(constraint), `${from}: ${constraint}`);
        }
        assert.ok(!shape.constraints.some((c) => c.startsWith("asset_uses asset_uses_pkey ")), `${from}: milestone 4b's key, which cannot hold a null, is gone`);
        assert.equal(shape.constraints.filter((c) => c.startsWith("reveals reveals_value_fkey ")).length, 1, `${from}: one key for a change's value`);
        assert.ok(shape.indexes.includes("asset_uses CREATE UNIQUE INDEX asset_uses_true_cover ON public.asset_uses USING btree (page_id) WHERE (part = 'true_cover'::text)"), from);
        assert.ok(shape.indexes.includes("asset_uses CREATE UNIQUE INDEX asset_uses_cover ON public.asset_uses USING btree (page_id) WHERE (part = 'cover'::text)"), from);
        assert.ok(shape.indexes.includes("secret_stamps CREATE INDEX secret_stamps_readers ON public.secret_stamps USING btree (campaign_id, reader) WHERE (reader IS NOT NULL)"), `${from}: a Player's stamps, by campaign`);
        for (const table of ["page_secrets", "page_true_values"]) {
          assert.ok(shape.indexes.includes(`${table} CREATE INDEX ${table}_readers ON public.${table} USING btree (campaign_id) WHERE (cardinality(readers) > 0)`), `${from}: ${table}'s lists with readers, by campaign`);
        }
        assert.ok(shape.indexes.includes("page_secrets CREATE INDEX page_secrets_unshared ON public.page_secrets USING btree (campaign_id) WHERE (cardinality(readers) = 0)"), `${from}: a campaign's other secrets, which the cap counts with those with readers`);
        // Postgres takes a partial index only for a query that names its predicate, so without it both indexes go unused.
        const clean = (await pool.query<{ def: string }>("select pg_get_functiondef('hoard_clean_readers(uuid, uuid)'::regprocedure) as def")).rows[0]?.def ?? "";
        assert.equal(clean.split("and cardinality(q.readers) > 0 and").length - 1, 4, `${from}: hoard_clean_readers()'s two searches and its last look at both tables name the indexes' predicate`);
        for (const trigger of [
          "page_secrets CREATE TRIGGER secret_deleting BEFORE DELETE ON public.page_secrets FOR EACH ROW EXECUTE FUNCTION hoard_lock_history()",
          "page_true_values CREATE TRIGGER value_deleting BEFORE DELETE ON public.page_true_values FOR EACH ROW EXECUTE FUNCTION hoard_lock_history()",
          "page_secrets CREATE TRIGGER page_secrets_readers_players BEFORE INSERT OR UPDATE OF readers, campaign_id ON public.page_secrets FOR EACH ROW EXECUTE FUNCTION hoard_check_readers()",
          "page_true_values CREATE TRIGGER page_true_values_readers_players BEFORE INSERT OR UPDATE OF readers, campaign_id ON public.page_true_values FOR EACH ROW EXECUTE FUNCTION hoard_check_readers()",
          "page_secrets CREATE TRIGGER secrets_capped AFTER INSERT ON public.page_secrets REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION hoard_secrets_capped()",
        ]) {
          assert.ok(shape.triggers.includes(trigger), `${from}: ${trigger}`);
        }
      } finally {
        await pool.end();
        await db.drop();
      }
    }
  });

  test("a secret refuses an audience outside the three, readers on only you or the party, a chosen one without, 501 readers, a reader who is no Player there (D-261207-2), a negative index or place, another campaign's page, and one ID twice in a page, while two pages may each hold it", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const w = await world(pool);
      const many = await insertPlayers(pool, w.campaign, 501);
      const [page, other] = [await insertPage(pool, { campaign: w.campaign, createdBy: w.dm }), await insertPage(pool, { campaign: w.campaign, createdBy: w.dm })];
      const elsewhere = randomUUID();
      await pool.query("insert into campaigns (id, name, created_by) values ($1, 'Two', $2)", [elsewhere, w.dm]);
      const secret = (opts: { campaign?: string; page?: string; id?: string; audience?: string; readers?: string[]; at?: number; place?: number }) =>
        errorOf(pool, "insert into page_secrets (campaign_id, page_id, id, audience, readers, body, anchor, at, place) values ($1, $2, $3, $4, $5, '{}', '\\x01', $6, $7)", [
          opts.campaign ?? w.campaign,
          opts.page ?? page,
          opts.id ?? randomUUID(),
          opts.audience ?? "dms",
          opts.readers ?? [],
          opts.at ?? 0,
          opts.place ?? 0,
        ]);
      assert.equal((await secret({ audience: "author" })).constraint, "page_secrets_audience_check", "only me");
      assert.equal((await secret({ audience: "dms", readers: [w.p1] })).constraint, "page_secrets_check", "readers on only you");
      assert.equal((await secret({ audience: "party", readers: [w.p1] })).constraint, "page_secrets_check", "readers on the party");
      assert.equal((await secret({ audience: "chosen" })).constraint, "page_secrets_check", "chosen without readers");
      assert.equal((await secret({ audience: "chosen", readers: many })).constraint, "page_secrets_check", "501 readers");
      for (const [label, readers] of [
        ["a Viewer", [w.viewer]],
        ["a DM", [w.dm]],
        ["a stranger", [randomUUID()]],
        ["a Player twice", [w.p1, w.p1]],
      ] as const) {
        assert.equal((await secret({ audience: "chosen", readers: [...readers] })).constraint, "page_secrets_readers_players", label);
      }
      assert.equal((await secret({ at: -1 })).constraint, "page_secrets_at_check");
      assert.equal((await secret({ place: -1 })).constraint, "page_secrets_place_check");
      assert.equal((await secret({ campaign: elsewhere })).code, FOREIGN_KEY, "a page named with another campaign");
      assert.equal((await secret({ page: randomUUID() })).code, FOREIGN_KEY, "a page that does not exist");
      const id = await insertSecret(pool, { campaign: w.campaign, page, audience: "chosen", readers: many.slice(0, 500) });
      assert.equal((await secret({ id })).code, UNIQUE, "one ID twice in a page");
      await insertSecret(pool, { campaign: w.campaign, page: other, id });
      assert.equal((await pool.query("select count(*)::int as n from page_secrets where id = $1", [id])).rows[0].n, 2, "an ID is unique within its page only");
    } finally {
      await pool.end();
      await db.drop();
    }
  });

  test("a true value refuses a part that is no key, one part twice and one ID twice in a page, keys past 160, and the reader rules a secret keeps", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const w = await world(pool);
      const page = await insertPage(pool, { campaign: w.campaign, createdBy: w.dm });
      const value = (opts: { part?: string; id?: string; keys?: string[] | null; audience?: string; readers?: string[] }) =>
        errorOf(pool, "insert into page_true_values (campaign_id, page_id, id, part, value, keys, audience, readers) values ($1, $2, $3, $4, '\"Mira Vell\"', $5, $6, $7)", [
          w.campaign,
          page,
          opts.id ?? randomUUID(),
          opts.part ?? "title",
          opts.keys ?? null,
          opts.audience ?? "dms",
          opts.readers ?? [],
        ]);
      for (const part of ["", "Title", "other names", "a".repeat(33)]) assert.equal((await value({ part })).constraint, "page_true_values_part_check", JSON.stringify(part));
      assert.equal((await value({ keys: Array.from({ length: 161 }, (_, i) => `k${i}`) })).constraint, "page_true_values_keys_check", "161 keys");
      assert.equal((await value({ audience: "author" })).constraint, "page_true_values_audience_check");
      assert.equal((await value({ audience: "chosen" })).constraint, "page_true_values_check", "chosen without readers");
      assert.equal((await value({ audience: "party", readers: [w.p1] })).constraint, "page_true_values_check", "readers on the party");
      assert.equal((await value({ audience: "chosen", readers: [w.viewer] })).constraint, "page_true_values_readers_players", "a Viewer");
      const id = await insertTrueValue(pool, { campaign: w.campaign, page, part: "title", value: "Mira Vell", keys: Array.from({ length: 160 }, (_, i) => `k${i}`), audience: "chosen", readers: [w.p1] });
      assert.equal((await value({ part: "title" })).code, UNIQUE, "the title twice");
      const twice = await value({ part: "status", id });
      assert.deepEqual([twice.code, twice.constraint], [UNIQUE, "page_true_values_page_id_id_key"], "one ID twice in a page");
      await insertTrueValue(pool, { campaign: w.campaign, page, part: "status", value: "dead" });
    } finally {
      await pool.end();
      await db.drop();
    }
  });

  /** A database at this schema with a DM page holding three secrets in ID order, another page with one, and a page to link to. */
  async function withSecrets(fn: (pool: pg.Pool, s: { campaign: string; page: string; target: string; a: string; b: string; c: string; theirs: string }) => Promise<void>): Promise<void> {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const w = await world(pool);
      const [page, other, target] = [await insertPage(pool, { campaign: w.campaign, createdBy: w.dm }), await insertPage(pool, { campaign: w.campaign, createdBy: w.dm }), await insertPage(pool, { campaign: w.campaign, createdBy: w.dm })];
      const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()].sort();
      for (const id of [a, b, c]) await insertSecret(pool, { campaign: w.campaign, page, id });
      // Above every random ID, so a pair's order holds and only the foreign key refuses it.
      const theirs = await insertSecret(pool, { campaign: w.campaign, page: other, id: "ffffffff-ffff-4fff-bfff-ffffffffffff" });
      await fn(pool, { campaign: w.campaign, page, target, a: a!, b: b!, c: c!, theirs });
    } finally {
      await pool.end();
      await db.drop();
    }
  }
  const count = async (pool: pg.Pool, sql: string, page: string) => (await pool.query<{ n: number }>(sql, [page])).rows[0]!.n;

  test("an order change refuses a pair out of order, a secret paired with itself, a secret of another page and one pair twice, and goes with either secret and with its page", () =>
    withSecrets(async (pool, { campaign, page, a, b, c, theirs }) => {
      const pair = (first: string, second: string) => errorOf(pool, "insert into secret_order_changes (campaign_id, page_id, first_id, second_id) values ($1, $2, $3, $4)", [campaign, page, first, second]);
      assert.equal((await pair(b, a)).constraint, "secret_order_changes_check", "a pair out of order");
      assert.equal((await pair(a, a)).constraint, "secret_order_changes_check", "a secret paired with itself");
      assert.equal((await pair(a, theirs)).code, FOREIGN_KEY, "a secret of another page");
      await pool.query("insert into secret_order_changes (campaign_id, page_id, first_id, second_id) values ($1, $2, $3, $4), ($1, $2, $3, $5), ($1, $2, $4, $5)", [campaign, page, a, b, c]);
      assert.equal((await pair(a, b)).code, UNIQUE, "one pair twice");
      await pool.query("delete from page_secrets where page_id = $1 and id = $2", [page, a]);
      assert.equal(await count(pool, "select count(*)::int as n from secret_order_changes where page_id = $1", page), 1, "only the pair of the two left");
      await pool.query("delete from pages where id = $1", [page]);
      for (const table of ["page_secrets", "secret_order_changes"]) assert.equal(await count(pool, `select count(*)::int as n from ${table} where page_id = $1`, page), 0, `a page's deletion takes its ${table}`);
    }));

  test("a link row refuses another page's secret, a true value that does not exist, a secret and a true value at once, and a label of 0 or 201 code points, and goes with its secret or its true value", () =>
    withSecrets(async (pool, { campaign, page, target, a, b, theirs }) => {
      const value = await insertTrueValue(pool, { campaign, page, part: "location", value: [] });
      const sql = "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, source_secret, source_value, label) values ($1, $2, $3, 'body', $4, 'Met Mira.', 4, 4, $5, $6, $7)";
      const link = (opts: { secret?: string | null; value?: string | null; label?: string | null }) => errorOf(pool, sql, [page, randomUUID(), campaign, target, opts.secret ?? null, opts.value ?? null, opts.label ?? null]);
      assert.equal((await link({ secret: theirs })).code, FOREIGN_KEY, "another page's secret");
      assert.equal((await link({ value: randomUUID() })).code, FOREIGN_KEY, "a true value that does not exist");
      assert.equal((await link({ secret: a, value })).constraint, "page_links_source_check", "a secret and a true value at once");
      assert.equal((await link({ label: "" })).constraint, "page_links_label_check", "an empty label");
      assert.equal((await link({ label: "🗝".repeat(201) })).constraint, "page_links_label_check", "201 code points");
      for (const [secret, trueValue] of [
        [a, null],
        [b, null],
        [null, value],
        [null, null],
      ]) {
        await pool.query(sql, [page, randomUUID(), campaign, target, secret, trueValue, "🗝".repeat(200)]);
      }
      const links = () => count(pool, "select count(*)::int as n from page_links where source_page_id = $1", page);
      await pool.query("delete from page_secrets where page_id = $1 and id = $2", [page, a]);
      assert.equal(await links(), 3, "the deleted secret's link row went");
      await pool.query("delete from page_true_values where page_id = $1 and id = $2", [page, value]);
      assert.equal(await links(), 2, "a true value's link row goes with it");
    }));

  test("a history row's key follows its item, a secret's row refuses another page's secret, a field's row names a value of its own field on its page, and a secret's rows and a value's go with it and with its page, their bytes leaving the campaign's total", () =>
    withSecrets(async (pool, { campaign, page, a, b, theirs }) => {
      const status = await insertTrueValue(pool, { campaign, page, part: "status", value: "dead" });
      const elsewhere = await insertPage(pool, { campaign });
      const theirValue = await insertTrueValue(pool, { campaign, page: elsewhere, part: "status", value: "alive" });
      const sql = "insert into reveals (campaign_id, page_id, id, item, from_audience, to_audience, secret_id, field_key, value_id, seq) values ($1, $2, $3, $4, 'dms', 'party', $5, $6, $7, $8)";
      const reveal = (item: string, secret: string | null, key: string | null, value: string | null = null) => errorOf(pool, sql, [campaign, page, randomUUID(), item, secret, key, value, 1]);
      assert.equal((await reveal("secret", null, null)).constraint, "reveals_key_check", "a secret's change with no secret");
      assert.equal((await reveal("page", a, null)).constraint, "reveals_key_check", "a page's change naming a secret");
      assert.equal((await reveal("field", null, null, status)).constraint, "reveals_key_check", "a field's change with no key");
      assert.equal((await reveal("title", null, "status")).constraint, "reveals_key_check", "a title's change naming a key");
      assert.equal((await reveal("secret", theirs, null)).code, FOREIGN_KEY, "another page's secret");
      assert.equal((await reveal("field", null, "status")).constraint, "reveals_value_check", "a field's change naming no value");
      assert.equal((await reveal("title", null, null, status)).constraint, "reveals_value_check", "a title's change naming a value");
      assert.equal((await reveal("field", null, "status", theirValue)).code, FOREIGN_KEY, "another page's value");
      // A field's change names its own field's value alone, so it can never outlive it (M4C4-OPUS-8).
      const location = await insertTrueValue(pool, { campaign, page, part: "location", value: [] });
      const crossed = await reveal("field", null, "status", location);
      assert.deepEqual([crossed.code, crossed.constraint], [FOREIGN_KEY, "reveals_value_fkey"], "another field's value of its page");
      for (const [seq, [item, secret, key, value]] of [
        ["secret", a, null, null],
        ["secret", a, null, null],
        ["secret", b, null, null],
        ["title", null, null, null],
        ["field", null, "status", status],
        ["field", null, "status", status],
        ["page", null, null, null],
      ].entries()) {
        await pool.query(sql, [campaign, page, randomUUID(), item, secret, key, value, seq + 1]);
      }
      const total = async () => Number((await pool.query<{ bytes: string }>("select bytes from history_bytes where campaign_id = $1", [campaign])).rows[0]?.bytes);
      assert.equal(await total(), 7 * 256);
      const changes = () => count(pool, "select count(*)::int as n from reveals where page_id = $1", page);
      // A secret's deletion takes its history, and its history's bytes off the total.
      await pool.query("delete from page_secrets where page_id = $1 and id = $2", [page, a]);
      assert.equal(await changes(), 5, "the deleted secret's two changes went");
      assert.equal(await total(), 5 * 256);
      // So does a value's, the real name's staying (M4C4-FABLE-4).
      await pool.query("delete from page_true_values where page_id = $1 and id = $2", [page, status]);
      assert.equal(await changes(), 3, "the deleted value's two changes went");
      assert.equal(await total(), 3 * 256);
      await pool.query("delete from pages where id = $1", [page]);
      assert.equal(await changes(), 0, "a page's deletion takes its history");
      assert.equal(await total(), 0);
    }));

  test("a database whose change key named a value by its ID alone takes the key with the field, keeping a change of its own field's value and dropping one of another field's, and a second run changes nothing (M4C4-OPUS-8)", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      // The key as the review's round 1 left it, which a change naming another field's value of its page passes.
      await pool.query("alter table reveals drop constraint reveals_value_fkey");
      await pool.query("alter table page_true_values drop constraint page_true_values_part_id_key");
      await pool.query("alter table reveals add constraint reveals_value_fkey foreign key (page_id, value_id) references page_true_values (page_id, id) on delete cascade");
      const w = await world(pool);
      const page = await insertPage(pool, { campaign: w.campaign, createdBy: w.dm });
      const status = await insertTrueValue(pool, { campaign: w.campaign, page, part: "status", value: "dead" });
      const location = await insertTrueValue(pool, { campaign: w.campaign, page, part: "location", value: [] });
      const [own, crossed] = [randomUUID(), randomUUID()];
      for (const [seq, id, value] of [
        [1, own, status],
        [2, crossed, location],
      ] as const) {
        await pool.query("insert into reveals (campaign_id, page_id, id, item, from_audience, to_audience, field_key, value_id, seq) values ($1, $2, $3, 'field', 'dms', 'party', 'status', $4, $5)", [w.campaign, page, id, value, seq]);
      }
      await runSchemaOn(pool, TEST_APP_ROLE);
      const kept = (await pool.query<{ id: string }>("select id from reveals where page_id = $1", [page])).rows.map((r) => r.id);
      assert.deepEqual(kept, [own], "the change naming another field's value went");
      const shape = await shapeOf(pool);
      assert.ok(shape.constraints.includes("reveals reveals_value_fkey FOREIGN KEY (page_id, field_key, value_id) REFERENCES page_true_values(page_id, part, id) ON DELETE CASCADE"));
      assert.ok(shape.constraints.includes("page_true_values page_true_values_part_id_key UNIQUE (page_id, part, id)"));
      // The record of the last run would skip this run, which this test means to make (server/schemaRun.ts).
      await forgetSchemaRun(pool);
      await runSchemaOn(pool, TEST_APP_ROLE);
      assert.deepEqual((await shapeOf(pool)).oids, shape.oids, "the second run rebuilds no key");
      const mark = await pool.query<{ trimmed: boolean }>("select trimmed from history_bytes where campaign_id = $1", [w.campaign]);
      assert.equal(mark.rows[0]?.trimmed, false, "the run's deletion is no trim, so the history reads as whole (B4-FABLE-20)");
      // The key holds: the value's deletion takes its change.
      await pool.query("delete from page_true_values where id = $1", [status]);
      assert.equal((await pool.query("select 1 from reveals where page_id = $1", [page])).rowCount, 0);
    } finally {
      await pool.end();
      await db.drop();
    }
  });

  test("a database from before the trim's mark is marked once, where a trim's state still shows: a page holding 500 changes, or a total within one change's 16,256 bytes of the cap, and reads as whole elsewhere, and a later run marks nothing (B4-FABLE-20)", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runFile(pool, await milestone4bSchema());
      const [full, capped, short] = [await world(pool), await world(pool), await world(pool)];
      const changes = (w: { campaign: string }, page: string, from: number, to: number) =>
        pool.query("insert into reveals (campaign_id, page_id, id, from_audience, to_audience, seq) select $1, $2, gen_random_uuid(), 'party', 'dms', g from generate_series($3::int, $4::int) g", [w.campaign, page, from, to]);
      const pageOf = (w: { campaign: string; dm: string }) => insertPage(pool, { campaign: w.campaign, createdBy: w.dm });
      const total = (w: { campaign: string }, bytes: number) => pool.query("update history_bytes set bytes = $2 where campaign_id = $1", [w.campaign, bytes]);
      // The 500 a page's trim keeps.
      await changes(full, await pageOf(full), 1, 500);
      // A total the cap's trim leaves, set as the owner: one byte inside the largest change of the cap.
      await changes(capped, await pageOf(capped), 1, 3);
      await total(capped, 33_554_432 - 16_256 + 1);
      // Neither: 499 changes, and a total the largest change short of the cap, which a trim may not have reached.
      const shortPage = await pageOf(short);
      await changes(short, shortPage, 1, 499);
      await total(short, 33_554_432 - 16_256);
      await runSchemaOn(pool, TEST_APP_ROLE);
      const marks = async () => Object.fromEntries((await pool.query<{ campaign_id: string; trimmed: boolean }>("select campaign_id, trimmed from history_bytes")).rows.map((r) => [r.campaign_id, r.trimmed]));
      const marked = { [full.campaign]: true, [capped.campaign]: true, [short.campaign]: false };
      assert.deepEqual(await marks(), marked);
      // The 500th change trims nothing, and a later run marks nothing whatever a page holds: only the trim marks.
      await changes(short, shortPage, 500, 500);
      // The record of the last run would skip this run, which this test means to make (server/schemaRun.ts).
      await forgetSchemaRun(pool);
      await runSchemaOn(pool, TEST_APP_ROLE);
      assert.deepEqual(await marks(), marked);
    } finally {
      await pool.end();
      await db.drop();
    }
  });

  test("an image's use takes one row for the body and one for each secret of one image, with nulls not distinct, refuses a secret on a cover and another page's secret, goes with its secret, and a page holds at most one cover and one true cover (docs/design/m4b-images.md and docs/design/m4b-covers.md, section 11)", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const w = await world(pool);
      const [page, other] = [await insertPage(pool, { campaign: w.campaign, createdBy: w.dm }), await insertPage(pool, { campaign: w.campaign, createdBy: w.dm })];
      const [s1, s2, theirs] = [await insertSecret(pool, { campaign: w.campaign, page }), await insertSecret(pool, { campaign: w.campaign, page }), await insertSecret(pool, { campaign: w.campaign, page: other })];
      const [a, b] = [await insertImage(pool, { campaign: w.campaign }), await insertImage(pool, { campaign: w.campaign })];
      const use = (part: string, image: string, secret: string | null, facts = part === "body" ? [null, null, null] : [5000, 5000, ""]) =>
        errorOf(pool, "insert into asset_uses (campaign_id, page_id, part, asset_id, source_secret, focus_x, focus_y, description) values ($1, $2, $3, $4, $5, $6, $7, $8)", [w.campaign, page, part, image, secret, ...facts]);
      await insertUse(pool, w.campaign, page, a);
      await insertUse(pool, w.campaign, page, a, s1);
      await insertUse(pool, w.campaign, page, a, s2);
      assert.deepEqual((await pool.query("select uses from assets where id = $1", [a])).rows, [{ uses: 3 }], "the body and each secret use it once each");
      const twice = await use("body", a, null);
      assert.deepEqual([twice.code, twice.constraint], [UNIQUE, "asset_uses_key"], "the body's use twice, whose null secrets are not distinct");
      assert.equal((await use("body", a, s1)).code, UNIQUE, "a secret's use twice");
      assert.equal((await use("body", a, theirs)).code, FOREIGN_KEY, "another page's secret");
      assert.equal((await use("cover", b, s1)).constraint, "asset_uses_source_check", "a cover inside a secret");
      assert.equal((await use("true_cover", b, s1)).constraint, "asset_uses_source_check", "a true cover inside a secret");
      assert.equal((await use("true_cover", b, null, [null, null, null])).constraint, "asset_uses_check", "a true cover without a cover's facts");
      for (const part of ["", "secret", "Cover"]) assert.equal((await use(part, b, null, [null, null, null])).constraint, "asset_uses_part_check", JSON.stringify(part));

      await pool.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, 0, 0, ''), ($1, $2, 'true_cover', $4, 10000, 10000, 'Mira')", [w.campaign, page, a, b]);
      const second = await use("true_cover", a, null);
      assert.deepEqual([second.code, second.constraint], [UNIQUE, "asset_uses_true_cover"], "a second true cover");
      assert.deepEqual([(await use("cover", b, null)).constraint], ["asset_uses_cover"], "a second cover");
      assert.deepEqual((await pool.query("select uses from assets where id = any($1) order by uses", [[a, b]])).rows, [{ uses: 1 }, { uses: 4 }], "a cover and a true cover count as uses");

      await pool.query("delete from page_secrets where page_id = $1 and id = $2", [page, s1]);
      assert.deepEqual((await pool.query("select uses from assets where id = $1", [a])).rows, [{ uses: 3 }], "a secret's deletion takes its use through the use trigger");
      assert.equal((await pool.query("select 1 from asset_uses where source_secret = $1", [s1])).rowCount, 0);
    } finally {
      await pool.end();
      await db.drop();
    }
  });

  test("hoard_page_bytes() counts the body's Yjs state, each secret's body, each true value's value, 64 bytes an order change, and each link row's marks and label, a detached row's included", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const w = await world(pool);
      const [page, target] = [await insertPage(pool, { campaign: w.campaign, createdBy: w.dm }), await insertPage(pool, { campaign: w.campaign, createdBy: w.dm })];
      const counted = async () => (await pool.query<{ n: number }>("select hoard_page_bytes($1) as n", [page])).rows[0]!.n;
      const jsonBytes = async (value: unknown) => (await pool.query<{ n: number }>("select octet_length($1::jsonb::text) as n", [JSON.stringify(value)])).rows[0]!.n;
      let expected = await counted();
      const step = async (label: string, bytes: number, change: () => Promise<unknown>) => {
        await change();
        expected += bytes;
        assert.equal(await counted(), expected, label);
      };
      await step("the body's Yjs state", 1000, () => pool.query("update pages set body_ydoc = $2 where id = $1", [page, randomBytes(1000)]));
      const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Saltmère 🗝" }] }] };
      const [a, b] = [randomUUID(), randomUUID()].sort();
      await step("a secret's body", await jsonBytes(body), () => insertSecret(pool, { campaign: w.campaign, page, id: a, body }));
      await step("another's", await jsonBytes(body), () => insertSecret(pool, { campaign: w.campaign, page, id: b, body }));
      await step("a true value's value", await jsonBytes("Mira Vell"), () => insertTrueValue(pool, { campaign: w.campaign, page, part: "title", value: "Mira Vell", keys: ["mira", "vell"] }));
      await step("an order change", 64, () => pool.query("insert into secret_order_changes (campaign_id, page_id, first_id, second_id) values ($1, $2, $3, $4)", [w.campaign, page, a, b]));
      const marks = [["0d1c4f9a-3c8e-4a3c-9b3e-7b6a1c2d3e4f", 0, 4]];
      const insertLink = (label: string | null, detached: boolean, sentenceMarks: unknown) =>
        pool.query(
          "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at, label, sentence_marks) values ($1, $2, $3, 'body', $4, '', 0, 0, $5, $6, $7)",
          [page, randomUUID(), w.campaign, target, detached ? new Date() : null, label, sentenceMarks === null ? null : JSON.stringify(sentenceMarks)],
        );
      await step("an attached row's label and marks", 256 + Buffer.byteLength("Mira Vell 🗝") + (await jsonBytes(marks)), () => insertLink("Mira Vell 🗝", false, marks));
      await step("a detached row's label", 256 + Buffer.byteLength("The Harbormaster"), () => insertLink("The Harbormaster", true, null));
      await step("a page link's row, with no label", 256, () => insertLink(null, false, null));
      await step("a secret's deletion", -(await jsonBytes(body)) - 64, () => pool.query("delete from page_secrets where page_id = $1 and id = $2", [page, a]));
    } finally {
      await pool.end();
      await db.drop();
    }
  });
});

describe("milestone 4b's database under milestone 4c's schema", () => {
  /** A mention node of a body. */
  const mention = (link: string, text: string) => ({ type: "pageMention", attrs: { link, text } });
  const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
  const rollback = new Error("roll back");

  test("the label run labels every attached row from its own body, gives each rowless mention a dead row, leaves a text past 200 code points alone, counts every page again, and runs once (M4C1-OPUS-2, OPUS-35, M4-SEC-16)", async () => {
    const db = await scratchDatabase();
    const owner = ownerPool(db.url);
    let app: pg.Pool | undefined;
    try {
      await runFile(owner, await milestone4bSchema());
      await login(db.url);
      app = testPool({ connectionString: db.url, max: 2 });
      const w = await world(owner);
      const [mira, docks, harbor, saltmere] = [
        await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "Mira Vell" }),
        await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "The Docks", type: "place" }),
        await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "Old Harbor", type: "place" }),
        await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "Saltmere", type: "place" }),
      ];
      // An attached mention, a pages field's entry and a detached row, beside a mention with no row, milestone 3's dead
      // link, which the run gives a row.
      const [handle, rowless, entry, detached] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      const words = (text: string) => paragraph({ type: "text", text });
      const body = (last: string) => ({ type: "doc", content: [paragraph(mention(handle, "Mira Vell"), { type: "text", text: " met " }, mention(rowless, "Old Bram")), words(last)] });
      const source = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "Ledger", body: body("a") });
      await owner.query(`insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'location', $3)`, [w.campaign, source, JSON.stringify([{ link: entry, text: "The Docks" }])]);
      const link = (page: string, id: string, part: string, target: string, detachedAt: Date | null) =>
        owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at) values ($1, $2, $3, $4, $5, 'Mira Vell met Old Bram.', 0, 9, $6)", [
          page,
          id,
          w.campaign,
          part,
          target,
          detachedAt,
        ]);
      await link(source, handle, "body", mira, null);
      await link(source, entry, "location", docks, null);
      await link(source, detached, "body", harbor, new Date());
      // Text no save stores: past 200 code points, attached and rowless, empty, and words with spaces and a character
      // past the Basic Multilingual Plane around them, which a dead row's sentence counts in UTF-16 units.
      const [long, longRowless, empty, dragon] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      const tooLong = "é".repeat(201);
      const odd = await insertPage(owner, {
        campaign: w.campaign,
        createdBy: w.dm,
        title: "Odd",
        type: "lore",
        body: { type: "doc", content: [paragraph(mention(long, tooLong), mention(longRowless, tooLong), mention(empty, ""), mention(dragon, " Bram \u{1F409} "))] },
      });
      await link(odd, long, "body", mira, null);
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = $1", [w.campaign]);
      const stored = async () => ({
        pages: (await owner.query("select id, text_bytes from pages where campaign_id = $1 order by id", [w.campaign])).rows,
        budgets: (await owner.query("select owner_id, bytes from page_bytes where campaign_id = $1 order by owner_id nulls first", [w.campaign])).rows,
        links: (
          await owner.query(
            "select source_page_id, id, source_part, source_secret, target_page_id, sentence, sentence_at, sentence_len, label, sentence_marks, detached_at from page_links where campaign_id = $1 order by source_page_id, id",
            [w.campaign],
          )
        ).rows,
      });

      await runSchemaOn(owner, TEST_APP_ROLE);
      const after = await stored();
      const row = (id: string) => after.links.find((l: { id: string }) => l.id === id) as Record<string, unknown> | undefined;
      assert.equal(row(handle)?.label, "Mira Vell", "an attached mention's row takes its stored text");
      assert.equal(row(entry)?.label, "The Docks", "a pages field's row takes its entry's");
      assert.equal(row(detached)?.label, null, "a detached row takes none");
      assert.deepEqual(
        [row(rowless)?.target_page_id, row(rowless)?.source_part, row(rowless)?.source_secret, row(rowless)?.sentence, row(rowless)?.sentence_at, row(rowless)?.sentence_len, row(rowless)?.label, row(rowless)?.detached_at],
        [null, "body", null, "Old Bram", 0, 8, "Old Bram", null],
        "a rowless mention gets a dead row of its own words",
      );
      assert.equal(row(long)?.label, null, "a stored text past 200 code points sets no label");
      assert.equal(row(longRowless), undefined, "and makes no dead row");
      assert.equal(row(empty), undefined, "nor does an empty one");
      assert.deepEqual([row(dragon)?.sentence, row(dragon)?.sentence_len, row(dragon)?.label], ["Bram \u{1F409}", 7, " Bram \u{1F409} "], "a dead row's sentence is its words trimmed, counted in UTF-16 units");
      assert.equal((await owner.query("select count(*)::int as n from pages where text_bytes <> hoard_page_bytes(id)")).rows[0].n, 0, "every page counts its labels and dead rows");
      const total = (await owner.query<{ n: string }>("select sum(text_bytes)::text as n from pages where campaign_id = $1 and owner_id is null", [w.campaign])).rows[0]!.n;
      assert.equal(String(after.budgets[0]?.bytes), total, "the DMs' budget moved with them");
      assert.equal((await owner.query("select labels_set from server_facts")).rows[0].labels_set, true);
      // The run is keyed on its mark: a second one finds it and changes nothing, labels a save cleared included.
      await owner.query("update page_links set label = null where id = $1", [entry]);
      // The record of the last run would skip this run, which this test means to make (server/schemaRun.ts).
      await forgetSchemaRun(owner);
      await runSchemaOn(owner, TEST_APP_ROLE);
      assert.equal((await owner.query("select label from page_links where id = $1", [entry])).rows[0].label, null);
      await owner.query("update page_links set label = 'The Docks' where id = $1", [entry]);
      assert.deepEqual(await stored(), after, "no row changed and no count moved");

      const actor = { account: w.dm, campaign: w.campaign };
      const deps = (free: boolean): PageDeps => ({
        limits: new SlowLimits(app!),
        config: { PAGES_PER_CAMPAIGN: 100, PAGES_PER_PLAYER: 100, NEW_PAGES_PER_DAY: 500, PAGE_BYTES_DMS: 1_000_000, PAGE_BYTES_PER_PLAYER: 1_000_000 },
        disk: new FreeDisk(undefined, async () => ({ bavail: free ? 1n << 40n : 0n, bsize: 1n })),
      });
      const textBytes = async (q: pg.Pool | pg.PoolClient) => Number((await q.query<{ text_bytes: number }>("select text_bytes from pages where id = $1", [source])).rows[0]!.text_bytes);
      type Write = (tx: pg.PoolClient, d: PageDeps) => Promise<unknown>;
      const save = (last: string): Write => async (tx, d) => {
        const doc = checkBody(body(last));
        assert.ok(doc.ok);
        const { body_rev: baseRev } = (await tx.query<{ body_rev: number }>("select body_rev from pages where id = $1", [source])).rows[0]!;
        await saveBody(tx, d, actor, source, { baseRev, saveId: randomUUID(), body: doc.doc as BodyJson, secrets: [], newLinks: {}, deleted: [] });
      };
      const place = (target: string): Write => (tx, d) => setProperties(tx, d, actor, source, PropertiesBody.parse({ fields: { location: [{ pageId: target }] } }));
      // A save and a properties write first build each row's sentence and marks as the app builds them, so each write
      // below changes only what it names. The dead row the run made lets the page save (OPUS-35).
      await withScope(app, actor, (tx) => save("a")(tx, deps(true)));
      await withScope(app, actor, (tx) => place(docks)(tx, deps(true)));
      const writes: Array<[string, Write, boolean]> = [
        ["a save that adds a letter", save("ab"), true],
        ["a save that changes it", save("b"), false],
        ["a pages field moved to a longer title, its stored row and label replaced", place(harbor), true],
        ["one moved to a shorter title", place(saltmere), false],
      ];
      for (const [label, write, grows] of writes) {
        // What the write would store with the disk free, rolled back, then how it ends with the disk short.
        const counted = await textBytes(owner);
        let written = counted;
        await withScope(app, actor, async (tx) => {
          await write(tx, deps(true));
          written = await textBytes(tx);
          throw rollback;
        }).catch((err: unknown) => {
          if (err !== rollback) throw err;
        });
        assert.equal(written > counted, grows, `${label} ${grows ? "grows" : "keeps or shrinks"} the page`);
        const answer: string | null = await withScope(app, actor, (tx) => write(tx, deps(false))).then(
          () => null,
          (err: unknown) => {
            if (err instanceof HttpError) return err.code;
            throw err;
          },
        );
        assert.equal(answer, grows ? "storage_full" : null, label);
        assert.equal(await textBytes(owner), grows ? counted : written, `${label} stores what it counts`);
      }
      assert.equal((await owner.query("select count(*)::int as n from pages where text_bytes <> hoard_page_bytes(id)")).rows[0].n, 0);
    } finally {
      await app?.end();
      await owner.end();
      await db.drop();
    }
  });

  test("on a database of milestone 4c's first commits, the run sets a row's label from the body its own secret names, gives a rowless handle the public body's dead row or else its first secret's, clears every detached row's label, and records a total past its budget as it is (M4C1-OPUS-9, M4C1-OPUS-11, M4C1-OPUS-12)", async () => {
    const db = await scratchDatabase();
    const owner = ownerPool(db.url);
    let app: pg.Pool | undefined;
    try {
      await runSchemaOn(owner, TEST_APP_ROLE);
      await login(db.url);
      // Commits 1 and 2 stored secrets and labels with no mark of the run, and round 1 gave detached rows titles.
      await owner.query("alter table server_facts drop column labels_set");
      app = testPool({ connectionString: db.url, max: 2 });
      const w = await world(owner);
      const mira = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "Mira Vell" });
      const harbor = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "Old Harbor", type: "place" });
      const [x, a, y, z, v, d, e] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      const doc = (...content: unknown[]) => ({ type: "doc", content });
      const publicBody = doc(paragraph(mention(x, "Public words"), mention(a, "Mira public"), mention(z, "Zed"), mention(e, "Mira Vell")));
      const page = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "Ledger", body: publicBody });
      const [s1, s2] = [randomUUID(), randomUUID()];
      await insertSecret(owner, { campaign: w.campaign, page, id: s1, at: 1, body: doc(paragraph(mention(x, "Secret words"), mention(a, "Mira secret"), mention(y, "Why one"), mention(v, "Vee"))) });
      await insertSecret(owner, { campaign: w.campaign, page, id: s2, at: 0, body: doc(paragraph(mention(y, "Why two"), mention(z, "Zed secret"))) });
      const link = (id: string, secret: string | null, target: string, label: string | null, detachedAt: Date | null) =>
        owner.query(
          "insert into page_links (source_page_id, id, campaign_id, source_part, source_secret, target_page_id, sentence, sentence_at, sentence_len, label, detached_at) values ($1, $2, $3, 'body', $4, $5, 'Words.', 0, 5, $6, $7)",
          [page, id, w.campaign, secret, target, label, detachedAt],
        );
      await link(x, s1, mira, null, null);
      await link(a, null, mira, null, null);
      await link(e, null, mira, "Stale", null);
      await link(d, null, harbor, "Old Harbor", new Date());
      // Rows seeded past the app count nothing yet, so the DMs' total may have no row before the run.
      const budgetBefore = (await owner.query<{ bytes: string }>("select bytes::text from page_bytes where campaign_id = $1 and owner_id is null", [w.campaign])).rows[0]?.bytes ?? "0";

      await runSchemaOn(owner, TEST_APP_ROLE);
      const rows = (await owner.query<{ id: string; source_secret: string | null; target_page_id: string | null; label: string | null; sentence: string; detached_at: Date | null }>(
        "select id, source_secret, target_page_id, label, sentence, detached_at from page_links where source_page_id = $1",
        [page],
      )).rows;
      const of = (id: string) => rows.find((r) => r.id === id);
      assert.equal(of(x)?.label, "Secret words", "a row of a secret takes that secret's text, never the public body's");
      assert.equal(of(a)?.label, "Mira public", "a row of the public body takes the public body's, never a secret's");
      assert.equal(of(e)?.label, "Mira Vell", "a label stored before the run is set again from its body");
      assert.equal(of(d)?.label, null, "a detached row's label, round 1's title, is cleared");
      assert.deepEqual([of(z)?.source_secret, of(z)?.label, of(z)?.target_page_id], [null, "Zed", null], "a rowless handle the public body holds gets the public body's dead row");
      assert.deepEqual([of(y)?.source_secret, of(y)?.label, of(y)?.sentence], [s2, "Why two", "Why two"], "one held by two secrets, the first in document order's");
      assert.deepEqual([of(v)?.source_secret, of(v)?.label], [s1, "Vee"], "one held by one secret, that secret's");
      assert.equal(rows.length, 7);
      assert.equal((await owner.query("select count(*)::int as n from pages where text_bytes <> hoard_page_bytes(id)")).rows[0].n, 0, "every page counted again");
      const total = (await owner.query<{ n: string }>("select sum(text_bytes)::text as n from pages where campaign_id = $1 and owner_id is null", [w.campaign])).rows[0]!.n;
      const budget = (await owner.query<{ bytes: string }>("select bytes::text from page_bytes where campaign_id = $1 and owner_id is null", [w.campaign])).rows[0]!.bytes;
      assert.equal(budget, total);
      assert.ok(Number(budget) > Number(budgetBefore), "the labels and dead rows grew the DMs' total");

      // The dead rows the run made let the page save (OPUS-35), each mention keeping its row.
      const actor = { account: w.dm, campaign: w.campaign };
      const deps = (max: number): PageDeps => ({
        limits: new SlowLimits(app!),
        config: { PAGES_PER_CAMPAIGN: 100, PAGES_PER_PLAYER: 100, NEW_PAGES_PER_DAY: 500, PAGE_BYTES_DMS: max, PAGE_BYTES_PER_PLAYER: 1_000_000 },
        disk: new FreeDisk(undefined, async () => ({ bavail: 1n << 40n, bsize: 1n })),
      });
      const secrets = (await owner.query<{ id: string; at: number; body: BodyJson }>("select id, at, body from page_secrets where page_id = $1 order by at, place", [page])).rows;
      // Since commit 4's review fixes no document a save takes holds one handle in two secrets, so the DM's edit takes
      // y out of the later secret, s1, and its row stays the first secret's.
      const withoutY = (body: BodyJson): BodyJson => JSON.parse(JSON.stringify(body), (_, v: unknown) => (Array.isArray(v) ? v.filter((n: { attrs?: { link?: string } }) => n?.attrs?.link !== y) : v)) as BodyJson;
      const sent = checkDocument(spliceDocument(doc(paragraph(mention(a, "Mira public"), mention(z, "Zed"), mention(e, "Mira Vell"))), secrets.map((s) => ({ ...s, body: s.id === s1 ? withoutY(s.body) : s.body, updatedAt: "" }))));
      assert.ok(sent.ok, JSON.stringify(sent));
      await withScope(app, actor, (tx) => saveBody(tx, deps(1_000_000), actor, page, { baseRev: 0, saveId: randomUUID(), body: sent.body, secrets: sent.secrets, newLinks: {}, deleted: [] }));
      const saved = (await owner.query<{ id: string; label: string | null; detached: boolean }>("select id, label, detached_at is not null as detached from page_links where source_page_id = $1", [page])).rows;
      assert.deepEqual(
        new Map(saved.map((r) => [r.id, [r.label, r.detached]])),
        new Map([
          [x, ["Secret words", false]],
          [a, ["Mira public", false]],
          [e, ["Mira Vell", false]],
          [d, [null, true]],
          [z, ["Zed", false]],
          [y, ["Why two", false]],
          [v, ["Vee", false]],
        ]),
      );
      // With the DMs' budget below the total the run recorded, as on a full campaign, a write that grows a page is
      // refused and one that shrinks it goes in (M4-SEC-16).
      const status = (value: string, max: number) => withScope(app!, actor, (tx) => setProperties(tx, deps(max), actor, mira, PropertiesBody.parse({ fields: { status: value } })));
      await status("alive", 1_000_000);
      const now = Number((await owner.query<{ bytes: string }>("select bytes::text from page_bytes where campaign_id = $1 and owner_id is null", [w.campaign])).rows[0]!.bytes);
      await status("missing", now - 1).then(
        () => assert.fail("a growing write went in past the budget"),
        (err: unknown) => assert.equal((err as HttpError).code, "page_space"),
      );
      await status("dead", now - 1);
    } finally {
      await app?.end();
      await owner.end();
      await db.drop();
    }
  });

  test("every member of a milestone 4b database reads exactly the pages, fields, links, uses and images they read before", async () => {
    const db = await scratchDatabase();
    const owner = ownerPool(db.url);
    let app: pg.Pool | undefined;
    try {
      await runFile(owner, await milestone4bSchema());
      await login(db.url);
      app = testPool({ connectionString: db.url, max: 2 });
      const w = await world(owner);
      const pages = [
        await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "Saltmere" }),
        await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "party", title: "The Docks" }),
        await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "chosen", readers: [w.p1], title: "Ledger" }),
        await insertPage(owner, { campaign: w.campaign, owner: w.p2, title: "Corin" }),
      ];
      for (const [source, target] of [
        [pages[1]!, pages[0]!],
        [pages[1]!, pages[2]!],
        [pages[3]!, pages[1]!],
        [pages[2]!, null],
      ] as const) {
        await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, 'Met at the docks.', 0, 3)", [source, randomUUID(), w.campaign, target]);
      }
      for (const page of pages) await owner.query(`insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '"alive"')`, [w.campaign, page]);
      const image = await insertImage(owner, { campaign: w.campaign });
      await insertUse(owner, w.campaign, pages[1]!, image);
      await owner.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, 0, 0, '')", [w.campaign, pages[2], await insertImage(owner, { campaign: w.campaign })]);
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = $1", [w.campaign]);
      const scopes: Scope[] = [w.dm, w.p1, w.p2, w.viewer].map((account) => ({ account, campaign: w.campaign }));
      const reads = async () => {
        const out: Record<string, unknown> = {};
        for (const scope of scopes) {
          for (const preview of scope.account === w.dm ? ["", w.p1, "party"] : [""]) {
            out[`${scope.account} ${preview}`] = await withScope(app!, scope, async (tx) => {
              if (preview) await tx.query("select set_config('hoard.preview', $1, true)", [preview]);
              return {
                pages: (await tx.query("select id, audience, readers from pages order by id")).rows,
                fields: (await tx.query("select page_id, key from page_fields order by page_id")).rows,
                links: (await tx.query("select source_page_id, id, target_page_id from page_links order by source_page_id, id")).rows,
                uses: (await tx.query("select page_id, part, asset_id from asset_uses order by page_id, part")).rows,
                images: (await tx.query("select id from assets order by id")).rows,
              };
            });
          }
        }
        return out;
      };
      const before = await reads();
      assert.ok(Object.values(before).every((r) => (r as { pages: unknown[] }).pages.length > 0), "every scope reads something to compare");
      await runSchemaOn(owner, TEST_APP_ROLE);
      assert.deepEqual(await reads(), before, "milestone 4c's policies read every stored row as milestone 4b's did");
    } finally {
      await app?.end();
      await owner.end();
      await db.drop();
    }
  });
});
