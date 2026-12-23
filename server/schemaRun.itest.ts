import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { runSchema, runSchemaOn } from "./db.ts";
import { ownerPool, prepareTestDatabase, quoteIdent, scratchDatabase, TEST_APP_ROLE, Throwaways } from "./itesting.ts";
import { schemaKey, schemaRunCurrent } from "./schemaRun.ts";

type RunRecord = { file_key: string; state: string; at: Date };

async function schemaFile(): Promise<string> {
  return readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
}

async function lastRun(pool: pg.Pool): Promise<RunRecord | undefined> {
  return (await pool.query<RunRecord>("select file_key, state, at from schema_last_run")).rows[0];
}

/** A database a boot set up, with its owner's pool and its address, dropped after `fn`. */
async function withDatabase(fn: (pool: pg.Pool, url: string) => Promise<void>): Promise<void> {
  const db = await scratchDatabase();
  const pool = ownerPool(db.url);
  try {
    await prepareTestDatabase(db.url);
    await fn(pool, db.url);
  } finally {
    await pool.end();
    await db.drop();
  }
}

/** Whether the start's check would skip the run now. */
async function current(pool: pg.Pool): Promise<boolean> {
  const client = await pool.connect();
  try {
    return await schemaRunCurrent(client, schemaKey(TEST_APP_ROLE, await schemaFile()), TEST_APP_ROLE);
  } finally {
    client.release();
  }
}

/** Asks `check` every 50 ms until it answers true, failing with `what` after 10 seconds. */
async function until(what: string, check: () => Promise<boolean>): Promise<void> {
  for (let waited = 0; !(await check()); waited += 50) {
    assert.ok(waited < 10_000, what);
    await sleep(50);
  }
}

async function one(pool: pg.Pool, sql: string, values: unknown[] = []): Promise<unknown> {
  return Object.values((await pool.query(sql, values)).rows[0] ?? {})[0];
}

/** How many advisory locks this database's sessions hold or wait on, the run's and the check's. */
async function advisoryLocks(pool: pg.Pool): Promise<unknown> {
  return one(pool, "select count(*)::int from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())");
}

/** `client` with the run's own limit cut to `ms`, where pg reads it, from the run's query. */
function withRunLimit(client: pg.Client, ms: number): pg.Client {
  return new Proxy(client, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name);
      if (name !== "query") return typeof value === "function" ? value.bind(target) : value;
      return (q: unknown, ...rest: unknown[]) =>
        (target.query as (...args: unknown[]) => Promise<unknown>)(typeof q === "object" && q !== null && "query_timeout" in q ? { ...q, query_timeout: ms } : q, ...rest);
    },
  });
}

/** What `promise` settled with, its error's message or "passed", or "still waiting" after `ms`. */
async function within(ms: number, promise: Promise<unknown>): Promise<string> {
  const waited = new AbortController();
  return Promise.race([
    promise.then(
      () => "passed",
      (err: unknown) => (err as Error).message,
    ),
    sleep(ms, "still waiting", { signal: waited.signal }),
  ]).finally(() => waited.abort());
}

/** How many sessions in this database wait on an advisory lock, here the run's. */
async function waitingOnRunLock(pool: pg.Pool): Promise<unknown> {
  return one(pool, "select count(*)::int from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())");
}

/**
 * Another build's run, held open: its connection takes the run's lock and makes `change`, uncommitted, while `fn`
 * runs. `fn` gets a function that commits it.
 */
async function withRunUnderWay(pool: pg.Pool, change: string, fn: (commit: () => Promise<void>) => Promise<void>): Promise<void> {
  const other = await pool.connect();
  let open = true;
  try {
    await other.query("begin");
    await other.query("select pg_advisory_xact_lock(hashtext('raccoon-hoard schema'))");
    await other.query(change);
    await fn(async () => {
      await other.query("commit");
      open = false;
    });
  } finally {
    if (open) await other.query("rollback");
    other.release();
  }
}

describe("the record of the last schema run (docs/design/m2-campaigns.md, section 2, SCHEMA-RERUN-LOCKS)", () => {
  test("a boot records the file and the app role, and a later boot of the same build skips the run, reading the record, server_facts and server_settings and locking nothing else, so a transaction that holds every other table whole keeps it waiting for nothing, and the check leaves no lock", { timeout: 60_000 }, async () => {
    await withDatabase(async (pool) => {
      const first = await lastRun(pool);
      assert.equal(first?.file_key, schemaKey(TEST_APP_ROLE, await schemaFile()));
      assert.ok(await current(pool));

      // A long transaction, as an owner's command meets while the site serves: every table but the three the check
      // reads held whole, and those three held against any lock above a read's. A run would drop and make again the
      // campaign tables' policies, which waits for it, and every request after the run would wait behind the run. A
      // check that took any other lock would wait out its lock timeout and run the file, which would wait too.
      const read = ["schema_last_run", "server_facts", "server_settings"];
      const others = (await pool.query<{ name: string }>("select tablename as name from pg_tables where schemaname = 'public' and tablename <> all($1) order by 1", [read])).rows.map((r) => r.name);
      assert.ok(others.includes("campaigns") && others.includes("users"), "the others are the app's tables");
      const hold = await pool.connect();
      let run: Promise<void> | undefined;
      try {
        await hold.query("begin");
        await hold.query(`lock table ${others.map(quoteIdent).join(", ")} in access exclusive mode`);
        await hold.query(`lock table ${read.join(", ")} in exclusive mode`);
        run = runSchemaOn(pool, TEST_APP_ROLE);
        assert.equal(await within(10_000, run), "passed", "the start ended while the transaction held the tables");
      } finally {
        await hold.query("rollback");
        hold.release();
        await run;
      }
      assert.deepEqual(await lastRun(pool), first, "no run wrote the record again");
      assert.equal(await advisoryLocks(pool), 0, "the check's lock ended with it");
    });
  });

  test("a run cut off before its end, at its last statement, leaves the record of the last whole run and none of its work, so the next start runs the file whole, and once that run is through its state is the first run's again", { timeout: 60_000 }, async () => {
    await withDatabase(async (pool) => {
      const before = await lastRun(pool);
      await pool.query("drop policy campaigns_read on campaigns");
      const policies = () => one(pool, "select count(*)::int from pg_policy where polrelid = 'campaigns'::regclass and polname = 'campaigns_read'");
      assert.equal(await current(pool), false, "a policy dropped by hand is a change");

      // A share lock on the record lets the start's check read it and holds the run at the record's write, its end.
      const hold = await pool.connect();
      const runner = await pool.connect();
      try {
        await hold.query("begin");
        await hold.query("lock table schema_last_run in share mode");
        const pid = (await runner.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
        const running = runSchema(runner, TEST_APP_ROLE).then(
          () => null,
          (err: unknown) => err as { code?: string },
        );
        await until("the run waits at the record", async () =>
          (await pool.query("select 1 from pg_locks where pid = $1 and not granted and relation = 'schema_last_run'::regclass", [pid])).rowCount === 1,
        );
        assert.equal(await policies(), 0, "the run's work is not yet seen");
        await pool.query("select pg_cancel_backend($1)", [pid]);
        assert.equal((await running)?.code, "57014", "the run was cut off");
      } finally {
        await hold.query("rollback");
        hold.release();
        runner.release();
      }
      assert.equal(await policies(), 0, "the policy the run made went with it");
      assert.deepEqual(await lastRun(pool), before, "the record is the last whole run's");
      assert.equal(await current(pool), false, "and the next start runs the file");

      await runSchemaOn(pool, TEST_APP_ROLE);
      assert.equal(await policies(), 1);
      const after = await lastRun(pool);
      assert.ok(after !== undefined && before !== undefined && after.at > before.at, "the run wrote its record");
      assert.equal(after.state, before.state, "the catalog is as the first run left it");
      assert.ok(await current(pool));
    });
  });

  test("two starts at once while the run's lock is held both run the file, one after the other behind it, and leave one record a third start skips on", { timeout: 60_000 }, async () => {
    await withDatabase(async (pool) => {
      await pool.query("drop policy campaigns_read on campaigns");
      // Holds the run's own lock, so both starts find a run under way and run the file behind it.
      const gate = await pool.connect();
      let runs: Promise<void>[] = [];
      try {
        await gate.query("select pg_advisory_lock(hashtext('raccoon-hoard schema'))");
        runs = [runSchemaOn(pool, TEST_APP_ROLE), runSchemaOn(pool, TEST_APP_ROLE)];
        await until("both runs wait on the lock", async () => (await waitingOnRunLock(pool)) === 2);
      } finally {
        await gate.query("select pg_advisory_unlock(hashtext('raccoon-hoard schema'))");
        gate.release();
      }
      await Promise.all(runs);
      assert.equal(await one(pool, "select count(*)::int from pg_policy where polrelid = 'campaigns'::regclass and polname = 'campaigns_read'"), 1);
      assert.equal(await one(pool, "select count(*)::int from schema_last_run"), 1);
      const record = await lastRun(pool);
      await runSchemaOn(pool, TEST_APP_ROLE);
      assert.deepEqual(await lastRun(pool), record, "the third start skipped the run");
    });
  });

  test("a start while another build's run is under way, its work not yet committed, runs the file behind that run rather than skip, so the other file's work doesn't outlast the start", { timeout: 60_000 }, async () => {
    await withDatabase(async (pool) => {
      assert.ok(await current(pool), "the record is current before the other run");
      let start: Promise<void> | undefined;
      let ended = false;
      try {
        // As an older build's file puts back a policy this one changed, the other run drops one this file makes.
        await withRunUnderWay(pool, "drop policy campaigns_read on campaigns", async (commit) => {
          start = runSchemaOn(pool, TEST_APP_ROLE).finally(() => {
            ended = true;
          });
          await until("the start waits on the run's lock", async () => (await waitingOnRunLock(pool)) === 1);
          assert.equal(ended, false, "the start waits for the other run");
          await commit();
        });
      } finally {
        await start;
      }
      assert.equal(await one(pool, "select count(*)::int from pg_policy where polrelid = 'campaigns'::regclass and polname = 'campaigns_read'"), 1, "the start's run came after the other's");
      assert.ok(await current(pool));
      assert.equal(await advisoryLocks(pool), 0, "the check that found the lock taken kept none");
    });
  });

  test("a start while a newer build's run raises the database's format, not yet committed, waits for that run and refuses the database", { timeout: 60_000 }, async () => {
    await withDatabase(async (pool) => {
      let start: Promise<unknown> | undefined;
      let refused: unknown;
      try {
        await withRunUnderWay(pool, "update server_facts set database_format = 2", async (commit) => {
          start = runSchemaOn(pool, TEST_APP_ROLE).then(
            () => null,
            (err: unknown) => err,
          );
          await until("the start waits on the run's lock", async () => (await waitingOnRunLock(pool)) === 1);
          await commit();
        });
      } finally {
        refused = await start;
      }
      assert.match(refused instanceof Error ? refused.message : "no refusal", /set up by a newer Raccoon Hoard \(database format 2\)/);
    });
  });

  test("a run that runs out of time while a table it needs is locked fails at once rather than wait for the lock, as a boot must fail rather than hang", { timeout: 60_000 }, async () => {
    await withDatabase(async (pool, url) => {
      await pool.query("drop policy campaigns_read on campaigns");
      const runner = new pg.Client({ connectionString: url });
      // The termination below reaches the client as an error event.
      runner.on("error", () => undefined);
      await runner.connect();
      const hold = await pool.connect();
      try {
        const pid = (await runner.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
        await hold.query("begin");
        await hold.query("lock table campaigns in access exclusive mode");
        assert.equal(await within(10_000, runSchema(withRunLimit(runner, 1_000), TEST_APP_ROLE)), "Query read timeout");
        // The run goes on in its backend, still waiting on the lock, until it ends.
        await pool.query("select pg_terminate_backend($1)", [pid]);
      } finally {
        await hold.query("rollback");
        hold.release();
        await runner.end().catch(() => undefined);
      }
    });
  });

  test("a start while another transaction holds server_settings whole gives the check up at its lock timeout and goes on to the run, which waits under its own limit, and keeps no lock of the check's", { timeout: 60_000 }, async () => {
    await withDatabase(async (pool, url) => {
      const runner = new pg.Client({ connectionString: url });
      // The termination below reaches the client as an error event.
      runner.on("error", () => undefined);
      await runner.connect();
      const hold = await pool.connect();
      try {
        const pid = (await runner.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
        await hold.query("begin");
        await hold.query("lock table server_settings in access exclusive mode");
        const started = Date.now();
        assert.equal(await within(20_000, runSchema(withRunLimit(runner, 1_000), TEST_APP_ROLE)), "Query read timeout", "the run, not the check, ran out of time");
        assert.ok(Date.now() - started >= 5_000, "the check waited out its lock timeout first");
        const { rows } = await pool.query("select mode, granted from pg_locks where pid = $1 and locktype = 'advisory'", [pid]);
        assert.deepEqual(rows, [{ mode: "ExclusiveLock", granted: true }], "the run holds its own lock, and the check's is gone");
        // The run goes on in its backend, still waiting on the table, until it ends.
        await pool.query("select pg_terminate_backend($1)", [pid]);
      } finally {
        await hold.query("rollback");
        hold.release();
        await runner.end().catch(() => undefined);
      }
      await until("the ended run's locks go", async () => (await advisoryLocks(pool)) === 0);
    });
  });

  test("a connection that ends in the middle of the check fails the start with the check's own error, and leaves no lock", { timeout: 60_000 }, async () => {
    await withDatabase(async (pool, url) => {
      const runner = new pg.Client({ connectionString: url });
      runner.on("error", () => undefined);
      await runner.connect();
      const hold = await pool.connect();
      try {
        const pid = (await runner.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
        await hold.query("begin");
        await hold.query("lock table server_settings in access exclusive mode");
        const checking = runSchema(runner, TEST_APP_ROLE).then(
          () => null,
          (err: unknown) => err as { code?: unknown; message?: unknown },
        );
        await until("the check, holding its lock, waits on server_settings", async () => {
          const { rows } = await pool.query<{ waits: boolean; checks: boolean }>(
            `select exists (select 1 from pg_locks where pid = $1 and not granted and relation = 'server_settings'::regclass) as waits,
                    exists (select 1 from pg_locks where pid = $1 and granted and locktype = 'advisory' and mode = 'ShareLock') as checks`,
            [pid],
          );
          return rows[0]?.waits === true && rows[0]?.checks === true;
        });
        await pool.query("select pg_terminate_backend($1)", [pid]);
        const failed = await checking;
        assert.equal(failed?.code, "57P01", String(failed?.message));
      } finally {
        await hold.query("rollback");
        hold.release();
        await runner.end().catch(() => undefined);
      }
      await until("the ended check's lock goes", async () => (await advisoryLocks(pool)) === 0);
    });
  });

  test("a run leaves its connection holding no key, so the file run on it later by hand records nothing", { timeout: 60_000 }, async () => {
    await withDatabase(async (pool, url) => {
      await pool.query("drop policy campaigns_read on campaigns");
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await runSchema(client, TEST_APP_ROLE);
        assert.ok(await current(pool), "the run was whole and recorded");
        assert.equal((await client.query<{ key: string | null }>("select current_setting('hoard.schema_key', true) as key")).rows[0]?.key ?? "", "");
        await client.query(await schemaFile());
        assert.equal(await lastRun(pool), undefined, "the run by hand left no record");
      } finally {
        await client.end();
      }
    });
  });

  test("a change by hand to what the file sets up runs the file again at the next start, which puts each back", { timeout: 120_000 }, async () => {
    await withDatabase(async (pool) => {
      const database = String(await one(pool, "select current_database()"));
      const role = TEST_APP_ROLE;
      const changes: { what: string; change: string; back: string }[] = [
        { what: "a policy dropped", change: "drop policy campaigns_read on campaigns", back: "select count(*) = 1 from pg_policy where polname = 'campaigns_read'" },
        { what: "a trigger dropped", change: "drop trigger campaign_keeps_a_dm on campaign_members", back: "select count(*) = 1 from pg_trigger where tgname = 'campaign_keeps_a_dm'" },
        { what: "an index dropped", change: "drop index auth_sessions_user", back: "select to_regclass('public.auth_sessions_user') is not null" },
        { what: "a grant revoked", change: `revoke select on users from ${role}`, back: `select has_table_privilege('${role}', 'public.users', 'select')` },
        {
          what: "a function's body changed",
          change: "create or replace function hoard_account_id() returns uuid language sql stable as $$ select null::uuid $$",
          back: "select prosrc like '%hoard.account_id%' from pg_proc where proname = 'hoard_account_id'",
        },
        {
          what: "a setting stored on the app's role for this database",
          change: `alter role ${role} in database ${database} set work_mem = '1MB'`,
          back: `select not exists (select 1 from pg_db_role_setting where setrole = '${role}'::regrole)`,
        },
        { what: "a flag in server_facts, which a migration waits on", change: "update server_facts set labels_set = false", back: "select labels_set from server_facts" },
        { what: "the settings row deleted, as the app's role may", change: "delete from server_settings", back: "select count(*) = 1 from server_settings" },
        // A cost of 100.0001, which a numeric's six digits would round to the 100 the file sets.
        { what: "a function's cost", change: "alter function hoard_account_id() cost 100.0001", back: "select procost = 100 from pg_proc where proname = 'hoard_account_id'" },
      ];
      for (const { what, change, back } of changes) {
        const before = await lastRun(pool);
        await pool.query(change);
        assert.equal(await one(pool, back), false, `${what}: the change took`);
        assert.equal(await current(pool), false, `${what}: the check sees it`);
        const warnings: string[] = [];
        await runSchemaOn(pool, role, (w) => warnings.push(w));
        assert.equal(await one(pool, back), true, `${what}: the run put it back`);
        const after = await lastRun(pool);
        assert.ok(after !== undefined && before !== undefined && after.at > before.at, `${what}: the run wrote its record`);
        if (what.startsWith("a setting")) assert.deepEqual(warnings, [`Removed the settings stored for the database role ${role}.`]);
        assert.ok(await current(pool), `${what}: and the next start skips`);
      }
    });
  });

  test("a setting stored for the app's role in another database is a change the check sees, since the run removes the role's settings from every database", { timeout: 120_000 }, async () => {
    // A role of the test's own, since the run removes the settings of the role it names wherever they are stored.
    const throwaways = new Throwaways();
    const role = throwaways.role();
    try {
      const here = await throwaways.database();
      const there = await throwaways.database();
      const pool = ownerPool(here.url);
      try {
        const key = schemaKey(role, await schemaFile());
        const check = async () => {
          const client = await pool.connect();
          try {
            return await schemaRunCurrent(client, key, role);
          } finally {
            client.release();
          }
        };
        await runSchemaOn(pool, role);
        assert.ok(await check(), "the first run recorded its state");
        await pool.query(`alter role ${role} in database ${new URL(there.url).pathname.slice(1)} set work_mem = '1MB'`);
        assert.equal(await check(), false, "the check sees the other database's setting");
        const warnings: string[] = [];
        await runSchemaOn(pool, role, (w) => warnings.push(w));
        assert.deepEqual(warnings, [`Removed the settings stored for the database role ${role}.`]);
        assert.equal(await one(pool, "select count(*)::int from pg_db_role_setting where setrole = $1::regrole", [role]), 0, "the run removed it");
        assert.ok(await check(), "and the next start skips");
      } finally {
        await pool.end();
      }
    } finally {
      await throwaways.cleanup();
    }
  });

  test("the check answers the same in a session of another time zone and float format, which server_facts' created_at and a function's cost would follow", async () => {
    await withDatabase(async (pool) => {
      const client = await pool.connect();
      try {
        await client.query("set timezone = 'Pacific/Chatham'; set extra_float_digits = -15");
        assert.ok(await schemaRunCurrent(client, schemaKey(TEST_APP_ROLE, await schemaFile()), TEST_APP_ROLE));
      } finally {
        await client.query("reset timezone; reset extra_float_digits");
        client.release();
      }
    });
  });

  test("a column's storage or compression changed by hand is a change the check sees, so a schema that sets one puts it back at the next start", async () => {
    await withDatabase(async (pool) => {
      for (const change of ["alter table pages alter column body set storage external", "alter table pages alter column body set compression pglz"]) {
        assert.ok(await current(pool), `before: ${change}`);
        await pool.query(change);
        assert.equal(await current(pool), false, change);
        await runSchemaOn(pool, TEST_APP_ROLE);
      }
    });
  });

  test("a database an older or newer file ran, one restored from a backup before the record, one missing a table the state reads, and one the file ran on by hand each run the file again", { timeout: 120_000 }, async () => {
    await withDatabase(async (pool) => {
      const ran = async (what: string, change: () => Promise<unknown>) => {
        const before = await lastRun(pool);
        await change();
        assert.equal(await current(pool), false, `${what}: the check sees it`);
        await runSchemaOn(pool, TEST_APP_ROLE);
        assert.equal(await advisoryLocks(pool), 0, `${what}: no lock left`);
        const after = await lastRun(pool);
        assert.equal(after?.file_key, schemaKey(TEST_APP_ROLE, await schemaFile()), `${what}: the run wrote its record`);
        assert.ok(before === undefined || (after !== undefined && after.at > before.at), `${what}: a new record`);
        assert.ok(await current(pool), `${what}: and the next start skips`);
      };
      await ran("another file's record", () => pool.query("update schema_last_run set file_key = 'the key of another file'"));
      await ran("a record of the same file with another state", () => pool.query("update schema_last_run set state = 'another state'"));
      await ran("no record table, as before the record", () => pool.query("drop table schema_last_run"));
      await ran("no state function", () => pool.query("drop function hoard_schema_state(text)"));
      // The state function names server_facts only in its text, so it outlives the table and fails when called.
      await ran("no server_facts, which the state reads", () => pool.query("drop table server_facts"));
      // The whole file by hand, as psql runs it, sets no key and leaves no record.
      await ran("the file run by hand", async () => {
        const client = await pool.connect();
        try {
          await client.query("select set_config('hoard.app_role', $1, false)", [TEST_APP_ROLE]);
          await client.query(await schemaFile());
        } finally {
          client.release();
        }
        assert.equal(await lastRun(pool), undefined, "a run by hand leaves no record");
      });
    });
  });

  test("the app's role can neither read the record nor ask the catalog's state", async () => {
    await withDatabase(async (pool) => {
      assert.equal(await one(pool, "select has_table_privilege($1, 'public.schema_last_run', 'select, insert, update, delete')", [TEST_APP_ROLE]), false);
      assert.equal(await one(pool, "select has_function_privilege($1, 'public.hoard_schema_state(text)', 'execute')", [TEST_APP_ROLE]), false);
      assert.equal(await one(pool, "select has_function_privilege('public', 'public.hoard_schema_state(text)', 'execute')"), false);
    });
  });
});
