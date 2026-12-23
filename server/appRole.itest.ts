import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { buildApp } from "./app.ts";
import { withTx } from "./auth/tx.ts";
import { DEVELOPMENT_SECRET_KEY, loadConfig } from "./config.ts";
import { appPoolConfig, appRolePassword, closePool, getPool, HARMLESS_SETTINGS, PINNED_SETTINGS, prepareDatabase, provisionLogin, runSchemaOn, scramVerifier, type DatabaseSettings } from "./db.ts";
import { asOwner, DATABASE_URL, ownerPool, prepareTestDatabase, quoteIdent, scratchDatabase, TEST_APP_ROLE, testPool, testSettings, Throwaways } from "./itesting.ts";
import { forgetSchemaRun } from "./schemaRun.ts";
import { LogCapture } from "./testing.ts";

/**
 * The app's own database login (docs/design/m2-campaigns.md, section 2 and
 * Appendix C, and section 12's "The app's login"). Every test that changes
 * a role's password, attributes, memberships or settings does it to a
 * throwaway role of its own, dropped in `finally`, so a test running beside
 * it never meets a changed shared role.
 */

const OWNER = new URL(DATABASE_URL).username;

function settingsFor(url: string, appRole: string, secretKey: Buffer = DEVELOPMENT_SECRET_KEY): DatabaseSettings {
  return { DATABASE_URL: url, appRole, secretKey };
}

/** A database URL that logs in as `user` with `password`. */
function urlAs(url: string, user: string, password: string): string {
  const out = new URL(url);
  out.username = user;
  out.password = password;
  return out.toString();
}

/** Null when the app's role logs in with these settings, else the error's code. */
async function loginCode(settings: DatabaseSettings): Promise<string | null> {
  const client = new pg.Client(appPoolConfig(settings));
  client.on("error", () => undefined);
  try {
    await client.connect();
    return null;
  } catch (err) {
    return String((err as { code?: unknown }).code);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** The verifier Postgres keeps for a role, which changes whenever its password is set, since each set draws a new salt. */
async function storedPassword(role: string): Promise<string | null> {
  return asOwner(DATABASE_URL, async (c) => (await c.query<{ p: string | null }>("select rolpassword as p from pg_authid where rolname = $1", [role])).rows[0]?.p ?? null);
}

/** `fn` on one connection as the app's role. */
async function asApp<T>(settings: DatabaseSettings, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client(appPoolConfig(settings));
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** A login role with CREATEROLE and no superuser, as a managed Postgres gives an operator, and its password. */
async function createroleLogin(throwaways: Throwaways): Promise<{ name: string; password: string }> {
  const name = throwaways.role();
  const password = randomBytes(18).toString("base64url");
  await asOwner(DATABASE_URL, (c) => c.query(`create role ${name} login createrole password '${password}'`));
  return { name, password };
}

async function messageOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  assert.fail("expected a refusal");
}

describe("the runtime pool", () => {
  test("getPool() and testPool() log in as the app's role with the password SECRET_KEY derives, and another key is refused", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const pool = getPool(testSettings(db.url));
    const tests = testPool({ connectionString: db.url });
    try {
      for (const p of [pool, tests]) assert.equal((await p.query<{ u: string }>("select current_user as u")).rows[0]?.u, TEST_APP_ROLE);
      assert.equal(await loginCode(settingsFor(db.url, TEST_APP_ROLE, Buffer.alloc(32, 9))), "28P01");
    } finally {
      await closePool();
      await tests.end();
      await db.drop();
    }
  });

  test("buildApp() refuses the owner's pool, and a role that bypasses row-level security or creates in public", async () => {
    const throwaways = new Throwaways();
    const pools: pg.Pool[] = [];
    try {
      const db = await throwaways.database();
      await prepareTestDatabase(db.url);
      const config = (role: string) => loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: role });
      const build = (role: string, pool: pg.Pool) => buildApp({ config: config(role), pool, log: new LogCapture(), dist: null });

      const asOwnerPool = ownerPool(db.url);
      pools.push(asOwnerPool);
      assert.match(await messageOf(build(TEST_APP_ROLE, asOwnerPool)), /logs in as another role than hoard_test_app, is a superuser, bypasses row-level security, can create in the public schema/);

      for (const [grant, problem] of [
        ["alter role %I bypassrls", /^Refusing to serve requests: the database pool bypasses row-level security\.$/],
        ["grant create on schema public to %I", /^Refusing to serve requests: the database pool can create in the public schema\.$/],
      ] as const) {
        const role = throwaways.role();
        const password = appRolePassword(DEVELOPMENT_SECRET_KEY, role);
        await asOwner(db.url, async (c) => {
          await c.query(`create role ${role} login noinherit password '${scramVerifier(password)}'`);
          await c.query(grant.replace("%I", role));
        });
        const pool = new pg.Pool(appPoolConfig(settingsFor(db.url, role)));
        pools.push(pool);
        assert.match(await messageOf(build(role, pool)), problem);
      }

      const app = testPool({ connectionString: db.url });
      pools.push(app);
      await (await build(TEST_APP_ROLE, app)).close();
    } finally {
      await Promise.all(pools.map((p) => p.end()));
      await throwaways.cleanup();
    }
  });
});

describe("the schema's checks of the app's role", () => {
  test("refuse each other attribute, a membership and a member that can act as the role, naming what they found and the fix", async () => {
    const throwaways = new Throwaways();
    try {
      const db = await throwaways.database();
      const app = throwaways.role();
      const settings = settingsFor(db.url, app);
      await prepareDatabase(settings, { warn: () => undefined });
      const fix = (sql: string) => asOwner(DATABASE_URL, (c) => c.query(sql));
      const tail = "as a superuser, or set DATABASE_APP_ROLE to another name.";

      for (const [give, name, cure] of [
        ["superuser", "superuser", "nosuperuser"],
        ["bypassrls", "bypassrls", "nobypassrls"],
        ["createrole", "createrole", "nocreaterole"],
        ["createdb", "createdb", "nocreatedb"],
        ["replication", "replication", "noreplication"],
        ["inherit", "inherit", "noinherit"],
        ["nologin", "nologin", "login"],
      ] as const) {
        await fix(`alter role ${app} ${give}`);
        assert.equal(await messageOf(prepareDatabase(settings, { warn: () => undefined })), `The database role ${app} has ${name}. Run "alter role ${app} ${cure}" ${tail}`);
        await fix(`alter role ${app} ${cure}`);
      }
      await fix(`alter role ${app} createdb inherit`);
      assert.equal(await messageOf(prepareDatabase(settings, { warn: () => undefined })), `The database role ${app} has createdb, inherit. Run "alter role ${app} nocreatedb noinherit" ${tail}`);
      await fix(`alter role ${app} nocreatedb noinherit`);

      await fix(`grant pg_read_all_data to ${app}`);
      assert.equal(await messageOf(prepareDatabase(settings, { warn: () => undefined })), `The database role ${app} is a member of pg_read_all_data. Run "revoke pg_read_all_data from ${app}" ${tail}`);
      await fix(`revoke pg_read_all_data from ${app}`);

      // regrole quotes a name that needs it once, and quote_ident() around it would quote it again.
      const mixed = throwaways.named(`Mixed Role ${randomBytes(3).toString("hex")}`);
      await fix(`create role ${quoteIdent(mixed)}`);
      await fix(`grant ${quoteIdent(mixed)} to ${app}`);
      assert.equal(await messageOf(prepareDatabase(settings, { warn: () => undefined })), `The database role ${app} is a member of "${mixed}". Run "revoke "${mixed}" from ${app}" ${tail}`);
      await fix(`revoke ${quoteIdent(mixed)} from ${app}`);

      const member = throwaways.role();
      await fix(`create role ${member}`);
      for (const options of ["inherit true, set false", "inherit false, set true"]) {
        await fix(`grant ${app} to ${member} with ${options}`);
        assert.equal(
          await messageOf(prepareDatabase(settings, { warn: () => undefined })),
          `The roles ${member} can act as the database role ${app}. Run "revoke set option for ${app} from ${member}" and "revoke inherit option for ${app} from ${member}" ${tail}`,
        );
        await fix(`revoke ${app} from ${member}`);
      }
      // ADMIN alone lets a login manage the role without acting as it, as Postgres records for a CREATEROLE creator.
      await fix(`grant ${app} to ${member} with admin true, inherit false, set false`);
      await prepareDatabase(settings, { warn: () => undefined });
      assert.equal(await loginCode(settings), null);
    } finally {
      await throwaways.cleanup();
    }
  });

  test("take a role a CREATEROLE login makes, which holds ADMIN on it and nothing more, even with createrole_self_grant set", async () => {
    const throwaways = new Throwaways();
    try {
      const creator = await createroleLogin(throwaways);
      await asOwner(DATABASE_URL, (c) => c.query(`alter role ${creator.name} set createrole_self_grant = 'set, inherit'`));
      const db = await throwaways.database(creator.name);
      const app = throwaways.role();
      const settings = settingsFor(urlAs(db.url, creator.name, creator.password), app);
      await prepareDatabase(settings, { warn: () => undefined });
      assert.equal(await loginCode(settings), null);
      const grants = await asOwner(DATABASE_URL, async (c) =>
        (await c.query("select member::regrole::text as member, admin_option, inherit_option, set_option from pg_auth_members where roleid = $1::regrole", [app])).rows,
      );
      assert.deepEqual(grants, [{ member: creator.name, admin_option: true, inherit_option: false, set_option: false }]);
      // The creator's next boot finds the role it made and changes nothing. The record of the first run would skip
      // the second's, whose role checks this test means to run (server/schemaRun.ts).
      const stored = await storedPassword(app);
      await asOwner(db.url, (c) => forgetSchemaRun(c));
      await prepareDatabase(settings, { warn: () => undefined });
      assert.equal(await storedPassword(app), stored);
    } finally {
      await throwaways.cleanup();
    }
  });

  test("stop a CREATEROLE login at a role another login made, naming the grant that fixes it", async () => {
    const throwaways = new Throwaways();
    try {
      const creator = await createroleLogin(throwaways);
      const db = await throwaways.database(creator.name);
      const app = throwaways.role();
      await asOwner(DATABASE_URL, (c) => c.query(`create role ${app} login noinherit`));
      const settings = settingsFor(urlAs(db.url, creator.name, creator.password), app);
      const grant = `grant ${app} to ${creator.name} with admin true, inherit false, set false`;
      const message = await messageOf(prepareDatabase(settings, { warn: () => undefined }));
      assert.equal(message, `The database login ${creator.name} cannot set the password of the database role ${app}, which another login made. Run "${grant}" as a superuser, or set DATABASE_APP_ROLE to another name.`);
      assert.ok(!message.includes(creator.password) && !message.includes(appRolePassword(DEVELOPMENT_SECRET_KEY, app)));
      await asOwner(DATABASE_URL, (c) => c.query(grant));
      await prepareDatabase(settings, { warn: () => undefined });
      assert.equal(await loginCode(settings), null);
    } finally {
      await throwaways.cleanup();
    }
  });
});

describe("the app's password", () => {
  test("is set only when the login fails for it: a new key or a new role name at the next boot, never a boot whose login works", async () => {
    const throwaways = new Throwaways();
    try {
      const db = await throwaways.database();
      const app = throwaways.role();
      const first = settingsFor(db.url, app, Buffer.alloc(32, 1));
      await prepareDatabase(first, { warn: () => undefined });
      assert.equal(await loginCode(first), null);
      const stored = await storedPassword(app);
      await prepareDatabase(first, { warn: () => undefined });
      assert.equal(await storedPassword(app), stored, "a boot whose login works writes no catalog row");

      const rotated = settingsFor(db.url, app, Buffer.alloc(32, 2));
      await prepareDatabase(rotated, { warn: () => undefined });
      assert.equal(await loginCode(rotated), null);
      assert.equal(await loginCode(first), "28P01", "the old key's password no longer works");

      const renamed = settingsFor(db.url, throwaways.role(), Buffer.alloc(32, 2));
      await prepareDatabase(renamed, { warn: () => undefined });
      assert.equal(await loginCode(renamed), null);
      assert.notEqual(appRolePassword(rotated.secretKey, renamed.appRole), appRolePassword(rotated.secretKey, app));
    } finally {
      await throwaways.cleanup();
    }
  });

  test("is not set when the login fails for any other reason, and the boot stops with that reason and the role", async () => {
    const throwaways = new Throwaways();
    try {
      const db = await throwaways.database();
      const app = throwaways.role();
      const settings = settingsFor(db.url, app);
      await prepareDatabase(settings, { warn: () => undefined });
      await asOwner(DATABASE_URL, (c) => c.query(`alter role ${app} connection limit 0`));
      const stored = await storedPassword(app);
      const refusal = prepareDatabase(settings, { warn: () => undefined });
      await assert.rejects(refusal, (err: Error & { code?: unknown }) => {
        assert.equal(err.code, "53300");
        assert.match(err.message, new RegExp(`^The app could not log in to the database as the role ${app}: too many connections for role "${app}"$`));
        assert.ok(!err.message.includes(appRolePassword(DEVELOPMENT_SECRET_KEY, app)));
        return true;
      });
      assert.equal(await storedPassword(app), stored);
    } finally {
      await throwaways.cleanup();
    }
  });

  test("stops the boot when the login still fails after the password is set", async () => {
    const throwaways = new Throwaways();
    try {
      const db = await throwaways.database();
      const app = throwaways.role();
      const settings = settingsFor(db.url, app);
      await prepareDatabase(settings, { warn: () => undefined });
      // An expired password fails as a wrong one does, and setting a new one leaves the expiry.
      await asOwner(DATABASE_URL, (c) => c.query(`alter role ${app} valid until '2000-01-01'`));
      await assert.rejects(prepareDatabase(settings, { warn: () => undefined }), (err: Error & { code?: unknown }) => {
        assert.equal(err.code, "28P01");
        assert.match(err.message, new RegExp(`^The app could not log in to the database as the role ${app}: `));
        return true;
      });
    } finally {
      await throwaways.cleanup();
    }
  });

  test("a password the role sets for itself locks new logins out until the next boot sets it again", async () => {
    const throwaways = new Throwaways();
    try {
      const db = await throwaways.database();
      const app = throwaways.role();
      const settings = settingsFor(db.url, app);
      await prepareDatabase(settings, { warn: () => undefined });
      await asApp(settings, async (client) => {
        await client.query(`alter role ${app} password '${randomBytes(12).toString("hex")}'`);
        assert.equal(await loginCode(settings), "28P01");
        assert.equal((await client.query("select 1 as one")).rows[0]?.one, 1, "a connection already open keeps working");
      });
      await prepareDatabase(settings, { warn: () => undefined });
      assert.equal(await loginCode(settings), null);
    } finally {
      await throwaways.cleanup();
    }
  });
});

describe("two boots at once", () => {
  test("two databases booting at once for one role both start", async () => {
    const throwaways = new Throwaways();
    try {
      const [one, two] = [await throwaways.database(), await throwaways.database()];
      const app = throwaways.role();
      await Promise.all([one, two].map((db) => prepareDatabase(settingsFor(db.url, app), { warn: () => undefined })));
      for (const db of [one, two]) assert.equal(await loginCode(settingsFor(db.url, app)), null);
    } finally {
      await throwaways.cleanup();
    }
  });

  test("a boot whose password change meets another boot's logs in once more with the password that boot set", { timeout: 30_000 }, async () => {
    const throwaways = new Throwaways();
    const holder = new pg.Client({ connectionString: DATABASE_URL });
    const owner = new pg.Client({ connectionString: DATABASE_URL });
    try {
      const db = await throwaways.database();
      const app = throwaways.role();
      const settings = settingsFor(db.url, app);
      const schemaOwner = ownerPool(db.url);
      try {
        await runSchemaOn(schemaOwner, app);
      } finally {
        await schemaOwner.end();
      }
      // The other boot: it sets the same password and has not committed yet.
      await holder.connect();
      await owner.connect();
      await holder.query("begin");
      await holder.query(`alter role ${app} password '${scramVerifier(appRolePassword(DEVELOPMENT_SECRET_KEY, app))}'`);
      const provisioning = provisionLogin(owner, settings);
      // Polled outside the holder's transaction, which sees one snapshot of pg_stat_activity for its whole life.
      const deadline = Date.now() + 10_000;
      for (;;) {
        const waiting = await asOwner(DATABASE_URL, async (c) =>
          (await c.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like $1", [`alter role ${app} %`])).rows[0]?.n,
        );
        if (waiting === 1) break;
        assert.ok(Date.now() < deadline, "the second password change waits on the first");
        await delay(20);
      }
      await holder.query("commit");
      await provisioning;
      assert.equal(await loginCode(settings), null);
    } finally {
      await holder.end().catch(() => undefined);
      await owner.end().catch(() => undefined);
      await throwaways.cleanup();
    }
  });
});

describe("what the app's login cannot do", () => {
  test("it cannot become the owner by any statement the source test forbids", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    try {
      await asApp(testSettings(db.url), async (client) => {
        for (const sql of [`set role ${OWNER}`, `set session authorization ${OWNER}`, `select set_config('role', '${OWNER}', false)`, `set local role ${OWNER}`]) {
          await assert.rejects(client.query(sql), (err: { code?: string }) => err.code === "42501", sql);
        }
        for (const sql of ["reset role", "set role none", "reset session authorization"]) await client.query(sql);
        const { rows } = await client.query("select current_user as cu, session_user as su");
        assert.deepEqual(rows, [{ cu: TEST_APP_ROLE, su: TEST_APP_ROLE }]);
      });
    } finally {
      await db.drop();
    }
  });

  test("settings it stores for itself are gone after the next schema run, which says so in a warn line", async () => {
    const throwaways = new Throwaways();
    try {
      const db = await throwaways.database();
      const app = throwaways.role();
      const settings = settingsFor(db.url, app);
      await prepareDatabase(settings, { warn: () => undefined });
      const dbName = new URL(db.url).pathname.slice(1);
      await asApp(settings, async (client) => {
        await client.query(`alter role ${app} set statement_timeout = '1ms'`);
        await client.query(`alter role ${app} in database ${dbName} set default_transaction_read_only = on`);
      });
      const stored = () => asOwner(DATABASE_URL, async (c) => (await c.query<{ n: number }>("select count(*)::int as n from pg_db_role_setting where setrole = $1::regrole", [app])).rows[0]?.n);
      assert.equal(await stored(), 2);
      const warnings: Array<{ fields: Record<string, unknown>; msg: string }> = [];
      await prepareDatabase(settings, { warn: (fields, msg) => warnings.push({ fields, msg }) });
      assert.equal(await stored(), 0);
      const line: { fields: Record<string, unknown>; msg: string } = { fields: { warning: `Removed the settings stored for the database role ${app}.` }, msg: "schema warning" };
      assert.deepEqual(warnings, [line, line]);
      // The record of the last run would skip this run, which this test means to make (server/schemaRun.ts).
      await asOwner(db.url, (c) => forgetSchemaRun(c));
      await prepareDatabase(settings, { warn: (fields, msg) => warnings.push({ fields, msg }) });
      assert.equal(warnings.length, 2, "a normal boot finds none");
    } finally {
      await throwaways.cleanup();
    }
  });

  test("hostile settings stored on the role, with no schema run after, never reach a pool from appPoolConfig()", { timeout: 30_000 }, async () => {
    const throwaways = new Throwaways();
    const pools: pg.Pool[] = [];
    try {
      const db = await throwaways.database();
      const app = throwaways.role();
      const settings = settingsFor(db.url, app);
      await prepareDatabase(settings, { warn: () => undefined });
      const hostile: Record<string, string> = {
        default_transaction_read_only: "on",
        search_path: "pg_catalog",
        statement_timeout: "1ms",
        lock_timeout: "1ms",
        idle_in_transaction_session_timeout: "1ms",
        transaction_timeout: "1ms",
        idle_session_timeout: "1ms",
        default_transaction_isolation: "serializable",
        row_security: "off",
        synchronous_commit: "off",
        client_encoding: "LATIN1",
        extra_float_digits: "3",
        DateStyle: "SQL, DMY",
        IntervalStyle: "sql_standard",
        TimeZone: "America/New_York",
        local_preload_libraries: "missing_library",
        exit_on_error: "on",
        tcp_user_timeout: "1",
        array_nulls: "off",
        standard_conforming_strings: "off",
        backslash_quote: "on",
        transform_null_equals: "on",
        gin_fuzzy_search_limit: "1",
        bytea_output: "escape",
        restrict_nonsystem_relation_kind: "view",
        quote_all_identifiers: "on",
        debug_print_parse: "on",
        debug_print_rewritten: "on",
        debug_print_plan: "on",
        log_parameter_max_length_on_error: "-1",
        debug_parallel_query: "on",
        jit: "on",
        "plpgsql.extra_errors": "all",
        "plpgsql.extra_warnings": "all",
        "plpgsql.print_strict_params": "on",
      };
      assert.deepEqual(Object.keys(hostile).sort(), Object.keys(PINNED_SETTINGS).sort(), "every pinned setting is stored");
      await asOwner(DATABASE_URL, async (c) => {
        for (const [name, value] of Object.entries(hostile)) await c.query(`alter role ${app} set ${name} = '${value}'`);
      });

      // Without the pins, the stored settings bind a plain connection, and the missing library stops it at its start.
      const plain = new pg.Client({ connectionString: urlAs(db.url, app, appRolePassword(DEVELOPMENT_SECRET_KEY, app)) });
      plain.on("error", () => undefined);
      await assert.rejects(plain.connect(), /could not access file .*missing_library/);
      await plain.end().catch(() => undefined);

      const pool = new pg.Pool({ ...appPoolConfig(settings), max: 1 });
      pool.on("error", () => undefined);
      pools.push(pool);
      const name = "Ærwyn of the 龍 Coast";
      const id = randomUUID();
      const read = await withTx(pool, async (tx) => {
        await tx.query("insert into users (id, email, display_name, password_hash) values ($1, $2, $3, 'x')", [id, `${id.slice(0, 8)}@example.com`, name]);
        await delay(50);
        // An error caught at a savepoint leaves the connection and its transaction working.
        await tx.query("savepoint s");
        await assert.rejects(tx.query("select 1 / 0"), (err: { code?: string }) => err.code === "22012");
        await tx.query("rollback to savepoint s");
        return (await tx.query<{ display_name: string }>("select display_name from users where id = $1", [id])).rows[0]?.display_name;
      });
      assert.equal(read, name);
      assert.deepEqual((await pool.query("select $1::text[] as a, $2::bytea::text as b, null = null as n", [[null, "NULL", "a"], Buffer.from([1, 255])])).rows[0], { a: [null, "NULL", "a"], b: "\\x01ff", n: null });
      // New York's clocks went forward that morning, so a day before noon UTC is 23 hours before it there.
      const day = await pool.query<{ s: number }>("select extract(epoch from $1::timestamptz - ($1::timestamptz - interval '1 day'))::int as s", ["2026-03-08T12:00:00Z"]);
      assert.equal(day.rows[0]?.s, 86_400, "a day is 24 hours");
      // A select into of two rows keeps the first, which extra_errors would make an error. Running it loads plpgsql, whose settings pg_settings then lists.
      await pool.query("do $$ declare x int; begin select g into x from generate_series(1, 2) g; end $$");
      await delay(100);
      const { rows } = await pool.query<{ name: string; setting: string; source: string }>(
        "select name, setting, source from pg_settings where lower(name) = any($1) order by name",
        [Object.keys(PINNED_SETTINGS).map((n) => n.toLowerCase())],
      );
      assert.equal(rows.length, Object.keys(PINNED_SETTINGS).length);
      for (const row of rows) assert.equal(row.source, "client", row.name);
      const shown = await pool.query<Record<string, string>>(
        `select ${Object.keys(PINNED_SETTINGS).map((n, i) => `current_setting('${n}') as s${i}`).join(", ")}`,
      );
      const noSpaces = (v: string) => v.replace(/\s/g, "");
      assert.deepEqual(
        Object.keys(PINNED_SETTINGS).map((name, i) => [name, noSpaces(shown.rows[0]![`s${i}`]!)]),
        Object.entries(PINNED_SETTINGS).map(([name, v]) => [name, noSpaces(v)]),
      );
      assert.equal((await pool.query<{ display_name: string }>("select display_name from users where id = $1", [id])).rows[0]?.display_name, name, "after an idle wait past the stored timeouts");
      assert.equal((await pool.query("select count(*)::int as n from campaigns")).rows[0]?.n, 0, "row-level security reads nothing, rather than refusing the query");
    } finally {
      await Promise.all(pools.map((p) => p.end()));
      await throwaways.cleanup();
    }
  });

  test("every setting any role can store on itself is pinned or named harmless, and no name is listed that Postgres lacks", async () => {
    // plpgsql adds its settings when a session loads it, as any session running a function of its does.
    const { rows } = await asOwner(DATABASE_URL, async (c) => {
      await c.query("load 'plpgsql'");
      return c.query<{ name: string }>("select name from pg_settings where context = 'user' order by name");
    });
    const names = rows.map((r) => r.name);
    assert.ok(names.length > 100, `${names.length} settings`);
    assert.deepEqual(
      names.filter((name) => !(name in PINNED_SETTINGS) && !(name in HARMLESS_SETTINGS)),
      [],
      "a setting in neither list, to pin or to name harmless with its reason",
    );
    assert.deepEqual(
      [...Object.keys(PINNED_SETTINGS), ...Object.keys(HARMLESS_SETTINGS)].filter((name) => !names.includes(name)),
      [],
      "a listed setting Postgres does not have",
    );
  });

  test("it cannot store the scope's settings on itself, which would name an actor for every query outside withScope()", async () => {
    const throwaways = new Throwaways();
    try {
      const db = await throwaways.database();
      const app = throwaways.role();
      const settings = settingsFor(db.url, app);
      await prepareDatabase(settings, { warn: () => undefined });
      await asApp(settings, async (client) => {
        for (const name of ["hoard.account_id", "hoard.campaign_id"]) {
          await assert.rejects(client.query(`alter role ${app} set ${name} = '${randomUUID()}'`), (err: { code?: string }) => err.code === "42501", name);
        }
      });
    } finally {
      await throwaways.cleanup();
    }
  });

  test("an app role that owns a table here, or a database, stops the schema run and buildApp(), naming the reassignment", async () => {
    const throwaways = new Throwaways();
    const pools: pg.Pool[] = [];
    try {
      const db = await throwaways.database();
      const app = throwaways.role();
      const settings = settingsFor(db.url, app);
      await prepareDatabase(settings, { warn: () => undefined });
      await asOwner(db.url, (c) => c.query(`alter table campaigns owner to ${app}`));
      // A database is a shared object, counted from any database.
      const owned = await throwaways.database(app);
      const dbName = new URL(db.url).pathname.slice(1);
      assert.equal(
        await messageOf(prepareDatabase(settings, { warn: () => undefined })),
        `The database role ${app} owns objects in the database ${dbName}, the database ${new URL(owned.url).pathname.slice(1)}. Run "reassign owned by ${app} to ${OWNER}", then "drop owned by ${app}", as a superuser ` +
          "in each database it owns objects in, or set DATABASE_APP_ROLE to another name. The next start grants the role its privileges again.",
      );
      const pool = new pg.Pool(appPoolConfig(settings));
      pools.push(pool);
      const config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: app });
      const refusal = "Refusing to serve requests: the database pool owns database objects.";
      assert.equal(await messageOf(buildApp({ config, pool, log: new LogCapture(), dist: null })), refusal);

      // The database alone still refuses both.
      await asOwner(db.url, (c) => c.query(`alter table campaigns owner to ${OWNER}`));
      assert.match(await messageOf(prepareDatabase(settings, { warn: () => undefined })), new RegExp(`^The database role ${app} owns the database ${new URL(owned.url).pathname.slice(1)}\\. `));
      assert.equal(await messageOf(buildApp({ config, pool, log: new LogCapture(), dist: null })), refusal);
    } finally {
      await Promise.all(pools.map((p) => p.end()));
      await throwaways.cleanup();
    }
  });

  test("a large object, default privileges, temporary objects and a table in another database stop neither the schema run nor buildApp()", { timeout: 30_000 }, async () => {
    const throwaways = new Throwaways();
    const pools: pg.Pool[] = [];
    const sessions: pg.Client[] = [];
    try {
      const db = await throwaways.database();
      const other = await throwaways.database();
      const app = throwaways.role();
      const settings = settingsFor(db.url, app);
      await prepareDatabase(settings, { warn: () => undefined });
      // Each needs no privilege, so injected SQL could make it.
      await asApp(settings, async (c) => {
        await c.query("select lo_create(0)");
        await c.query("alter default privileges grant select on tables to public");
      });
      // A temporary table and function of a session still open, as a running server's connection could hold.
      const open = new pg.Client(appPoolConfig(settings));
      open.on("error", () => undefined);
      await open.connect();
      sessions.push(open);
      await open.query("create temporary table scratch (x int)");
      await open.query("create function pg_temp.scratch() returns int language sql as 'select 1'");
      await asOwner(other.url, (c) => c.query(`create table elsewhere (x int); alter table elsewhere owner to ${app}`));
      const owned = await asOwner(db.url, (c) =>
        c.query<{ row: string }>(
          "select distinct (case when dbid = (select oid from pg_database where datname = current_database()) then 'here ' else 'elsewhere ' end) || classid::regclass::text as row " +
            "from pg_shdepend where refobjid = $1::regrole and deptype = 'o' order by 1",
          [app],
        ),
      );
      assert.deepEqual(owned.rows.map((r) => r.row), ["elsewhere pg_class", "here pg_class", "here pg_default_acl", "here pg_largeobject", "here pg_proc"], "each kind of owner row is there");

      // None of them is in the catalog's state the record holds, so the start would skip the run this test means to
      // make (server/schemaRun.ts).
      await asOwner(db.url, (c) => forgetSchemaRun(c));
      await prepareDatabase(settings, { warn: () => undefined });
      const pool = new pg.Pool(appPoolConfig(settings));
      pools.push(pool);
      const config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: app });
      const built = await buildApp({ config, pool, log: new LogCapture(), dist: null });
      await built.close();
    } finally {
      await Promise.all(sessions.map((c) => c.end().catch(() => undefined)));
      await Promise.all(pools.map((p) => p.end()));
      await throwaways.cleanup();
    }
  });
});
