import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import pg from "pg";
import { checkBody, type BodyJson } from "#shared/editor/check.ts";
import { PropertiesBody } from "#shared/pages.ts";
import { HttpError } from "../auth/http.ts";
import { SlowLimits } from "../auth/ratelimit.ts";
import { withScope, type Scope } from "../campaigns/scope.ts";
import { provisionLogin, runSchemaOn } from "../db.ts";
import { FreeDisk } from "../disk.ts";
import { insertAccount, insertImage, insertPage, insertPlayers, insertSecret, insertTrueValue, insertUse, ownerPool, scratchDatabase, TEST_APP_ROLE, testPool, testSettings } from "../itesting.ts";
import { saveBody } from "./body.ts";
import { setProperties, type PageDeps } from "./pages.ts";
import { bodySentences } from "./sentences.ts";

/**
 * Milestone 4c's tables, keys, checks and run as db/schema.sql makes them
 * (docs/design/m4-audiences.md, section 1 and Appendix K, and section 12's
 * Schema row as 4c grows it): the run on a fresh database and on milestone
 * 4b's, the checks of the three new tables, a pair of secrets out of order
 * among them, the link rows', history's and image uses' new columns and
 * keys, `hoard_page_bytes()` counting what 4c adds, the run's labels and
 * dead rows (OPUS-35), whose page then saves, and its recount of a
 * campaign whose budget is already full (M4-SEC-16), with the hooks
 * milestone 4b's notes leave for 4c: a use inside a secret and a true
 * cover (docs/design/m4b-images.md and docs/design/m4b-covers.md, section
 * 11). Rows are made as the owner, past the policies, so each refusal here
 * is the table's own.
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
const TABLES = ["page_secrets", "page_true_values", "secret_order_changes", "page_links", "reveals", "asset_uses", "pages"];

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
          "asset_uses source_secret uuid",
          "page_secrets anchor bytea not null",
          "page_true_values keys text[]",
          "secret_order_changes changed_at timestamp with time zone not null",
        ]) {
          assert.ok(shape.columns.includes(column), `${from}: ${column}`);
        }
        for (const constraint of [
          "page_secrets page_secrets_pkey PRIMARY KEY (page_id, id)",
          "page_secrets page_secrets_campaign_id_page_id_fkey FOREIGN KEY (campaign_id, page_id) REFERENCES pages(campaign_id, id) ON DELETE CASCADE",
          "page_secrets page_secrets_check CHECK ((((audience = 'chosen'::text) = (cardinality(readers) > 0)) AND (cardinality(readers) <= 500)))",
          "page_true_values page_true_values_pkey PRIMARY KEY (page_id, part)",
          "page_true_values page_true_values_page_id_id_key UNIQUE (page_id, id)",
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
          "asset_uses asset_uses_key UNIQUE NULLS NOT DISTINCT (page_id, part, source_secret, asset_id)",
          "asset_uses asset_uses_part_check CHECK ((part = ANY (ARRAY['body'::text, 'cover'::text, 'true_cover'::text])))",
          "asset_uses asset_uses_source_check CHECK (((source_secret IS NULL) OR (part = 'body'::text)))",
          "asset_uses asset_uses_source_secret_fkey FOREIGN KEY (page_id, source_secret) REFERENCES page_secrets(page_id, id) ON DELETE CASCADE",
        ]) {
          assert.ok(shape.constraints.includes(constraint), `${from}: ${constraint}`);
        }
        assert.ok(!shape.constraints.some((c) => c.startsWith("asset_uses asset_uses_pkey ")), `${from}: milestone 4b's key, which cannot hold a null, is gone`);
        assert.ok(shape.indexes.includes("asset_uses CREATE UNIQUE INDEX asset_uses_true_cover ON public.asset_uses USING btree (page_id) WHERE (part = 'true_cover'::text)"), from);
        assert.ok(shape.indexes.includes("asset_uses CREATE UNIQUE INDEX asset_uses_cover ON public.asset_uses USING btree (page_id) WHERE (part = 'cover'::text)"), from);
        for (const trigger of [
          "page_secrets CREATE TRIGGER secret_deleting BEFORE DELETE ON public.page_secrets FOR EACH ROW EXECUTE FUNCTION hoard_lock_history()",
          "page_secrets CREATE TRIGGER page_secrets_readers_players BEFORE INSERT OR UPDATE OF readers, campaign_id ON public.page_secrets FOR EACH ROW EXECUTE FUNCTION hoard_check_readers()",
          "page_true_values CREATE TRIGGER page_true_values_readers_players BEFORE INSERT OR UPDATE OF readers, campaign_id ON public.page_true_values FOR EACH ROW EXECUTE FUNCTION hoard_check_readers()",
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

  test("an order change refuses a pair out of order and a secret of another page, and goes with either secret; a link row refuses another page's secret, a secret and a true value at once, and a label of 0 or 201 code points, and goes with its item; a history row's key follows its item and goes with its secret", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const w = await world(pool);
      const [page, other, target] = [await insertPage(pool, { campaign: w.campaign, createdBy: w.dm }), await insertPage(pool, { campaign: w.campaign, createdBy: w.dm }), await insertPage(pool, { campaign: w.campaign, createdBy: w.dm })];
      const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()].sort();
      for (const id of [a, b, c]) await insertSecret(pool, { campaign: w.campaign, page, id });
      // Above every random ID, so the pair's order holds and only the foreign key refuses it.
      const theirs = await insertSecret(pool, { campaign: w.campaign, page: other, id: "ffffffff-ffff-4fff-bfff-ffffffffffff" });
      const pair = (first: string, second: string, pageId = page) => errorOf(pool, "insert into secret_order_changes (campaign_id, page_id, first_id, second_id) values ($1, $2, $3, $4)", [w.campaign, pageId, first, second]);
      assert.equal((await pair(b!, a!)).constraint, "secret_order_changes_check", "a pair out of order");
      assert.equal((await pair(a!, a!)).constraint, "secret_order_changes_check", "a secret paired with itself");
      assert.equal((await pair(a!, theirs)).code, FOREIGN_KEY, "a secret of another page");
      await pool.query("insert into secret_order_changes (campaign_id, page_id, first_id, second_id) values ($1, $2, $3, $4), ($1, $2, $3, $5), ($1, $2, $4, $5)", [w.campaign, page, a, b, c]);
      assert.equal((await pair(a!, b!)).code, UNIQUE, "one pair twice");

      const value = await insertTrueValue(pool, { campaign: w.campaign, page, part: "location", value: [] });
      const link = (opts: { secret?: string | null; value?: string | null; label?: string | null; source?: string }) =>
        errorOf(
          pool,
          "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, source_secret, source_value, label) values ($1, $2, $3, 'body', $4, 'Met Mira.', 4, 4, $5, $6, $7)",
          [opts.source ?? page, randomUUID(), w.campaign, target, opts.secret ?? null, opts.value ?? null, opts.label ?? null],
        );
      assert.equal((await link({ secret: theirs })).code, FOREIGN_KEY, "another page's secret");
      assert.equal((await link({ value: randomUUID() })).code, FOREIGN_KEY, "a true value that does not exist");
      assert.equal((await link({ secret: a, value })).constraint, "page_links_source_check", "a secret and a true value at once");
      assert.equal((await link({ label: "" })).constraint, "page_links_label_check", "an empty label");
      assert.equal((await link({ label: "🗝".repeat(201) })).constraint, "page_links_label_check", "201 code points");
      const insertLink = (secret: string | null, trueValue: string | null) =>
        pool.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, source_secret, source_value, label) values ($1, $2, $3, 'body', $4, 'Met Mira.', 4, 4, $5, $6, $7)", [
          page,
          randomUUID(),
          w.campaign,
          target,
          secret,
          trueValue,
          "🗝".repeat(200),
        ]);
      await insertLink(a!, null);
      await insertLink(b!, null);
      await insertLink(null, value);
      await insertLink(null, null);

      const reveal = (item: string, secret: string | null, key: string | null, seq: number, pageId = page) =>
        errorOf(pool, "insert into reveals (campaign_id, page_id, id, item, from_audience, to_audience, secret_id, field_key, seq) values ($1, $2, $3, $4, 'dms', 'party', $5, $6, $7)", [w.campaign, pageId, randomUUID(), item, secret, key, seq]);
      assert.equal((await reveal("secret", null, null, 1)).constraint, "reveals_key_check", "a secret's change with no secret");
      assert.equal((await reveal("page", a!, null, 1)).constraint, "reveals_key_check", "a page's change naming a secret");
      assert.equal((await reveal("field", null, null, 1)).constraint, "reveals_key_check", "a field's change with no key");
      assert.equal((await reveal("title", null, "status", 1)).constraint, "reveals_key_check", "a title's change naming a key");
      assert.equal((await reveal("secret", theirs, null, 1)).code, FOREIGN_KEY, "another page's secret");
      const history = (item: string, secret: string | null, key: string | null, seq: number) =>
        pool.query("insert into reveals (campaign_id, page_id, id, item, from_audience, to_audience, secret_id, field_key, seq) values ($1, $2, $3, $4, 'dms', 'party', $5, $6, $7)", [w.campaign, page, randomUUID(), item, secret, key, seq]);
      await history("secret", a!, null, 1);
      await history("secret", a!, null, 2);
      await history("secret", b!, null, 3);
      await history("title", null, null, 4);
      await history("field", null, "status", 5);
      await history("page", null, null, 6);
      const total = async () => Number((await pool.query<{ bytes: string }>("select bytes from history_bytes where campaign_id = $1", [w.campaign])).rows[0]?.bytes);
      assert.equal(await total(), 6 * 256);

      // A secret's deletion takes its order changes, its link rows and its history, and its history's bytes off the total.
      await pool.query("delete from page_secrets where page_id = $1 and id = $2", [page, a]);
      const left = async (sql: string) => (await pool.query<{ n: number }>(sql, [page])).rows[0]!.n;
      assert.equal(await left("select count(*)::int as n from secret_order_changes where page_id = $1"), 1, "only the pair of the two left");
      assert.equal(await left("select count(*)::int as n from page_links where source_page_id = $1"), 3, "the deleted secret's link row went");
      assert.equal(await left("select count(*)::int as n from reveals where page_id = $1"), 4, "and its two changes");
      assert.equal(await total(), 4 * 256);
      await pool.query("delete from page_true_values where page_id = $1 and id = $2", [page, value]);
      assert.equal(await left("select count(*)::int as n from page_links where source_page_id = $1"), 2, "a true value's link row goes with it");
      await pool.query("delete from pages where id = $1", [page]);
      for (const table of ["page_secrets", "secret_order_changes", "reveals"]) assert.equal(await left(`select count(*)::int as n from ${table} where page_id = $1`), 0, `a page's deletion takes its ${table}`);
      assert.equal(await total(), 0);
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

describe("the run on a milestone 4b database (Appendix K)", () => {
  /** A mention node of a body. */
  const mention = (link: string, text: string) => ({ type: "pageMention", attrs: { link, text } });
  const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });

  test("labels each attached mention by its stored text, a pages field's entry by its own, a detached row by its target's title, leaves a page link's and a dead detached row's null, gives each rowless mention a dead row labeled with its stored text whose page then saves (OPUS-35), and runs once", async () => {
    const db = await scratchDatabase();
    const owner = ownerPool(db.url);
    let app: pg.Pool | undefined;
    try {
      await runFile(owner, await milestone4bSchema());
      await login(db.url);
      app = testPool({ connectionString: db.url, max: 2 });
      const w = await world(owner);
      const [mira, docks, gone] = [
        await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "Mira Vell" }),
        await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "The Docks", type: "place" }),
        await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "Old Bram" }),
      ];
      const h = Object.fromEntries(["mention", "pageLink", "detached", "deadDetached", "rowless", "rowlessAstral", "field", "upper"].map((k) => [k, randomUUID()])) as Record<string, string>;
      // The rowless mentions are milestone 3's dead links: one with spaces around its text, and one past the Basic Multilingual
      // Plane in a list item, which the walk reaches as deep as a body goes. One body mention names a pages field's handle,
      // whose row is the field's and takes the field's text, and one names a handle in upper case, which no checked body holds.
      const body = {
        type: "doc",
        content: [
          paragraph({ type: "text", text: "Met " }, mention(h.mention!, "Mira Vell"), { type: "text", text: " at " }, { type: "text", text: "the docks", marks: [{ type: "pageLink", attrs: { link: h.pageLink } }] }, { type: "text", text: "." }),
          paragraph(mention(h.mention!, "Mira again"), { type: "text", text: " and " }, mention(h.rowless!, " Old Bram ")),
          { type: "bulletList", content: [{ type: "listItem", content: [paragraph(mention(h.rowlessAstral!, "🗝 Keeper"), mention(h.field!, "the harbor"), mention(h.upper!.toUpperCase(), "Nobody"))] }] },
        ],
      };
      const source = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "Ledger", body });
      await owner.query(`insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'location', $3)`, [w.campaign, source, JSON.stringify([{ link: h.field, text: "The Docks" }])]);
      const link = (id: string, part: string, target: string | null, detached = false) =>
        owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at) values ($1, $2, $3, $4, $5, 'Met Mira Vell at the docks.', 4, 9, $6)", [
          source,
          id,
          w.campaign,
          part,
          target,
          detached ? new Date() : null,
        ]);
      await link(h.mention!, "body", mira);
      await link(h.pageLink!, "body", docks);
      await link(h.field!, "location", docks);
      await link(h.detached!, "body", gone, true);
      await link(h.deadDetached!, "body", null, true);
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = $1", [w.campaign]);
      const before = Number((await owner.query<{ text_bytes: number }>("select text_bytes from pages where id = $1", [source])).rows[0]!.text_bytes);

      await runSchemaOn(owner, TEST_APP_ROLE);
      const rows = async () =>
        Object.fromEntries(
          (
            await owner.query<{ id: string; label: string | null; target: string | null; part: string; sentence: string; at: number; len: number; detached: boolean }>(
              "select id, label, target_page_id as target, source_part as part, sentence, sentence_at as at, sentence_len as len, detached_at is not null as detached from page_links where source_page_id = $1",
              [source],
            )
          ).rows.map((r) => [Object.entries(h).find(([, id]) => id === r.id)?.[0] ?? r.id, r]),
        );
      const after = await rows();
      assert.deepEqual(
        Object.fromEntries(Object.entries(after).map(([k, r]) => [k, r.label])),
        {
          mention: "Mira Vell",
          pageLink: null,
          field: "The Docks",
          detached: "Old Bram",
          deadDetached: null,
          rowless: " Old Bram ",
          rowlessAstral: "🗝 Keeper",
        },
        "each row's label, the first text where a handle shows twice, and a dead row for each rowless mention but the one in upper case",
      );
      assert.deepEqual(
        { ...after.rowless, id: undefined, label: undefined },
        { id: undefined, label: undefined, target: null, part: "body", sentence: "Old Bram", at: 0, len: 8, detached: false },
        "a dead row, attached, its sentence its own words trimmed",
      );
      // "🗝 Keeper" is 8 code points and 9 UTF-16 units, which a sentence's length counts.
      assert.deepEqual([after.rowlessAstral?.sentence, after.rowlessAstral?.len], ["🗝 Keeper", 9]);
      const counted = async () => (await owner.query<{ text_bytes: number; n: number }>("select text_bytes, hoard_page_bytes(id) as n from pages where id = $1", [source])).rows[0]!;
      const recounted = await counted();
      assert.equal(recounted.text_bytes, recounted.n, "the recount sets the page's bytes by the new rule");
      const labels = ["Mira Vell", "The Docks", "Old Bram"].reduce((n, l) => n + Buffer.byteLength(l), 0);
      const dead = 2 * 256 + Buffer.byteLength("Old Bram") + Buffer.byteLength(" Old Bram ") + 2 * Buffer.byteLength("🗝 Keeper");
      assert.equal(recounted.text_bytes, before + labels + dead, "every label and each dead row, its sentence included, counted once");
      const budget = (await owner.query<{ bytes: string }>("select bytes from page_bytes where campaign_id = $1 and owner_id is null", [w.campaign])).rows[0]!.bytes;
      assert.equal(Number(budget), Number((await owner.query<{ n: string }>("select sum(text_bytes) as n from pages where campaign_id = $1", [w.campaign])).rows[0]!.n), "and moves the DMs' row");

      // A second run labels and recounts nothing again: a label a later write set stays, and so does a count.
      await owner.query("update page_links set label = 'Set later' where source_page_id = $1 and id = $2", [source, h.mention]);
      await owner.query("update pages set text_bytes = text_bytes + 1 where id = $1", [source]);
      await runSchemaOn(owner, TEST_APP_ROLE);
      assert.equal((await rows()).mention?.label, "Set later");
      assert.equal((await counted()).text_bytes, recounted.text_bytes + 1);
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [source]);

      // The page saves with its body as it is, as the app's role, and the save builds each kept row's sentence whole.
      const checked = checkBody((await owner.query<{ body: unknown }>("select body from pages where id = $1", [source])).rows[0]!.body);
      assert.ok(checked.ok === false, "the upper-case handle fails the check, as no saved body holds one");
      const saved = structuredClone(body);
      const list = saved.content[2] as { content: Array<{ content: Array<{ content: unknown[] }> }> };
      list.content[0]!.content[0]!.content.pop();
      const doc = checkBody(saved);
      assert.ok(doc.ok, "the body without it passes");
      const actor = { account: w.dm, campaign: w.campaign };
      const deps: PageDeps = {
        limits: new SlowLimits(app),
        config: { PAGES_PER_CAMPAIGN: 100, PAGES_PER_PLAYER: 100, NEW_PAGES_PER_DAY: 500, PAGE_BYTES_DMS: 1_000_000, PAGE_BYTES_PER_PLAYER: 1_000_000 },
        disk: new FreeDisk(undefined, async () => ({ bavail: 1n << 40n, bsize: 1n })),
      };
      const rev = await withScope(app, actor, (tx) => saveBody(tx, deps, actor, source, { baseRev: 0, saveId: randomUUID(), doc: doc.doc as BodyJson, newLinks: {} }));
      assert.equal(rev, 1);
      const built = new Map(bodySentences(doc.doc).map((l) => [l.handle, l.full]));
      const resaved = await rows();
      for (const name of ["rowless", "rowlessAstral"] as const) {
        const r = resaved[name]!;
        assert.deepEqual({ sentence: r.sentence, at: r.at, len: r.len }, built.get(h[name]!), `${name}'s sentence as the save builds it`);
        assert.equal(r.target, null, `${name} stays dead`);
      }
    } finally {
      await app?.end();
      await owner.end();
      await db.drop();
    }
  });

  test("recounts a campaign whose budget is already full, recording its totals past the budget, and then refuses only a write that grows a page (M4-SEC-16)", async () => {
    const db = await scratchDatabase();
    const owner = ownerPool(db.url);
    let app: pg.Pool | undefined;
    try {
      await runFile(owner, await milestone4bSchema());
      await login(db.url);
      app = testPool({ connectionString: db.url, max: 2 });
      const w = await world(owner);
      const target = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "Mira Vell" });
      const handle = randomUUID();
      const page = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, title: "Ledger", body: { type: "doc", content: [paragraph(mention(handle, "Mira Vell"))] } });
      await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, 'Mira Vell', 0, 9)", [page, handle, w.campaign, target]);
      await owner.query(`insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '"missing"')`, [w.campaign, page]);
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = $1", [w.campaign]);
      // The DMs' budget is exactly what the campaign holds under milestone 4b's rule.
      const full = Number((await owner.query<{ bytes: string }>("select bytes from page_bytes where campaign_id = $1 and owner_id is null", [w.campaign])).rows[0]!.bytes);

      await runSchemaOn(owner, TEST_APP_ROLE);
      const total = async () => Number((await owner.query<{ bytes: string }>("select bytes from page_bytes where campaign_id = $1 and owner_id is null", [w.campaign])).rows[0]!.bytes);
      assert.equal(await total(), full + Buffer.byteLength("Mira Vell"), "the run records the label's bytes past the budget");

      const actor: Scope & { campaign: string } = { account: w.dm, campaign: w.campaign };
      const deps: PageDeps = {
        limits: new SlowLimits(app),
        config: { PAGES_PER_CAMPAIGN: 100, PAGES_PER_PLAYER: 100, NEW_PAGES_PER_DAY: 500, PAGE_BYTES_DMS: full, PAGE_BYTES_PER_PLAYER: 1_000_000 },
        disk: new FreeDisk(undefined, async () => ({ bavail: 1n << 40n, bsize: 1n })),
      };
      const write = (status: string) =>
        withScope(app!, actor, (tx) => setProperties(tx, deps, actor, page, PropertiesBody.parse({ fields: { status } }))).then(
          () => null,
          (err: unknown) => {
            if (err instanceof HttpError) return err.code;
            throw err;
          },
        );
      assert.equal(await write("missing"), null, "a write that keeps the page's size passes");
      assert.equal(await write("dead"), null, "and one that shrinks it");
      assert.equal(await write("missing"), "page_space", "and the next write that grows it is refused, the total still past the budget");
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
