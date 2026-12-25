import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { withTx } from "../auth/tx.ts";
import { insertAccount, insertImage, insertPage, insertSecret, insertTrueValue, insertUse, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { type Scope, withScope } from "./scope.ts";

/**
 * The database refuses a write to a campaign's rows in a preview
 * (docs/design/m4-audiences.md, Follow-ups after milestone 4c,
 * PREVIEW-WRITE-POLICIES): every write through a policy, a definer or an
 * account's deletion. The routes refuse one already: the preview hook
 * answers a write route `400 previewing`, and a previewed read runs in a
 * transaction begun read only. These tests set `hoard.preview` in a
 * transaction that can write, as no route does, so they show that the
 * database refuses it on its own. Each write is tried once with no preview
 * too, where it must pass, so a refusal in a preview is the preview's and
 * not a seed the policies never let through. They read the `public` schema
 * alone.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest();

/**
 * The tables the app's role writes without row-level security. No policy
 * binds them, so they take writes in a preview, the named exception to the
 * rule. They hold accounts, sessions, the sign-in provider's links and
 * trips, and the server's own rows. Only `users` reaches a campaign's rows,
 * through its foreign keys' actions when an account is deleted, which
 * hoard_account_gone() refuses in a preview. No route that writes one runs
 * in a preview: each answers `400 previewing` first, on a server with email
 * or a sign-in provider and on one without (server/http/routes.itest.ts). A
 * previewed request's session refresh writes `auth_sessions` before its
 * read-only transaction begins, with no preview set.
 */
const ACCOUNT_TABLES = ["auth_sessions", "email_tokens", "rate_events", "server_settings", "signup_invites", "sso_flows", "sso_identities", "sso_proofs", "users"];

/** How Postgres writes the helper as the first condition of a policy's `using` or `with check`. */
const FIRST = "(( SELECT hoard_no_preview() AS hoard_no_preview) AND ";

/** Write policies that may run in a preview, each with its reason. None may. */
const POLICIES_WITHOUT: Readonly<Record<string, string>> = {};

/**
 * Every definer in `public` but the trigger functions, by its full signature,
 * on one of two lists, so a new one fails here until it is placed. Those
 * that write, lock rows for a write or call one that does must refuse in a
 * preview. Those that only read need not. The app's role cannot call a
 * trigger function, and a row trigger on a campaign table keeps a write
 * only for a row that a policy, a definer or an account's deletion let
 * through.
 */
const WRITING_DEFINERS = [
  "hoard_clean_readers(uuid,uuid)",
  "hoard_files_moved(uuid,uuid[])",
  "hoard_forget_account()",
  "hoard_free_seat(uuid)",
  "hoard_join_campaign(uuid,uuid,integer)",
  "hoard_keep_image(uuid)",
  "hoard_lock_images(uuid[])",
  "hoard_prune_campaign_invites()",
  "hoard_purge_campaign(uuid)",
  "hoard_redeem_invite(bytea,boolean,uuid,integer)",
  "hoard_redeem_signup_invite(bytea,integer)",
  "hoard_sweep_images(uuid)",
];
const READING_DEFINERS = [
  "hoard_campaign_rows(uuid[])",
  "hoard_campaign_unclaimed(uuid)",
  "hoard_can_write()",
  "hoard_files_gone(uuid)",
  "hoard_held_seats()",
  "hoard_history_trimmed()",
  "hoard_image_in_budget(uuid,uuid)",
  "hoard_image_rows(uuid,uuid[])",
  "hoard_invite_live(uuid)",
  "hoard_invite_preview(bytea,boolean)",
  "hoard_named_campaigns(uuid)",
  "hoard_open_reader_cleanups()",
  "hoard_owns_only_me()",
  "hoard_purge_due()",
  "hoard_role(uuid)",
  "hoard_secrets_within_cap()",
  "hoard_signup_invite_preview(bytea)",
  "hoard_viewer_id()",
  "hoard_viewer_role()",
];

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
  await owner.query("insert into page_deleted_secrets (campaign_id, page_id, id, deleted_rev) values ($1, $2, $3, 1)", [one, page, randomUUID()]);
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

describe("in a preview the database writes no campaign row, through a policy, a definer or an account's deletion", () => {
  test("every write policy starts with hoard_no_preview(), a function the app's role executes with its own rights, and every definer is listed as one that writes, which names it, or as one that only reads", async () => {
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

    // An aggregate has no text pg_get_functiondef() can give.
    const { rows: functions } = await owner.query<{ signature: string; name: string; definer: boolean; volatile: boolean; text: string }>(
      `select p.oid::regprocedure::text as signature, p.proname as name, p.prosecdef as definer, p.provolatile = 'v' as volatile,
              pg_get_functiondef(p.oid) as text
         from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind <> 'a' and p.prorettype <> 'trigger'::regtype order by 1`,
    );
    const definers = functions.filter((f) => f.definer);
    assert.deepEqual(definers.map((f) => f.signature).sort(), [...WRITING_DEFINERS, ...READING_DEFINERS].sort(), "every definer on one list, once");
    for (const f of definers) if (WRITING_DEFINERS.includes(f.signature)) assert.ok(f.text.includes("public.hoard_no_preview()"), `${f.signature} refuses in a preview`);

    // A second check, from Postgres's own marks. A function not marked volatile cannot write itself, only through a
    // volatile function it calls, so no definer on the read list may be volatile or call a volatile function in `public`.
    // The calls are found in each function's text, which proves nothing alone: the lists above are the check, and this
    // catches only a read list that is plainly wrong.
    const calls = (f: { text: string }, name: string) => new RegExp(`\\b${name}\\s*\\(`).test(f.text);
    const writes = new Set(functions.filter((f) => f.volatile).map((f) => f.name));
    for (let grew = true; grew; ) {
      grew = false;
      for (const f of functions) {
        if (writes.has(f.name) || ![...writes].some((name) => calls(f, name))) continue;
        writes.add(f.name);
        grew = true;
      }
    }
    for (const f of definers) if (READING_DEFINERS.includes(f.signature)) assert.ok(!writes.has(f.name), `${f.signature} is volatile or calls a volatile function`);
  });

  test("no trigger, rule or key's action can write a campaign row around the policies, but an account's deletion, which refuses in a preview", async () => {
    const rows = async (sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows;
    assert.deepEqual(
      await rows(
        `select c.relname as table, t.tgname as trigger from pg_trigger t join pg_class c on c.oid = t.tgrelid
          where not t.tgisinternal and c.relnamespace = 'public'::regnamespace and c.relname = any($1::text[]) order by 1, 2`,
        [ACCOUNT_TABLES],
      ),
      // users_deleting_unkept writes nothing: it raises at the commit while a deletion's mark stands on a row.
      [
        { table: "users", trigger: "account_gone" },
        { table: "users", trigger: "users_deleting_unkept" },
      ],
      "the triggers on the account tables, which no policy binds",
    );
    // A statement trigger runs even when the policies hide every row its statement names. The secrets' cap counts and
    // raises and writes nothing, and runs only after an insert, which a preview refuses first.
    assert.deepEqual(
      await rows(
        `select c.relname as table, t.tgname as trigger from pg_trigger t join pg_class c on c.oid = t.tgrelid
          where not t.tgisinternal and c.relnamespace = 'public'::regnamespace and t.tgtype & 1 = 0 order by 1, 2`,
      ),
      [
        { table: "page_secrets", trigger: "secrets_capped" },
        { table: "reveals", trigger: "reveals_gone" },
      ],
      "the statement triggers: one after a delete the app's role may not run, and the secrets' cap, which writes nothing",
    );
    assert.deepEqual(
      await rows(`select c.relname as table, r.rulename as rule from pg_rewrite r join pg_class c on c.oid = r.ev_class where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')`),
      [],
      "no rule on a table",
    );
    // hoard_account_gone() refuses a deletion in a preview, but nothing refuses a change to a key of the other account
    // tables, and a database from before the secrets limit's review let the app's role update users' ID too. So only a
    // deletion may act on a campaign's rows.
    const actions = (action: "confdeltype" | "confupdtype") =>
      rows(
        `select distinct f.relname as table from pg_constraint k join pg_class r on r.oid = k.conrelid join pg_class f on f.oid = k.confrelid
          where k.contype = 'f' and r.relnamespace = 'public'::regnamespace and r.relrowsecurity and f.relname = any($1::text[])
            and k.${action} in ('c', 'n', 'd')`,
        [ACCOUNT_TABLES],
      );
    assert.deepEqual(await actions("confdeltype"), [{ table: "users" }], "the account tables whose rows' deletion acts on a campaign's");
    assert.deepEqual(await actions("confupdtype"), [], "the account tables whose keys' change acts on a campaign's");
  });

  test("as the app's role in a preview of the party or of a Player, every table with row-level security refuses an insert and touches no row by an update or a delete, each of which passes with no preview", async () => {
    type Grants = { table: string; rls: boolean; columns: string[]; insert: string[]; update: string[]; delete: boolean; truncate: boolean };
    const { rows } = await owner.query<Grants>(
      `select c.relname as table, c.relrowsecurity as rls, array_agg(a.attname::text order by a.attnum) as columns,
              coalesce(array_agg(a.attname::text order by a.attnum) filter (where has_column_privilege($1, c.oid, a.attnum, 'INSERT')), '{}') as insert,
              coalesce(array_agg(a.attname::text order by a.attnum) filter (where has_column_privilege($1, c.oid, a.attnum, 'UPDATE')), '{}') as update,
              has_table_privilege($1, c.oid, 'DELETE') as delete, has_table_privilege($1, c.oid, 'TRUNCATE') as truncate
         from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
        where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
        group by c.oid, c.relname, c.relrowsecurity order by 1`,
      [TEST_APP_ROLE],
    );
    assert.deepEqual(rows.filter((t) => t.truncate).map((t) => t.table), [], "truncate passes every policy, so no table grants it");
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

  test("in a preview every definer that writes answers its refusal and is given no transaction ID, so it wrote and locked nothing, and with no preview each does its work", async () => {
    const one: Scope = { account: w.dm, campaign: w.one };
    const joiner: Scope = { account: w.joiner };
    type Rows = Array<Record<string, unknown>>;
    const joined = (rows: Rows) => rows.length === 1 && rows[0]?.joined === true;
    const calls: Array<{ name: string; scope: Scope | null; sql: string; values: unknown[]; did: (rows: Rows) => boolean; refusal: Rows }> = [
      { name: "hoard_free_seat", scope: one, sql: "select hoard_free_seat($1) as v", values: [w.departure], did: (r) => r[0]?.v === w.departed, refusal: [{ v: null }] },
      { name: "hoard_keep_image", scope: one, sql: "select hoard_keep_image($1) as v", values: [w.unused], did: (r) => r[0]?.v === true, refusal: [{ v: false }] },
      { name: "hoard_lock_images", scope: one, sql: "select hoard_lock_images($1::uuid[]) as v", values: [[w.image, w.unused]], did: (r) => r[0]?.v === 2, refusal: [{ v: 0 }] },
      { name: "hoard_redeem_invite", scope: joiner, sql: "select * from hoard_redeem_invite($1, false, $2, 50)", values: [sha256(w.link), w.one], did: joined, refusal: [] },
      { name: "hoard_redeem_signup_invite", scope: joiner, sql: "select * from hoard_redeem_signup_invite($1, 50)", values: [sha256(w.signupLink)], did: joined, refusal: [] },
      { name: "hoard_prune_campaign_invites", scope: null, sql: "select hoard_prune_campaign_invites() as v", values: [], did: (r) => r[0]?.v === "1", refusal: [{ v: "0" }] },
      { name: "hoard_sweep_images", scope: null, sql: "select * from hoard_sweep_images($1)", values: [w.one], did: (r) => r.length === 1, refusal: [] },
      { name: "hoard_files_moved", scope: null, sql: "select hoard_files_moved($1, null) as v", values: [w.one], did: (r) => r[0]?.v === 1, refusal: [{ v: 0 }] },
      { name: "hoard_purge_campaign", scope: null, sql: "select * from hoard_purge_campaign($1)", values: [w.one], did: (r) => r.length === 1 && r[0]?.pages_deleted === "1", refusal: [] },
    ];
    /** What a call answers, and the transaction's ID, which Postgres gives it at the first row it writes or locks. */
    const answer = async (tx: pg.ClientBase, sql: string, values: unknown[]) => {
      const rows = (await tx.query<Record<string, unknown>>(sql, values)).rows;
      const { xid } = (await tx.query<{ xid: string | null }>("select pg_current_xact_id_if_assigned()::text as xid")).rows[0]!;
      return { rows, xid };
    };
    const inSavepoint = async (tx: pg.PoolClient, sql: string, values: unknown[]) => {
      await tx.query("savepoint attempt");
      try {
        return await answer(tx, sql, values);
      } finally {
        await tx.query("rollback to savepoint attempt");
      }
    };
    for (const c of calls) {
      assert.ok(c.did((await as(c.scope, "", (tx) => inSavepoint(tx, c.sql, c.values))).rows), `${c.name} with no preview`);
      for (const preview of ["party", w.player]) {
        assert.deepEqual(await as(c.scope, preview, (tx) => inSavepoint(tx, c.sql, c.values)), { rows: c.refusal, xid: null }, `${c.name} in a preview of ${preview}`);
      }
    }

    // The app's role cannot call hoard_join_campaign(), so its own guard is read as the owner, as the redeems call it.
    const client = await owner.connect();
    try {
      const join = async (preview: string) => {
        await client.query("begin");
        try {
          await client.query("select set_config('hoard.account_id', $1, true), set_config('hoard.preview', $2, true)", [w.joiner, preview]);
          return await answer(client, "select * from hoard_join_campaign($1, $2, 50)", [w.invite, w.one]);
        } finally {
          await client.query("rollback");
        }
      };
      assert.ok(joined((await join("")).rows), "hoard_join_campaign with no preview");
      for (const preview of ["party", w.player]) assert.deepEqual(await join(preview), { rows: [], xid: null }, `hoard_join_campaign in a preview of ${preview}`);
    } finally {
      client.release();
    }

    // hoard_forget_account() refuses by raising, so it is read apart, for the departed member, who has no session and
    // no membership in One, as an account's deletion leaves it there. The account is marked for its deletion for these
    // calls alone, by the owner past the trigger that refuses a kept mark, so a preview is all that is left to refuse
    // and a preview's transaction writes nothing at all (CSL-SOL-11).
    const departed: Scope = { account: w.departed, campaign: w.one };
    const forget = async (preview: string) =>
      as(departed, preview, async (tx) => {
        await tx.query("savepoint attempt");
        let code: string | undefined;
        try {
          await tx.query("select hoard_forget_account()");
        } catch (err) {
          code = (err as { code?: string }).code;
        }
        await tx.query("rollback to savepoint attempt");
        // A subtransaction that wrote gives its transaction an ID too, which outlives the rollback to its savepoint.
        const { xid } = (await tx.query<{ xid: string | null }>("select pg_current_xact_id_if_assigned()::text as xid")).rows[0]!;
        return { code, xid };
      });
    await withTx(owner, async (tx) => {
      await tx.query("alter table users disable trigger users_deleting_unkept");
      await tx.query("update users set deleting = true where id = $1", [w.departed]);
      await tx.query("alter table users enable trigger users_deleting_unkept");
    });
    try {
      assert.equal((await forget("")).code, undefined, "hoard_forget_account with no preview");
      for (const preview of ["party", w.player]) assert.deepEqual(await forget(preview), { code: "42501", xid: null }, `hoard_forget_account in a preview of ${preview}`);
    } finally {
      await owner.query("update users set deleting = false where id = $1", [w.departed]);
    }

    // hoard_clean_readers() refuses by raising too, and runs with no scope, as the app's queue calls it. The departed
    // member's cleanup in One is opened by the owner for these calls alone, so with no preview the call has its row to
    // take, and in a preview its transaction writes nothing at all (D-261223-44).
    const clean = async (preview: string) =>
      as(null, preview, async (tx) => {
        await tx.query("savepoint attempt");
        let code: string | undefined;
        try {
          await tx.query("select hoard_clean_readers($1, $2)", [w.one, w.departed]);
        } catch (err) {
          code = (err as { code?: string }).code;
        }
        await tx.query("rollback to savepoint attempt");
        // The call's deletion of the row it ended gives the transaction an ID, which outlives the rollback.
        const { xid } = (await tx.query<{ xid: string | null }>("select pg_current_xact_id_if_assigned()::text as xid")).rows[0]!;
        return { code, xid };
      });
    await owner.query("insert into reader_cleanups (campaign_id, account_id) values ($1, $2)", [w.one, w.departed]);
    try {
      const done = await clean("");
      assert.ok(done.code === undefined && done.xid !== null, "hoard_clean_readers with no preview takes its row");
      for (const preview of ["party", w.player]) assert.deepEqual(await clean(preview), { code: "42501", xid: null }, `hoard_clean_readers in a preview of ${preview}`);
    } finally {
      await owner.query("delete from reader_cleanups where campaign_id = $1 and account_id = $2", [w.one, w.departed]);
    }

    const names = WRITING_DEFINERS.map((signature) => signature.slice(0, signature.indexOf("(")));
    assert.deepEqual([...calls.map((c) => c.name), "hoard_join_campaign", "hoard_forget_account", "hoard_clean_readers"].sort(), names, "every definer that writes");
  });

  test("deleting a Player's account in a preview is refused, leaving every campaign row and the record of deleted accounts as they were, and with no preview it goes through", async () => {
    const tables = (await owner.query<{ table: string }>("select relname as table from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and relrowsecurity order by 1")).rows.map(
      (r) => r.table,
    );
    assert.ok(tables.includes("deleted_accounts") && tables.includes("campaign_members") && tables.includes("pages"), tables.join(", "));
    /** Each table's rows as the owner reads them, past every policy, as one digest. */
    const digests = async () =>
      Object.fromEntries(
        await Promise.all(
          tables.map(async (t) => [t, (await owner.query<{ digest: string }>(`select md5(coalesce(string_agg(t::text, ',' order by t::text), '')) as digest from ${t} t`)).rows[0]!.digest]),
        ),
      );
    const before = await digests();
    // A Player, since a campaign's only DM meets another refusal first: a campaign keeps a DM.
    const self: Scope = { account: w.player };
    const remove = "delete from users where id = $1";
    assert.equal(await as(self, "", (tx) => attempt(tx, remove, [w.player])), 1, "with no preview");
    for (const preview of ["party", w.player]) {
      // Committed unless refused, so a deletion let through would show in the digests.
      await assert.rejects(
        as(self, preview, (tx) => tx.query(remove, [w.player])),
        (err: { code?: string; message?: string }) => err.code === "42501" && err.message === "an account is not deleted in a preview",
        `in a preview of ${preview}`,
      );
      assert.deepEqual(await digests(), before, `every campaign row after a preview of ${preview}`);
    }
  });
});
