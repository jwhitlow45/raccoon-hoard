import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { withTx } from "../auth/tx.ts";
import { insertAccount, insertImage, insertPage, insertSecret, insertTrueValue, insertUse, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { type Scope, withScope } from "./scope.ts";

/**
 * The database refuses a write in a preview (docs/design/m4-audiences.md,
 * Follow-ups after milestone 4c, PREVIEW-WRITE-POLICIES). The routes refuse
 * one already: the preview hook answers a write route `400 previewing`, and a
 * previewed read runs in a transaction begun read only. These tests set
 * `hoard.preview` in a transaction that can write, as no route does, so they
 * show that the policies and the definers refuse it on their own. Each write
 * is tried once with no preview too, where it must pass, so a refusal in a
 * preview is the preview's and not a seed the policies never let through.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest();

/**
 * The tables the app's role writes without row-level security, which no
 * preview's policy can reach. They hold accounts, sessions and the
 * server's own rows, never a campaign's. A previewed request's session
 * refresh writes `auth_sessions` before its read-only transaction begins,
 * with no preview set.
 */
const ACCOUNT_TABLES = ["auth_sessions", "email_tokens", "rate_events", "server_settings", "signup_invites", "users"];

/** How Postgres writes the helper as the first condition of a policy's `using` or `with check`. */
const FIRST = "(( SELECT hoard_no_preview() AS hoard_no_preview) AND ";

/** Write policies that may run in a preview, each with its reason. None may. */
const POLICIES_WITHOUT: Readonly<Record<string, string>> = {};

/**
 * Every definer whose body writes, locks rows for a write or calls one that
 * does. Each must refuse in a preview. A trigger function writes only in
 * the wake of a write a policy or one of these let through, and the app's
 * role cannot call one, so none is here.
 */
const WRITING_DEFINERS = [
  "hoard_files_moved",
  "hoard_free_seat",
  "hoard_join_campaign",
  "hoard_keep_image",
  "hoard_lock_images",
  "hoard_prune_campaign_invites",
  "hoard_purge_campaign",
  "hoard_redeem_invite",
  "hoard_redeem_signup_invite",
  "hoard_sweep_images",
];
const WRITES = /\b(insert\s+into|update\s+[\w.]+(\s+\w+)?\s+set|delete\s+from|merge\s+into|truncate|for\s+(no\s+key\s+)?update|for\s+share)\b/i;

type World = {
  dm: string;
  player: string;
  departed: string;
  joiner: string;
  one: string;
  fresh: string;
  departure: string;
  invite: string;
  link: Buffer;
  signupLink: Buffer;
  image: string;
  unused: string;
};
let w: World;

/**
 * Campaign One, with a DM and a Player, a departed member whose seat is
 * held, a live invite and one expired long ago, a sign-up link that carries
 * the live one, and a DM page the party reads with a row in every content
 * table: so in a preview of the party or of the Player, which reads that
 * page, a policy that read the actor alone would let the DM write it. Also
 * a DM page only the DMs read, which a DM inserts as one, a page in the
 * trash 31 days, an unused image, one unused for three days, and a queued
 * folder, so each job has work to do. Campaign Fresh is the DM's and has no
 * members yet, so the DM may claim it.
 */
async function seed(): Promise<World> {
  const [dm, player, departed, joiner] = [await insertAccount(owner), await insertAccount(owner), await insertAccount(owner), await insertAccount(owner)];
  const [one, fresh, departure, invite] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $3), ($2, 'Fresh', $3)", [one, fresh, dm]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'player')", [one, dm, player]);
  await owner.query("insert into page_owner_departures (campaign_id, account_id, id) values ($1, $2, $3)", [one, departed, departure]);
  const [link, signupLink] = [randomBytes(32), randomBytes(32)];
  await owner.query(
    `insert into campaign_invites (id, campaign_id, created_by, role, token_hash, max_uses, expires_at)
     values ($1, $2, $3, 'player', $4, 6, now() + interval '7 days'), ($5, $2, $3, 'player', $6, 1, now() - interval '8 days')`,
    [invite, one, dm, sha256(link), randomUUID(), sha256(randomBytes(32))],
  );
  await owner.query("insert into email_tokens (token_hash, purpose, email, campaign_invite_id, expires_at) values ($1, 'signup', $2, $3, now() + interval '1 day')", [
    sha256(signupLink),
    `${randomUUID()}@example.com`,
    invite,
  ]);

  const page = await insertPage(owner, { campaign: one, audience: "party", createdBy: dm });
  await insertPage(owner, { campaign: one, createdBy: dm });
  await insertPage(owner, { campaign: one, createdBy: dm, trashedAt: new Date(Date.now() - 31 * 86_400_000) });
  await owner.query(`insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '"alive"')`, [one, page]);
  await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', null, 'Met them at the docks.', 0, 3)", [
    page,
    randomUUID(),
    one,
  ]);
  await owner.query("insert into reveals (campaign_id, page_id, id, from_audience, to_audience, by_id, seq) values ($1, $2, $3, 'dms', 'party', $4, 1)", [one, page, randomUUID(), dm]);
  const [first, second] = [randomUUID(), randomUUID()].sort();
  await insertSecret(owner, { campaign: one, page, id: first, audience: "party" });
  await insertSecret(owner, { campaign: one, page, id: second, audience: "party", place: 1 });
  await owner.query("insert into secret_order_changes (campaign_id, page_id, first_id, second_id) values ($1, $2, $3, $4)", [one, page, first, second]);
  await insertTrueValue(owner, { campaign: one, page, part: "title", value: "Mira Vell", audience: "party" });
  await owner.query("insert into secret_stamps (campaign_id, page_id, reader) values ($1, $2, null), ($1, $2, $3)", [one, page, player]);

  const image = await insertImage(owner, { campaign: one, createdBy: dm });
  await insertUse(owner, one, page, image);
  const unused = await insertImage(owner, { campaign: one, createdBy: dm });
  const stale = await insertImage(owner, { campaign: one, createdBy: dm });
  await owner.query("update assets set unused_since = now() - interval '3 days' where id = $1", [stale]);
  await owner.query("insert into image_files_gone (campaign_id, id, pipeline, phone) values ($1, null, null, null)", [one]);
  return { dm, player, departed, joiner, one, fresh, departure, invite, link, signupLink, image, unused };
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url, max: 2 });
  w = await seed();
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

/** The rows `sql` touched, or its refusal (`refusalOf()`) or SQLSTATE, in a savepoint it rolls back. */
async function attempt(tx: pg.PoolClient, sql: string, values: unknown[]): Promise<number | string> {
  await tx.query("savepoint attempt");
  try {
    return (await tx.query(sql, values)).rowCount ?? 0;
  } catch (err) {
    return refusalOf(err) ?? (err as { code?: string }).code ?? String(err);
  } finally {
    await tx.query("rollback to savepoint attempt");
  }
}

/**
 * Runs `fn` as the app's role with `scope` set as a route sets it, or none
 * as the jobs run, and then `hoard.preview` set to `preview` for the rest
 * of the transaction, as only setPreview() sets it, but in a transaction
 * that can write. Outside any savepoint, so a savepoint's rollback keeps it.
 */
async function as<T>(scope: Scope | null, preview: string, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const run = async (tx: pg.PoolClient) => {
    await tx.query("select set_config('hoard.preview', $1, true)", [preview]);
    return fn(tx);
  };
  return scope ? withScope(app, scope, run) : withTx(app, run);
}

describe("a preview writes nothing, whatever path a statement takes", () => {
  test("every write policy starts with hoard_no_preview(), a function the app's role executes with its own rights, and every definer that writes, or calls one that does, names it", async () => {
    const { rows } = await owner.query<{ table: string; policy: string; cmd: string; qual: string | null; check: string | null }>(
      "select tablename as table, policyname as policy, cmd, qual, with_check as check from pg_policies where schemaname = 'public' and cmd <> 'SELECT' order by 1, 2",
    );
    assert.ok(["campaigns_change", "members_first_dm", "pages_change", "reveals_make", "stamps_delete", "uses_make"].every((name) => rows.some((r) => r.policy === name)), "the write policies of every table");
    for (const name of Object.keys(POLICIES_WITHOUT)) assert.ok(rows.some((r) => r.policy === name), `${name} is a write policy`);
    for (const r of rows) {
      // A policy for all commands would bind reads too, so each write policy names one.
      assert.ok(["INSERT", "UPDATE", "DELETE"].includes(r.cmd), `${r.policy} names one command`);
      if (Object.hasOwn(POLICIES_WITHOUT, r.policy)) continue;
      // An update policy with no check of its own checks the new row with its `using`.
      const parts = r.cmd === "INSERT" ? [r.check] : r.cmd === "UPDATE" ? [r.qual, r.check ?? r.qual] : [r.qual];
      for (const text of parts) assert.ok(text?.startsWith(FIRST), `${r.policy} starts with the helper: ${text}`);
    }

    const helper = await owner.query<{ definer: boolean; app: boolean }>("select prosecdef as definer, has_function_privilege($1, oid, 'EXECUTE') as app from pg_proc where proname = 'hoard_no_preview'", [TEST_APP_ROLE]);
    assert.deepEqual(helper.rows, [{ definer: false, app: true }], "it reads a setting alone, so it needs no owner's rights");

    const definers = await owner.query<{ name: string; source: string }>(
      "select p.proname as name, p.prosrc as source from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.prorettype <> 'trigger'::regtype order by 1",
    );
    const writers = new Set(definers.rows.filter((f) => WRITES.test(f.source)).map((f) => f.name));
    for (let grew = true; grew; ) {
      grew = false;
      for (const f of definers.rows) {
        if (writers.has(f.name) || ![...writers].some((name) => f.source.includes(`${name}(`))) continue;
        writers.add(f.name);
        grew = true;
      }
    }
    assert.deepEqual([...writers].sort(), WRITING_DEFINERS, "the definers that write, or call one that does");
    for (const f of definers.rows) if (writers.has(f.name)) assert.ok(f.source.includes("public.hoard_no_preview()"), `${f.name} refuses in a preview`);
  });

  test("as the app's role in a preview of the party or of a Player, every table with row-level security refuses an insert and touches no row by an update or a delete, each of which passes with no preview", async () => {
    type Grants = { table: string; rls: boolean; columns: string[]; insert: string[]; update: string[]; delete: boolean };
    const { rows } = await owner.query<Grants>(
      `select c.relname as table, c.relrowsecurity as rls, array_agg(a.attname::text order by a.attnum) as columns,
              coalesce(array_agg(a.attname::text order by a.attnum) filter (where has_column_privilege($1, c.oid, a.attnum, 'INSERT')), '{}') as insert,
              coalesce(array_agg(a.attname::text order by a.attnum) filter (where has_column_privilege($1, c.oid, a.attnum, 'UPDATE')), '{}') as update,
              has_table_privilege($1, c.oid, 'DELETE') as delete
         from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
        where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
        group by c.oid, c.relname, c.relrowsecurity order by 1`,
      [TEST_APP_ROLE],
    );
    const writes = (t: Grants) => t.insert.length > 0 || t.update.length > 0 || t.delete;
    assert.deepEqual(rows.filter((t) => writes(t) && !t.rls).map((t) => t.table), ACCOUNT_TABLES, "the tables written outside row-level security");
    const tables = rows.filter((t) => t.rls);
    assert.ok(tables.some((t) => t.table === "pages") && tables.some((t) => t.table === "secret_stamps"), "the campaign tables");

    const one: Scope = { account: w.dm, campaign: w.one };
    const previews = ["party", w.player];
    const inOne = (table: string) => (table === "campaigns" ? "id = $1" : "campaign_id = $1");
    const tried: string[] = [];
    for (const t of tables) {
      const [first] = t.columns as [string];
      for (const command of ["insert", "update", "delete"] as const) {
        const granted = command === "insert" ? t.insert.length > 0 : command === "update" ? t.update.length > 0 : t.delete;
        if (!granted) {
          const sql = command === "insert" ? `insert into ${t.table} default values` : command === "update" ? `update ${t.table} set ${first} = ${first} where false` : `delete from ${t.table} where false`;
          for (const preview of previews) assert.equal(await as(one, preview, (tx) => attempt(tx, sql, [])), "no privilege", `${t.table} ${command}`);
          continue;
        }
        let scope = one;
        let sql: string;
        let values: unknown[] = [w.one];
        if (command === "insert" && t.table === "campaign_members") {
          // A campaign's first DM claims it, which only its maker can, before it has a member.
          scope = { account: w.dm, campaign: w.fresh };
          sql = "insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')";
          values = [w.fresh, w.dm];
        } else if (command === "insert") {
          // A copy of a row the DM wrote, which the policy lets through and the row's key then refuses. A DM's page goes in
          // only as `dms`, so the copy is of one.
          const where = `${inOne(t.table)}${t.table === "pages" ? " and audience = 'dms' and trashed_at is null" : ""}`;
          const row = (await owner.query<{ row: unknown }>(`select to_jsonb(t) as row from ${t.table} t where ${where} limit 1`, [w.one])).rows[0]?.row;
          assert.ok(row, `${t.table} has a row in One to copy`);
          const columns = t.insert.join(", ");
          sql = `insert into ${t.table} (${columns}) select ${columns} from jsonb_populate_record(null::${t.table}, $1)`;
          values = [row];
        } else if (command === "update") {
          const [column] = t.update as [string];
          sql = `update ${t.table} set ${column} = ${column} where ${inOne(t.table)}`;
        } else {
          // A campaign keeps a DM, so only the Player leaves.
          sql = `delete from ${t.table} where ${inOne(t.table)}${t.table === "campaign_members" ? " and role <> 'dm'" : ""}`;
        }
        const none = await as(scope, "", (tx) => attempt(tx, sql, values));
        if (command === "insert") assert.ok(none === 1 || none === "23505", `${t.table} ${command} with no preview: ${none}`);
        else assert.ok(typeof none === "number" && none > 0, `${t.table} ${command} with no preview: ${none}`);
        for (const preview of previews) {
          const answer = await as(scope, preview, (tx) => attempt(tx, sql, values));
          assert.equal(answer, command === "insert" ? "refused" : 0, `${t.table} ${command} in a preview of ${preview === "party" ? "the party" : "the Player"}`);
        }
        tried.push(`${t.table} ${command}`);
      }
    }
    assert.ok(tried.includes("campaign_members insert") && tried.includes("asset_uses delete") && tried.includes("reveals insert"), tried.join(", "));
  });

  test("in a preview every definer that writes does nothing, and with no preview each does its work", async () => {
    const one: Scope = { account: w.dm, campaign: w.one };
    const joiner: Scope = { account: w.joiner };
    const joined = (rows: Array<Record<string, unknown>>) => rows.length === 1 && rows[0]?.joined === true;
    const calls: Array<{ name: string; scope: Scope | null; sql: string; values: unknown[]; did: (rows: Array<Record<string, unknown>>) => boolean }> = [
      { name: "hoard_free_seat", scope: one, sql: "select hoard_free_seat($1) as v", values: [w.departure], did: (r) => r[0]?.v === w.departed },
      { name: "hoard_keep_image", scope: one, sql: "select hoard_keep_image($1) as v", values: [w.unused], did: (r) => r[0]?.v === true },
      { name: "hoard_lock_images", scope: one, sql: "select hoard_lock_images($1::uuid[]) as v", values: [[w.image, w.unused]], did: (r) => r[0]?.v === 2 },
      { name: "hoard_redeem_invite", scope: joiner, sql: "select * from hoard_redeem_invite($1, false, $2, 50)", values: [sha256(w.link), w.one], did: joined },
      { name: "hoard_redeem_signup_invite", scope: joiner, sql: "select * from hoard_redeem_signup_invite($1, 50)", values: [sha256(w.signupLink)], did: joined },
      { name: "hoard_prune_campaign_invites", scope: null, sql: "select hoard_prune_campaign_invites() as v", values: [], did: (r) => Number(r[0]?.v) === 1 },
      { name: "hoard_sweep_images", scope: null, sql: "select * from hoard_sweep_images($1)", values: [w.one], did: (r) => r.length === 1 },
      { name: "hoard_files_moved", scope: null, sql: "select hoard_files_moved($1, null) as v", values: [w.one], did: (r) => r[0]?.v === 1 },
      { name: "hoard_purge_campaign", scope: null, sql: "select * from hoard_purge_campaign($1)", values: [w.one], did: (r) => r.length === 1 && Number(r[0]?.pages_deleted) === 1 },
    ];
    const rowsOf = async (tx: pg.PoolClient, sql: string, values: unknown[]) => {
      await tx.query("savepoint attempt");
      try {
        return (await tx.query<Record<string, unknown>>(sql, values)).rows;
      } finally {
        await tx.query("rollback to savepoint attempt");
      }
    };
    for (const c of calls) {
      assert.ok(c.did(await as(c.scope, "", (tx) => rowsOf(tx, c.sql, c.values))), `${c.name} with no preview`);
      for (const preview of ["party", w.player]) assert.ok(!c.did(await as(c.scope, preview, (tx) => rowsOf(tx, c.sql, c.values))), `${c.name} in a preview of ${preview}`);
    }

    // The app's role cannot call hoard_join_campaign(), so its own guard is read as the owner, as the redeems call it.
    const client = await owner.connect();
    try {
      const join = async (preview: string) => {
        await client.query("begin");
        try {
          await client.query("select set_config('hoard.account_id', $1, true), set_config('hoard.preview', $2, true)", [w.joiner, preview]);
          return (await client.query<Record<string, unknown>>("select * from hoard_join_campaign($1, $2, 50)", [w.invite, w.one])).rows;
        } finally {
          await client.query("rollback");
        }
      };
      assert.ok(joined(await join("")), "hoard_join_campaign with no preview");
      for (const preview of ["party", w.player]) assert.deepEqual(await join(preview), [], `hoard_join_campaign in a preview of ${preview}`);
    } finally {
      client.release();
    }

    assert.deepEqual([...calls.map((c) => c.name), "hoard_join_campaign"].sort(), WRITING_DEFINERS, "every definer that writes");
  });
});
