import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import pg from "pg";
import type { BodyJson } from "#shared/editor/check.ts";
import { PREVIEW_PARTY } from "#shared/preview.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import { setPreview, withReadOnlyScope, withScope } from "../campaigns/scope.ts";
import { prepareDatabase, provisionLogin, runSchemaOn } from "../db.ts";
import { FreeDisk } from "../disk.ts";
import { insertAccount, insertPage, insertSecret, ownerPool, scratchDatabase, TEST_APP_ROLE, testPool, testSettings } from "../itesting.ts";
import { forgetSchemaRun } from "../schemaRun.ts";
import { saveBody } from "./body.ts";
import { countStates } from "./counting.ts";
import type { PageDeps } from "./pages.ts";
import { buildAnchors, DELETED_SECRET_BYTES } from "./secrets.ts";
import { structCount, UNREADABLE_STRUCTS } from "./structs.ts";

/**
 * Milestone 5a's document columns and table as db/schema.sql makes them
 * (docs/design/m5-coediting.md, section 1, and section 12's Schema row):
 * the run on a fresh database and on milestone 4c's, the checks that tie a
 * history and its counts to their state, `page_deleted_secrets` under the
 * page's W alone, `hoard_page_bytes()` counting what 5a adds, and the
 * counting step that gives every stored state its struct count at each
 * start (D-261225-7). Rows are made as the owner, past the policies, so
 * each refusal here is the table's own.
 */

const CHECK = "23514";
const NO_PRIVILEGE = "42501";

/** Milestone 4c's db/schema.sql, word for word: main's schema before this milestone. */
function milestone4cSchema(): Promise<string> {
  return readFile(new URL("../fixtures/schema-m4c.sql", import.meta.url), "utf8");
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

async function errorOf(run: Promise<unknown>): Promise<{ code?: string; constraint?: string; message?: string }> {
  try {
    await run;
  } catch (err) {
    return err as { code?: string; constraint?: string; message?: string };
  }
  assert.fail("no refusal");
}

/** The tables this milestone makes or changes, so a second run that rebuilt one, or a missing one, shows. */
const TABLES = ["pages", "page_secrets", "page_deleted_secrets"];

async function shapeOf(pool: pg.Pool): Promise<{ columns: string[]; indexes: string[]; constraints: string[]; policies: string[]; oids: string[] }> {
  const columns = await pool.query<{ line: string }>(
    `select c.relname || ' ' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || case when a.attnotnull then ' not null' else '' end
            || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '') as line
       from pg_attribute a join pg_class c on c.oid = a.attrelid left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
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
  const policies = await pool.query<{ line: string }>("select tablename || ' ' || policyname || ' ' || cmd as line from pg_policies where schemaname = 'public' and tablename = 'page_deleted_secrets' order by 1");
  return {
    columns: columns.rows.map((r) => r.line),
    indexes: indexes.rows.map((r) => r.line),
    constraints: constraints.rows.map((r) => r.line),
    policies: policies.rows.map((r) => r.line),
    oids: [...indexes.rows, ...constraints.rows].map((r) => r.oid),
  };
}

/** A campaign with a DM and a Player, made as the owner. */
async function world(pool: pg.Pool): Promise<{ campaign: string; dm: string; player: string }> {
  const [dm, player] = [await insertAccount(pool), await insertAccount(pool)];
  const campaign = randomUUID();
  await pool.query("insert into campaigns (id, name, created_by) values ($1, 'One', $2)", [campaign, dm]);
  await pool.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'player')", [campaign, dm, player]);
  return { campaign, dm, player };
}

const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const doc = (...texts: string[]) => ({ type: "doc", content: texts.map(paragraph) }) as BodyJson;
/** A state built from a document, as a save of milestone 4c or a room builds one. */
const stateOf = (body: BodyJson) => Buffer.from(buildAnchors(body, []).state);
/** Bytes that do not decode as a Yjs update. */
const UNREADABLE = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]);

type Warned = { fields: Record<string, unknown>; msg: string };
function warnings(): { warn(fields: Record<string, unknown>, msg: string): void; lines: Warned[] } {
  const lines: Warned[] = [];
  return { lines, warn: (fields, msg) => lines.push({ fields, msg }) };
}

describe("milestone 5a's document columns and table", () => {
  test("apply to a fresh database twice and to milestone 4c's once, at format 1, with section 1's columns, table, checks and policies, a second run rebuilding none", async () => {
    let fresh: Awaited<ReturnType<typeof shapeOf>> | undefined;
    for (const from of ["fresh", "milestone 4c"] as const) {
      const db = await scratchDatabase();
      const pool = ownerPool(db.url);
      try {
        if (from === "milestone 4c") await runFile(pool, await milestone4cSchema());
        await runSchemaOn(pool, TEST_APP_ROLE);
        const shape = await shapeOf(pool);
        if (from === "fresh") {
          // The record of the first run would skip the second, which this test means to make whole (server/schemaRun.ts).
          await forgetSchemaRun(pool);
          await runSchemaOn(pool, TEST_APP_ROLE);
          assert.deepEqual((await shapeOf(pool)).oids, shape.oids, "the second run rebuilds no index or constraint");
          fresh = shape;
        } else {
          assert.deepEqual({ ...shape, oids: [] }, { ...fresh, oids: [] }, "milestone 4c's database ends with the same tables");
        }
        assert.equal((await pool.query("select database_format from server_facts")).rows[0]?.database_format, 1, from);
        for (const column of [
          "pages ydoc_id uuid",
          "pages secret_rev integer not null default 0",
          "pages ydoc_structs integer",
          "pages ydoc_build_structs integer",
          "page_secrets ydoc bytea",
          "page_secrets ydoc_id uuid",
          "page_secrets secret_rev integer not null default 0",
          "page_secrets ydoc_structs integer",
          "page_secrets ydoc_build_structs integer",
          "page_deleted_secrets campaign_id uuid not null",
          "page_deleted_secrets page_id uuid not null",
          "page_deleted_secrets id uuid not null",
          "page_deleted_secrets deleted_rev integer not null",
        ]) {
          assert.ok(shape.columns.includes(column), `${from}: ${column}`);
        }
        assert.equal(shape.columns.filter((c) => c.startsWith("page_deleted_secrets ")).length, 4, `${from}: a deleted secret's row holds its campaign, page, ID and revision alone`);
        for (const constraint of [
          "page_deleted_secrets page_deleted_secrets_pkey PRIMARY KEY (page_id, id)",
          "page_deleted_secrets page_deleted_secrets_campaign_id_page_id_fkey FOREIGN KEY (campaign_id, page_id) REFERENCES pages(campaign_id, id) ON DELETE CASCADE",
        ]) {
          assert.ok(shape.constraints.includes(constraint), `${from}: ${constraint}`);
        }
        for (const name of ["pages pages_count_has_state ", "page_secrets secrets_count_has_state "]) assert.equal(shape.constraints.filter((c) => c.startsWith(name)).length, 1, `${from}: ${name}`);
        assert.deepEqual(shape.constraints.filter((c) => c.includes("_history_has_state ")), [], `${from}: a history stands without its state (ROOMS-ASTRA-01)`);
        assert.deepEqual(shape.policies, ["page_deleted_secrets deleted_make INSERT", "page_deleted_secrets deleted_read SELECT"], `${from}: read and put in, and no policy changes or deletes a row`);
        const secured = await pool.query<{ on: boolean }>("select relrowsecurity as on from pg_class where oid = 'public.page_deleted_secrets'::regclass");
        assert.equal(secured.rows[0]?.on, true, `${from}: under row level security`);
      } finally {
        await pool.end();
        await db.drop();
      }
    }
  });

  test("takes a history without its state, refuses a count without its state, a build count without its history, and a count below the unreadable mark, and takes away the first build's check that a history has its state (ROOMS-ASTRA-01)", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const w = await world(pool);
      const page = await insertPage(pool, { campaign: w.campaign, createdBy: w.dm });
      const secret = await insertSecret(pool, { campaign: w.campaign, page, body: doc("Only the DMs.") });
      const state = stateOf(doc("Hello"));
      const pageRow = (set: string, values: unknown[] = []) => pool.query(`update pages set ${set} where id = $1`, [page, ...values]);
      const secretRow = (set: string, values: unknown[] = []) => pool.query(`update page_secrets set ${set} where page_id = $1 and id = $2`, [page, secret, ...values]);
      for (const [set, values, constraint] of [
        ["ydoc_structs = 3", [], "pages_count_has_state"],
        ["body_ydoc = $2, ydoc_structs = 3, ydoc_build_structs = 3", [state], "pages_count_has_state"],
        ["body_ydoc = $2, ydoc_structs = -2", [state], "pages_count_has_state"],
        ["body_ydoc = $2, ydoc_id = $3, ydoc_build_structs = -1", [state, randomUUID()], "pages_count_has_state"],
      ] as const) {
        assert.deepEqual(await errorOf(pageRow(set, [...values])).then((e) => [e.code, e.constraint]), [CHECK, constraint], set);
      }
      for (const [set, values, constraint] of [
        ["ydoc_structs = 3", [], "secrets_count_has_state"],
        ["ydoc = $3, ydoc_structs = 3, ydoc_build_structs = 3", [state], "secrets_count_has_state"],
        ["ydoc = $3, ydoc_structs = -2", [state], "secrets_count_has_state"],
      ] as const) {
        assert.deepEqual(await errorOf(secretRow(set, [...values])).then((e) => [e.code, e.constraint]), [CHECK, constraint], set);
      }
      // What a store, the counting step and a write of the JSON leave.
      await pageRow("body_ydoc = $2, ydoc_id = $3, ydoc_structs = 3, ydoc_build_structs = 3", [state, randomUUID()]);
      await pageRow("body_ydoc = $2, ydoc_id = null, ydoc_structs = $3, ydoc_build_structs = null", [UNREADABLE, UNREADABLE_STRUCTS]);
      await pageRow("body_ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null");
      await pageRow("body_ydoc = null, ydoc_id = $2, ydoc_structs = null, ydoc_build_structs = null", [randomUUID()]);
      await secretRow("ydoc = $3, ydoc_id = $4, ydoc_structs = 3, ydoc_build_structs = 3", [state, randomUUID()]);
      await secretRow("ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null");
      await secretRow("ydoc = null, ydoc_id = $3, ydoc_structs = null, ydoc_build_structs = null", [randomUUID()]);
      // A database the first build of these columns ran on holds the checks a history without its state breaks, and the
      // next run takes them away.
      await pageRow("ydoc_id = null");
      await secretRow("ydoc_id = null");
      await pool.query("alter table pages add constraint pages_history_has_state check (ydoc_id is null or body_ydoc is not null)");
      await pool.query("alter table page_secrets add constraint secrets_history_has_state check (ydoc_id is null or ydoc is not null)");
      await runSchemaOn(pool, TEST_APP_ROLE);
      await pageRow("ydoc_id = $2", [randomUUID()]);
      await secretRow("ydoc_id = $3", [randomUUID()]);
    } finally {
      await pool.end();
      await db.drop();
    }
  });

  test("a page's deleted secrets are read and put in only under the page's W on a DM page, never changed or deleted by the app's role, kept with no cleanup, and go with their page (D-261222-18)", async () => {
    const db = await scratchDatabase();
    const owner = ownerPool(db.url);
    let app: pg.Pool | undefined;
    try {
      await runSchemaOn(owner, TEST_APP_ROLE);
      await login(db.url);
      app = testPool({ connectionString: db.url, max: 2 });
      const w = await world(owner);
      // A party page the Player reads and does not write, and the Player's own page.
      const party = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "party" });
      const own = await insertPage(owner, { campaign: w.campaign, owner: w.player });
      const gone = randomUUID();
      const put = (actor: string, page: string, id = randomUUID()) =>
        withScope(app!, { account: actor, campaign: w.campaign }, (tx) => tx.query("insert into page_deleted_secrets (campaign_id, page_id, id, deleted_rev) values ($1, $2, $3, 1)", [w.campaign, page, id]));
      const seen = (actor: string) => withScope(app!, { account: actor, campaign: w.campaign }, async (tx) => (await tx.query<{ id: string }>("select id from page_deleted_secrets order by id")).rows.map((r) => r.id));

      await put(w.dm, party, gone);
      assert.deepEqual(await seen(w.dm), [gone], "the DM reads the page's deleted secrets");
      assert.deepEqual(await seen(w.player), [], "a Player who reads the page reads none of them");
      for (const preview of [w.player, PREVIEW_PARTY]) {
        const previewed: number | null = await withReadOnlyScope(app, { account: w.dm, campaign: w.campaign }, async (tx) => {
          await setPreview(tx, preview);
          return (await tx.query("select id from page_deleted_secrets")).rowCount;
        });
        assert.equal(previewed, 0, `a DM's preview of ${preview === PREVIEW_PARTY ? "the party" : "a Player"} reads none of them`);
      }
      for (const [actor, page, why] of [
        [w.player, party, "a reader who does not write the page"],
        [w.player, own, "the owner of a page with an owner, which holds no secret"],
        [w.dm, own, "a DM on a page with an owner"],
      ] as const) {
        const refused = await errorOf(put(actor, page));
        assert.equal(refused.code, NO_PRIVILEGE, why);
        assert.match(refused.message ?? "", /row-level security/, why);
      }
      for (const sql of ["update page_deleted_secrets set deleted_rev = 2", "delete from page_deleted_secrets"]) {
        const refused = await errorOf(withScope(app, { account: w.dm, campaign: w.campaign }, (tx) => tx.query(sql)));
        assert.equal(refused.code, NO_PRIVILEGE, sql);
        assert.match(refused.message ?? "", /permission denied/, sql);
      }
      assert.equal((await owner.query("select 1 from page_deleted_secrets where page_id = $1", [party])).rowCount, 1);
      await owner.query("delete from pages where id = $1", [party]);
      assert.equal((await owner.query("select 1 from page_deleted_secrets where page_id = $1", [party])).rowCount, 0, "the page's purge takes them");
    } finally {
      await app?.end();
      await owner.end();
      await db.drop();
    }
  });

  test("hoard_page_bytes() counts each secret's state and 64 bytes a deleted secret", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const w = await world(pool);
      const page = await insertPage(pool, { campaign: w.campaign, createdBy: w.dm, body: doc("Hello") });
      const secret = await insertSecret(pool, { campaign: w.campaign, page, body: doc("Only the DMs.") });
      const bytes = async () => Number((await pool.query<{ n: string }>("select hoard_page_bytes($1)::text as n", [page])).rows[0]!.n);
      const before = await bytes();
      await pool.query("update page_secrets set ydoc = $3 where page_id = $1 and id = $2", [page, secret, randomBytes(1000)]);
      assert.equal(await bytes(), before + 1000, "a secret's state");
      await pool.query("insert into page_deleted_secrets (campaign_id, page_id, id, deleted_rev) values ($1, $2, $3, 1), ($1, $2, $4, 2)", [w.campaign, page, randomUUID(), randomUUID()]);
      assert.equal(await bytes(), before + 1000 + 2 * 64, "each deleted secret");
    } finally {
      await pool.end();
      await db.drop();
    }
  });
});

/** The statements docs/operations.md runs, in one transaction, before an older build starts. */
async function goingBack(): Promise<string[]> {
  const guide = await readFile(new URL("../../docs/operations.md", import.meta.url), "utf8");
  const runs = [...guide.matchAll(/^docker compose -f docker-compose\.server\.yml exec postgres psql -U hoard -d hoard -v ON_ERROR_STOP=1 -1 (.*)$/gm)];
  assert.equal(runs.length, 1, "the guide gives the command once");
  const statements = [...runs[0]![1]!.matchAll(/-c '([^']*)'/g)].map((m) => m[1]!);
  assert.equal(statements.length, 2);
  return statements;
}

describe("going back to a build before the counts (docs/operations.md)", () => {
  test("the guide's command drops every secret's state and every history and count, keeps the bodies' states and counts the bytes again, so milestone 4c's hide, save and secret write all run after it, and this build's next start counts what they left (DOCSTORE-SOL-01, STORED-DOCS-OPUS-2)", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    const client = await pool.connect();
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const w = await world(pool);
      const [hidden, saved] = [await insertPage(pool, { campaign: w.campaign, createdBy: w.dm, body: doc("Met Mira at the docks.") }), await insertPage(pool, { campaign: w.campaign, createdBy: w.dm, body: doc("Saltmere") })];
      const secret = await insertSecret(pool, { campaign: w.campaign, page: saved, body: doc("Mira is the spy.") });
      // States, histories and counts as this build's rooms store them.
      const facts = (body: BodyJson) => [stateOf(body), randomUUID(), structCount(stateOf(body))];
      for (const [page, body] of [[hidden, doc("Met Mira at the docks.")], [saved, doc("Saltmere")]] as const) {
        await pool.query("update pages set body_ydoc = $2, ydoc_id = $3, ydoc_structs = $4, ydoc_build_structs = $4 where id = $1", [page, ...facts(body)]);
      }
      await pool.query("update page_secrets set ydoc = $3, ydoc_id = $4, ydoc_structs = $5, ydoc_build_structs = $5 where page_id = $1 and id = $2", [saved, secret, ...facts(doc("Mira is the spy."))]);
      // Bytes left off by one, as a state an older build changed would leave them, which the command counts again.
      await pool.query("update pages set text_bytes = hoard_page_bytes(id) + 1 where id = any($1)", [[hidden, saved]]);
      const total = async () => Number((await pool.query<{ bytes: string }>("select bytes::text from page_bytes where campaign_id = $1 and owner_id is null", [w.campaign])).rows[0]!.bytes);
      const before = await total();

      // Milestone 4c's hide rewrites the public body and drops its state, never knowing the count.
      const hide = () => pool.query("update pages set body = $2::jsonb, body_ydoc = null where id = $1", [hidden, doc("Met someone at the docks.")]);
      const refused = await errorOf(hide());
      assert.deepEqual([refused.code, refused.constraint], [CHECK, "pages_count_has_state"], "before the command, an older build's hide fails");

      await client.query("begin");
      for (const sql of await goingBack()) await client.query(sql);
      await client.query("commit");
      const secretRow = await pool.query("select ydoc, ydoc_id, ydoc_structs, ydoc_build_structs from page_secrets where page_id = $1 and id = $2", [saved, secret]);
      assert.deepEqual(secretRow.rows[0], { ydoc: null, ydoc_id: null, ydoc_structs: null, ydoc_build_structs: null }, "a secret's state goes, since an older build writes its text beside it");
      const pageRows = await pool.query<{ id: string; body_ydoc: Buffer | null; ydoc_id: string | null; ydoc_structs: number | null; ydoc_build_structs: number | null; counted: boolean }>(
        "select id, body_ydoc, ydoc_id, ydoc_structs, ydoc_build_structs, text_bytes = hoard_page_bytes(id) as counted from pages where id = any($1)",
        [[hidden, saved]],
      );
      for (const row of pageRows.rows) {
        assert.ok(row.body_ydoc !== null, "a body keeps its state, which an older build rebuilds at its saves");
        assert.deepEqual([row.ydoc_id, row.ydoc_structs, row.ydoc_build_structs, row.counted], [null, null, null, true], "and loses its history and counts, its bytes counted again");
      }
      assert.equal(await total(), before - 2 - stateOf(doc("Mira is the spy.")).length, "the campaign's total follows its pages' bytes, the secret's state gone");

      // Milestone 4c's writes: the hide, a save that rebuilds the body's state, and a secret's text written beside no state.
      await hide();
      await pool.query("update pages set body = $2::jsonb, body_rev = body_rev + 1, body_ydoc = $3 where id = $1", [saved, doc("Saltmere", "by the sea"), stateOf(doc("Saltmere", "by the sea"))]);
      await pool.query("update page_secrets set body = $3::jsonb where page_id = $1 and id = $2", [saved, secret, doc("Mira is the spy, and Bree knows.")]);
      await pool.query("update pages set text_bytes = hoard_page_bytes(id) where id = any($1)", [[hidden, saved]]);

      // Back on this build, the next start counts the state 4c built, and nothing else is left to count.
      assert.deepEqual(await countStates(client, warnings()), { counted: 1, unreadable: 0 });
      const after = await pool.query<{ id: string; body_ydoc: Buffer | null; ydoc_structs: number | null }>("select id, body_ydoc, ydoc_structs from pages where id = any($1)", [[hidden, saved]]);
      const byId = new Map(after.rows.map((r) => [r.id, r]));
      assert.deepEqual(byId.get(hidden), { id: hidden, body_ydoc: null, ydoc_structs: null });
      assert.equal(byId.get(saved)?.ydoc_structs, structCount(stateOf(doc("Saltmere", "by the sea"))));
      assert.equal((await pool.query("select 1 from page_secrets where page_id = $1 and ydoc is not null", [saved])).rowCount, 0);
    } finally {
      client.release();
      await pool.end();
      await db.drop();
    }
  });
});

describe("going back to the build before this one, the first with the counts (docs/operations.md)", () => {
  test("that build's checks that a history has its state fail with 23514 once this build's save left a history with no state, and go in after the guide's command (ROOMS-OPUS-21, ROOMS-FABLE-12)", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    const client = await pool.connect();
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const w = await world(pool);
      const page = await insertPage(pool, { campaign: w.campaign, createdBy: w.dm, body: doc("Saltmere") });
      const secret = await insertSecret(pool, { campaign: w.campaign, page, body: doc("Mira is the spy.") });
      // What this build's save of a changed body and secret leaves: a new history with no state.
      await pool.query("update pages set body_ydoc = null, ydoc_id = $2 where id = $1", [page, randomUUID()]);
      await pool.query("update page_secrets set ydoc = null, ydoc_id = $3 where page_id = $1 and id = $2", [page, secret, randomUUID()]);
      // That build's start adds the two checks again.
      const checks = [
        ["pages_history_has_state", "alter table pages add constraint pages_history_has_state check (ydoc_id is null or body_ydoc is not null)"],
        ["secrets_history_has_state", "alter table page_secrets add constraint secrets_history_has_state check (ydoc_id is null or ydoc is not null)"],
      ] as const;
      for (const [name, sql] of checks) {
        const refused = await errorOf(pool.query(sql));
        assert.deepEqual([refused.code, refused.constraint], [CHECK, name], `before the command, ${name} stops that build's start`);
      }
      await client.query("begin");
      for (const sql of await goingBack()) await client.query(sql);
      await client.query("commit");
      for (const [, sql] of checks) await pool.query(sql);
    } finally {
      client.release();
      await pool.end();
      await db.drop();
    }
  });
});

describe("coming back to this build after an older one (docs/operations.md)", () => {
  test("a page milestone 4c saved with a deleted secret's ID counts 64 bytes too few for it, and so does its campaign's total, until this build's next save of the page counts the whole page again (DOCSTORE-SOL-05)", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    const client = await pool.connect();
    let app: pg.Pool | undefined;
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const w = await world(pool);
      const page = await insertPage(pool, { campaign: w.campaign, createdBy: w.dm, body: doc("Saltmere") });
      await pool.query("insert into page_deleted_secrets (campaign_id, page_id, id, deleted_rev) values ($1, $2, $3, 1)", [w.campaign, page, randomUUID()]);
      await pool.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
      const bytes = async () =>
        (
          await pool.query<{ text_bytes: number; counted: number; total: number }>(
            "select p.text_bytes, hoard_page_bytes(p.id) as counted, b.bytes::int as total from pages p join page_bytes b on b.campaign_id = p.campaign_id and b.owner_id is null where p.id = $1",
            [page],
          )
        ).rows[0]!;
      const before = await bytes();
      assert.deepEqual([before.text_bytes, before.total], [before.counted, before.counted]);

      // Going back: the guide's command, milestone 4c's schema as its start runs it, and its save, which counts the page by
      // its own hoard_page_bytes(), knowing no deleted ID.
      await client.query("begin");
      for (const sql of await goingBack()) await client.query(sql);
      await client.query("commit");
      await runFile(pool, await milestone4cSchema());
      await pool.query("update pages set body = $2::jsonb, body_rev = body_rev + 1, body_ydoc = $3 where id = $1", [page, doc("Saltmere", "by the sea"), stateOf(doc("Saltmere", "by the sea"))]);
      await pool.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);

      // Back on this build: its schema and the counting step leave the bytes as 4c counted them.
      await runSchemaOn(pool, TEST_APP_ROLE);
      await countStates(client, warnings());
      const back = await bytes();
      assert.deepEqual([back.text_bytes, back.total], [back.counted - DELETED_SECRET_BYTES, back.counted - DELETED_SECRET_BYTES], "the page and the campaign's total count 64 bytes too few");

      // This build's next save of the page counts the whole page again.
      await login(db.url);
      app = testPool({ connectionString: db.url, max: 2 });
      const deps: PageDeps = {
        limits: null as unknown as SlowLimits,
        config: { PAGES_PER_CAMPAIGN: 100, PAGES_PER_PLAYER: 100, NEW_PAGES_PER_DAY: 500, PAGE_BYTES_DMS: 268_435_456, PAGE_BYTES_PER_PLAYER: 2_097_152 },
        disk: new FreeDisk(undefined, async () => ({ bavail: 1n << 40n, bsize: 1n })),
      };
      const actor = { account: w.dm, campaign: w.campaign };
      const rev = Number((await pool.query<{ body_rev: number }>("select body_rev from pages where id = $1", [page])).rows[0]!.body_rev);
      await withScope(app, actor, (tx) => saveBody(tx, deps, actor, page, { baseRev: rev, saveId: randomUUID(), body: doc("Saltmere", "by the sea", "at dusk"), secrets: [], newLinks: {}, deleted: [] }));
      const saved = await bytes();
      assert.deepEqual([saved.text_bytes, saved.total], [saved.counted, saved.counted], "the next save counts the deleted ID again, in the page and its campaign's total");
    } finally {
      client.release();
      await app?.end();
      await pool.end();
      await db.drop();
    }
  });
});

describe("the counting step (D-261225-7)", () => {
  test("at the boot after the schema, counts every state milestone 4c stored, and gives a build count only to a state with a history", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await runFile(pool, await milestone4cSchema());
      const w = await world(pool);
      const bodies = [doc("One"), doc("Two", "paragraphs"), doc("Three", "short", "lines")];
      const pages: string[] = [];
      for (const body of bodies) {
        const page = await insertPage(pool, { campaign: w.campaign, createdBy: w.dm, body });
        await pool.query("update pages set body_ydoc = $2 where id = $1", [page, stateOf(body)]);
        pages.push(page);
      }
      const bare = await insertPage(pool, { campaign: w.campaign, createdBy: w.dm });
      const log = warnings();
      await prepareDatabase(testSettings(db.url), log);
      const counted = await pool.query<{ id: string; ydoc_structs: number | null; ydoc_build_structs: number | null }>("select id, ydoc_structs, ydoc_build_structs from pages where id = any($1)", [[...pages, bare]]);
      const byId = new Map(counted.rows.map((r) => [r.id, r]));
      for (const [i, page] of pages.entries()) {
        assert.deepEqual(byId.get(page), { id: page, ydoc_structs: structCount(stateOf(bodies[i]!)), ydoc_build_structs: null }, "a state with no history gets its count and no build count");
      }
      assert.deepEqual(byId.get(bare), { id: bare, ydoc_structs: null, ydoc_build_structs: null }, "a page with no state has nothing to count");
      assert.deepEqual(log.lines, []);

      // Secrets' states, and a state with a history but no counts, which no write leaves, so the bound still has its base.
      const secret = await insertSecret(pool, { campaign: w.campaign, page: pages[0]!, body: doc("Only the DMs.") });
      await pool.query("update page_secrets set ydoc = $3, ydoc_id = $4 where page_id = $1 and id = $2", [pages[0], secret, stateOf(doc("Only the DMs.")), randomUUID()]);
      await pool.query("update pages set ydoc_id = $2, ydoc_structs = null where id = $1", [pages[1], randomUUID()]);
      const client = await pool.connect();
      try {
        assert.deepEqual(await countStates(client, log), { counted: 2, unreadable: 0 });
        assert.deepEqual(await countStates(client, log), { counted: 0, unreadable: 0 }, "a second run finds nothing to count");
      } finally {
        client.release();
      }
      const secretRow = await pool.query("select ydoc_structs, ydoc_build_structs from page_secrets where page_id = $1 and id = $2", [pages[0], secret]);
      const own = structCount(stateOf(doc("Only the DMs.")));
      assert.deepEqual(secretRow.rows[0], { ydoc_structs: own, ydoc_build_structs: own }, "a secret's state with a history takes its count as its build count");
      const restored = await pool.query("select ydoc_structs, ydoc_build_structs from pages where id = $1", [pages[1]]);
      const two = structCount(stateOf(bodies[1]!));
      assert.deepEqual(restored.rows[0], { ydoc_structs: two, ydoc_build_structs: two });
    } finally {
      await pool.end();
      await db.drop();
    }
  });

  test("marks a state that does not decode with -1, keeping its bytes, logs its page's ID and a code and no content, goes on to the next, and no later run tries it again", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    const client = await pool.connect();
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const w = await world(pool);
      const words = `Canary ${randomUUID()}`;
      const [broken, fine] = [await insertPage(pool, { campaign: w.campaign, createdBy: w.dm, body: doc(words) }), await insertPage(pool, { campaign: w.campaign, createdBy: w.dm, body: doc("Fine") })];
      const secret = await insertSecret(pool, { campaign: w.campaign, page: fine, body: doc(words) });
      // The broken body's state holds the page's words, cut short, so a log line that held any of it would show them.
      const cut = stateOf(doc(words)).subarray(0, -3);
      await pool.query("update pages set body_ydoc = $2, ydoc_id = $3 where id = $1", [broken, cut, randomUUID()]);
      await pool.query("update pages set body_ydoc = $2 where id = $1", [fine, stateOf(doc("Fine"))]);
      await pool.query("update page_secrets set ydoc = $3 where page_id = $1 and id = $2", [fine, secret, UNREADABLE]);
      const log = warnings();
      assert.deepEqual(await countStates(client, log), { counted: 1, unreadable: 2 });
      const rows = await pool.query<{ id: string; body_ydoc: Buffer; ydoc_structs: number; ydoc_build_structs: number | null }>("select id, body_ydoc, ydoc_structs, ydoc_build_structs from pages where id = any($1)", [[broken, fine]]);
      const byId = new Map(rows.rows.map((r) => [r.id, r]));
      assert.deepEqual(byId.get(broken)?.body_ydoc, cut, "the bytes stay where they are");
      assert.equal(byId.get(broken)?.ydoc_structs, UNREADABLE_STRUCTS);
      assert.equal(byId.get(broken)?.ydoc_build_structs, null, "no build count for a state that never decoded");
      assert.equal(byId.get(fine)?.ydoc_structs, structCount(stateOf(doc("Fine"))), "the page after it is counted");
      const secretRow = await pool.query<{ ydoc: Buffer; ydoc_structs: number }>("select ydoc, ydoc_structs from page_secrets where page_id = $1 and id = $2", [fine, secret]);
      assert.deepEqual([secretRow.rows[0]?.ydoc, secretRow.rows[0]?.ydoc_structs], [UNREADABLE, UNREADABLE_STRUCTS]);
      assert.deepEqual(
        log.lines.map((l) => [l.msg, l.fields]).sort((a, b) => Object.keys(a[1]!).length - Object.keys(b[1]!).length),
        [
          ["document state unreadable", { pageId: broken, code: "undecodable" }],
          ["document state unreadable", { pageId: fine, secretId: secret, code: "undecodable" }],
        ],
      );
      const written = JSON.stringify(log.lines);
      assert.ok(!written.includes(words) && !written.includes(cut.toString("hex")) && !written.includes(cut.toString("base64")), "no line holds the state or its words");
      assert.deepEqual(await countStates(client, log), { counted: 0, unreadable: 0 }, "no later run tries them again");
      assert.equal(log.lines.length, 2);
    } finally {
      client.release();
      await pool.end();
      await db.drop();
    }
  });

  test("walks every row by key a batch a statement, reads only the states without a count, and leaves a state written while it counted to that state's own writer (DOCSTORE-SOL-02)", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    const client = await pool.connect();
    try {
      await runSchemaOn(pool, TEST_APP_ROLE);
      const w = await world(pool);
      const pages: string[] = [];
      for (let i = 0; i < 5; i++) {
        const page = await insertPage(pool, { campaign: w.campaign, createdBy: w.dm });
        await pool.query("update pages set body_ydoc = $2 where id = $1", [page, stateOf(doc(`Page ${i}`))]);
        pages.push(page);
      }
      // Three pages with no state, walked and never read.
      for (let i = 0; i < 3; i++) await insertPage(pool, { campaign: w.campaign, createdBy: w.dm });
      const secrets: string[] = [];
      for (let i = 0; i < 5; i++) {
        const secret = await insertSecret(pool, { campaign: w.campaign, page: pages[i % 2]!, body: doc("Only the DMs."), at: 0, place: i });
        await pool.query("update page_secrets set ydoc = $3 where page_id = $1 and id = $2", [pages[i % 2], secret, stateOf(doc(`Secret ${i}`))]);
        secrets.push(secret);
      }
      // A write that lands between the step's read of a state and its count's write, as a store would.
      const raced = [...pages].sort()[3]!;
      const other = stateOf(doc("Written meanwhile", "by its writer"));
      let reads = 0;
      const racing: Pick<pg.ClientBase, "query"> = {
        query: (async (text: string, values?: unknown[]) => {
          const result = await client.query(text, values);
          if (text.startsWith("select body_ydoc as state") && values?.[0] === raced) await pool.query("update pages set body_ydoc = $2 where id = $1", [raced, other]);
          if (text.startsWith("select ")) reads++;
          return result;
        }) as pg.ClientBase["query"],
      };
      assert.deepEqual(await countStates(racing, warnings(), 2), { counted: 9, unreadable: 0 }, "every state read is counted but the raced one, whose write finds other bytes");
      // Eight pages at two a batch walk five times, the last finding none, five secrets three times more, and each state
      // is read once.
      assert.equal(reads, 5 + 3 + 10);
      const left = await pool.query<{ id: string }>("select id from pages where body_ydoc is not null and ydoc_structs is null");
      assert.deepEqual(left.rows.map((r) => r.id), [raced], "the state written meanwhile keeps no count of the bytes it replaced");
      assert.equal((await pool.query("select 1 from page_secrets where ydoc is not null and ydoc_structs is null")).rowCount, 0);
      assert.deepEqual(await countStates(client, warnings(), 2), { counted: 1, unreadable: 0 });
      const now = await pool.query<{ ydoc_structs: number }>("select ydoc_structs from pages where id = $1", [raced]);
      assert.equal(now.rows[0]?.ydoc_structs, structCount(other), "the next run counts the bytes as written");
      const texts: string[] = [];
      const watched: Pick<pg.ClientBase, "query"> = {
        query: (async (text: string, values?: unknown[]) => {
          texts.push(text);
          return client.query(text, values);
        }) as pg.ClientBase["query"],
      };
      assert.deepEqual(await countStates(watched, warnings(), 2), { counted: 0, unreadable: 0 });
      assert.equal(texts.length, 5 + 3, "a run with every state counted walks the rows and reads no state");
      assert.ok(texts.every((t) => !/\bjoin\b/.test(t) && / from public\.(?:pages|page_secrets)(?: where .+?)? order by (?:page_id, )?id limit \$\d$/.test(t)), "and each walk scans one batch by key, its flag read in the same scan (DOCSTORE-SOL-06)");
    } finally {
      client.release();
      await pool.end();
      await db.drop();
    }
  });
});
