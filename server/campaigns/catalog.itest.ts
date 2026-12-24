import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import type pg from "pg";
import { withTx } from "../auth/tx.ts";
import { DEVELOPMENT_SECRET_KEY } from "../config.ts";
import { prepareDatabase } from "../db.ts";
import { PIPELINE } from "../images/budget.ts";
import { asOwner, DATABASE_URL, insertAccount, insertImage, insertPage, insertSecret, insertUse, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, SMALL_IMAGE_BYTES, TEST_APP_ROLE, testPool, Throwaways } from "../itesting.ts";
import { withScope } from "./scope.ts";

/**
 * The catalog test (docs/design/m2-campaigns.md, sections 2 and 12): what
 * Postgres's own catalog says about the schema and the app's role, so a
 * later table, view or function that would read past the policies fails
 * here before it ships.
 */

/*
 * The functions whose guards this file's tests check, each in the list a
 * test runs through, so the guard map below can hold every function it
 * points at this file to one of them (OPUS-7, FABLE-6): a name the map
 * sends here that no list holds fails, where reading this file's text for
 * the name always passed, since the map itself spells it.
 */

/**
 * Each trigger function milestone 4 adds, the table it runs for, how a copy of that table attaches it, an insert
 * of a row into the copy, and for a trigger on updates the update that fires it.
 */
const REVEAL = "insert into spoof (campaign_id, page_id, id, from_audience, to_audience, seq) values ($1, $2, gen_random_uuid(), 'dms', 'party', 1)";
const M4_TRIGGERS: ReadonlyArray<{ fn: string; table: string; on: string; each: string; fire: string; update?: string }> = [
  { fn: "hoard_trim_history", table: "reveals", on: "after insert", each: "for each row", fire: REVEAL },
  { fn: "hoard_history_gone", table: "reveals", on: "after delete", each: "referencing old table as gone for each statement", fire: REVEAL },
  { fn: "hoard_lock_history", table: "pages", on: "before delete", each: "for each row", fire: "insert into spoof (id, campaign_id, owner_id) values (gen_random_uuid(), $1, $2)" },
  {
    fn: "hoard_forget_reader",
    table: "campaign_members",
    on: "after delete or update of role",
    each: "for each row",
    fire: "insert into spoof (campaign_id, account_id, role) values ($1, $2, 'player')",
    update: "update spoof set role = 'viewer'",
  },
  {
    fn: "hoard_wait_for_cleanup",
    table: "campaign_members",
    on: "before insert or update of role",
    each: "for each row",
    fire: "insert into spoof (campaign_id, account_id, role) values ($1, $2, 'player')",
    update: "update spoof set role = 'player'",
  },
  {
    fn: "hoard_check_readers",
    table: "pages",
    on: "before insert or update of readers, campaign_id",
    each: "for each row",
    fire: "insert into spoof (id, campaign_id, audience, readers) values (gen_random_uuid(), $1, 'chosen', array[$2]::uuid[])",
    update: "update spoof set readers = readers",
  },
];

/**
 * The tables milestone 4c attaches milestone 4's trigger functions to, each with an insert of a row into a copy of
 * the table, its values the real campaign, page and Player, as an attack would name them, and the words of each
 * function's refusal (docs/design/m4-audiences.md, section 12, Catalog and no scope).
 */
const SECRET_ROW = "insert into spoof (campaign_id, page_id, id, audience, readers, body, anchor, at, place) values ($1, $2, gen_random_uuid(), 'chosen', array[$3]::uuid[], '{}', '\\x01', 0, 0)";
const VALUE_ROW = "insert into spoof (campaign_id, page_id, id, part, value, audience, readers) values ($1, $2, gen_random_uuid(), 'title', '\"Mira\"', 'chosen', array[$3]::uuid[])";
const M4C_TRIGGERS: ReadonlyArray<{ fn: string; table: string; on: string; fire: string; update?: string; refusal: string }> = [
  { fn: "hoard_lock_history", table: "page_secrets", on: "before delete", fire: SECRET_ROW, refusal: "runs only as the trigger on pages, page_secrets and page_true_values" },
  // Since commit 4's review fixes, a value's deletion takes its history, so it locks the total first too.
  { fn: "hoard_lock_history", table: "page_true_values", on: "before delete", fire: VALUE_ROW, refusal: "runs only as the trigger on pages, page_secrets and page_true_values" },
  {
    fn: "hoard_check_readers",
    table: "page_secrets",
    on: "before insert or update of readers, campaign_id",
    fire: SECRET_ROW,
    update: "update spoof set readers = readers",
    refusal: "runs only as the trigger on pages, page_secrets and page_true_values",
  },
  {
    fn: "hoard_check_readers",
    table: "page_true_values",
    on: "before insert or update of readers, campaign_id",
    fire: VALUE_ROW,
    update: "update spoof set readers = readers",
    refusal: "runs only as the trigger on pages, page_secrets and page_true_values",
  },
];

/** The definer pages_make asks whether the actor owns an only-me page, whose answer the test below holds to the actor's own pages in the scope's campaign. */
const OWNS_ONLY_ME = "hoard_owns_only_me";

/**
 * Each trigger function milestone 4b adds, the table it runs for, how a copy of that table attaches it, and an insert of a
 * row into the copy, its values from the real campaign, page and image, as an attack would name them.
 */
const IMAGE_ROW = "insert into spoof (campaign_id, id, sha256, pipeline, width, height, phone, still, bytes, uses, unused_since) values ($1, gen_random_uuid(), $2, 1, 1, 1, false, false, 5120, 0, now())";
const M4B_TRIGGERS: ReadonlyArray<{ fn: string; table: string; on: string; fire: string; values: (w: { campaign: string; page: string; image: string }) => unknown[] }> = [
  { fn: "hoard_image_bytes_moved", table: "assets", on: "after insert or delete", fire: IMAGE_ROW, values: (w) => [w.campaign, randomBytes(32)] },
  { fn: "hoard_image_gone", table: "assets", on: "after delete", fire: IMAGE_ROW, values: (w) => [w.campaign, randomBytes(32)] },
  { fn: "hoard_campaign_images_gone", table: "campaigns", on: "after delete", fire: "insert into spoof (id, name) values ($1, 'Spoof')", values: (w) => [w.campaign] },
  { fn: "hoard_image_use_counted", table: "asset_uses", on: "after insert or delete", fire: "insert into spoof (campaign_id, page_id, asset_id) values ($1, $2, $3)", values: (w) => [w.campaign, w.page, w.image] },
  { fn: "hoard_lock_page_images", table: "pages", on: "before delete", fire: "insert into spoof (id, campaign_id, owner_id) values ($2, $1, null)", values: (w) => [w.campaign, w.page] },
];

/** The save's, Duplicate's and the reuse's definers, which answer only a writer of the image's budget. */
const BUDGET_DEFINERS = ["hoard_image_in_budget", "hoard_keep_image", "hoard_lock_images"];

/** The cleanup's definers, which answer and change nothing in any scope. */
const CLEANUP_DEFINERS = ["hoard_campaign_rows", "hoard_files_gone", "hoard_files_moved", "hoard_image_rows", "hoard_sweep_images"];

/** The purge's two, guarded as the cleanup's are since D-261211-10. */
const PURGE_DEFINERS = ["hoard_purge_campaign", "hoard_purge_due"];

/** Every function whose guard a test here checks, which is what the guard map may send to this file. */
const GUARDED_HERE = [...M4_TRIGGERS.map((t) => t.fn), OWNS_ONLY_ME, ...M4B_TRIGGERS.map((t) => t.fn), ...BUDGET_DEFINERS, ...CLEANUP_DEFINERS, ...PURGE_DEFINERS];

/**
 * A function's name, put into a statement and noted, so a test can show it
 * asked every function of the list it stands for, and a list holds no name
 * the test never asks.
 */
function asking(asked: Set<string>): (fn: string) => string {
  return (fn) => {
    asked.add(fn);
    return fn;
  };
}

/**
 * The tables with no campaign rows, which carry no row-level security. A new table goes here or carries a `campaign_id`.
 * The record of deleted accounts and the restore's mark have it on with no policy and no grant, which
 * server/restore.itest.ts checks (docs/design/m4b-images.md, section 2).
 */
const ACCOUNT_TABLES = ["server_facts", "server_settings", "users", "auth_sessions", "signup_invites", "email_tokens", "rate_events", "sso_identities", "sso_flows", "sso_proofs", "deleted_accounts", "restore_pending", "schema_last_run"];

/** Each way the catalog breaks section 2's rules, in words, or none. */
async function catalogProblems(q: pg.Pool, appRole: string): Promise<string[]> {
  const problems: string[] = [];
  const tables = await q.query<{ name: string; rls: boolean; campaign: boolean }>(
    `select c.relname as name, c.relrowsecurity as rls,
            exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'campaign_id' and not a.attisdropped) as campaign
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p')`,
  );
  for (const t of tables.rows) {
    if (ACCOUNT_TABLES.includes(t.name)) continue;
    if (t.name !== "campaigns" && !t.campaign) problems.push(`table ${t.name} is neither an account table nor a campaign table`);
    else if (!t.rls) problems.push(`table ${t.name} has no row-level security`);
  }

  const views = await q.query<{ name: string; kind: string; options: string[] | null }>(
    "select c.relname as name, c.relkind as kind, c.reloptions as options from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('v', 'm')",
  );
  for (const v of views.rows) {
    if (v.kind === "m") problems.push(`materialized view ${v.name}, which reads past every policy`);
    else if (!(v.options ?? []).some((o) => /^security_invoker=(true|on|1|yes)$/i.test(o))) problems.push(`view ${v.name} has no security_invoker`);
  }

  const definers = await q.query<{ name: string; config: string[] | null; source: string; public: boolean }>(
    `select p.proname as name, p.proconfig as config, p.prosrc as source,
            (p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE')) as public
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prosecdef`,
  );
  for (const f of definers.rows) {
    const path = (f.config ?? []).find((c) => c.startsWith("search_path="));
    const last = path?.slice("search_path=".length).split(",").at(-1)?.trim();
    if (last !== "pg_temp") problems.push(`definer function ${f.name} does not set search_path with pg_temp last`);
    if (f.public) problems.push(`definer function ${f.name} is executable by PUBLIC`);
    if (/\bexecute\b/i.test(f.source)) problems.push(`definer function ${f.name} runs a dynamic execute`);
  }

  // Every function, not only the definers, is in the schema's functions loop, which revokes PUBLIC's
  // execute and grants the app's role alone (docs/design/m3-pages.md, Appendix D, OPUS-28), so a role
  // made later on the cluster reaches none of them.
  const invokers = await q.query<{ name: string }>(
    `select p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and not p.prosecdef
        and (p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE'))`,
  );
  for (const f of invokers.rows) problems.push(`function ${f.name} is executable by PUBLIC`);

  // A trigger fires whatever its writer may execute, so no trigger function needs the app's grant, and one
  // with it could be attached to a temporary table of the role's own and run as the owner on rows it made
  // up (docs/design/m3-pages.md, As built, M3-B1-SEC-01).
  const triggers = await q.query<{ name: string }>(
    `select p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace, pg_roles r
      where n.nspname = 'public' and p.prorettype = 'trigger'::regtype and r.rolname = $1 and has_function_privilege(r.oid, p.oid, 'EXECUTE')`,
    [appRole],
  );
  for (const f of triggers.rows) problems.push(`trigger function ${f.name} is executable by ${appRole}`);

  const role = await q.query<{ superuser: boolean; owns: number; memberOf: number; members: number; creates: boolean }>(
    `select r.rolsuper as superuser,
            (select count(*)::int from pg_shdepend d where d.refclassid = 'pg_authid'::regclass and d.refobjid = r.oid and d.deptype = 'o') as owns,
            (select count(*)::int from pg_auth_members m where m.member = r.oid) as "memberOf",
            (select count(*)::int from pg_auth_members m where m.roleid = r.oid and (m.set_option or m.inherit_option)) as members,
            has_schema_privilege(r.oid, 'public', 'create') as creates
       from pg_roles r where r.rolname = $1`,
    [appRole],
  );
  const r = role.rows[0];
  if (!r) problems.push(`no role ${appRole}`);
  else {
    if (r.superuser) problems.push(`${appRole} is a superuser`);
    if (r.owns > 0) problems.push(`${appRole} owns something`);
    if (r.memberOf > 0) problems.push(`${appRole} is a member of a role`);
    if (r.members > 0) problems.push(`a role is a member of ${appRole} that can act as it`);
    if (r.creates) problems.push(`${appRole} can create in public`);
  }
  return problems;
}

describe("the catalog", () => {
  test("passes the schema as it is, and fails a new table on neither list, an unguarded definer function, a function PUBLIC can execute, a trigger function the app can execute, a view without security_invoker and a materialized view", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const owner = ownerPool(db.url);
    try {
      assert.deepEqual(await catalogProblems(owner, TEST_APP_ROLE), []);
      const fails = async (make: string, problem: string, undo: string) => {
        await owner.query(make);
        assert.deepEqual(await catalogProblems(owner, TEST_APP_ROLE), [problem], make);
        await owner.query(undo);
      };
      // Scratch names, so no table the schema makes, now or later, collides with them.
      await fails("create table scratch_plain (id uuid)", "table scratch_plain is neither an account table nor a campaign table", "drop table scratch_plain");
      await fails("create table scratch_rows (campaign_id uuid)", "table scratch_rows has no row-level security", "drop table scratch_rows");
      await owner.query("create table scratch_rows (campaign_id uuid); alter table scratch_rows enable row level security");
      assert.deepEqual(await catalogProblems(owner, TEST_APP_ROLE), [], "a campaign table with row-level security passes");
      await owner.query("drop table scratch_rows");

      const fn = (name: string, config: string, body: string) => `create function ${name}() returns int language plpgsql security definer ${config} as $$ begin ${body} return 1; end $$`;
      const revoke = (name: string) => `; revoke all on function ${name}() from public`;
      await fails(fn("f1", "", "") + revoke("f1"), "definer function f1 does not set search_path with pg_temp last", "drop function f1");
      await fails(fn("f2", "set search_path = pg_temp, pg_catalog, public", "") + revoke("f2"), "definer function f2 does not set search_path with pg_temp last", "drop function f2");
      await fails(fn("f3", "set search_path = pg_catalog, public, pg_temp", "execute 'select 1';") + revoke("f3"), "definer function f3 runs a dynamic execute", "drop function f3");
      await fails(fn("f4", "set search_path = pg_catalog, public, pg_temp", ""), "definer function f4 is executable by PUBLIC", "drop function f4");
      await fails("create function f5() returns int language sql as $$ select 1 $$", "function f5 is executable by PUBLIC", "drop function f5");
      await owner.query("create function f6() returns int language sql as $$ select 1 $$; revoke all on function f6() from public");
      assert.deepEqual(await catalogProblems(owner, TEST_APP_ROLE), [], "a function PUBLIC cannot execute passes");
      await owner.query("drop function f6");
      const trigger = "create function t1() returns trigger language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$ begin return null; end $$; revoke all on function t1() from public";
      await fails(`${trigger}; grant execute on function t1() to ${TEST_APP_ROLE}`, `trigger function t1 is executable by ${TEST_APP_ROLE}`, "drop function t1");
      await owner.query(trigger);
      assert.deepEqual(await catalogProblems(owner, TEST_APP_ROLE), [], "a trigger function the app's role cannot execute passes");
      await owner.query("drop function t1");

      await fails("create view everyone as select id from campaigns", "view everyone has no security_invoker", "drop view everyone");
      await owner.query("create view mine with (security_invoker = true) as select id from campaigns");
      assert.deepEqual(await catalogProblems(owner, TEST_APP_ROLE), [], "a view with security_invoker passes");
      await owner.query("drop view mine");
      await fails("create materialized view cached as select id from campaigns", "materialized view cached, which reads past every policy", "drop materialized view cached");
    } finally {
      await owner.end();
      await db.drop();
    }
  });

  test("fails an app role that owns something, belongs to a role, has a member that can act as it, or creates in public", async () => {
    const throwaways = new Throwaways();
    try {
      const db = await throwaways.database();
      const app = throwaways.role();
      await prepareDatabase({ DATABASE_URL: db.url, appRole: app, secretKey: DEVELOPMENT_SECRET_KEY }, { warn: () => undefined });
      const member = throwaways.role();
      await asOwner(DATABASE_URL, (c) => c.query(`create role ${member}`));
      const owner = ownerPool(db.url);
      try {
        assert.deepEqual(await catalogProblems(owner, app), []);
        const fails = async (make: string, problem: string, undo: string) => {
          await owner.query(make);
          assert.deepEqual(await catalogProblems(owner, app), [problem], make);
          await owner.query(undo);
        };
        await fails(`grant ${app} to ${member} with inherit true`, `a role is a member of ${app} that can act as it`, `revoke ${app} from ${member}`);
        await fails(`grant ${member} to ${app}`, `${app} is a member of a role`, `revoke ${member} from ${app}`);
        await fails(`create sequence owned; alter sequence owned owner to ${app}`, `${app} owns something`, "drop sequence owned");
        await fails(`grant create on schema public to ${app}`, `${app} can create in public`, `revoke create on schema public from ${app}`);
        await owner.query(`grant ${app} to ${member} with admin true, inherit false, set false`);
        assert.deepEqual(await catalogProblems(owner, app), [], "ADMIN alone, as a CREATEROLE creator holds it, passes");
      } finally {
        await owner.end();
      }
    } finally {
      await throwaways.cleanup();
    }
  });
});

describe("milestone 4's functions (docs/design/m4-audiences.md, section 12, Catalog and no scope)", () => {
  test("the viewer functions, hoard_owns_only_me() and hoard_history_trimmed() are definers the app's role executes, hoard_preview() is not, and the history and reader triggers are definers no one but the owner executes", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const owner = ownerPool(db.url);
    try {
      const { rows } = await owner.query<{ name: string; definer: boolean; app: boolean; everyone: boolean }>(
        `select p.proname as name, p.prosecdef as definer, has_function_privilege($1, p.oid, 'EXECUTE') as app,
                (p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE')) as everyone
           from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any($2) order by 1`,
        [TEST_APP_ROLE, ["hoard_preview", "hoard_viewer_id", "hoard_viewer_role", OWNS_ONLY_ME, "hoard_history_trimmed", ...M4_TRIGGERS.map((t) => t.fn)]],
      );
      const row = (definer: boolean, app: boolean) => ({ definer, app, everyone: false });
      assert.deepEqual(Object.fromEntries(rows.map(({ name, ...rest }) => [name, rest])), {
        hoard_check_readers: row(true, false),
        hoard_forget_reader: row(true, false),
        hoard_history_gone: row(true, false),
        hoard_history_trimmed: row(true, true),
        hoard_lock_history: row(true, false),
        hoard_owns_only_me: row(true, true),
        hoard_preview: row(false, true),
        hoard_trim_history: row(true, false),
        hoard_viewer_id: row(true, true),
        hoard_viewer_role: row(true, true),
        hoard_wait_for_cleanup: row(true, false),
      });
      assert.deepEqual(await catalogProblems(owner, TEST_APP_ROLE), [], "and the catalog's rules hold for each");
    } finally {
      await owner.end();
      await db.drop();
    }
  });

  test("hoard_owns_only_me() answers true only for an actor who owns an only-me page in the scope's own campaign, whatever page another account or campaign holds", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const owner = ownerPool(db.url);
    const app = testPool({ connectionString: db.url, max: 1 });
    try {
      const [dm, player, other] = [await insertAccount(owner), await insertAccount(owner), await insertAccount(owner)];
      const [one, two] = [randomUUID(), randomUUID()];
      await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $3), ($2, 'Two', $3)", [one, two, dm]);
      await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $3, 'dm'), ($1, $4, 'player'), ($1, $5, 'player'), ($2, $3, 'dm'), ($2, $4, 'player')", [one, two, dm, player, other]);
      // The Player owns an only-me page in One alone, and the DM's pages are every DM's.
      await insertPage(owner, { campaign: one, owner: player });
      await insertPage(owner, { campaign: one, createdBy: dm });
      await insertPage(owner, { campaign: two, createdBy: dm });
      const owns = (account: string, campaign?: string) =>
        withScope(app, campaign === undefined ? { account } : { account, campaign }, async (tx) => (await tx.query<{ yes: boolean }>(`select ${OWNS_ONLY_ME}() as yes`)).rows[0]!.yes);
      assert.equal(await owns(player, one), true, "the Player in her own page's campaign");
      assert.equal(await owns(player, two), false, "in another campaign");
      assert.equal(await owns(player), false, "with no campaign in scope");
      assert.equal(await owns(other, one), false, "another Player of the same campaign");
      assert.equal(await owns(dm, one), false, "a DM whose pages are the DMs'");
    } finally {
      await app.end();
      await owner.end();
      await db.drop();
    }
  });

  test("each trigger runs for its own table alone: the app's role cannot attach its function to a temporary copy, and the function refuses one the owner attaches, before it changes anything", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const owner = ownerPool(db.url);
    const app = testPool({ connectionString: db.url, max: 1 });
    try {
      const [dm, player] = [await insertAccount(owner), await insertAccount(owner)];
      const campaign = randomUUID();
      await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $2)", [campaign, dm]);
      await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'player')", [campaign, dm, player]);
      const page = await insertPage(owner, { campaign, createdBy: dm, audience: "chosen", readers: [player] });
      await owner.query("insert into reveals (campaign_id, page_id, id, from_audience, to_audience, to_readers, by_id, seq) values ($1, $2, $3, 'dms', 'chosen', $4, $5, 1)", [campaign, page, randomUUID(), [player], dm]);
      const state = async () => ({
        history: (await owner.query("select campaign_id, bytes from history_bytes order by 1")).rows,
        reveals: (await owner.query("select id from reveals order by 1")).rows,
        pages: (await owner.query("select id, audience, readers from pages order by 1")).rows,
      });
      const before = await state();
      assert.equal(before.history.length, 1);
      for (const t of M4_TRIGGERS) {
        const attach = `create trigger spoof_trigger ${t.on} on spoof ${t.each} execute function public.${t.fn}()`;
        const appClient = await app.connect();
        try {
          await appClient.query(`create temporary table spoof as select * from public.${t.table} with no data`);
          await assert.rejects(appClient.query(attach), (err: unknown) => refusalOf(err) === "no privilege", t.fn);
        } finally {
          // Destroyed rather than returned, so its temporary table goes with it.
          appClient.release(true);
        }
        const ownerClient = await owner.connect();
        try {
          await ownerClient.query(`create temporary table spoof as select * from public.${t.table} with no data`);
          // The spoofed rows name the real campaign and its Player, as an attack would. One goes in before the trigger, for the changes that fire it.
          const values = [campaign, t.table === "reveals" ? page : player];
          await ownerClient.query(t.fire, values);
          await ownerClient.query(attach);
          const refused = (err: { code?: string; message?: string }) => err.code === "42501" && new RegExp(`^${t.fn}\\(\\) runs only as the trigger on ${t.table}`).test(err.message ?? "");
          if (t.on.includes("insert")) await assert.rejects(ownerClient.query(t.fire, values), refused, `${t.fn} on an insert`);
          if (t.update) await assert.rejects(ownerClient.query(t.update), refused, `${t.fn} on an update`);
          if (t.on.includes("delete")) await assert.rejects(ownerClient.query("delete from spoof"), refused, `${t.fn} on a delete`);
        } finally {
          ownerClient.release(true);
        }
      }
      assert.deepEqual(await state(), before, "no total, change or reader list moved");
    } finally {
      await app.end();
      await owner.end();
      await db.drop();
    }
  });

  test("on the tables milestone 4c attaches them to, a secret's and a true value's, each runs for those tables alone, refusing a temporary copy the owner attaches it to, and the app's role attaches none", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const owner = ownerPool(db.url);
    const app = testPool({ connectionString: db.url, max: 1 });
    try {
      const [dm, player] = [await insertAccount(owner), await insertAccount(owner)];
      const campaign = randomUUID();
      await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $2)", [campaign, dm]);
      await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'player')", [campaign, dm, player]);
      const page = await insertPage(owner, { campaign, createdBy: dm });
      await insertSecret(owner, { campaign, page, audience: "chosen", readers: [player] });
      await owner.query("insert into reveals (campaign_id, page_id, id, from_audience, to_audience, by_id, seq) values ($1, $2, $3, 'dms', 'party', $4, 1)", [campaign, page, randomUUID(), dm]);
      const state = async () => ({
        history: (await owner.query("select campaign_id, bytes from history_bytes order by 1")).rows,
        secrets: (await owner.query("select id, audience, readers from page_secrets order by 1")).rows,
      });
      const before = await state();
      for (const t of M4C_TRIGGERS) {
        const attach = `create trigger spoof_trigger ${t.on} on spoof for each row execute function public.${t.fn}()`;
        const appClient = await app.connect();
        try {
          await appClient.query(`create temporary table spoof as select * from public.${t.table} with no data`);
          await assert.rejects(appClient.query(attach), (err: unknown) => refusalOf(err) === "no privilege", `${t.fn} on ${t.table}`);
        } finally {
          appClient.release(true);
        }
        const ownerClient = await owner.connect();
        try {
          await ownerClient.query(`create temporary table spoof as select * from public.${t.table} with no data`);
          await ownerClient.query(t.fire, [campaign, page, player]);
          await ownerClient.query(attach);
          const refused = (err: { code?: string; message?: string }) => err.code === "42501" && (err.message ?? "") === `${t.fn}() ${t.refusal}`;
          if (t.on.includes("insert")) await assert.rejects(ownerClient.query(t.fire, [campaign, page, player]), refused, `${t.fn} on an insert into a copy of ${t.table}`);
          if (t.update) await assert.rejects(ownerClient.query(t.update), refused, `${t.fn} on an update of a copy of ${t.table}`);
          if (t.on.includes("delete")) await assert.rejects(ownerClient.query("delete from spoof"), refused, `${t.fn} on a delete from a copy of ${t.table}`);
        } finally {
          ownerClient.release(true);
        }
      }
      assert.deepEqual(await state(), before, "no total or reader list moved");
      const attached = await owner.query<{ table: string; fn: string }>(
        "select t.tgrelid::regclass::text as table, p.proname as fn from pg_trigger t join pg_proc p on p.oid = t.tgfoid where not t.tgisinternal and t.tgrelid = any(array['page_secrets', 'page_true_values', 'secret_order_changes']::regclass[]) order by 1, 2",
      );
      // The secrets' cap is a statement trigger with a transition table, so server/http/secretCap.itest.ts tests its guard.
      assert.deepEqual(attached.rows, [
        { table: "page_secrets", fn: "hoard_check_readers" },
        { table: "page_secrets", fn: "hoard_lock_history" },
        { table: "page_secrets", fn: "hoard_secrets_capped" },
        { table: "page_true_values", fn: "hoard_check_readers" },
        { table: "page_true_values", fn: "hoard_lock_history" },
      ], "the triggers on the new tables, and no others");
    } finally {
      await app.end();
      await owner.end();
      await db.drop();
    }
  });
});

describe("milestone 4b's functions (docs/design/m4b-images.md, section 12, Catalog and no scope)", () => {
  /** What the app's role calls, each a guarded definer: the save's and Duplicate's, the reuse's, and the cleanup's with no scope. */
  const CALLED = [...BUDGET_DEFINERS, ...CLEANUP_DEFINERS].sort();

  test("the functions the app's role calls are definers it executes, and the image triggers are definers no one but the owner executes", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const owner = ownerPool(db.url);
    try {
      const { rows } = await owner.query<{ name: string; definer: boolean; app: boolean; everyone: boolean }>(
        `select p.proname as name, p.prosecdef as definer, has_function_privilege($1, p.oid, 'EXECUTE') as app,
                (p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE')) as everyone
           from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any($2) order by 1`,
        [TEST_APP_ROLE, [...CALLED, ...M4B_TRIGGERS.map((t) => t.fn)]],
      );
      const row = (app: boolean) => ({ definer: true, app, everyone: false });
      assert.deepEqual(Object.fromEntries(rows.map(({ name, ...rest }) => [name, rest])), {
        ...Object.fromEntries(CALLED.map((name) => [name, row(true)])),
        ...Object.fromEntries(M4B_TRIGGERS.map((t) => [t.fn, row(false)])),
      });
      assert.deepEqual(await catalogProblems(owner, TEST_APP_ROLE), [], "and the catalog's rules hold for each");
    } finally {
      await owner.end();
      await db.drop();
    }
  });

  test("each image trigger runs for its own table alone: the app's role cannot attach its function to a temporary copy, and the function refuses one the owner attaches, before it changes anything", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const owner = ownerPool(db.url);
    const app = testPool({ connectionString: db.url, max: 1 });
    try {
      const dm = await insertAccount(owner);
      const campaign = randomUUID();
      await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $2)", [campaign, dm]);
      await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [campaign, dm]);
      const page = await insertPage(owner, { campaign, createdBy: dm });
      const image = await insertImage(owner, { campaign });
      await insertUse(owner, campaign, page, image);
      const w = { campaign, page, image };
      const state = async () => ({
        budgets: (await owner.query("select campaign_id, owner_id, bytes from image_bytes order by 1")).rows,
        queue: (await owner.query("select campaign_id, id from image_files_gone order by 1")).rows,
        images: (await owner.query("select id, uses, unused_since from assets order by 1")).rows,
      });
      const before = await state();
      assert.deepEqual(before.budgets, [{ campaign_id: campaign, owner_id: null, bytes: String(SMALL_IMAGE_BYTES) }]);
      for (const t of M4B_TRIGGERS) {
        const attach = `create trigger spoof_trigger ${t.on} on spoof for each row execute function public.${t.fn}()`;
        const appClient = await app.connect();
        try {
          await appClient.query(`create temporary table spoof as select * from public.${t.table} with no data`);
          await assert.rejects(appClient.query(attach), (err: unknown) => refusalOf(err) === "no privilege", t.fn);
        } finally {
          // Destroyed rather than returned, so its temporary table goes with it.
          appClient.release(true);
        }
        const ownerClient = await owner.connect();
        try {
          await ownerClient.query(`create temporary table spoof as select * from public.${t.table} with no data`);
          // One row goes in before the trigger, for the deletes that fire it.
          await ownerClient.query(t.fire, t.values(w));
          await ownerClient.query(attach);
          const refused = (err: { code?: string; message?: string }) => err.code === "42501" && new RegExp(`^${t.fn}\\(\\) runs only as the trigger on ${t.table}`).test(err.message ?? "");
          if (t.on.includes("insert")) await assert.rejects(ownerClient.query(t.fire, t.values(w)), refused, `${t.fn} on an insert`);
          if (t.on.includes("delete")) await assert.rejects(ownerClient.query("delete from spoof"), refused, `${t.fn} on a delete`);
        } finally {
          ownerClient.release(true);
        }
      }
      assert.deepEqual(await state(), before, "no budget, queue row or count moved");
    } finally {
      await app.end();
      await owner.end();
      await db.drop();
    }
  });

  test("hoard_image_in_budget(), hoard_lock_images() and hoard_keep_image() answer only a writer of the image's budget in the scope's open campaign with no preview, and nothing for a Viewer, a reader who does not write the budget, a preview, an archived campaign, another campaign or another budget", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const owner = ownerPool(db.url);
    const app = testPool({ connectionString: db.url, max: 2 });
    try {
      const [dm, player, viewer, dm2] = [await insertAccount(owner), await insertAccount(owner), await insertAccount(owner), await insertAccount(owner)];
      const [one, two] = [randomUUID(), randomUUID()];
      await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $3), ($2, 'Two', $4)", [one, two, dm, dm2]);
      await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $3, 'dm'), ($1, $4, 'player'), ($1, $5, 'viewer'), ($2, $6, 'dm'), ($2, $3, 'dm')", [one, two, dm, player, viewer, dm2]);
      await insertPage(owner, { campaign: one, owner: player });
      // The DM also owns an only-me page, as a promoted DM may, so a refusal of the Player's budget is about whose it is.
      await insertPage(owner, { campaign: one, owner: dm });
      // An image a party page uses, which the Player and the Viewer read and do not write, and which a DM locks but never
      // keeps, since its 48 hours are not running.
      const used = await insertImage(owner, { campaign: one, createdBy: dm });
      await insertUse(owner, one, await insertPage(owner, { campaign: one, createdBy: dm, audience: "party" }), used);
      const dms = await insertImage(owner, { campaign: one, createdBy: dm });
      const players = await insertImage(owner, { campaign: one, owner: player });
      const viewers = await insertImage(owner, { campaign: one, owner: viewer });
      const theirs = await insertImage(owner, { campaign: two, createdBy: dm2 });
      const all = [dms, players, viewers, theirs, used];
      const since = async () => (await owner.query("select id, unused_since from assets order by id")).rows;
      const unchanged = await since();
      const asked = new Set<string>();
      const fn = asking(asked);

      type Answers = { inBudget: Record<string, boolean>; locked: number; kept: string[] };
      const ask = (account: string, campaign: string, preview?: string): Promise<Answers> => {
        const rollback = new Error("roll back");
        let out: Answers | undefined;
        return withScope(app, { account, campaign }, async (tx) => {
          if (preview !== undefined) await tx.query("select set_config('hoard.preview', $1, true)", [preview]);
          const inBudget: Record<string, boolean> = {};
          for (const [name, image, pageOwner] of [
            ["dms as the DMs'", dms, null],
            ["dms as the Player's", dms, player],
            ["players as the Player's", players, player],
            ["players as the DMs'", players, null],
            ["viewers as the Viewer's", viewers, viewer],
            ["theirs as the DMs'", theirs, null],
            ["used as the DMs'", used, null],
            ["used as the Player's", used, player],
          ] as const) {
            inBudget[name] = (await tx.query<{ yes: boolean }>(`select ${fn("hoard_image_in_budget")}($1, $2) as yes`, [image, pageOwner])).rows[0]!.yes;
          }
          const locked = (await tx.query<{ n: number }>(`select ${fn("hoard_lock_images")}($1::uuid[]) as n`, [all])).rows[0]!.n;
          const kept: string[] = [];
          for (const image of all) if ((await tx.query<{ yes: boolean }>(`select ${fn("hoard_keep_image")}($1) as yes`, [image])).rows[0]!.yes) kept.push(image);
          out = { inBudget, locked, kept };
          throw rollback;
        }).then(
          () => out!,
          (err: unknown) => {
            if (err !== rollback) throw err;
            return out!;
          },
        );
      };
      const none = (inBudget: Partial<Record<string, boolean>> = {}): Answers => ({
        inBudget: { "dms as the DMs'": false, "dms as the Player's": false, "players as the Player's": false, "players as the DMs'": false, "viewers as the Viewer's": false, "theirs as the DMs'": false, "used as the DMs'": false, "used as the Player's": false, ...inBudget },
        locked: 0,
        kept: [],
      });

      assert.deepEqual(await ask(dm, one), { ...none({ "dms as the DMs'": true, "used as the DMs'": true }), locked: 2, kept: [dms] }, "a DM writes the DMs' budget alone, and keeps only an unused image");
      assert.deepEqual(await ask(player, one), { ...none({ "players as the Player's": true }), locked: 1, kept: [players] }, "a Player writes their own alone, and nothing of a DM image she reads");
      assert.deepEqual(await withScope(app, { account: player, campaign: one }, async (tx) => (await tx.query("select id from assets where id = $1", [used])).rowCount), 1, "which she does read");
      assert.deepEqual(await ask(viewer, one), none(), "a Viewer writes nothing, their own budget from when they played included");
      assert.deepEqual(await ask(dm, one, player), none(), "a DM's preview of the Player");
      assert.deepEqual(await ask(dm, one, "party"), none(), "a DM's preview of the party");
      assert.deepEqual(await ask(dm2, one), none(), "another campaign's DM naming this one");
      assert.deepEqual(await ask(dm, two), { ...none({ "theirs as the DMs'": true }), locked: 1, kept: [theirs] }, "in its own scope the other campaign's image is the DM's to write, and this one's are not");
      await owner.query("update campaigns set archived_at = now() where id = $1", [one]);
      assert.deepEqual(await ask(dm, one), none(), "an archived campaign's DM");
      assert.deepEqual(await ask(player, one), none(), "and its Player");
      assert.deepEqual(await since(), unchanged, "each ask rolled back what it kept");
      assert.deepEqual([...asked].sort(), [...BUDGET_DEFINERS].sort(), "the asks are the budget's definers, each of them");
    } finally {
      await app.end();
      await owner.end();
      await db.drop();
    }
  });

  test("the cleanup's definers, the purge's two included (D-261211-10), answer and change nothing in an account scope, a campaign scope or another campaign's, or for a null campaign, and with no scope name the campaigns due, purge, sweep an image unused for 48 hours, name its queued files, move them off the queue and say which IDs still have rows", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const owner = ownerPool(db.url);
    const app = testPool({ connectionString: db.url, max: 2 });
    try {
      const [dm, dm2] = [await insertAccount(owner), await insertAccount(owner)];
      const [campaign, other] = [randomUUID(), randomUUID()];
      await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $3), ($2, 'Two', $4)", [campaign, other, dm, dm2]);
      await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $3, 'dm'), ($2, $4, 'dm')", [campaign, other, dm, dm2]);
      // A page in each campaign's trash for 31 days, which the purge deletes.
      const days31 = new Date(Date.now() - 31 * 86_400_000);
      const [stale, otherStale] = [await insertPage(owner, { campaign, createdBy: dm, trashedAt: days31 }), await insertPage(owner, { campaign: other, createdBy: dm2, trashedAt: days31 })];
      const [old, recent, gone] = [await insertImage(owner, { campaign }), await insertImage(owner, { campaign }), await insertImage(owner, { campaign })];
      await owner.query("update assets set unused_since = now() - interval '49 hours' where id = $1", [old]);
      await owner.query("update assets set unused_since = now() - interval '47 hours' where id = $1", [recent]);
      await owner.query("delete from assets where id = $1", [gone]);
      const state = async () => ({
        images: (await owner.query("select id from assets order by id")).rows,
        queue: (await owner.query("select id, pipeline, phone from image_files_gone order by id")).rows,
        budget: (await owner.query("select bytes from image_bytes")).rows,
        pages: (await owner.query<{ id: string }>("select id from pages order by id")).rows.map((r) => r.id),
      });
      const before = await state();
      assert.deepEqual(before.pages, [stale, otherStale].sort());
      assert.deepEqual(before.queue, [{ id: gone, pipeline: PIPELINE, phone: true }], "the deletion queued its files");
      assert.deepEqual(before.budget, [{ bytes: String(2 * SMALL_IMAGE_BYTES) }], "and took its bytes from its budget");

      const asked = new Set<string>();
      const fn = asking(asked);
      const asks = async (tx: pg.ClientBase) => ({
        swept: (await tx.query(`select * from ${fn("hoard_sweep_images")}($1)`, [campaign])).rows,
        queued: (await tx.query(`select * from ${fn("hoard_files_gone")}($1)`, [campaign])).rows,
        moved: (await tx.query<{ n: number }>(`select ${fn("hoard_files_moved")}($1, $2::uuid[]) as n`, [campaign, [gone]])).rows[0]!.n,
        rows: (await tx.query(`select r as id from ${fn("hoard_image_rows")}($1, $2::uuid[]) r`, [campaign, [old, recent, gone]])).rows,
        folders: (await tx.query(`select r as id from ${fn("hoard_campaign_rows")}($1::uuid[]) r`, [[campaign, randomUUID()]])).rows,
        due: (await tx.query<{ id: string }>(`select c as id from ${fn("hoard_purge_due")}() c`)).rows.map((r) => r.id),
        purged: (await tx.query(`select * from ${fn("hoard_purge_campaign")}($1)`, [campaign])).rows,
      });
      const nothing = { swept: [], queued: [], moved: 0, rows: [], folders: [], due: [], purged: [] };
      assert.deepEqual(await withScope(app, { account: dm, campaign }, asks), nothing, "in the DM's campaign scope");
      assert.deepEqual(await withScope(app, { account: dm }, asks), nothing, "in the DM's account scope");
      assert.deepEqual(await withScope(app, { account: dm2, campaign: other }, asks), nothing, "in another campaign's scope");
      assert.deepEqual(await state(), before);
      assert.deepEqual(
        await withTx(app, async (tx) => ({
          swept: (await tx.query("select * from hoard_sweep_images(null)")).rows,
          queued: (await tx.query("select * from hoard_files_gone(null)")).rows,
          moved: (await tx.query<{ n: number }>("select hoard_files_moved(null, null) as n")).rows[0]!.n,
        })),
        { swept: [], queued: [], moved: 0 },
        "a null campaign",
      );
      assert.deepEqual(await state(), before);

      const answered = await withTx(app, asks);
      assert.deepEqual(answered.due, [campaign, other].sort(), "with no scope both campaigns are due");
      assert.deepEqual(answered.purged, [{ pages_deleted: "1", links_deleted: "0" }], "and the purge takes this one's page");
      assert.deepEqual(answered.swept, [{ image_id: old, pipeline: PIPELINE, phone: true, bytes: SMALL_IMAGE_BYTES }], "the image unused for 49 hours goes, and the one unused for 47 stays");
      assert.deepEqual(answered.queued, [gone, old].sort().map((id) => ({ image_id: id, pipeline: PIPELINE, phone: true })), "the queue, which the sweep's own deletion joined");
      assert.equal(answered.moved, 1);
      assert.deepEqual(answered.rows, [{ id: recent }]);
      assert.deepEqual(answered.folders, [{ id: campaign }]);
      assert.deepEqual([...asked].sort(), [...CLEANUP_DEFINERS, ...PURGE_DEFINERS].sort(), "the asks are the cleanup's and the purge's definers, each of them");
      assert.deepEqual(await state(), {
        images: [{ id: recent }],
        queue: [{ id: old, pipeline: PIPELINE, phone: true }],
        budget: [{ bytes: String(SMALL_IMAGE_BYTES) }],
        pages: [otherStale],
      }, "the sweep's own deletion queued its files and took its bytes");
      // A campaign's deletion leaves one row for its folder, in place of its images' own.
      await owner.query("delete from campaigns where id = $1", [campaign]);
      assert.deepEqual((await owner.query("select campaign_id, id from image_files_gone")).rows, [{ campaign_id: campaign, id: null }]);
      assert.deepEqual((await withTx(app, (tx) => tx.query("select * from hoard_files_gone($1)", [campaign]))).rows, [{ image_id: null, pipeline: null, phone: null }]);
      assert.equal((await withTx(app, (tx) => tx.query<{ n: number }>("select hoard_files_moved($1, null) as n", [campaign]))).rows[0]!.n, 1, "a null list moves the folder's row");
      assert.equal((await owner.query("select 1 from image_files_gone")).rowCount, 0);
    } finally {
      await app.end();
      await owner.end();
      await db.drop();
    }
  });
});

describe("every guard has its test (docs/design/m4b-images.md, OPUS-5)", () => {
  /** This file, as the guard map names it. */
  const GUARD_HERE = "campaigns/catalog.itest.ts";
  /** Every trigger function, with the test file that refuses it on a copy of another table. */
  const TRIGGER_GUARDS: Readonly<Record<string, string>> = {
    hoard_keep_a_dm: "campaigns/rls.itest.ts",
    hoard_page_bytes_moved: "pages/schema.itest.ts",
    hoard_record_departure: "pages/departures.itest.ts",
    hoard_forget_reader: "campaigns/catalog.itest.ts",
    hoard_wait_for_cleanup: "campaigns/catalog.itest.ts",
    hoard_trim_history: "campaigns/catalog.itest.ts",
    hoard_history_gone: "campaigns/catalog.itest.ts",
    hoard_lock_history: "campaigns/catalog.itest.ts",
    hoard_check_readers: "campaigns/catalog.itest.ts",
    hoard_image_bytes_moved: "campaigns/catalog.itest.ts",
    hoard_image_gone: "campaigns/catalog.itest.ts",
    hoard_campaign_images_gone: "campaigns/catalog.itest.ts",
    hoard_image_use_counted: "campaigns/catalog.itest.ts",
    hoard_lock_page_images: "campaigns/catalog.itest.ts",
    hoard_account_gone: "restore.itest.ts",
    hoard_deleting_unkept: "http/secretCap.itest.ts",
    hoard_secrets_capped: "http/secretCap.itest.ts",
  };
  /**
   * Every definer the app's role may execute, with the test file that checks what it answers a caller outside its
   * guard, and the words that file holds for it when they are not the function's name.
   */
  const APP_DEFINERS: Readonly<Record<string, readonly [file: string, holds?: string]>> = {
    hoard_role: ["campaigns/rls.itest.ts", "the actor boundary"],
    hoard_campaign_unclaimed: ["campaigns/rls.itest.ts", "only its creator claims a campaign"],
    hoard_invite_preview: ["campaigns/rls.itest.ts"],
    hoard_invite_live: ["campaigns/rls.itest.ts"],
    hoard_signup_invite_preview: ["http/signUpInvites.itest.ts"],
    hoard_redeem_invite: ["campaigns/rls.itest.ts"],
    hoard_redeem_signup_invite: ["campaigns/rls.itest.ts"],
    hoard_prune_campaign_invites: ["campaigns/rls.itest.ts"],
    hoard_can_write: ["pages/access.itest.ts"],
    hoard_owns_only_me: ["campaigns/catalog.itest.ts"],
    hoard_history_trimmed: ["pages/history.itest.ts"],
    hoard_viewer_id: ["pages/access.itest.ts"],
    hoard_viewer_role: ["pages/access.itest.ts"],
    hoard_free_seat: ["pages/departures.itest.ts"],
    hoard_held_seats: ["pages/departures.itest.ts"],
    hoard_named_campaigns: ["pages/history.itest.ts"],
    hoard_purge_due: ["campaigns/catalog.itest.ts"],
    hoard_purge_campaign: ["campaigns/catalog.itest.ts"],
    hoard_image_in_budget: ["campaigns/catalog.itest.ts"],
    hoard_lock_images: ["campaigns/catalog.itest.ts"],
    hoard_keep_image: ["campaigns/catalog.itest.ts"],
    hoard_sweep_images: ["campaigns/catalog.itest.ts"],
    hoard_files_gone: ["campaigns/catalog.itest.ts"],
    hoard_files_moved: ["campaigns/catalog.itest.ts"],
    hoard_image_rows: ["campaigns/catalog.itest.ts"],
    hoard_campaign_rows: ["campaigns/catalog.itest.ts"],
    hoard_secrets_within_cap: ["http/secretCap.itest.ts"],
    hoard_forget_account: ["http/secretCap.itest.ts"],
    hoard_clean_readers: ["campaigns/readerCleanups.itest.ts"],
    hoard_open_reader_cleanups: ["campaigns/readerCleanups.itest.ts"],
  };

  test("the trigger functions and the definers the app's role executes are exactly the ones listed with a test of their guard, so a new one fails here until its guard is tested", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const owner = ownerPool(db.url);
    try {
      const names = async (sql: string) => (await owner.query<{ name: string }>(sql, [TEST_APP_ROLE])).rows.map((r) => r.name);
      const triggers = await names("select p.proname as name from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prorettype = 'trigger'::regtype and $1::text is not null order by 1");
      assert.deepEqual(triggers, Object.keys(TRIGGER_GUARDS).sort(), "trigger functions");
      const definers = await names("select p.proname as name from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.prorettype <> 'trigger'::regtype and has_function_privilege($1, p.oid, 'EXECUTE') order by 1");
      assert.deepEqual(definers, Object.keys(APP_DEFINERS).sort(), "definers the app's role executes");
      // This file's own text names every function the map sends here, so its guards are held to the lists its tests
      // run through instead (OPUS-7, FABLE-6), and every other file's text must name the function or the words given.
      const mappedHere = [
        ...Object.entries(TRIGGER_GUARDS).flatMap(([fn, file]) => (file === GUARD_HERE ? [fn] : [])),
        ...Object.entries(APP_DEFINERS).flatMap(([fn, [file]]) => (file === GUARD_HERE ? [fn] : [])),
      ].sort();
      assert.deepEqual(mappedHere, [...GUARDED_HERE].sort(), "the guards mapped to this file are the ones its tests run through");
      const read = (file: string) => readFile(new URL(`../${file}`, import.meta.url), "utf8");
      for (const [fn, file] of Object.entries(TRIGGER_GUARDS)) if (file !== GUARD_HERE) assert.ok((await read(file)).includes(fn), `${file} tests ${fn}`);
      for (const [fn, [file, holds]] of Object.entries(APP_DEFINERS)) if (file !== GUARD_HERE) assert.ok((await read(file)).includes(holds ?? fn), `${file} tests ${fn}`);
    } finally {
      await owner.end();
      await db.drop();
    }
  });
});
