import { createHash } from "node:crypto";
import type pg from "pg";

/**
 * Whether a start may skip the schema run (docs/design/m2-campaigns.md,
 * section 2). The run locks no account table whole once its changes are in,
 * but it drops and makes again every policy and trigger of the campaign
 * tables, which locks each of them whole until it ends, so a run while the
 * site serves, as an owner's command makes, holds every request behind
 * the longest one open. db/schema.sql's last statements record each whole
 * run: the key of the file and the app role it ran with, and
 * hoard_schema_state(), what the run left in the catalog. A start whose key
 * and catalog match that record skips the run, and every other start runs
 * the file.
 *
 * The record is written in the run's own transaction, so a run cut off
 * leaves the record of the last whole run, whose catalog its rollback put
 * back. A newer or older file, another app role, a database restored from
 * an older backup and anything changed by hand since, a policy, a grant, a
 * column's compression or storage, a setting stored on the app's role, a
 * flag in server_facts or the settings row deleted, each run the file
 * again. A start that finds another run under way, holding the run's lock,
 * runs the file whole behind it, as every start did before the record,
 * since that run may be another build's file or may raise the database's
 * format.
 */

/** The key of a run: the app role's name, which the file's grants and checks name, and the file. */
export function schemaKey(appRole: string, sql: string): string {
  return createHash("sha256").update(appRole).update("\0").update(sql).digest("hex");
}

/**
 * The text a start sends: the key, set local to the run's own transaction, then the file. So the key goes with the
 * run, and the file run later by hand on the same connection records nothing, with no query after the run to clear
 * it, which would wait behind a run that ran out of time while its query still holds the connection.
 */
export function schemaRunText(key: string, sql: string): string {
  // The key goes into the text as a literal, so it must be what schemaKey() makes.
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("A schema run's key is 64 hex digits.");
  return `select set_config('hoard.schema_key', '${key}', true);\n${sql}`;
}

/** The lock db/schema.sql's first statement takes, which a run holds until it commits. */
const RUN_LOCK = "hashtext('raccoon-hoard schema')";

/**
 * SQLSTATEs that mean the check cannot answer, so the start runs the file: a table, a function or a column that is
 * not there (undefined_table, undefined_function, undefined_column), and a lock the check waited on past its timeout
 * (lock_not_available).
 */
const NOT_CURRENT = new Set(["42P01", "42883", "42703", "55P03"]);

/** How long the check waits for a lock on a table it reads before it runs the file, which waits under its own limit. */
const CHECK_LOCK_TIMEOUT = "5s";

/**
 * True when the last whole run recorded this key and the catalog is still as
 * that run left it. Reads only the record, server_facts, server_settings
 * and the catalog. The record and the state are read in one statement, so
 * they come from one snapshot. Not for a connection inside a transaction:
 * the check begins and commits one of its own, which would end the caller's.
 *
 * A run that has yet to commit holds the run's lock, and a check beside it
 * would read the record and the catalog from before it, then skip while that
 * run goes on to commit another build's file. So the check first tries the
 * lock, shared, in a statement of its own, and a start that finds it taken
 * runs the file, which waits for that run. Once the lock is taken, the next
 * statement's snapshot is newer, so it sees every run committed before:
 * read committed is named for that, whatever the database's default.
 *
 * The lock is the transaction's, so it ends with it, and no unlock is left
 * to wait behind a stuck statement, to fail on a lost connection or to hide
 * the first error. A table the check reads that someone holds whole stops it
 * at the lock timeout, and the file runs as it did before the record.
 */
export async function schemaRunCurrent(owner: pg.ClientBase, key: string, appRole: string): Promise<boolean> {
  await owner.query("begin isolation level read committed read only");
  let current: boolean;
  try {
    await owner.query(`set local lock_timeout = '${CHECK_LOCK_TIMEOUT}'`);
    current = await recordMatches(owner, key, appRole);
  } catch (err) {
    // On a connection that is gone this fails too, and the first error is the one that says why.
    await owner.query("rollback").catch(() => undefined);
    // A table the check reads that is gone, such as server_facts dropped by hand, which the state function names only
    // in its text, is a change the run puts back.
    const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
    if (typeof code === "string" && NOT_CURRENT.has(code)) return false;
    throw err;
  }
  await owner.query("commit");
  return current;
}

async function recordMatches(owner: pg.ClientBase, key: string, appRole: string): Promise<boolean> {
  const lock = await owner.query<{ free: boolean }>(`select pg_try_advisory_xact_lock_shared(${RUN_LOCK}) as free`);
  if (lock.rows[0]?.free !== true) return false;
  const present = await owner.query<{ present: boolean }>(
    "select to_regclass('public.schema_last_run') is not null and to_regprocedure('public.hoard_schema_state(text)') is not null as present",
  );
  if (present.rows[0]?.present !== true) return false;
  const { rows } = await owner.query<{ current: boolean }>(
    "select r.file_key = $1 and r.state = public.hoard_schema_state($2) as current from public.schema_last_run r",
    [key, appRole],
  );
  return rows[0]?.current === true;
}

/**
 * Takes away the record, so the next run of the file runs it whole.
 * finish-restore runs the file over a database a restore just brought back,
 * whose record came with the dump and whose app role and grants did not.
 */
export async function forgetSchemaRun(owner: Pick<pg.ClientBase, "query">): Promise<void> {
  await owner.query("do $$ begin if to_regclass('public.schema_last_run') is not null then delete from public.schema_last_run; end if; end $$");
}
