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
 * column's compression or storage, a setting stored on the app's role or a
 * flag in server_facts, each run the file again. Two starts at once may
 * both find no match and both run it, one after the other behind the run's
 * lock, as before.
 */

/** The key of a run: the app role's name, which the file's grants and checks name, and the file. */
export function schemaKey(appRole: string, sql: string): string {
  return createHash("sha256").update(appRole).update("\0").update(sql).digest("hex");
}

/**
 * True when the last whole run recorded this key and the catalog is still as
 * that run left it. Reads only the record, server_facts and the catalog.
 * The record and the state are read in one statement, so they come from one
 * snapshot.
 */
export async function schemaRunCurrent(owner: pg.ClientBase, key: string, appRole: string): Promise<boolean> {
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
