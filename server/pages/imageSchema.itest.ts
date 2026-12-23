import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import pg from "pg";
import { withScope, type Scope } from "../campaigns/scope.ts";
import { provisionLogin, runSchemaOn } from "../db.ts";
import { forgetSchemaRun } from "../schemaRun.ts";
import { insertAccount, insertImage, insertPage, insertUse, ownerPool, scratchDatabase, TEST_APP_ROLE, testPool, testSettings } from "../itesting.ts";

/**
 * Milestone 4b's tables, keys and checks as db/schema.sql makes them
 * (docs/design/m4b-images.md, section 1, and section 12's Schema row): the
 * run on a fresh database and on milestone 4's, the checks, keys and
 * foreign keys of each new table, the use trigger's counts, and
 * `hoard_page_bytes()` counting 128 bytes a use. Grown to covers
 * (docs/design/m4b-covers.md, section 1, and section 12's Schema row):
 * `asset_uses` with its part, its key of `(page_id, part, asset_id)`, the
 * check that holds a cover's three facts on a cover and none on a body
 * use, the index that keeps one cover a page, and a cover counting its
 * description's bytes. Milestone 4c grows the key to `(page_id, part,
 * source_secret, asset_id)` with nulls not distinct, and the parts to a
 * true cover, which server/pages/secretSchema.itest.ts checks, so the
 * shapes here are 4c's. Rows are made as the owner, past the policies, so
 * each refusal here is the table's own.
 */

const CHECK = "23514";
const NOT_NULL = "23502";
const FOREIGN_KEY = "23503";
const UNIQUE = "23505";

/** Milestone 4's db/schema.sql, word for word. */
function milestone4Schema(): Promise<string> {
  return readFile(new URL("../fixtures/schema-m4.sql", import.meta.url), "utf8");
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

/** Each new table's indexes and constraints by name and definition, so a second run that rebuilt one, or a missing one, shows. */
async function shapeOf(pool: pg.Pool): Promise<{ indexes: string[]; constraints: string[]; oids: string[] }> {
  const tables = ["assets", "asset_uses", "image_bytes", "image_files_gone"];
  const indexes = await pool.query<{ line: string; oid: string }>(
    "select tablename || ' ' || indexdef as line, (indexname::regclass)::oid::text as oid from pg_indexes where schemaname = 'public' and tablename = any($1) order by 1",
    [tables],
  );
  const constraints = await pool.query<{ line: string; oid: string }>(
    "select conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) as line, oid::text as oid from pg_constraint where conrelid = any($1::regclass[]) order by 1",
    [tables],
  );
  return { indexes: indexes.rows.map((r) => r.line), constraints: constraints.rows.map((r) => r.line), oids: [...indexes.rows, ...constraints.rows].map((r) => r.oid) };
}

describe("milestone 4b's tables and checks", () => {
  test("apply to a fresh database twice and to milestone 4's once, at format 1, with section 1's keys, checks and indexes, a second run rebuilding none", async () => {
    let fresh: Awaited<ReturnType<typeof shapeOf>> | undefined;
    for (const from of ["fresh", "milestone 4"] as const) {
      const db = await scratchDatabase();
      const pool = ownerPool(db.url);
      try {
        if (from === "milestone 4") await runFile(pool, await milestone4Schema());
        await runSchemaOn(pool, TEST_APP_ROLE);
        const shape = await shapeOf(pool);
        if (from === "fresh") {
          // The record of the first run would skip the second, which this test means to make whole (server/schemaRun.ts).
          await forgetSchemaRun(pool);
          await runSchemaOn(pool, TEST_APP_ROLE);
          assert.deepEqual((await shapeOf(pool)).oids, shape.oids, "the second run rebuilds no index or constraint");
          fresh = shape;
        } else {
          assert.deepEqual({ ...shape, oids: [] }, { ...fresh, oids: [] }, "milestone 4's database ends with the same tables");
        }
        assert.equal((await pool.query("select database_format from server_facts")).rows[0]?.database_format, 1, from);
        assert.deepEqual(
          shape.indexes.filter((l) => !/_pkey |_key /.test(l)).map((l) => l.replace(/ USING btree/, "")),
          [
            "asset_uses CREATE INDEX asset_uses_asset ON public.asset_uses (asset_id)",
            "asset_uses CREATE UNIQUE INDEX asset_uses_cover ON public.asset_uses (page_id) WHERE (part = 'cover'::text)",
            "asset_uses CREATE UNIQUE INDEX asset_uses_true_cover ON public.asset_uses (page_id) WHERE (part = 'true_cover'::text)",
            "assets CREATE INDEX assets_created_by ON public.assets (created_by) WHERE (created_by IS NOT NULL)",
            "assets CREATE INDEX assets_owner ON public.assets (owner_id) WHERE (owner_id IS NOT NULL)",
            "assets CREATE INDEX assets_unused ON public.assets (unused_since) WHERE (unused_since IS NOT NULL)",
            "image_bytes CREATE INDEX image_bytes_owner ON public.image_bytes (owner_id) WHERE (owner_id IS NOT NULL)",
          ],
          from,
        );
        assert.ok(shape.constraints.includes("assets assets_campaign_id_owner_id_sha256_key UNIQUE NULLS NOT DISTINCT (campaign_id, owner_id, sha256)"), from);
        assert.ok(shape.constraints.includes("asset_uses asset_uses_key UNIQUE NULLS NOT DISTINCT (page_id, part, source_secret, asset_id)"), from);
        assert.deepEqual(
          shape.constraints.filter((l) => /^asset_uses .* CHECK /.test(l)),
          [
            "asset_uses asset_uses_check CHECK (\nCASE\n    WHEN (part = ANY (ARRAY['cover'::text, 'true_cover'::text])) THEN (num_nulls(focus_x, focus_y, description) = 0)\n    ELSE (num_nonnulls(focus_x, focus_y, description) = 0)\nEND)",
            "asset_uses asset_uses_description_check CHECK ((char_length(description) <= 300))",
            "asset_uses asset_uses_focus_x_check CHECK (((focus_x >= 0) AND (focus_x <= 10000)))",
            "asset_uses asset_uses_focus_y_check CHECK (((focus_y >= 0) AND (focus_y <= 10000)))",
            "asset_uses asset_uses_part_check CHECK ((part = ANY (ARRAY['body'::text, 'cover'::text, 'true_cover'::text])))",
            "asset_uses asset_uses_source_check CHECK (((source_secret IS NULL) OR (part = 'body'::text)))",
          ],
          `${from}: a cover's facts and its part (docs/design/m4b-covers.md, section 1), and a true cover's and a secret's of milestone 4c`,
        );
        assert.ok(shape.constraints.includes("image_bytes image_bytes_campaign_id_owner_id_key UNIQUE NULLS NOT DISTINCT (campaign_id, owner_id)"), from);
        assert.ok(shape.constraints.includes("image_files_gone image_files_gone_campaign_id_id_key UNIQUE NULLS NOT DISTINCT (campaign_id, id)"), from);
      } finally {
        await pool.end();
        await db.drop();
      }
    }
  });

  test("refuse a digest that is not 32 bytes, sizes past 2,048, a pipeline past 999, no counted bytes, negative uses, no uses without unused_since and the reverse, a missing still, and one digest twice in one budget while two budgets and two campaigns may each hold it", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const [dm, player] = [await insertAccount(pool), await insertAccount(pool)];
      const [one, two] = [randomUUID(), randomUUID()];
      await pool.query("insert into campaigns (id, name, created_by) values ($1, 'One', $3), ($2, 'Two', $3)", [one, two, dm]);
      await pool.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $3, 'dm'), ($1, $4, 'player'), ($2, $3, 'dm')", [one, two, dm, player]);
      const columns = { campaign_id: one, owner_id: null as string | null, sha256: randomBytes(32), pipeline: 1, width: 2048, height: 2048, phone: true, still: false, bytes: 9216, uses: 0, unused_since: new Date() as Date | null };
      const image = (changes: Partial<typeof columns> & { omit?: keyof typeof columns } = {}) => {
        const row: Record<string, unknown> = { ...columns, sha256: randomBytes(32), ...changes, id: randomUUID() };
        delete row.omit;
        if (changes.omit) delete row[changes.omit];
        const names = Object.keys(row);
        return errorOf(pool, `insert into assets (${names.join(", ")}) values (${names.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
      };
      assert.equal((await image({ sha256: randomBytes(31) })).code, CHECK, "a 31-byte digest");
      assert.equal((await image({ sha256: randomBytes(33) })).code, CHECK, "a 33-byte digest");
      assert.equal((await image({ width: 2049 })).code, CHECK, "past 2,048 wide");
      assert.equal((await image({ height: 2049 })).code, CHECK, "past 2,048 high");
      assert.equal((await image({ width: 0 })).code, CHECK, "no width");
      assert.equal((await image({ pipeline: 0 })).code, CHECK, "pipeline 0");
      assert.equal((await image({ pipeline: 1000 })).code, CHECK, "pipeline 1000");
      assert.equal((await image({ bytes: 0 })).code, CHECK, "no counted bytes");
      assert.equal((await image({ uses: -1, unused_since: null })).code, CHECK, "negative uses");
      assert.equal((await image({ uses: 0, unused_since: null })).constraint, "assets_check", "no uses without unused_since");
      assert.equal((await image({ uses: 1 })).constraint, "assets_check", "uses with unused_since");
      assert.equal((await image({ omit: "still" })).code, NOT_NULL, "a missing still");
      assert.equal((await image({ omit: "phone" })).code, NOT_NULL, "a missing phone flag");
      assert.equal((await image({ campaign_id: randomUUID() })).code, FOREIGN_KEY, "an image of a campaign that does not exist");
      assert.equal((await image({ owner_id: randomUUID() })).code, FOREIGN_KEY, "an image of an account that does not exist");

      const digest = randomBytes(32);
      await insertImage(pool, { campaign: one, sha256: digest });
      assert.equal((await errorOf(pool, "insert into assets (campaign_id, id, sha256, pipeline, width, height, phone, still, bytes) values ($1, $2, $3, 1, 1, 1, false, false, 5120)", [one, randomUUID(), digest])).code, UNIQUE, "the DMs' budget holds a digest once");
      await insertImage(pool, { campaign: one, owner: player, sha256: digest });
      assert.equal((await errorOf(pool, "insert into assets (campaign_id, id, owner_id, sha256, pipeline, width, height, phone, still, bytes) values ($1, $2, $3, $4, 1, 1, 1, false, false, 5120)", [one, randomUUID(), player, digest])).code, UNIQUE, "and a member's budget once");
      await insertImage(pool, { campaign: two, sha256: digest });
      assert.equal((await pool.query("select count(*)::int as n from assets where sha256 = $1", [digest])).rows[0].n, 3, "the DMs', a member's and another campaign's each hold it");
    } finally {
      await pool.end();
      await db.drop();
    }
  });

  test("refuse a use naming another campaign's page or image, one use twice, a budget row twice, and a queue row with an ID but no pipeline or phone flag, while one folder row a campaign goes in", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const dm = await insertAccount(pool);
      const [one, two] = [randomUUID(), randomUUID()];
      await pool.query("insert into campaigns (id, name, created_by) values ($1, 'One', $3), ($2, 'Two', $3)", [one, two, dm]);
      const [page, elsewhere] = [await insertPage(pool, { campaign: one, createdBy: dm }), await insertPage(pool, { campaign: two, createdBy: dm })];
      const [image, theirs] = [await insertImage(pool, { campaign: one }), await insertImage(pool, { campaign: two })];
      const use = (campaign: string, pageId: string, imageId: string) => errorOf(pool, "insert into asset_uses (campaign_id, page_id, asset_id) values ($1, $2, $3)", [campaign, pageId, imageId]);
      assert.equal((await use(one, elsewhere, image)).code, FOREIGN_KEY, "another campaign's page");
      assert.equal((await use(one, page, theirs)).code, FOREIGN_KEY, "another campaign's image");
      assert.equal((await use(two, page, image)).code, FOREIGN_KEY, "a page and an image named with another campaign");
      await insertUse(pool, one, page, image);
      assert.equal((await use(one, page, image)).code, UNIQUE, "one use twice");

      assert.equal((await errorOf(pool, "insert into image_bytes (campaign_id, owner_id, bytes) values ($1, null, 1)", [one])).code, UNIQUE, "the DMs' budget row, which the image's trigger made, twice");
      assert.equal((await errorOf(pool, "insert into image_bytes (campaign_id, bytes) values ($1, 1)", [randomUUID()])).code, FOREIGN_KEY, "a budget of a campaign that does not exist");

      const queue = (id: string | null, pipeline: number | null, phone: boolean | null) =>
        errorOf(pool, "insert into image_files_gone (campaign_id, id, pipeline, phone) values ($1, $2, $3, $4)", [one, id, pipeline, phone]);
      assert.equal((await queue(randomUUID(), null, true)).code, CHECK, "an ID with no pipeline");
      assert.equal((await queue(randomUUID(), 1, null)).code, CHECK, "an ID with no phone flag");
      assert.equal((await queue(null, 1, false)).code, CHECK, "a folder with a pipeline");
      await pool.query("insert into image_files_gone (campaign_id) values ($1)", [one]);
      assert.equal((await queue(null, null, null)).code, UNIQUE, "one folder row a campaign");
    } finally {
      await pool.end();
      await db.drop();
    }
  });

  test("hold a cover's point and description on a cover and none on a body use, refuse a point past 0 to 10,000, a description past 300 code points, another part and a second cover on a page, and take a page's body use and cover of one image (docs/design/m4b-covers.md, section 1)", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const dm = await insertAccount(pool);
      const campaign = randomUUID();
      await pool.query("insert into campaigns (id, name, created_by) values ($1, 'One', $2)", [campaign, dm]);
      const [page, other] = [await insertPage(pool, { campaign, createdBy: dm }), await insertPage(pool, { campaign, createdBy: dm })];
      const [a, b] = [await insertImage(pool, { campaign }), await insertImage(pool, { campaign })];
      type Facts = { focus_x: number | null; focus_y: number | null; description: string | null };
      const cover: Facts = { focus_x: 5000, focus_y: 5000, description: "" };
      const none: Facts = { focus_x: null, focus_y: null, description: null };
      const use = (part: string, facts: Facts, pageId = page, image = a) =>
        errorOf(pool, "insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, $3, $4, $5, $6, $7)", [
          campaign,
          pageId,
          part,
          image,
          facts.focus_x,
          facts.focus_y,
          facts.description,
        ]);
      const passes = async (part: string, facts: Facts, pageId = page, image = a) => {
        await pool.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, $3, $4, $5, $6, $7)", [
          campaign,
          pageId,
          part,
          image,
          facts.focus_x,
          facts.focus_y,
          facts.description,
        ]);
        await pool.query("delete from asset_uses where page_id = $1 and part = $2 and asset_id = $3", [pageId, part, image]);
      };

      // Each fact alone and each pair of them on a body use, and a cover missing each one.
      const keys = ["focus_x", "focus_y", "description"] as const;
      for (let mask = 1; mask < 7; mask++) {
        const facts = { ...none };
        const named = keys.filter((_, i) => mask & (1 << i));
        for (const k of named) (facts as Record<string, unknown>)[k] = cover[k];
        assert.equal((await use("body", facts)).constraint, "asset_uses_check", `a body use holding ${named.join(" and ")}`);
        if (named.length === 2) {
          const missing = keys.find((k) => !named.includes(k))!;
          assert.equal((await use("cover", { ...cover, [missing]: null })).constraint, "asset_uses_check", `a cover missing ${missing}`);
        }
      }
      assert.equal((await use("body", cover)).constraint, "asset_uses_check", "a body use holding all three");
      assert.equal((await use("cover", none)).constraint, "asset_uses_check", "a cover holding none");
      // A body use leaves the part to its default, as the save's sync wrote it before covers.
      await pool.query("insert into asset_uses (campaign_id, page_id, asset_id) values ($1, $2, $3)", [campaign, other, a]);
      assert.deepEqual((await pool.query("select part, focus_x, focus_y, description from asset_uses where page_id = $1", [other])).rows, [{ part: "body", ...none }]);
      await pool.query("delete from asset_uses where page_id = $1", [other]);

      for (const axis of ["focus_x", "focus_y"] as const) {
        assert.equal((await use("cover", { ...cover, [axis]: -1 })).constraint, `asset_uses_${axis}_check`, `${axis} at -1`);
        assert.equal((await use("cover", { ...cover, [axis]: 10_001 })).constraint, `asset_uses_${axis}_check`, `${axis} at 10,001`);
        await passes("cover", { ...cover, [axis]: 0 });
        await passes("cover", { ...cover, [axis]: 10_000 });
      }
      assert.equal((await use("cover", { ...cover, description: "a".repeat(301) })).constraint, "asset_uses_description_check", "301 code points");
      // 300 code points of four UTF-8 bytes each, which is code points the check counts, not bytes or UTF-16 units.
      await passes("cover", { ...cover, description: "🗝".repeat(300) });
      assert.equal((await use("cover", { ...cover, description: "🗝".repeat(301) })).constraint, "asset_uses_description_check", "301 astral code points");
      for (const part of ["secret", "", "Cover", "body "]) assert.equal((await use(part, none)).constraint, "asset_uses_part_check", `part ${JSON.stringify(part)}`);

      // A page's cover and its body's use of one image are two rows, and each image's uses count both.
      await pool.query("insert into asset_uses (campaign_id, page_id, asset_id) values ($1, $2, $3)", [campaign, page, a]);
      await pool.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, 2500, 7500, 'Mira')", [campaign, page, a]);
      assert.deepEqual((await pool.query("select uses from assets where id = $1", [a])).rows, [{ uses: 2 }], "a body use and a cover of one image count twice");
      const second = await use("cover", cover, page, b);
      assert.deepEqual([second.code, second.constraint], [UNIQUE, "asset_uses_cover"], "a second cover on a page");
      assert.equal((await use("cover", cover, page, a)).code, UNIQUE, "the same cover again");
      await passes("cover", cover, other, b);
      await passes("body", none, page, b);
    } finally {
      await pool.end();
      await db.drop();
    }
  });

  test("a use's trigger counts its image's uses and marks when the last went, and hoard_page_bytes() counts 128 bytes a use", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const dm = await insertAccount(pool);
      const campaign = randomUUID();
      await pool.query("insert into campaigns (id, name, created_by) values ($1, 'One', $2)", [campaign, dm]);
      const [page, other] = [await insertPage(pool, { campaign, createdBy: dm }), await insertPage(pool, { campaign, createdBy: dm })];
      const [a, b] = [await insertImage(pool, { campaign }), await insertImage(pool, { campaign })];
      const counted = async (pageId: string) => (await pool.query<{ n: number }>("select hoard_page_bytes($1) as n", [pageId])).rows[0]!.n;
      const state = async (image: string) => (await pool.query<{ uses: number; unused: boolean }>("select uses, unused_since is not null as unused from assets where id = $1", [image])).rows[0];
      const before = await counted(page);
      assert.deepEqual(await state(a), { uses: 0, unused: true }, "a new image is unused");
      await insertUse(pool, campaign, page, a);
      await insertUse(pool, campaign, page, b);
      await insertUse(pool, campaign, other, a);
      assert.equal(await counted(page), before + 256, "two uses count 256 bytes");
      assert.deepEqual(await state(a), { uses: 2, unused: false });
      await pool.query("delete from asset_uses where page_id = $1 and asset_id = $2", [page, a]);
      assert.deepEqual(await state(a), { uses: 1, unused: false }, "a use left keeps it in use");
      await pool.query("delete from asset_uses where page_id = $1 and asset_id = $2", [other, a]);
      assert.deepEqual(await state(a), { uses: 0, unused: true }, "the last use's going marks it unused");
      assert.equal(await counted(page), before + 128);

      // A cover is a use the same trigger counts, and it counts 128 bytes and its description's UTF-8 bytes
      // (docs/design/m4b-covers.md, section 1): 'Mira at Saltmère 🗝' is 18 code points and 22 bytes.
      const words = "Mira at Saltmère 🗝";
      assert.equal(Buffer.byteLength(words), 22);
      await pool.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, 0, 10000, $4)", [campaign, other, a, words]);
      assert.deepEqual(await state(a), { uses: 1, unused: false }, "a cover's use counts as a body's does");
      const otherBefore = await counted(other);
      await pool.query("insert into asset_uses (campaign_id, page_id, asset_id) values ($1, $2, $3)", [campaign, other, a]);
      assert.deepEqual(await state(a), { uses: 2, unused: false }, "and beside the same image in the body");
      assert.equal(await counted(other), otherBefore + 128, "the body's use counts 128 bytes");
      await pool.query("delete from asset_uses where page_id = $1 and part = 'body'", [other]);
      assert.equal(await counted(other), otherBefore, "and the cover 128 bytes and its description's 22");
      await pool.query("delete from asset_uses where page_id = $1 and part = 'cover'", [other]);
      assert.deepEqual(await state(a), { uses: 0, unused: true }, "the cover's going marks the image unused");
      assert.equal(await counted(other), otherBefore - 128 - 22);
      await pool.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, 0, 0, '')", [campaign, other, b]);
      assert.equal(await counted(other), otherBefore - 22, "a decorative cover counts its 128 bytes alone");
    } finally {
      await pool.end();
      await db.drop();
    }
  });
});

describe("the change from milestone 4", () => {
  test("every member of a milestone 4 database reads exactly the pages, links and budgets they read before, every page counts the bytes it counted, and a milestone 4 build run afterwards and this one again still apply", async () => {
    const db = await scratchDatabase();
    const owner = ownerPool(db.url);
    let app: pg.Pool | undefined;
    try {
      await runFile(owner, await milestone4Schema());
      await login(db.url);
      app = testPool({ connectionString: db.url, max: 2 });
      const account = () => insertAccount(owner);
      const [dm, player, viewer] = [await account(), await account(), await account()];
      const campaign = randomUUID();
      await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $2)", [campaign, dm]);
      await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'player'), ($1, $4, 'viewer')", [campaign, dm, player, viewer]);
      const pages = [
        await insertPage(owner, { campaign, createdBy: dm, title: "Saltmere" }),
        await insertPage(owner, { campaign, createdBy: dm, audience: "party", title: "The Docks" }),
        await insertPage(owner, { campaign, createdBy: dm, audience: "chosen", readers: [player], title: "Ledger" }),
        await insertPage(owner, { campaign, owner: player, title: "Corin" }),
      ];
      await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, 'Met at the docks.', 0, 3)", [pages[0], randomUUID(), campaign, pages[1]]);
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = $1", [campaign]);

      const scopes: Scope[] = [dm, player, viewer].map((account) => ({ account, campaign }));
      const reads = async () => {
        const out: Record<string, unknown> = {};
        for (const scope of scopes) {
          out[scope.account] = await withScope(app!, scope, async (tx) => ({
            pages: (await tx.query("select id, audience, text_bytes from pages order by id")).rows,
            links: (await tx.query("select source_page_id, id, target_page_id from page_links order by source_page_id, id")).rows,
            budgets: (await tx.query("select owner_id, bytes from page_bytes order by owner_id")).rows,
          }));
        }
        return out;
      };
      const counts = async () => (await owner.query("select id, hoard_page_bytes(id) as n from pages order by id")).rows;
      const before = { reads: await reads(), counts: await counts() };
      assert.ok(Object.values(before.reads).every((r) => (r as { pages: unknown[] }).pages.length > 0), "every scope reads something to compare");

      await runSchemaOn(owner, TEST_APP_ROLE);
      assert.deepEqual({ reads: await reads(), counts: await counts() }, before, "milestone 4's rows read and count as they did");

      // An image used by the DM page, then a milestone 4 build's schema, as going back to it runs, and this one again.
      const image = await insertImage(owner, { campaign });
      await insertUse(owner, campaign, pages[0]!, image);
      await runFile(owner, await milestone4Schema());
      await runSchemaOn(owner, TEST_APP_ROLE);
      const was = (before.counts as Array<{ id: string; n: number }>).find((r) => r.id === pages[0])!.n;
      assert.equal((await owner.query<{ n: number }>("select hoard_page_bytes($1) as n", [pages[0]])).rows[0]!.n, was + 128, "the use counts once this build's schema is back");
      assert.deepEqual(await withScope(app, { account: dm, campaign }, async (tx) => (await tx.query("select id from assets")).rows), [{ id: image }], "the image reads as before");
    } finally {
      await app?.end();
      await owner.end();
      await db.drop();
    }
  });
});
