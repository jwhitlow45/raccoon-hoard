import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { HttpError } from "../auth/http.ts";
import { withTx } from "../auth/tx.ts";
import { insertAccount, insertImage, insertPage, insertSecret, insertTrueValue, insertUse, latch, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { lockCampaign, lockCampaignShared, setScope, withScope } from "./scope.ts";

/**
 * Row-level security under the app's own role (docs/design/m2-campaigns.md,
 * section 2 and Appendix C, with the page tables of docs/design/m3-pages.md,
 * section 2): no scope reads nothing, the actor boundary, the scopes, the
 * campaign's lock in both modes, the trigger that keeps a DM and the
 * functions that let a non-member in. Everything is seeded as the owner,
 * and every statement under test runs as the app's role.
 */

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

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest();
const CHECK = "23514";
const NO_PRIVILEGE = "42501";

/** Every table that holds campaign rows: `campaigns` and each table with a `campaign_id`, so a new one is covered as it lands. */
async function campaignTables(): Promise<string[]> {
  const { rows } = await owner.query<{ table: string }>(
    `select c.relname as table from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and (c.relname = 'campaigns' or exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'campaign_id' and not a.attisdropped))
      order by 1`,
  );
  return rows.map((r) => r.table);
}

type World = { a: string; b: string; c: string; one: string; two: string; links: Record<string, Buffer>; codes: Record<string, Buffer> };

/**
 * Two campaigns: One, with A as its DM and C as a Viewer, and Two, with B as
 * its DM and A as a Player, each with an invite by link and by code.
 */
async function seed(): Promise<World> {
  const [a, b, c] = [await insertAccount(owner, { displayName: "Bree" }), await insertAccount(owner, { displayName: "Cael" }), await insertAccount(owner, { displayName: "Dana" })];
  const [one, two] = [randomUUID(), randomUUID()];
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $3), ($2, 'Two', $4)", [one, two, a, b]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $3, 'dm'), ($1, $5, 'viewer'), ($2, $4, 'dm'), ($2, $3, 'player')", [one, two, a, b, c]);
  const links: Record<string, Buffer> = {};
  const codes: Record<string, Buffer> = {};
  for (const [campaign, maker] of [
    [one, a],
    [two, b],
  ] as const) {
    links[campaign] = randomBytes(32);
    codes[campaign] = randomBytes(10);
    await owner.query(
      `insert into campaign_invites (id, campaign_id, created_by, role, token_hash, code_hash, code_expires_at, max_uses, expires_at)
       values ($1, $2, $3, 'player', $4, $5, now() + interval '1 day', 6, now() + interval '7 days')`,
      [randomUUID(), campaign, maker, sha256(links[campaign]!), sha256(codes[campaign]!)],
    );
  }
  return { a, b, c, one, two, links, codes };
}

async function ownerCount(table: string): Promise<number> {
  return (await owner.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;
}

/** What the app's role may do to a table, from Postgres's own grants: read, delete, and the first column it may insert or update, if any. */
type Grants = { select: boolean; insert: string | null; update: string | null; delete: boolean };

async function grantsOf(table: string): Promise<Grants> {
  const column = (privilege: string) =>
    `(select a.attname from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
         and has_column_privilege($1, c.oid, a.attnum, '${privilege}') order by a.attnum limit 1)`;
  const { rows } = await owner.query<Grants>(
    `select has_table_privilege($1, c.oid, 'SELECT') as select, ${column("INSERT")} as insert, ${column("UPDATE")} as update,
            has_table_privilege($1, c.oid, 'DELETE') as delete
       from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname = $2`,
    [TEST_APP_ROLE, table],
  );
  assert.ok(rows[0], table);
  return rows[0];
}

/** How a statement ended: the rows it read or touched, a refusal by the policies, or a refusal for want of a privilege. */
type Outcome = number | "refused" | "no privilege";

async function outcome(run: Promise<pg.QueryResult>): Promise<Outcome> {
  try {
    const result = await run;
    return result.command === "SELECT" ? (result.rows[0] as { n: number }).n : (result.rowCount ?? 0);
  } catch (err) {
    const refusal = refusalOf(err);
    if (refusal === null) throw err;
    return refusal;
  }
}

/**
 * Each campaign table read, inserted into, updated and deleted on `client`
 * with whatever settings it has: each statement where the role holds the
 * privilege, and also where it holds none, which must then refuse it
 * (docs/design/m3-pages.md, section 2, M3-ASTRA-11, SEC-11). Outside a
 * transaction, so one refusal leaves the next statement to run.
 */
async function touches(client: pg.ClientBase, tables: string[]): Promise<Record<string, Record<string, Outcome>>> {
  const out: Record<string, Record<string, Outcome>> = {};
  for (const table of tables) {
    const grants = await grantsOf(table);
    // With no column it may write, the statement names the table's first, which the role is refused before it runs.
    const first = (await owner.query<{ name: string }>("select attname as name from pg_attribute where attrelid = $1::regclass and attnum = 1", [table])).rows[0]!.name;
    const inserted = grants.insert ?? first;
    const updated = grants.update ?? first;
    out[table] = {
      read: await outcome(client.query(`select count(*)::int as n from ${table}`)),
      insert: await outcome(client.query(`insert into ${table} (${inserted}) values (null)`)),
      update: await outcome(client.query(`update ${table} set ${updated} = ${updated}`)),
      delete: await outcome(client.query(`delete from ${table}`)),
    };
  }
  return out;
}

/** What touches() must find with no scope: nothing read, changed or put in, each statement refused by the policies or by a missing grant. */
async function untouched(tables: string[]): Promise<Record<string, Record<string, Outcome>>> {
  const out: Record<string, Record<string, Outcome>> = {};
  for (const table of tables) {
    const grants = await grantsOf(table);
    out[table] = {
      read: grants.select ? 0 : "no privilege",
      insert: grants.insert ? "refused" : "no privilege",
      update: grants.update ? 0 : "no privilege",
      delete: grants.delete ? 0 : "no privilege",
    };
  }
  return out;
}

/**
 * In both of the world's campaigns, a DM's page and an only-me page (the
 * Viewer's in One, the Player's in Two), each with a field and a link to
 * the other, the `page_bytes` rows the trigger keeps for them, a
 * departure, and a change of the DM page's audience, with the
 * `history_bytes` row its trigger keeps (docs/design/m4-audiences.md,
 * section 12, Catalog and no scope), and an image of each budget, each
 * used by its budget's page, with the `image_bytes` rows their trigger
 * keeps, and a third image deleted, whose files wait in the queue
 * (docs/design/m4b-images.md, section 12, Catalog and no scope), and the
 * DM page's cover, so a cover's row is among those no scope reads
 * (docs/design/m4b-covers.md, section 12, Catalog and no scope). And on the
 * DM page two secrets the party reads, with their order change, a link and
 * an image's use inside one, its real name and its true cover, a DM-only
 * Status, and a deleted secret's stamps (docs/design/m4-audiences.md,
 * section 12, Catalog and no scope). And an open reader cleanup of an
 * account that left (D-261223-44).
 */
async function seedPages(world: World): Promise<void> {
  for (const [campaign, dm, player] of [
    [world.one, world.a, world.c],
    [world.two, world.b, world.a],
  ] as const) {
    const dms = await insertPage(owner, { campaign, createdBy: dm, title: "Saltmere", textBytes: 100 });
    const mine = await insertPage(owner, { campaign, owner: player, title: "Mira Vell", textBytes: 50 });
    for (const [page, target] of [
      [dms, mine],
      [mine, dms],
    ] as const) {
      await owner.query(`insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '"alive"')`, [campaign, page]);
      await owner.query(
        "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, 'Mira met Saltmere.', 0, 4)",
        [page, randomUUID(), campaign, target],
      );
    }
    await owner.query("insert into page_owner_departures (campaign_id, account_id, id) values ($1, $2, $3)", [campaign, await insertAccount(owner), randomUUID()]);
    await owner.query("update pages set audience = 'party' where id = $1", [dms]);
    await owner.query("insert into reveals (campaign_id, page_id, id, from_audience, to_audience, by_id, seq) values ($1, $2, $3, 'dms', 'party', $4, 1)", [campaign, dms, randomUUID(), dm]);
    const pictured = await insertImage(owner, { campaign, createdBy: dm });
    await insertUse(owner, campaign, dms, pictured);
    await owner.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, 5000, 5000, 'Saltmere at dusk')", [campaign, dms, pictured]);
    await insertUse(owner, campaign, mine, await insertImage(owner, { campaign, owner: player }));
    await owner.query("delete from assets where id = $1", [await insertImage(owner, { campaign, createdBy: dm })]);
    const [first, second] = [randomUUID(), randomUUID()].sort();
    for (const id of [first!, second!]) await insertSecret(owner, { campaign, page: dms, id, audience: "party" });
    await owner.query("insert into secret_order_changes (campaign_id, page_id, first_id, second_id) values ($1, $2, $3, $4)", [campaign, dms, first, second]);
    await owner.query(
      "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, source_secret, label) values ($1, $2, $3, 'body', $4, 'Mira hid it.', 0, 4, $5, 'Mira Vell')",
      [dms, randomUUID(), campaign, mine, first],
    );
    await insertUse(owner, campaign, dms, pictured, first);
    await insertTrueValue(owner, { campaign, page: dms, part: "title", value: "The Old Harbor", audience: "party" });
    await insertTrueValue(owner, { campaign, page: dms, part: "status", value: "dead" });
    await owner.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'true_cover', $3, 0, 0, '')", [campaign, dms, pictured]);
    // A deleted secret's stamps, the DMs' and a Player's (M4C2-SEC-05).
    await owner.query("insert into secret_stamps (campaign_id, page_id, reader) values ($1, $2, null), ($1, $2, $3)", [campaign, dms, player]);
    await owner.query("insert into reader_cleanups (campaign_id, account_id) values ($1, $2)", [campaign, await insertAccount(owner)]);
    // A deleted secret's ID, kept for the page's life (docs/design/m5-coediting.md, section 1).
    await owner.query("insert into page_deleted_secrets (campaign_id, page_id, id, deleted_rev) values ($1, $2, $3, 1)", [campaign, dms, randomUUID()]);
  }
}

describe("no scope reads nothing", () => {
  test("a connection as the app's role with no settings, and one whose earlier transaction set them, read, change, delete and put in no campaign row", async () => {
    const world = await seed();
    await seedPages(world);
    const tables = await campaignTables();
    assert.deepEqual(tables, [
      "asset_uses",
      "assets",
      "campaign_invites",
      "campaign_members",
      "campaigns",
      "history_bytes",
      "image_bytes",
      "image_files_gone",
      "page_bytes",
      "page_deleted_secrets",
      "page_fields",
      "page_links",
      "page_owner_departures",
      "page_secrets",
      "page_true_values",
      "pages",
      "reader_cleanups",
      "reveals",
      "secret_order_changes",
      "secret_stamps",
    ]);
    const before = await Promise.all(tables.map(ownerCount));
    assert.ok(before.every((n) => n > 0), "every table holds rows to hide");
    for (const table of ["page_owner_departures", "page_bytes"]) {
      assert.deepEqual(await grantsOf(table), { select: true, insert: null, update: null, delete: false }, `${table} is read alone, and only a trigger writes it`);
    }
    // A change of history is put in whole and never changed, and only its triggers delete one or touch the totals (OPUS-25).
    assert.deepEqual(await grantsOf("reveals"), { select: true, insert: "campaign_id", update: null, delete: false });
    const insertable = await owner.query<{ name: string }>(
      `select a.attname as name from pg_attribute a where a.attrelid = 'public.reveals'::regclass and a.attnum > 0 and not a.attisdropped
          and has_column_privilege($1, a.attrelid, a.attnum, 'INSERT') order by 1`,
      [TEST_APP_ROLE],
    );
    assert.deepEqual(
      insertable.rows.map((r) => r.name),
      ["by_id", "campaign_id", "field_key", "from_audience", "from_readers", "id", "item", "page_id", "secret_id", "seq", "to_audience", "to_readers", "value_id"],
      "every column of a change but its time, which the database sets",
    );
    assert.deepEqual(await grantsOf("history_bytes"), { select: false, insert: null, update: null, delete: false });
    // A deleted secret's ID is put in whole by a store and never changed or deleted, its page's purge taking it
    // (docs/design/m5-coediting.md, section 1, D-261222-18).
    assert.deepEqual(await grantsOf("page_deleted_secrets"), { select: true, insert: "campaign_id", update: null, delete: false });
    // Only the cleanup's definers read or write an open cleanup.
    assert.deepEqual(await grantsOf("reader_cleanups"), { select: false, insert: null, update: null, delete: false });
    // A secret, a true value, an order change and a deleted secret's stamp keep their campaign, page and ID, a true value
    // its part and a stamp its reader, as inserted (docs/design/m4-audiences.md, Appendix B).
    const updatable = await owner.query<{ table: string; columns: string[] }>(
      `select c.relname as table, array_agg(a.attname::text order by a.attname) as columns
         from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
        where c.relname in ('page_secrets', 'page_true_values', 'secret_order_changes', 'secret_stamps') and c.relnamespace = 'public'::regnamespace
          and has_column_privilege($1, c.oid, a.attnum, 'UPDATE')
        group by 1 order by 1`,
      [TEST_APP_ROLE],
    );
    assert.deepEqual(updatable.rows, [
      { table: "page_secrets", columns: ["anchor", "at", "audience", "body", "place", "readers", "secret_rev", "updated_at", "ydoc", "ydoc_build_structs", "ydoc_id", "ydoc_structs"] },
      { table: "page_true_values", columns: ["audience", "keys", "readers", "updated_at", "value"] },
      { table: "secret_order_changes", columns: ["changed_at"] },
      { table: "secret_stamps", columns: ["stamped_at"] },
    ]);
    for (const table of ["page_secrets", "page_true_values", "secret_order_changes", "secret_stamps"]) {
      const grants = await grantsOf(table);
      assert.deepEqual([grants.select, grants.insert, grants.delete], [true, "campaign_id", true], `${table} is read, put in whole and deleted under its policies`);
    }
    // A link row moves between its page's body, secrets and true values, with the server's label and marks, and a save
    // drops a page's Yjs state with its old JSON, so milestone 4c's columns join the writes milestone 3 granted (Appendix B). A store
    // writes each document's history, struct counts and the secret action's revision (docs/design/m5-coediting.md,
    // section 1).
    const writable = await owner.query<{ table: string; privilege: string; columns: string[] }>(
      `select c.relname as table, p.privilege, array_agg(a.attname::text order by a.attname) as columns
         from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
         cross join (values ('INSERT'), ('UPDATE')) as p(privilege)
        where c.relname in ('pages', 'page_links') and c.relnamespace = 'public'::regnamespace
          and has_column_privilege($1, c.oid, a.attnum, p.privilege)
        group by 1, 2 order by 1, 2`,
      [TEST_APP_ROLE],
    );
    assert.deepEqual(writable.rows, [
      {
        table: "page_links",
        privilege: "INSERT",
        columns: ["campaign_id", "id", "label", "sentence", "sentence_at", "sentence_len", "sentence_marks", "source_page_id", "source_part", "source_secret", "source_value", "target_page_id"],
      },
      { table: "page_links", privilege: "UPDATE", columns: ["detached_at", "label", "sentence", "sentence_at", "sentence_len", "sentence_marks", "source_secret", "source_value"] },
      { table: "pages", privilege: "INSERT", columns: ["audience", "body", "campaign_id", "created_by", "id", "owner_id", "text_bytes", "title", "title_keys", "type"] },
      {
        table: "pages",
        privilege: "UPDATE",
        columns: [
          "audience",
          "body",
          "body_rev",
          "body_save",
          "body_ydoc",
          "readers",
          "secret_rev",
          "text_bytes",
          "title",
          "title_keys",
          "trashed_at",
          "trashed_by",
          "type",
          "updated_at",
          "ydoc_build_structs",
          "ydoc_id",
          "ydoc_structs",
        ],
      },
    ]);
    // An image is put in whole and never changed or deleted by the app's role, a use is put in and deleted whole, a
    // budget is read alone, and the queue is neither read nor written (docs/design/m4b-images.md, Appendix B).
    assert.deepEqual(await grantsOf("assets"), { select: true, insert: "campaign_id", update: null, delete: false });
    assert.deepEqual(await grantsOf("asset_uses"), { select: true, insert: "campaign_id", update: null, delete: true });
    assert.deepEqual(await grantsOf("image_bytes"), { select: true, insert: null, update: null, delete: false });
    assert.deepEqual(await grantsOf("image_files_gone"), { select: false, insert: null, update: null, delete: false });
    const columns = await owner.query<{ table: string; privilege: string; columns: string[] }>(
      `select c.relname as table, p.privilege, array_agg(a.attname::text order by a.attname) as columns
         from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
         cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) as p(privilege)
        where c.relname in ('assets', 'asset_uses', 'image_bytes', 'image_files_gone') and c.relnamespace = 'public'::regnamespace
          and has_column_privilege($1, c.oid, a.attnum, p.privilege)
        group by 1, 2 order by 1, 2`,
      [TEST_APP_ROLE],
    );
    assert.deepEqual(
      columns.rows,
      [
        // A cover's part, point and description go in with its row, and none of them is ever updated, so moving a cover
        // replaces its row (docs/design/m4b-covers.md, section 2).
        { table: "asset_uses", privilege: "INSERT", columns: ["asset_id", "campaign_id", "description", "focus_x", "focus_y", "page_id", "part", "source_secret"] },
        { table: "asset_uses", privilege: "SELECT", columns: ["asset_id", "campaign_id", "description", "focus_x", "focus_y", "page_id", "part", "source_secret"] },
        { table: "assets", privilege: "INSERT", columns: ["bytes", "campaign_id", "created_by", "height", "id", "owner_id", "phone", "pipeline", "sha256", "still", "width"] },
        {
          table: "assets",
          privilege: "SELECT",
          columns: ["bytes", "campaign_id", "created_at", "created_by", "height", "id", "owner_id", "phone", "pipeline", "sha256", "still", "unused_since", "uses", "width"],
        },
        { table: "image_bytes", privilege: "SELECT", columns: ["bytes", "campaign_id", "owner_id"] },
      ],
      "no column grant beyond Appendix B's: an image's counts, time and maker's time are the database's own",
    );
    const none = await untouched(tables);

    const client = await app.connect();
    try {
      assert.deepEqual(await touches(client, tables), none, "never set");
      await client.query("begin");
      await client.query("select set_config('hoard.account_id', $1, true), set_config('hoard.campaign_id', $2, true)", [world.a, world.one]);
      assert.equal((await client.query("select id from campaigns")).rowCount, 1, "the scope reads its campaign while the transaction lasts");
      assert.equal((await client.query("select id from pages")).rowCount, 1, "and its DM's page");
      await client.query("commit");
      assert.deepEqual(await touches(client, tables), none, "set by a transaction that has ended");
    } finally {
      client.release();
    }
    assert.deepEqual(await Promise.all(tables.map(ownerCount)), before, "every row is still there");
  });
});

describe("the actor boundary", () => {
  test("the role naming another account as the actor reads that account's campaign and members, and every account row, which the policies do not bound", async () => {
    const world = await seed();
    const read = await withTx(app, async (tx) => {
      await tx.query("select set_config('hoard.account_id', $1, true)", [world.b]);
      return {
        campaigns: (await tx.query<{ id: string }>("select id from campaigns")).rows.map((r) => r.id),
        members: (await tx.query<{ account_id: string }>("select account_id from campaign_members order by account_id")).rows.map((r) => r.account_id),
        users: (await tx.query<{ n: number }>("select count(*)::int as n from users")).rows[0]!.n,
      };
    });
    assert.deepEqual(read.campaigns, [world.two]);
    assert.deepEqual(read.members, [world.a, world.b].sort());
    assert.equal(read.users, await ownerCount("users"));
  });
});

describe("scopes", () => {
  test("campaign scope reads its campaign for a member, account scope the actor's campaigns, and the settings end with the transaction", async () => {
    const world = await seed();
    const one = await withScope(app, { account: world.c, campaign: world.one }, async (tx) => ({
      campaigns: (await tx.query("select id from campaigns")).rows,
      members: (await tx.query("select 1 from campaign_members")).rowCount,
      invites: (await tx.query("select 1 from campaign_invites")).rowCount,
    }));
    assert.deepEqual(one, { campaigns: [{ id: world.one }], members: 2, invites: 0 }, "a Viewer reads the campaign and its members, and no invite");

    const outsider = await withScope(app, { account: world.b, campaign: world.one }, async (tx) => (await tx.query("select 1 from campaigns union all select 1 from campaign_members")).rowCount);
    assert.equal(outsider, 0, "naming a campaign the actor is not in reads nothing");

    const account = await withScope(app, { account: world.a }, async (tx) => ({
      campaigns: (await tx.query<{ id: string }>("select id from campaigns")).rows.map((r) => r.id).sort(),
      invites: (await tx.query("select 1 from campaign_invites")).rowCount,
    }));
    assert.deepEqual(account, { campaigns: [world.one, world.two].sort(), invites: 0 });

    const dm = await withScope(app, { account: world.a, campaign: world.one }, async (tx) => (await tx.query("select 1 from campaign_invites")).rowCount);
    assert.equal(dm, 1, "a DM reads the campaign's invites");

    // One connection, so the read after the transaction is on the connection the scope was set on.
    const single = testPool({ connectionString: db.url, max: 1 });
    try {
      assert.equal(await withScope(single, { account: world.a, campaign: world.one }, async (tx) => (await tx.query("select 1 from campaigns")).rowCount), 1);
      assert.equal((await single.query("select 1 from campaigns union all select 1 from campaign_members")).rowCount, 0, "the next borrower reads nothing");
    } finally {
      await single.end();
    }
  });

  test("setScope() moves a transaction to another scope, and account scope clears the campaign", async () => {
    const world = await seed();
    const reads = await withScope(app, { account: world.a, campaign: world.one }, async (tx) => {
      const first = (await tx.query("select 1 from campaigns")).rowCount;
      await setScope(tx, { account: world.a });
      const second = (await tx.query("select 1 from campaigns")).rowCount;
      await setScope(tx, { account: world.b, campaign: world.two });
      const third = (await tx.query<{ id: string }>("select id from campaigns")).rows;
      return { first, second, third };
    });
    assert.deepEqual(reads, { first: 1, second: 2, third: [{ id: world.two }] });
  });

  test("setScope() clears a preview an earlier statement on the connection set, or one the transaction set before it (OPUS-12)", async () => {
    const world = await seed();
    const single = testPool({ connectionString: db.url, max: 1 });
    try {
      // For the session, as a value stored on the role would read, and then for the transaction alone.
      await single.query("select set_config('hoard.preview', 'party', false)");
      const reads = await withScope(single, { account: world.a, campaign: world.one }, async (tx) => {
        const first = (await tx.query<{ preview: string; role: string | null }>("select hoard_preview() as preview, hoard_viewer_role() as role")).rows[0];
        await tx.query("select set_config('hoard.preview', 'party', true)");
        await setScope(tx, { account: world.a, campaign: world.one });
        const second = (await tx.query<{ preview: string; role: string | null }>("select hoard_preview() as preview, hoard_viewer_role() as role")).rows[0];
        return { first, second };
      });
      assert.deepEqual(reads, { first: { preview: "", role: "dm" }, second: { preview: "", role: "dm" } });
    } finally {
      await single.end();
    }
  });

  test("a campaign that is not a UUID answers as a missing one before any statement, and the scope needs a transaction", async () => {
    let ran = false;
    await assert.rejects(
      withScope(app, { account: randomUUID(), campaign: "1 or 1=1" }, async () => (ran = true)),
      (err: unknown) => err instanceof HttpError && err.status === 404 && err.code === "not_found",
    );
    assert.equal(ran, false);
    await assert.rejects(withScope(app, { account: "nobody" }, async () => undefined), /a scope's account is a UUID/);
    await assert.rejects(setScope(app, { account: randomUUID() }), /needs a transaction from withTx/);
    await assert.rejects(lockCampaign(app, randomUUID()), /needs a transaction from withTx/);
    await assert.rejects(lockCampaignShared(app, randomUUID()), /needs a transaction from withTx/);
  });

  test("a Player or Viewer changes no row but deletes their own membership, and the column grants hold for a DM", async () => {
    const world = await seed();
    const rollback = new Error("roll back");
    const asMember = (account: string, campaign: string, fn: (tx: pg.PoolClient) => Promise<void>) =>
      withScope(app, { account, campaign }, async (tx) => {
        await fn(tx);
        throw rollback;
      }).catch((err: unknown) => {
        if (err !== rollback) throw err;
      });

    for (const [account, campaign] of [
      [world.a, world.two],
      [world.c, world.one],
    ] as const) {
      await asMember(account, campaign, async (tx) => {
        assert.equal((await tx.query("update campaigns set name = 'Mine now'")).rowCount, 0);
        assert.equal((await tx.query("update campaign_members set role = 'dm'")).rowCount, 0);
        assert.equal((await tx.query("delete from campaigns")).rowCount, 0);
        assert.equal((await tx.query("delete from campaign_members where account_id <> $1", [account])).rowCount, 0);
        assert.equal((await tx.query("delete from campaign_members where account_id = $1", [account])).rowCount, 1, "leaving");
      });
      await asMember(account, campaign, async (tx) => {
        await assert.rejects(tx.query("insert into campaign_invites (id, campaign_id, created_by, role, token_hash, max_uses, expires_at) values ($1, $2, $3, 'dm', $4, 1, now() + interval '1 day')", [randomUUID(), campaign, account, randomBytes(32)]), (err: { code?: string }) => err.code === NO_PRIVILEGE);
      });
    }

    await asMember(world.a, world.one, async (tx) => {
      assert.equal((await tx.query("update campaigns set name = 'Renamed'")).rowCount, 1, "a DM renames");
      for (const sql of ["update campaign_invites set role = 'dm'", "update campaign_invites set uses = 0", "update campaign_members set campaign_id = campaign_id", "update campaigns set created_by = null"]) {
        await tx.query("savepoint s");
        await assert.rejects(tx.query(sql), (err: { code?: string }) => err.code === NO_PRIVILEGE, sql);
        await tx.query("rollback to savepoint s");
      }
    });
  });
});

describe("creating a campaign", () => {
  test("the actor inserts the campaign and itself as its first DM without RETURNING, and reads it back after", async () => {
    const account = await insertAccount(owner);
    const id = randomUUID();
    const name = await withScope(app, { account }, async (tx) => {
      await setScope(tx, { account, campaign: id });
      await tx.query("savepoint s");
      await assert.rejects(tx.query("insert into campaigns (id, name, created_by) values ($1, 'New', $2) returning id", [id, account]), (err: { code?: string }) => err.code === NO_PRIVILEGE, "a returned row must pass the read policy");
      await tx.query("rollback to savepoint s");
      await tx.query("insert into campaigns (id, name, created_by) values ($1, 'New', $2)", [id, account]);
      assert.equal((await tx.query("select 1 from campaigns")).rowCount, 0, "unread until the member row exists");
      await tx.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [id, account]);
      return (await tx.query<{ name: string }>("select name from campaigns")).rows[0]?.name;
    });
    assert.equal(name, "New");
    const other = await insertAccount(owner);
    await assert.rejects(
      withScope(app, { account: other, campaign: id }, (tx) => tx.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [id, other])),
      (err: { code?: string }) => err.code === NO_PRIVILEGE,
      "only its creator claims a campaign",
    );
  });

  test("its creator cannot claim it once it has a member", async () => {
    const [creator, player] = [await insertAccount(owner), await insertAccount(owner)];
    const id = randomUUID();
    await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Taken', $2)", [id, creator]);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [id, player]);
    await assert.rejects(
      withScope(app, { account: creator, campaign: id }, (tx) => tx.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [id, creator])),
      (err: { code?: string }) => err.code === NO_PRIVILEGE,
    );
  });
});

describe("the campaign's lock", () => {
  test("is 64 bits of the SHA-256 of the campaign's name for it, the same key in SQL and for every holder", async () => {
    const id = randomUUID();
    const { rows } = await app.query<{ key: string }>("select hoard_campaign_lock($1)::text as key", [id]);
    assert.equal(rows[0]?.key, sha256(`raccoon-hoard campaign ${id}`).readBigInt64BE(0).toString());
  });

  test("a second holder waits for the first, as the trigger does, and another campaign's does not", async () => {
    const world = await seed();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    const first = withScope(app, { account: world.a, campaign: world.one }, async (tx) => {
      await lockCampaign(tx, world.one);
      locked();
      await held;
    });
    await holding;
    let lockedOne = false;
    const second = withScope(app, { account: world.a, campaign: world.one }, async (tx) => {
      await lockCampaign(tx, world.one);
      lockedOne = true;
    });
    let triggered = false;
    // The Viewer leaving fires campaign_keeps_a_dm, which takes the same lock.
    const leaving = withScope(app, { account: world.c, campaign: world.one }, async (tx) => {
      await tx.query("delete from campaign_members where account_id = $1", [world.c]);
      triggered = true;
    });
    try {
      await withScope(app, { account: world.b, campaign: world.two }, (tx) => lockCampaign(tx, world.two));
      await delay(200);
      assert.deepEqual({ lockedOne, triggered }, { lockedOne: false, triggered: false });
    } finally {
      release();
      await Promise.all([first, second, leaving]);
    }
    assert.deepEqual({ lockedOne, triggered }, { lockedOne: true, triggered: true });
  });

  test("in shared mode, page mutations hold it beside each other, while an exclusive holder, the trigger's included, waits for them and they for it (m3-pages.md, section 6)", async () => {
    const world = await seed();
    const asDm = (fn: (tx: pg.PoolClient) => Promise<unknown>) => withScope(app, { account: world.a, campaign: world.one }, fn);
    const [held, firstIn, secondIn] = [latch(), latch(), latch()];
    const first = asDm(async (tx) => {
      await lockCampaignShared(tx, world.one);
      firstIn.open();
      await held.wait;
    });
    const second = asDm(async (tx) => {
      await lockCampaignShared(tx, world.one);
      secondIn.open();
      await held.wait;
    });
    // Two shared holders at once: each is in before either lets go. Bounded, so a lock that is not shared fails rather than hangs.
    const bothIn = await Promise.race([Promise.all([firstIn.wait, secondIn.wait]).then(() => true), delay(5_000).then(() => false)]);
    if (!bothIn) held.open();
    assert.equal(bothIn, true, "both shared holders are in at once");

    let exclusive = false;
    const changing = asDm(async (tx) => {
      await lockCampaign(tx, world.one);
      exclusive = true;
    });
    let triggered = false;
    const leaving = withScope(app, { account: world.c, campaign: world.one }, async (tx) => {
      await tx.query("delete from campaign_members where account_id = $1", [world.c]);
      triggered = true;
    });
    try {
      await delay(200);
      assert.deepEqual({ exclusive, triggered }, { exclusive: false, triggered: false }, "the exclusive holders wait for the shared ones");
    } finally {
      held.open();
      await Promise.all([first, second, changing, leaving]);
    }
    assert.deepEqual({ exclusive, triggered }, { exclusive: true, triggered: true });

    const [hold, locked] = [latch(), latch()];
    const owning = asDm(async (tx) => {
      await lockCampaign(tx, world.one);
      locked.open();
      await hold.wait;
    });
    await locked.wait;
    let shared = false;
    const mutation = asDm(async (tx) => {
      await lockCampaignShared(tx, world.one);
      shared = true;
    });
    try {
      await withScope(app, { account: world.b, campaign: world.two }, (tx) => lockCampaignShared(tx, world.two));
      await delay(200);
      assert.equal(shared, false, "a shared holder waits for the exclusive one, and another campaign's does not");
    } finally {
      hold.open();
      await Promise.all([owning, mutation]);
    }
    assert.equal(shared, true);
  });
});

describe("campaign_keeps_a_dm", () => {
  test("refuses the last DM stepping down or leaving, lets one of two step down, and lets the campaign be deleted", async () => {
    const world = await seed();
    const asDm = (fn: (tx: pg.PoolClient) => Promise<unknown>) => withScope(app, { account: world.a, campaign: world.one }, fn);
    const lastDm = (err: { code?: string; constraint?: string }) => err.code === CHECK && err.constraint === "campaign_keeps_a_dm";
    await assert.rejects(asDm((tx) => tx.query("update campaign_members set role = 'player' where account_id = $1", [world.a])), lastDm);
    await assert.rejects(asDm((tx) => tx.query("delete from campaign_members where account_id = $1", [world.a])), lastDm);
    await asDm((tx) => tx.query("update campaign_members set role = 'dm' where account_id = $1", [world.c]));
    await asDm((tx) => tx.query("update campaign_members set role = 'player' where account_id = $1", [world.a]));
    await withScope(app, { account: world.c, campaign: world.one }, (tx) => tx.query("delete from campaigns"));
    for (const table of ["campaign_members", "campaign_invites"]) {
      assert.equal((await owner.query(`select 1 from ${table} where campaign_id = $1`, [world.one])).rowCount, 0, table);
    }
  });

  test("runs for campaign_members alone: the app's role cannot attach its function to a temporary copy, and the function refuses one the owner attaches (docs/design/m3-pages.md, As built)", async () => {
    const world = await seed();
    const members = async () => (await owner.query("select account_id, role from campaign_members where campaign_id = $1 order by account_id", [world.one])).rows;
    const before = await members();
    const appClient = await app.connect();
    try {
      await appClient.query("create temporary table spoof as select * from public.campaign_members with no data");
      await assert.rejects(appClient.query("create trigger spoof_keeps after delete on spoof for each row execute function public.hoard_keep_a_dm()"), (err: unknown) => refusalOf(err) === "no privilege");
    } finally {
      // Destroyed rather than returned, so its temporary table goes with it.
      appClient.release(true);
    }
    const ownerClient = await owner.connect();
    try {
      await ownerClient.query("create temporary table spoof as select * from public.campaign_members with no data");
      await ownerClient.query("create trigger spoof_keeps after delete or update of role on spoof for each row execute function public.hoard_keep_a_dm()");
      await ownerClient.query("insert into spoof (campaign_id, account_id, role) values ($1, $2, 'dm')", [world.one, world.a]);
      await assert.rejects(ownerClient.query("delete from spoof"), (err: { code?: string; message?: string }) => err.code === NO_PRIVILEGE && /runs only as the trigger on campaign_members/.test(err.message ?? ""));
    } finally {
      ownerClient.release(true);
    }
    assert.deepEqual(await members(), before);
  });
});

describe("the functions that let a non-member in", () => {
  type Joined = { invite_id: string; member_role: string; joined: boolean };

  async function asActor<T>(account: string | null, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
    return account === null ? withTx(app, fn) : withScope(app, { account }, fn);
  }

  test("the preview shows a live invite by its link or its unexpired code, with its maker's name and the actor's own role", async () => {
    const world = await seed();
    const outsider = await insertAccount(owner);
    const preview = (account: string | null, hash: Buffer, byCode: boolean) =>
      asActor(account, async (tx) => (await tx.query("select id, campaign_id, campaign_name, role, invited_by, max_uses, member_role from hoard_invite_preview($1, $2)", [hash, byCode])).rows);
    const row = { campaign_id: world.one, campaign_name: "One", role: "player", invited_by: "Bree", max_uses: 6 };
    const [byLink] = await preview(null, sha256(world.links[world.one]!), false);
    assert.deepEqual({ ...byLink, id: undefined }, { ...row, id: undefined, member_role: null }, "signed out");
    assert.deepEqual((await preview(world.c, sha256(world.codes[world.one]!), true)).map((r) => r.member_role), ["viewer"]);
    assert.equal((await preview(outsider, sha256(world.links[world.one]!), true)).length, 0, "a link's hash is no code");
    assert.equal((await preview(outsider, sha256(world.codes[world.one]!), false)).length, 0, "a code's hash is no link");
    await owner.query("update campaign_invites set code_expires_at = now() - interval '1 second' where campaign_id = $1", [world.one]);
    assert.equal((await preview(outsider, sha256(world.codes[world.one]!), true)).length, 0, "an expired code");
    assert.equal((await preview(outsider, sha256(world.links[world.one]!), false)).length, 1, "its link still works");
    await owner.query("update campaigns set archived_at = now() where id = $1", [world.one]);
    assert.equal((await preview(outsider, sha256(world.links[world.one]!), false)).length, 0, "an archived campaign");
  });

  test("redeeming joins with the invite's role, keeps a member's role without spending a use, and refuses past the cap or for another campaign", async () => {
    const world = await seed();
    const redeem = (account: string | null, campaign: string, cap = 50, hash = sha256(world.links[world.one]!), byCode = false) =>
      asActor(account, async (tx) => (await tx.query<Joined>("select * from hoard_redeem_invite($1, $2, $3, $4)", [hash, byCode, campaign, cap])).rows);
    const uses = async () => (await owner.query<{ uses: number }>("select uses from campaign_invites where campaign_id = $1", [world.one])).rows[0]?.uses;
    const joiner = await insertAccount(owner);

    assert.deepEqual(await redeem(null, world.one), [], "no actor");
    assert.deepEqual(await redeem(joiner, world.two), [], "another campaign than the invite's");
    await assert.rejects(redeem(joiner, world.one, 2), (err: { code?: string; constraint?: string }) => err.code === CHECK && err.constraint === "campaign_full");
    const [joined] = await redeem(joiner, world.one);
    assert.deepEqual({ ...joined, invite_id: undefined }, { invite_id: undefined, member_role: "player", joined: true });
    assert.equal(await uses(), 1);
    assert.deepEqual(
      (await redeem(world.c, world.one, 50, sha256(world.codes[world.one]!), true)).map((r) => [r.member_role, r.joined]),
      [["viewer", false]],
      "a member keeps their role",
    );
    assert.equal(await uses(), 1, "and spends nothing");
    await owner.query("update campaign_invites set uses = max_uses where campaign_id = $1", [world.one]);
    assert.deepEqual(await redeem(await insertAccount(owner), world.one), [], "used up");
  });

  test("two joins at an invite's last use make one member", async () => {
    const world = await seed();
    await owner.query("update campaign_invites set uses = max_uses - 1 where campaign_id = $1", [world.one]);
    const joiners = [await insertAccount(owner), await insertAccount(owner)];
    const results = await Promise.all(
      joiners.map((account) => withScope(app, { account }, async (tx) => (await tx.query<Joined>("select * from hoard_redeem_invite($1, false, $2, 50)", [sha256(world.links[world.one]!), world.one])).rows.length)),
    );
    assert.deepEqual(results.sort(), [0, 1]);
  });

  test("two sign-up links at their invite's last use make one member", async () => {
    const world = await seed();
    const invite = (await owner.query<{ id: string }>("select id from campaign_invites where campaign_id = $1", [world.one])).rows[0]!.id;
    await owner.query("update campaign_invites set uses = max_uses - 1 where id = $1", [invite]);
    const links = [randomBytes(32), randomBytes(32)];
    for (const link of links) {
      await owner.query("insert into email_tokens (token_hash, purpose, email, campaign_invite_id, expires_at) values ($1, 'signup', $2, $3, now() + interval '1 day')", [sha256(link), `${randomUUID()}@example.com`, invite]);
    }
    const accounts = [await insertAccount(owner), await insertAccount(owner)];
    const results = await Promise.all(
      accounts.map((account, i) => withScope(app, { account }, async (tx) => (await tx.query<Joined>("select * from hoard_redeem_signup_invite($1, 50)", [sha256(links[i]!)])).rows.length)),
    );
    assert.deepEqual(results.sort(), [0, 1]);
  });

  test("a sign-up link redeems the campaign invite it carries, and the invite's liveness and the cleanup read past the policies", async () => {
    const world = await seed();
    const invite = (await owner.query<{ id: string }>("select id from campaign_invites where campaign_id = $1", [world.one])).rows[0]!.id;
    const link = randomBytes(32);
    await owner.query("insert into email_tokens (token_hash, purpose, email, campaign_invite_id, expires_at) values ($1, 'signup', 'new@example.com', $2, now() + interval '1 day')", [sha256(link), invite]);
    const fresh = await insertAccount(owner);
    const joined = await withScope(app, { account: fresh }, async (tx) => (await tx.query<Joined>("select * from hoard_redeem_signup_invite($1, 50)", [sha256(link)])).rows);
    assert.deepEqual(joined, [{ invite_id: invite, member_role: "player", joined: true }]);
    assert.deepEqual(await withScope(app, { account: fresh }, async (tx) => (await tx.query("select * from hoard_redeem_signup_invite($1, 50)", [randomBytes(32)])).rows), []);

    const live = async () => (await app.query<{ live: boolean }>("select hoard_invite_live($1) as live", [invite])).rows[0]?.live;
    assert.equal(await live(), true);
    await owner.query("update campaign_invites set revoked_at = now() - interval '8 days' where id = $1", [invite]);
    assert.equal(await live(), false);
    const pruned = (await app.query<{ n: string }>("select hoard_prune_campaign_invites() as n")).rows[0]?.n;
    assert.ok(Number(pruned) >= 1);
    assert.equal((await owner.query("select 1 from campaign_invites where id = $1", [invite])).rowCount, 0);
    assert.equal((await owner.query("select 1 from campaign_invites where campaign_id = $1", [world.two])).rowCount, 1, "a live invite stays");
  });

  test("the steps they share cannot be called by the app's role", async () => {
    await assert.rejects(app.query("select * from hoard_join_campaign($1, $2, 50)", [randomUUID(), randomUUID()]), (err: { code?: string }) => err.code === NO_PRIVILEGE);
  });
});
