import { createHash, createHmac, hkdfSync, pbkdf2Sync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { noteWorkDone, workDoneInRequest } from "./auth/tx.ts";
import { ownerConnection, type Config } from "./config.ts";
import { countStates } from "./pages/counting.ts";
import { RESTORE_UNFINISHED, restoreMarks } from "./restore.ts";
import { schemaKey, schemaRunCurrent, schemaRunText } from "./schemaRun.ts";

/**
 * The Postgres pools, the self-applying schema and the app's own database
 * role (docs/design/m2-campaigns.md, section 2).
 *
 * Every campaign lives in Postgres, so a missing or unreachable database is
 * a boot failure, reported once, clearly, instead of a half-working server.
 *
 * Two logins reach the database. The owner in DATABASE_URL owns every
 * table and function, and only the schema run at boot, the admin command
 * and the tests' seeding use it. The app's runtime pool logs in as a role
 * of its own, which owns nothing and is bound by row-level security, with a
 * password derived from SECRET_KEY, so no statement the app runs, an
 * injected one included, can become the owner.
 *
 * db/schema.sql is applied at every boot where it, the app's role or the
 * catalog changed since its last whole run, so a fresh database and an old
 * one both come up to the current schema with no migration tool. The file
 * must stay idempotent.
 *
 * Shaped after raccoon-vtt's server/db.ts at commit d2768be0, with the
 * second login, which RaccoonVTT does not have.
 */

/** What the database code reads from the config. */
export type DatabaseSettings = Pick<Config, "DATABASE_URL" | "appRole" | "secretKey">;

/**
 * What a start reads besides: IMAGE_DIR, where the restore's file mark sits
 * (docs/design/m4b-images.md, Appendix J). server/main.ts passes the whole
 * config, so a server always looks there. A test's database brought up
 * without one has its table mark read alone.
 */
export type BootSettings = DatabaseSettings & Partial<Pick<Config, "IMAGE_DIR">>;

let pool: pg.Pool | undefined;
let ownerPool: pg.Pool | undefined;

export type PoolErrorLog = (err: Error, where: "idle" | "client") => void;

/** The message and code only: a Postgres error's `detail` can quote a row's values (docs/assurance-case.md, "Logs"). */
function logToStderr(err: Error, where: "idle" | "client"): void {
  console.error(JSON.stringify({ level: 50, time: Date.now(), msg: `database connection failed (${where})`, err: { message: err.message, code: (err as { code?: unknown }).code } }));
}

/**
 * The settings a value stored on the app's role could use to stop its
 * connections, change what a query reads or writes, or write the app's
 * data into the server's log, pinned at connection start, which outranks a
 * stored value (D-261201-106, D-261201-108). Injected SQL can store any
 * setting of Postgres's `user` context on the role, and the schema run
 * removes it only at the next boot. Every such setting is either here or
 * in HARMLESS_SETTINGS, which server/appRole.itest.ts checks against the
 * server's own list. A pin may also hold a setting for the app's speed, as
 * `jit` is pinned (docs/design/m4-audiences.md, As built of milestone 4c's
 * commit 1).
 */
export const PINNED_SETTINGS: Readonly<Record<string, string>> = {
  default_transaction_read_only: "off",
  // A temporary table never shadows one of the app's.
  search_path: "public,pg_temp",
  statement_timeout: "0",
  lock_timeout: "0",
  idle_in_transaction_session_timeout: "0",
  transaction_timeout: "0",
  idle_session_timeout: "0",
  default_transaction_isolation: "read committed",
  row_security: "on",
  synchronous_commit: "on",
  // node-postgres decodes every value as UTF-8, and names UTF-8 in its own startup packet too.
  client_encoding: "UTF8",
  // The limiter compares float seconds.
  extra_float_digits: "1",
  // The forms node-postgres parses.
  DateStyle: "ISO, MDY",
  IntervalStyle: "postgres",
  // A day added to or taken from a timestamptz follows the session's zone across a daylight
  // saving change, as the limiter's prune and the sessions' expiries do (D-261201-112).
  TimeZone: "UTC",
  // A library that does not exist stops every new connection at its start.
  local_preload_libraries: "",
  // On, every error ends the connection, one caught at a savepoint included.
  exit_on_error: "off",
  // A small value drops a live connection whose packets wait a moment. 0 is the system's own default.
  tcp_user_timeout: "0",
  // node-postgres writes a null array element as NULL, which off reads as the text "NULL".
  array_nulls: "on",
  // These change how a literal in the SQL text reads.
  standard_conforming_strings: "on",
  backslash_quote: "safe_encoding",
  // On, `x = NULL` matches a null.
  transform_null_equals: "off",
  // Above 0, a GIN index search returns a random part of its matches.
  gin_fuzzy_search_limit: "0",
  // escape changes what a bytea cast to text reads.
  bytea_output: "hex",
  // Refuses queries that read a view or a foreign table.
  restrict_nonsystem_relation_kind: "",
  // Changes the names quote_ident() and format('%I') write.
  quote_all_identifiers: "off",
  // Each writes the app's queries, or the values bound to them, into the server's log.
  debug_print_parse: "off",
  debug_print_rewritten: "off",
  debug_print_plan: "off",
  log_parameter_max_length_on_error: "0",
  // Forces parallel plans, under which a function marked parallel safe by mistake fails.
  debug_parallel_query: "off",
  // The app's queries are short, and once a read with a page's policies passes the JIT's cost
  // threshold, compiling it takes several times longer than running it: Linked from over 7,998
  // links took 247 ms as a DM with JIT and 22 ms without (docs/design/m4-audiences.md, As built).
  jit: "off",
  // plpgsql defines its settings when a session first runs a function of its, and a pin from the
  // start holds then too. all makes working statements errors, such as a select into of two rows.
  "plpgsql.extra_errors": "none",
  "plpgsql.extra_warnings": "none",
  // On, a failed select into strict writes the values bound to it into the error, which the server logs.
  "plpgsql.print_strict_params": "off",
};

const FASTER_OR_SLOWER = "how fast, or in how much memory, a query runs, until the next boot (D-261201-108)";
const REPLICATION = "logical decoding and replication connections only, and the schema refuses an app role with REPLICATION";
const NO_TABLES = "a table or index being made, and only the schema run, on the owner's connection, makes them";
const NO_VACUUM = "VACUUM and ANALYZE only, which the app never runs";
const NO_LOCALE_FORMATS = "to_char(), to_number() and money only, which no query of the app's uses";
const NO_PASSWORDS = "a plain password given to CREATE or ALTER ROLE, and the boot sets the app role's as a verifier, on the owner's connection";
const NO_XML = "the xml type and XML functions only, which no query of the app's uses";
const KEEPALIVES = "a small value only sends probes the client's kernel answers, and otherwise the server's own configuration holds (D-261201-112)";

/**
 * Every other setting a role can store on itself, with why a stored value
 * stays until the next boot without harm. Each reason names what the
 * setting changes, which no statement of the app's uses (D-261201-112). A
 * setting here becomes a pin when the app starts to use it, such as lc_time
 * with to_char(), or default_text_search_config with search.
 * synchronize_seqscans and the planner's settings can change the order of
 * rows a query without ORDER BY returns, which Postgres never fixes, so
 * every read of one row is by a unique key, a random token's hash or an
 * aggregate, and the one OFFSET orders by a unique key too.
 */
export const HARMLESS_SETTINGS: Readonly<Record<string, string>> = {
  application_name: "a label in pg_stat_activity and the server's log, which no query of the app's reads",
  check_function_bodies: "checks a function's body as it is made, and only the schema run, on the owner's connection, makes functions",
  client_min_messages: "which notices reach the connection, and the app's pools read none",
  createrole_self_grant: "CREATE ROLE by a role with CREATEROLE only, and the schema refuses an app role with CREATEROLE",
  debug_logical_replication_streaming: REPLICATION,
  logical_decoding_work_mem: REPLICATION,
  wal_sender_timeout: REPLICATION,
  debug_pretty_print: "lays out only the debug output the pins keep off",
  default_table_access_method: NO_TABLES,
  default_tablespace: NO_TABLES,
  default_toast_compression: NO_TABLES,
  default_text_search_config: "the text search functions without a configuration, which no query of the app's calls",
  // A previewed read begins read only, at the pinned level, so this still moves nothing (server/source.test.ts).
  default_transaction_deferrable: "serializable read-only transactions only, and the isolation level is pinned and no BEGIN or SET TRANSACTION names another, a previewed read's read-only one included",
  escape_string_warning: "warns only while standard_conforming_strings is off, which is pinned on",
  icu_validation_level: "CREATE COLLATION and CREATE DATABASE only, which the app never runs",
  lc_monetary: NO_LOCALE_FORMATS,
  lc_numeric: NO_LOCALE_FORMATS,
  lc_time: NO_LOCALE_FORMATS,
  password_encryption: NO_PASSWORDS,
  scram_iterations: NO_PASSWORDS,
  stats_fetch_consistency: "the statistics views and functions only, which no query of the app's reads",
  synchronize_seqscans: "the order of rows without ORDER BY, which no read of the app's depends on",
  temp_tablespaces: "where temporary files and tables go, and a tablespace that does not exist, or that the role cannot create in, is skipped",
  timezone_abbreviations: "a time written with a zone's abbreviation, and node-postgres writes every time with a numeric offset",
  trace_notify: "LISTEN and NOTIFY only, which the app never runs",
  trace_sort: "a sort's trace holds its sizes and times, never values",
  tcp_keepalives_idle: KEEPALIVES,
  tcp_keepalives_interval: KEEPALIVES,
  tcp_keepalives_count: KEEPALIVES,
  "plpgsql.check_asserts": "plpgsql's ASSERT only, which no function of the app's has",
  transaction_deferrable: "a role cannot store it",
  transaction_isolation: "a role cannot store it",
  transaction_read_only: "a stored value is ignored, and each transaction takes default_transaction_read_only, which is pinned",
  vacuum_buffer_usage_limit: NO_VACUUM,
  vacuum_cost_delay: NO_VACUUM,
  vacuum_cost_limit: NO_VACUUM,
  vacuum_cost_page_dirty: NO_VACUUM,
  vacuum_cost_page_hit: NO_VACUUM,
  vacuum_cost_page_miss: NO_VACUUM,
  vacuum_failsafe_age: NO_VACUUM,
  vacuum_freeze_min_age: NO_VACUUM,
  vacuum_freeze_table_age: NO_VACUUM,
  vacuum_multixact_failsafe_age: NO_VACUUM,
  vacuum_multixact_freeze_min_age: NO_VACUUM,
  vacuum_multixact_freeze_table_age: NO_VACUUM,
  xmlbinary: NO_XML,
  xmloption: NO_XML,
  ...Object.fromEntries(
    [
      "backend_flush_after",
      "client_connection_check_interval",
      "commit_siblings",
      "constraint_exclusion",
      "cpu_index_tuple_cost",
      "cpu_operator_cost",
      "cpu_tuple_cost",
      "cursor_tuple_fraction",
      "default_statistics_target",
      "effective_cache_size",
      "effective_io_concurrency",
      "enable_async_append",
      "enable_bitmapscan",
      "enable_gathermerge",
      "enable_group_by_reordering",
      "enable_hashagg",
      "enable_hashjoin",
      "enable_incremental_sort",
      "enable_indexonlyscan",
      "enable_indexscan",
      "enable_material",
      "enable_memoize",
      "enable_mergejoin",
      "enable_nestloop",
      "enable_parallel_append",
      "enable_parallel_hash",
      "enable_partition_pruning",
      "enable_partitionwise_aggregate",
      "enable_partitionwise_join",
      "enable_presorted_aggregate",
      "enable_seqscan",
      "enable_sort",
      "enable_tidscan",
      "from_collapse_limit",
      "geqo",
      "geqo_effort",
      "geqo_generations",
      "geqo_pool_size",
      "geqo_seed",
      "geqo_selection_bias",
      "geqo_threshold",
      "gin_pending_list_limit",
      "hash_mem_multiplier",
      "io_combine_limit",
      "jit_above_cost",
      "jit_expressions",
      "jit_inline_above_cost",
      "jit_optimize_above_cost",
      "jit_tuple_deforming",
      "join_collapse_limit",
      "maintenance_io_concurrency",
      "maintenance_work_mem",
      "max_parallel_maintenance_workers",
      "max_parallel_workers",
      "max_parallel_workers_per_gather",
      "min_parallel_index_scan_size",
      "min_parallel_table_scan_size",
      "parallel_leader_participation",
      "parallel_setup_cost",
      "parallel_tuple_cost",
      "plan_cache_mode",
      "random_page_cost",
      "recursive_worktable_factor",
      "seq_page_cost",
      "temp_buffers",
      "wal_skip_threshold",
      "work_mem",
    ].map((name) => [name, FASTER_OR_SLOWER]),
  ),
};

/** The startup `options` for the pinned settings. Postgres splits the text at white space, so a space in a value is escaped. */
export function startupOptions(): string {
  return Object.entries(PINNED_SETTINGS)
    .map(([name, value]) => `-c ${name}=${value.replace(/\s/g, "\\$&")}`)
    .join(" ");
}

/**
 * The app role's password: 32 bytes of HKDF-SHA-256 of SECRET_KEY, with the
 * role's name in the label, so an operator keeps no new secret and a
 * renamed role gets a new password (D-261201-94, D-261201-102).
 */
export function appRolePassword(secretKey: Buffer, role: string): string {
  return Buffer.from(hkdfSync("sha256", secretKey, Buffer.alloc(0), `raccoon-hoard database app role ${role}`, 32)).toString("base64url");
}

/**
 * A SCRAM-SHA-256 verifier for `password`, in the form Postgres stores, so
 * the password itself never reaches the server or its statement log
 * (RFC 5802 and RFC 7677). The password is base64url, which SASLprep
 * leaves as it is. 4,096 iterations, Postgres's own default.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = 4096): string {
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/**
 * Every runtime pool's connection settings: where the owner's connection
 * goes and how, as node-postgres resolves DATABASE_URL for it, then the
 * app role's name, its password, the owner's effective database and the
 * pinned settings, so every form of the URL reaches the same server and
 * database as the owner (D-261201-110). Only these named fields are
 * copied. Any other field of the URL's query could log the pool in as the
 * owner or outrank a pin, as `options` and the timeouts would in the
 * startup packet, and `connectionString` would by making pg read a second
 * URL over these. The tests' pools use it too (server/itesting.ts).
 */
export function appPoolConfig(settings: DatabaseSettings): pg.PoolConfig {
  const owner = ownerConnection(settings.DATABASE_URL);
  return {
    host: owner.host,
    port: owner.port,
    ssl: owner.ssl,
    sslnegotiation: owner.sslnegotiation,
    application_name: owner.application_name,
    fallback_application_name: owner.fallback_application_name,
    user: settings.appRole,
    password: appRolePassword(settings.secretKey, settings.appRole),
    database: owner.database,
    options: startupOptions(),
  } as pg.PoolConfig;
}

/** The sizes and waits of every long-lived pool. */
const POOL_LIMITS: pg.PoolConfig = {
  // Postgres runs a process per connection, so a handful serves the
  // server and more would only cost memory.
  max: 10,
  idleTimeoutMillis: 30_000,
  // A request waiting for a free connection gives up after this.
  connectionTimeoutMillis: 5_000,
  // A query on an open connection whose database stopped answering
  // fails after this, and the pool drops that connection, so a stalled
  // database cannot hold every connection forever.
  query_timeout: 30_000,
};

/**
 * A pg Client whose statements each have `ms` as their limit, whatever
 * DATABASE_URL says (WAITING-SOL-01). pg lets every parameter in the
 * address's query outrank the client's own options, so a `query_timeout`
 * there, empty or 0, would switch the limit off. The class sets it again
 * once pg has read the address. A statement's own limit, as the schema
 * run's, still outranks it, and every other parameter, such as `sslmode`,
 * goes through as before. The logins' and the pools' waits for a
 * connection are pg's options alone, which no address changes, and the
 * runtime pool copies only named fields of the address (appPoolConfig()).
 */
export function clientLimitedTo(ms: number): typeof pg.Client {
  return class LimitedClient extends pg.Client {
    constructor(config?: string | pg.ClientConfig) {
      super(config);
      // Where pg reads a statement's default limit, at each query.
      (this as unknown as { connectionParameters: { query_timeout: unknown } }).connectionParameters.query_timeout = ms;
    }
  };
}

/** The owner's pool for the admin command, its query limit one the address cannot lift. `queryMs` is for a test. */
export function ownerPoolConfig(databaseUrl: string, queryMs = POOL_LIMITS.query_timeout ?? 30_000): pg.PoolConfig {
  return { connectionString: databaseUrl, ...POOL_LIMITS, Client: clientLimitedTo(queryMs) };
}

/** Which wait for a connection ran out: every one in use, or a new one's login. */
export type PoolWait = "in_use" | "login";

/**
 * No database connection came within the pool's wait (POOL-BUSY): every one
 * was in use, or a new one's login took too long, which `wait` says, in the
 * message too, since a logged error keeps no cause (WAITING-OPUS-2).
 * `afterWork` says whether the request had already committed work, which
 * trying again would repeat.
 */
export class PoolBusy extends Error {
  readonly wait: PoolWait;
  readonly afterWork: boolean;
  constructor(wait: PoolWait, afterWork: boolean, cause: Error) {
    super(`no database connection free: ${wait}`, { cause });
    this.name = "PoolBusy";
    this.wait = wait;
    this.afterWork = afterWork;
  }
}

/** pg's words for a checkout that ran out of time, which carry no code, and which wait each ends. */
const POOL_WAITS = new Map<string, PoolWait>([
  ["timeout exceeded when trying to connect", "in_use"],
  ["Connection terminated due to connection timeout", "login"],
]);

/**
 * A statement sent outside a transaction that may change rows. A `with` may
 * only read, and counts anyway. A `select` that writes through a definer
 * function counts as none: only the jobs send one, and no request's answer
 * waits on them.
 */
const WRITES = /^\s*(insert|update|delete|merge|with)\b/i;

type ConnectCallback = (err: Error | undefined, client: pg.PoolClient | undefined, done: (release?: unknown) => void) => void;

/**
 * The pool's two waits for a connection become PoolBusy, which server/app.ts
 * answers `429 busy` while the request has committed nothing. A write the
 * pool runs outside a transaction counts as the request's work, as a commit
 * does (server/auth/tx.ts). A query's own 30 seconds is no wait for a
 * connection, and its error stays as it is.
 */
export function guardPoolWaits(p: pg.Pool): pg.Pool {
  // Unbound, and called with `this`, so a test's `Object.create(pool)` that
  // replaces connect() still has pg's query() take its connection there.
  const connect = p.connect as (this: pg.Pool, callback?: ConnectCallback) => Promise<pg.PoolClient> | undefined;
  const query = p.query as (this: pg.Pool, ...args: unknown[]) => unknown;
  const busy = (err: Error): Error => {
    const wait = POOL_WAITS.get(err.message);
    return wait ? new PoolBusy(wait, workDoneInRequest(), err) : err;
  };
  Object.assign(p, {
    // pg's own query() takes its connection through this, with a callback.
    connect(this: pg.Pool, callback?: ConnectCallback) {
      return callback
        ? connect.call(this, (err, client, done) => callback(err ? busy(err) : err, client, done))
        : connect.call(this)!.catch((err: unknown) => {
            throw err instanceof Error ? busy(err) : err;
          });
    },
    // Only the promise form counts a write: nothing in the app passes the
    // pool's query() a callback (WAITING-SOL-03). A write whose answer was
    // lost may have applied, as a lost COMMIT may, so it counts too, all but
    // one that never had a connection (WAITING-OPUS-5).
    query(this: pg.Pool, ...args: unknown[]) {
      const result = query.apply(this, args);
      const sql = typeof args[0] === "string" ? args[0] : (args[0] as { text?: unknown } | null | undefined)?.text;
      if (result instanceof Promise && typeof sql === "string" && WRITES.test(sql)) {
        result.then(noteWorkDone, (err: unknown) => {
          if (!(err instanceof PoolBusy)) noteWorkDone();
        });
      }
      return result;
    },
  });
  return p;
}

/** The app's runtime pool, as the app's own role. */
export function getPool(settings: DatabaseSettings, log: PoolErrorLog = logToStderr): pg.Pool {
  if (!pool) {
    pool = guardPoolWaits(new pg.Pool({ ...appPoolConfig(settings), ...POOL_LIMITS }));
    watchPoolErrors(pool, log);
  }
  return pool;
}

/** A pool as the owner in DATABASE_URL, for the admin command, which acts for the server's owner. */
export function getOwnerPool(databaseUrl: string, log: PoolErrorLog = logToStderr): pg.Pool {
  if (!ownerPool) {
    ownerPool = new pg.Pool(ownerPoolConfig(databaseUrl));
    watchPoolErrors(ownerPool, log);
  }
  return ownerPool;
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

/** A warning the schema run raised, such as the settings it removed from the app's role. */
export type SchemaWarning = (message: string) => void;

/**
 * db/schema.sql on the owner's connection, after naming the app's role for
 * that session. The file runs as one multi-statement query, which Postgres
 * runs as one transaction. Each warning it raises, SQLSTATE class 01, goes
 * to `onWarning` once the run has committed. A database the same file and
 * role last ran on whole, unchanged since, skips the run (server/schemaRun.ts).
 * Not for a connection inside a transaction: the check begins and commits
 * one of its own, which would end the caller's.
 */
export async function runSchema(owner: pg.ClientBase, appRole: string, onWarning: SchemaWarning = () => undefined): Promise<void> {
  await requirePostgres17(owner);
  const sql = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
  const key = schemaKey(appRole, sql);
  if (await schemaRunCurrent(owner, key, appRole)) return;
  const warned: string[] = [];
  const notice = (msg: { code?: string; message?: string }) => {
    if (msg.code?.startsWith("01")) warned.push(msg.message ?? "");
  };
  owner.on("notice", notice);
  try {
    await owner.query("select set_config('hoard.app_role', $1, false)", [appRole]);
    // @types/pg leaves query_timeout off QueryConfig, though pg's Client.query reads it.
    const run: pg.QueryConfig & { query_timeout: number } = { text: schemaRunText(key, sql), query_timeout: SCHEMA_QUERY_MS };
    await owner.query(run);
  } finally {
    owner.off("notice", notice);
  }
  for (const message of warned) onWarning(message);
}

/** The oldest Postgres the app runs on, as `server_version_num` writes it (D-261201-107). */
export const POSTGRES_FLOOR = 170000;

/**
 * Stops before the schema run on a Postgres older than 17, whose
 * connections refuse the pinned `transaction_timeout` and whose
 * `pg_auth_members` lacks the options the role checks read, with a
 * message that names the version found and the one needed.
 */
async function requirePostgres17(owner: pg.ClientBase): Promise<void> {
  const { rows } = await owner.query<{ num: string; version: string }>("select current_setting('server_version_num') as num, current_setting('server_version') as version");
  const found = rows[0];
  if (found && Number(found.num) >= POSTGRES_FLOOR) return;
  throw new Error(`Raccoon Hoard needs Postgres 17 or later, and the database in DATABASE_URL runs Postgres ${found?.version ?? "of an unknown version"}. Upgrade it, or point DATABASE_URL at a Postgres 17 server.`);
}

/**
 * The schema on a connection of its own from an owner's pool, for the admin
 * command and the tests. A connection whose run failed is closed rather
 * than given back: a statement that ran out of time still runs on it, and
 * the next query there would wait behind it. The pool forgets it at once,
 * so its close is bounded here, where endPool() would never find it
 * (WAITING-SOL-04).
 */
export async function runSchemaOn(owner: pg.Pool, appRole: string, onWarning?: SchemaWarning): Promise<void> {
  const client = await owner.connect();
  try {
    await runSchema(client, appRole, onWarning);
  } catch (err) {
    client.release(true);
    // A pool's client is a pg Client, which @types/pg types without its end().
    await closeClient(client as unknown as pg.Client);
    throw err;
  }
  client.release();
}

/** Where prepareDatabase() writes the schema run's warnings. */
export type BootLog = { warn(fields: Record<string, unknown>, msg: string): void };

/** How long each of the boot's logins waits to connect. */
const CONNECT_MS = 10_000;

/**
 * How long each statement of a boot but the schema run may take, so a
 * database that takes the connection and then stops answering fails the
 * boot rather than hold it. The run keeps its own SCHEMA_QUERY_MS.
 */
export const BOOT_QUERY_MS = 30_000;

/** SQLSTATE of a wrong password, or of a role that does not exist. */
const WRONG_PASSWORD = "28P01";
/** SQLSTATE of a refused privilege, here the owner's `alter role` without ADMIN on the role. */
const NO_PRIVILEGE = "42501";

/**
 * The test helpers' way to bring a database up as a start does, on a
 * connection of its own and outside the startup lock (startDatabase()), so
 * their databases come up beside a running server without waiting for it.
 */
export async function prepareDatabase(settings: BootSettings, log: BootLog, queryMs: number = BOOT_QUERY_MS): Promise<void> {
  const owner = await bootOwner(settings, queryMs);
  try {
    await prepareOn(owner, settings, log);
  } finally {
    await closeClient(owner);
  }
}

/** The boot's one connection as the owner. `queryMs` is each statement's limit but the schema run's, which a test cuts. */
async function bootOwner(settings: DatabaseSettings, queryMs: number = BOOT_QUERY_MS): Promise<pg.Client> {
  const Owner = clientLimitedTo(queryMs);
  const owner = new Owner({ connectionString: settings.DATABASE_URL, connectionTimeoutMillis: CONNECT_MS });
  // A failure on the connection reaches the query waiting on it, which stops the boot.
  owner.on("error", () => undefined);
  await owner.connect();
  return owner;
}

/**
 * Before the runtime pool opens: one connection as the owner runs the
 * schema, which makes the app's role when it is missing, checks it and
 * grants it its privileges, then the app logs in as that role. Only a
 * login refused for its password (28P01) makes the owner set the password,
 * so a boot whose login works writes no catalog row, and a SECRET_KEY or
 * role name that changed takes effect at this boot (D-261201-100). Any
 * other refusal stops the boot with its own message.
 *
 * First of all, a restore that has not finished, marked by a row in
 * `restore_pending` or the file beside the images, stops the boot before
 * the schema runs, so a database restored halfway never serves and is
 * left as finish-restore expects it (docs/design/m4b-images.md, Appendix J).
 *
 * After the schema, every stored document state without a struct count is
 * counted from its bytes, so no room loads a state without one
 * (docs/design/m5-coediting.md, section 1, D-261225-7).
 */
async function prepareOn(owner: pg.Client, settings: BootSettings, log: BootLog): Promise<void> {
  const marks = await restoreMarks(owner, settings.IMAGE_DIR ?? null);
  if (marks.row || marks.file) throw new Error(RESTORE_UNFINISHED);
  await runSchema(owner, settings.appRole, (warning) => log.warn({ warning }, "schema warning"));
  await countStates(owner, log);
  await provisionLogin(owner, settings);
}

/**
 * The app's login after the schema run: nothing when it works, else the
 * password set on a wrong password alone, then one more login. Exported
 * for the test that holds another boot's password change open.
 */
export async function provisionLogin(owner: pg.Client, settings: DatabaseSettings): Promise<void> {
  const refused = await loginRefusal(settings);
  if (refused === null) return;
  if (refused.code !== WRONG_PASSWORD) throw loginFailed(settings.appRole, refused);
  try {
    await setPassword(owner, settings);
  } catch (err) {
    if (codeOf(err) === NO_PRIVILEGE) throw new Error(await withoutAdmin(owner, settings.appRole));
    // Two databases setting one role's password at once: the second fails,
    // and the first set the password this key derives, unless its server
    // has another key, which the login below then finds (Appendix A).
    if (!(err instanceof Error && /tuple concurrently updated/.test(err.message))) throw err;
  }
  const again = await loginRefusal(settings);
  if (again !== null) throw loginFailed(settings.appRole, again);
}

/** The password as a verifier, written through format(), so Postgres quotes the role's name and the verifier. */
async function setPassword(owner: pg.Client, settings: DatabaseSettings): Promise<void> {
  const verifier = scramVerifier(appRolePassword(settings.secretKey, settings.appRole));
  const { rows } = await owner.query<{ sql: string }>("select format('alter role %I password %L', $1::text, $2::text) as sql", [settings.appRole, verifier]);
  await owner.query(rows[0]!.sql);
}

/** The grant that lets a CREATEROLE login set the password of a role another login made (Appendix C). */
async function withoutAdmin(owner: pg.Client, role: string): Promise<string> {
  const { rows } = await owner.query<{ message: string }>(
    `select format('The database login %s cannot set the password of the database role %s, which another login made. '
                   'Run "grant %I to %I with admin true, inherit false, set false" as a superuser, '
                   'or set DATABASE_APP_ROLE to another name.', current_user, $1::text, $1::text, current_user) as message`,
    [role],
  );
  return rows[0]!.message;
}

/** Null when the app's role logs in, with every pinned setting taken, or else the error that refused it. */
async function loginRefusal(settings: DatabaseSettings): Promise<(Error & { code?: unknown }) | null> {
  const client = new pg.Client({ ...appPoolConfig(settings), connectionTimeoutMillis: CONNECT_MS });
  client.on("error", () => undefined);
  try {
    await client.connect();
    return null;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  } finally {
    await closeClient(client);
  }
}

/** The login's own error, naming the role, with its code kept for the boot's line. */
function loginFailed(role: string, err: Error & { code?: unknown }): Error {
  const failed = new Error(`The app could not log in to the database as the role ${role}: ${err.message}`, { cause: err });
  return Object.assign(failed, { code: err.code });
}

function codeOf(err: unknown): unknown {
  return typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
}

/**
 * What buildApp() asks its pool before it builds: who the pool logs in as,
 * and what that role may do. `owns` counts the owner rows db/schema.sql's
 * role block counts: this database's and shared ones, without large
 * objects, default privileges and temporary objects, which any role can
 * make and which pass no policy (D-261201-111).
 */
export const APP_ROLE_CHECK =
  "select current_user as role, r.rolsuper as superuser, r.rolbypassrls as bypassrls, has_schema_privilege('public', 'create') as creates, " +
  "exists (select 1 from pg_shdepend d, lateral pg_identify_object(d.classid, d.objid, d.objsubid) o " +
  "where d.refclassid = 'pg_authid'::regclass and d.refobjid = r.oid and d.deptype = 'o' " +
  "and d.dbid in (0, (select x.oid from pg_database x where x.datname = current_database())) " +
  "and d.classid not in ('pg_largeobject'::regclass, 'pg_default_acl'::regclass) " +
  "and coalesce(o.schema, '') !~ '^pg_(toast_)?temp_[0-9]+$') as owns " +
  "from pg_roles r where r.rolname = current_user";

export type AppRoleAnswer = { role: string; superuser: boolean; bypassrls: boolean; creates: boolean; owns: boolean };

/**
 * Refuses a pool that is not the app's own role, or whose role passes
 * row-level security, can create in `public` or owns any object, whose
 * policies it would pass and could turn off (D-261201-109), so no test, and
 * no wiring mistake, serves requests as the owner.
 */
export async function checkAppRole(p: Pick<pg.Pool, "query">, role: string): Promise<void> {
  const { rows } = await p.query<AppRoleAnswer>(APP_ROLE_CHECK);
  const found = rows[0];
  const problems: string[] = [];
  if (found?.role !== role) problems.push(`logs in as another role than ${role}`);
  if (found && found.superuser !== false) problems.push("is a superuser");
  if (found && found.bypassrls !== false) problems.push("bypasses row-level security");
  if (found && found.creates !== false) problems.push("can create in the public schema");
  if (found && found.owns !== false) problems.push("owns database objects");
  if (problems.length > 0) throw new Error(`Refusing to serve requests: the database pool ${problems.join(", ")}.`);
}

/**
 * The keys of the startup locks: the first 8 bytes of a SHA-256 of each
 * lock's name, the query's first parameter, as the campaigns' locks take
 * theirs (`hoard_campaign_lock()`), so they meet none of theirs, the schema
 * run's, or another program's small integer keys. Exported for the tests,
 * which read pg_locks.
 */
export const STARTUP_LOCK_KEY = "('x' || encode(substr(sha256(convert_to($1::text, 'UTF8')), 1, 8), 'hex'))::bit(64)::bigint";
export const STARTUP_LOCKS = { boot: "raccoon-hoard boot", serving: "raccoon-hoard server" } as const;

/** How long a start waits for the locks another server holds, past the 30 seconds a stopping container is given. */
export const STARTUP_LOCK_WAIT_MS = 35_000;
const STARTUP_LOCK_POLL_MS = 250;

/** The boot's refusal when another server holds the database. */
export const STARTUP_LOCK_HELD = "Another Raccoon Hoard server is running on this database. Only one server may serve a database at a time: stop the other one first.";

export type StartupLock = { release(): Promise<void> };

/**
 * Where a start stands: the boot lock alone, both locks before and after
 * the schema run, the boot lock alone again once the owner's connection
 * gave up the serving lock, and the boot lock while the app's connection
 * holds the serving lock.
 */
export type StartStep = "boot" | "both" | "prepared" | "handed" | "serving";

export type StartOptions = {
  onLost: (err?: Error) => void;
  waitMs?: number;
  pollMs?: number;
  /** For the tests alone, which hold a start at a step to start another beside it. */
  step?: (at: StartStep) => Promise<void>;
};

/**
 * The server's start on its database: one server a database
 * (docs/design/m5-coediting.md, section 6, rule 2, D-261222-145), and a
 * start that changes nothing while another server runs or starts. Rooms
 * keep a page's live documents in one process, and a second start's
 * schema run or password change would change what the running server
 * uses (H-M5A1-01), so the owner's connection holds two session-level
 * advisory locks before it changes anything.
 *
 * The boot lock lets one start at a time change the database, and is held
 * from before the schema run until the app's own connection holds the
 * serving lock. The serving lock is held by a running server, so a start
 * waits on it while another server runs. The owner's connection gives the
 * serving lock up while it still holds the boot lock, the app's
 * connection takes it, and only then does the owner's connection end. A
 * start arriving meanwhile waits at the boot lock, so the serving lock is
 * never free for it between the two connections. Once the app's connection
 * holds it, one query on the owner's connection shows that the boot lock
 * was held throughout, and a start whose owner's connection died fails and
 * lets the serving lock go.
 *
 * A start waits for the two locks together up to STARTUP_LOCK_WAIT_MS, for
 * a server that is still stopping, as a restart starts the new process
 * while the old one ends, then refuses with STARTUP_LOCK_HELD.
 *
 * Only `server/main.ts`'s boot takes them, never `buildApp()`, which is
 * the switch the test helpers pass: their apps run beside each other on
 * one database, as the integration suites need. The admin command's
 * schema run and the test helpers' prepareDatabase() take neither, or each
 * would wait out a running server and then refuse.
 */
export async function startDatabase(settings: BootSettings, log: BootLog, opts: StartOptions): Promise<StartupLock> {
  const deadline = Date.now() + (opts.waitMs ?? STARTUP_LOCK_WAIT_MS);
  const pollMs = opts.pollMs ?? STARTUP_LOCK_POLL_MS;
  const step = opts.step ?? (async () => undefined);
  const owner = await bootOwner(settings);
  try {
    await waitForLock(owner, STARTUP_LOCKS.boot, deadline, pollMs);
    await step("boot");
    await waitForLock(owner, STARTUP_LOCKS.serving, deadline, pollMs);
    await step("both");
    await prepareOn(owner, settings, log);
    await step("prepared");
    await owner.query(`select pg_advisory_unlock(${STARTUP_LOCK_KEY})`, [STARTUP_LOCKS.serving]);
    await step("handed");
    const lock = await holdStartupLock(settings, { onLost: opts.onLost, waitMs: 0 });
    try {
      // The boot lock lives as long as the owner's session, which drops its
      // errors, so one that still answers held it through the hand-over and
      // no other start can have run its schema meanwhile (M5A1-ASTRA-10).
      await owner.query("select 1");
      await step("serving");
    } catch (err) {
      await lock.release();
      throw err;
    }
    return lock;
  } finally {
    // The session's end lets the boot lock go, and after a failure the serving lock with it. Bounded, as every close of
    // the boot's, so a database gone silent leaves the start's failure to say so.
    await closeClient(owner);
  }
}

/**
 * Takes the serving lock on `client` at once, or answers false while a
 * server serves or starts, for finish-restore, which must change nothing
 * under a running server and keeps any from starting while it holds it. It
 * goes with the client's session.
 */
export async function tryServingLock(client: pg.ClientBase): Promise<boolean> {
  const { rows } = await client.query<{ got: boolean }>(`select pg_try_advisory_lock(${STARTUP_LOCK_KEY}) as got`, [STARTUP_LOCKS.serving]);
  return rows[0]?.got === true;
}

/**
 * Calls `lost` once if `client`'s connection fails or ends before the
 * answered stop is called. Postgres lets a session's advisory locks go
 * with the session, so for a client that holds one this is the moment the
 * lock is gone.
 */
export function onConnectionLost(client: Pick<pg.ClientBase, "on" | "off">, lost: () => void): () => void {
  let watching = true;
  const fire = (): void => {
    if (!watching) return;
    watching = false;
    lost();
  };
  client.on("error", fire);
  client.on("end", fire);
  return () => {
    watching = false;
    client.off("error", fire);
    client.off("end", fire);
  };
}

/** Polls for a session-level advisory lock until it is taken, or refuses once `deadline` has passed. */
async function waitForLock(client: pg.ClientBase, name: string, deadline: number, pollMs: number): Promise<void> {
  for (;;) {
    const { rows } = await client.query<{ got: boolean }>(`select pg_try_advisory_lock(${STARTUP_LOCK_KEY}) as got`, [name]);
    if (rows[0]?.got === true) return;
    if (Date.now() >= deadline) throw new Error(STARTUP_LOCK_HELD);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * The serving lock, on a connection of its own as the app's role, with its
 * pinned settings, so no stored timeout can end it, waiting up to `waitMs`.
 *
 * startDatabase() gives it no wait. Its boot lock keeps every other start
 * from the serving lock, so a held one means the owner's connection died
 * and another start went ahead, or something outside that order took it.
 * Waiting could then take the lock in that start's own hand-over, and this
 * server would serve on a schema the other start ran.
 *
 * When the connection dies while it holds the lock, the lock is gone, and
 * `onLost` is called, once: the server then closes every socket `1012` and
 * exits, so the next process starts with the lock. TCP keep-alive finds a
 * connection the network lost. A connection that fails before it holds the
 * lock is no loss: the start fails with that connection's own error.
 */
export async function holdStartupLock(settings: DatabaseSettings, opts: { onLost: (err?: Error) => void; waitMs?: number; pollMs?: number }): Promise<StartupLock> {
  // Each statement under the boot's own limit, so a database that stops answering fails the start rather than hold it.
  const Lock = clientLimitedTo(BOOT_QUERY_MS);
  const client = new Lock({ ...appPoolConfig(settings), connectionTimeoutMillis: CONNECT_MS, keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
  let holding = false;
  const losing = (err?: Error) => {
    if (!holding) return;
    holding = false;
    opts.onLost(err);
  };
  client.on("error", (err) => losing(err));
  client.on("end", () => losing());
  await client.connect();
  try {
    await waitForLock(client, STARTUP_LOCKS.serving, Date.now() + (opts.waitMs ?? STARTUP_LOCK_WAIT_MS), opts.pollMs ?? STARTUP_LOCK_POLL_MS);
  } catch (err) {
    await closeClient(client);
    throw err;
  }
  holding = true;
  return {
    async release() {
      holding = false;
      await closeClient(client);
    },
  };
}

export async function closePool(): Promise<void> {
  const ending = [pool, ownerPool];
  pool = undefined;
  ownerPool = undefined;
  await Promise.all(ending.map((p) => (p ? endPool(p) : undefined)));
}

/** How long a close waits for the database's goodbye before it cuts the socket. */
export const CLOSE_MS = 2_000;

type Socketed = { connection?: { stream?: NodeJS.EventEmitter & { destroyed?: boolean; destroy(): void } } };

/**
 * Waits up to `ms` for each connection's socket to close, then destroys
 * every one still open (WAITING-OPUS-1). pg's end() cuts the socket only
 * while a statement runs. On an idle connection it says goodbye and waits
 * for the server to close its side, which a database that went silent
 * never does, and an open socket also keeps a command's process from
 * exiting.
 */
async function cutAfter(clients: readonly object[], ms: number): Promise<void> {
  const streams = clients.flatMap((c) => {
    const stream = (c as Socketed).connection?.stream;
    return stream && !stream.destroyed ? [stream] : [];
  });
  if (streams.length === 0) return;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([Promise.all(streams.map((stream) => once(stream, "close").catch(() => undefined))), late]);
  clearTimeout(timer);
  for (const stream of streams) if (!stream.destroyed) stream.destroy();
}

/** Ends `client`, its socket destroyed past `ms`. Never throws, so the error a caller is already raising comes through. */
export async function closeClient(client: pg.Client, ms = CLOSE_MS): Promise<void> {
  void client.end().catch(() => undefined);
  await cutAfter([client], ms);
}

/** Ends `p`, each of its connections as closeClient() ends one. */
export async function endPool(p: pg.Pool, ms = CLOSE_MS): Promise<void> {
  // pg-pool's own list, read before end() empties it, of every connection the pool holds.
  const open = [...((p as unknown as { _clients?: object[] })._clients ?? [])];
  await p.end();
  await cutAfter(open, ms);
}
