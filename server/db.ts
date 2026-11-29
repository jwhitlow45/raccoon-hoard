import { readFile } from "node:fs/promises";
import pg from "pg";

/**
 * The Postgres pool and the self-applying schema.
 *
 * Every campaign lives in Postgres, so a missing or unreachable database is
 * a boot failure, reported once, clearly, instead of a half-working server.
 *
 * db/schema.sql is applied on the first connection, once per pool, so a
 * fresh database and an old one both come up to the current schema with no
 * migration tool. The file must stay idempotent.
 *
 * Shaped after raccoon-vtt's server/db.ts at commit d2768be0, with the
 * schema remembered per pool rather than once per process, so the tests can
 * apply it to a database of their own.
 */
let pool: pg.Pool | undefined;
const applied = new WeakMap<pg.Pool, Promise<void>>();

export type PoolErrorLog = (err: Error, where: "idle" | "client") => void;

/** The message and code only: a Postgres error's `detail` can quote a row's values (docs/assurance-case.md, "Logs"). */
function logToStderr(err: Error, where: "idle" | "client"): void {
  console.error(JSON.stringify({ level: 50, time: Date.now(), msg: `database connection failed (${where})`, err: { message: err.message, code: (err as { code?: unknown }).code } }));
}

export function getPool(databaseUrl: string, log: PoolErrorLog = logToStderr): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: databaseUrl,
      // Postgres runs a process per connection, so a handful serves the
      // server and more would only cost memory.
      max: 10,
      idleTimeoutMillis: 30_000,
      // A request waiting for a free connection gives up after this.
      connectionTimeoutMillis: 5_000,
      // A query on an open connection whose database stopped answering
      // fails after this, and the pool drops that connection, so a stalled
      // database cannot hold every connection forever. Slow statements are
      // Postgres's to stop, with a statement_timeout per transaction.
      query_timeout: 30_000,
    });
    watchPoolErrors(pool, log);
  }
  return pool;
}

/**
 * A connection that drops while nobody is using it (a database restart, a
 * network blip) is reported as an `error` event: on the pool while the
 * connection is idle in it, and on the client itself while it is checked
 * out between queries. An `error` event with no listener throws, which would
 * end the process. The pool already discards the broken connection, and the
 * next query that needs one fails on its own path, so these listeners only
 * log.
 */
export function watchPoolErrors(p: pg.Pool, log: PoolErrorLog): void {
  p.on("error", (err) => log(err, "idle"));
  p.on("connect", (client) => {
    client.on("error", (err) => log(err, "client"));
  });
}

/**
 * How long the schema run may take: longer than the pool's 30 s, since it
 * can wait on the advisory lock behind another server's run, and a later
 * migration in it may be slow. Boot fails if it runs out.
 */
export const SCHEMA_QUERY_MS = 10 * 60_000;

/** db/schema.sql, run once. The file runs as one multi-statement query, which Postgres runs as one transaction. */
export async function runSchema(p: pg.Pool): Promise<void> {
  const sql = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
  // @types/pg leaves query_timeout off QueryConfig, though pg's Client.query reads it.
  const run: pg.QueryConfig & { query_timeout: number } = { text: sql, query_timeout: SCHEMA_QUERY_MS };
  await p.query(run);
}

/** The schema, applied once per pool however many callers ask. */
export function applySchema(p: pg.Pool): Promise<void> {
  let done = applied.get(p);
  if (!done) {
    done = runSchema(p).catch((err: unknown) => {
      // Let the next caller try again instead of caching the failure forever.
      applied.delete(p);
      throw err;
    });
    applied.set(p, done);
  }
  return done;
}

export async function closePool(): Promise<void> {
  if (pool) {
    const ending = pool;
    pool = undefined;
    await ending.end();
  }
}
