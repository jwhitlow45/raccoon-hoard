import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import type pg from "pg";
import { DEVELOPMENT_SECRET_KEY } from "../config.ts";
import { prepareDatabase } from "../db.ts";
import { asOwner, DATABASE_URL, insertAccount, insertPage, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, TEST_APP_ROLE, testPool, Throwaways } from "../itesting.ts";

/**
 * The catalog test (docs/design/m2-campaigns.md, sections 2 and 12): what
 * Postgres's own catalog says about the schema and the app's role, so a
 * later table, view or function that would read past the policies fails
 * here before it ships.
 */

/** The tables with no campaign rows, which carry no row-level security. A new table goes here or carries a `campaign_id`. */
const ACCOUNT_TABLES = ["server_facts", "server_settings", "users", "auth_sessions", "signup_invites", "email_tokens", "rate_events"];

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
  /**
   * Each trigger function milestone 4 adds, the table it runs for, how a copy of that table attaches it, an insert
   * of a row into the copy, and for a trigger on updates the update that fires it.
   */
  const REVEAL = "insert into spoof (campaign_id, page_id, id, from_audience, to_audience, seq) values ($1, $2, gen_random_uuid(), 'dms', 'party', 1)";
  const TRIGGERS: ReadonlyArray<{ fn: string; table: string; on: string; each: string; fire: string; update?: string }> = [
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
      fn: "hoard_check_readers",
      table: "pages",
      on: "before insert or update of readers, campaign_id",
      each: "for each row",
      fire: "insert into spoof (id, campaign_id, audience, readers) values (gen_random_uuid(), $1, 'chosen', array[$2]::uuid[])",
      update: "update spoof set readers = readers",
    },
  ];

  test("the viewer functions and hoard_owns_only_me() are definers the app's role executes, hoard_preview() is not, and the history and reader triggers are definers no one but the owner executes", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const owner = ownerPool(db.url);
    try {
      const { rows } = await owner.query<{ name: string; definer: boolean; app: boolean; everyone: boolean }>(
        `select p.proname as name, p.prosecdef as definer, has_function_privilege($1, p.oid, 'EXECUTE') as app,
                (p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE')) as everyone
           from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any($2) order by 1`,
        [TEST_APP_ROLE, ["hoard_preview", "hoard_viewer_id", "hoard_viewer_role", "hoard_owns_only_me", ...TRIGGERS.map((t) => t.fn)]],
      );
      const row = (definer: boolean, app: boolean) => ({ definer, app, everyone: false });
      assert.deepEqual(Object.fromEntries(rows.map(({ name, ...rest }) => [name, rest])), {
        hoard_check_readers: row(true, false),
        hoard_forget_reader: row(true, false),
        hoard_history_gone: row(true, false),
        hoard_lock_history: row(true, false),
        hoard_owns_only_me: row(true, true),
        hoard_preview: row(false, true),
        hoard_trim_history: row(true, false),
        hoard_viewer_id: row(true, true),
        hoard_viewer_role: row(true, true),
      });
      assert.deepEqual(await catalogProblems(owner, TEST_APP_ROLE), [], "and the catalog's rules hold for each");
    } finally {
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
      for (const t of TRIGGERS) {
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
});
