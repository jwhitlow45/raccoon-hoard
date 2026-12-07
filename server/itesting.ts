import { randomBytes, randomUUID } from "node:crypto";
import { verify } from "@node-rs/argon2";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { DEFAULT_HASHING_QUEUE, PasswordHasher, type HashingQueue } from "#core/server/passwords.ts";
import { mailQueueOf } from "./app.ts";
import { hashPassword } from "./auth/passwords.ts";
import { DEVELOPMENT_SECRET_KEY, loadConfig, type Config } from "./config.ts";
import { appPoolConfig, prepareDatabase, type BootLog, type DatabaseSettings } from "./db.ts";
import type { OutgoingMail } from "./mail/transport.ts";
import { TEST_APP_ROLE } from "./testing.ts";

export { TEST_APP_ROLE };

/**
 * What the integration tests share: the development database of
 * docker-compose.yml (`pnpm db:up`), or DATABASE_URL, and throwaway
 * databases beside it for tests that need a fresh one.
 */
export const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://hoard:hoard@localhost:5436/hoard";

/** A new, empty database on the same server, and a function that drops it. */
export async function scratchDatabase(): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = `hoard_itest_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: DATABASE_URL });
  await admin.connect();
  try {
    // An identifier cannot be a parameter. The name is made here, from hex alone.
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(DATABASE_URL);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    async drop() {
      const client = new pg.Client({ connectionString: DATABASE_URL });
      await client.connect();
      try {
        // pg-pool's end() resolves before its clients have closed, so a
        // test's pool can still hold backends here. A forced drop would end
        // them with a FATAL the pool reports as an error after the test.
        // Waiting lets them close, and a plain drop then fails where a
        // connection was truly left open. Postgres's own drop waits a few
        // seconds for other sessions too, but its documentation does not
        // promise that, so the wait is here.
        const deadline = Date.now() + DROP_WAIT_MS;
        while (Date.now() < deadline) {
          const { rows } = await client.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = $1", [name]);
          if (rows[0]?.n === 0) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await client.query(`drop database if exists ${name}`);
      } finally {
        await client.end();
      }
    },
  };
}

/** How long drop() waits for a database's connections to close. */
const DROP_WAIT_MS = 5_000;

/** The SQLSTATE of a backend another session ended (admin_shutdown). */
const TERMINATED = "57P01";

/**
 * A pool's `error` listener for tests. A backend ended from outside, as a
 * dropped database or a restart test ends one, reaches an idle client as
 * 57P01, and without a listener that error would crash the run and be
 * blamed on whichever test opened the socket. Any other error is thrown,
 * so it still fails the run as it would with no listener.
 */
export function ignoreTerminated(err: Error): void {
  if ((err as { code?: unknown }).code !== TERMINATED) throw err;
}

/** The database settings of a test database: the tests' shared app role, with the development key. */
export function testSettings(databaseUrl: string): DatabaseSettings {
  return { DATABASE_URL: databaseUrl, appRole: TEST_APP_ROLE, secretKey: DEVELOPMENT_SECRET_KEY };
}

/**
 * A pool for a test as the app's own role, through appPoolConfig() as the
 * server's runtime pool is, with the listener above, so every integration
 * test runs as the app does, under row-level security. `connectionString`
 * is the owner's URL of the test database, whose credentials the app
 * role's replace. Every integration test makes its pools here or with
 * ownerPool().
 */
export function testPool(config: pg.PoolConfig & { connectionString: string }): pg.Pool {
  const { connectionString, ...rest } = config;
  const pool = new pg.Pool({ ...appPoolConfig(testSettings(connectionString)), ...rest });
  pool.on("error", ignoreTerminated);
  return pool;
}

/**
 * A pool as the owner in DATABASE_URL, which row-level security does not
 * bind, for the schema, for seeding what the app's role cannot write, and
 * for reading back what a test changed. Never for the code under test.
 */
export function ownerPool(databaseUrl: string = DATABASE_URL, config: pg.PoolConfig = {}): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl, ...config });
  pool.on("error", ignoreTerminated);
  return pool;
}

/**
 * The roles and databases a test makes for itself, so that a test that
 * changes a role's password, attributes, memberships or settings never
 * changes the shared test role under a test running beside it. Call
 * cleanup() in `finally`, once every pool on them has ended: it runs
 * `reassign owned by` and `drop owned by` in each database, drops the
 * databases, then the roles, since Postgres refuses to drop a role that
 * owns an object or holds a grant.
 */
export class Throwaways {
  readonly roles: string[] = [];
  readonly databases: Array<Awaited<ReturnType<typeof scratchDatabase>>> = [];

  /** A role name no other test, run or checkout uses, in the form the app's role takes. */
  role(): string {
    return this.named(`hoard_tt_${randomBytes(6).toString("hex")}`);
  }

  /** A role of a name the test picks and makes unique itself, such as one that needs quoting. */
  named(name: string): string {
    this.roles.push(name);
    return name;
  }

  /** A scratch database, owned by `owner` when given, since a CREATEROLE login runs the schema only in a database it owns. */
  async database(owner?: string): Promise<{ url: string }> {
    const db = await scratchDatabase();
    this.databases.push(db);
    if (owner !== undefined) await asOwner(DATABASE_URL, (c) => c.query(`alter database ${nameOfDatabase(db.url)} owner to ${quoteIdent(owner)}`));
    return db;
  }

  async cleanup(): Promise<void> {
    const quoted = this.roles.map(quoteIdent);
    for (const db of this.databases) {
      await asOwner(db.url, async (c) => {
        const { rows } = await c.query<{ name: string }>("select rolname as name from pg_roles where rolname = any($1)", [this.roles]);
        // Reassigned first, so a table a test gave a role goes with the database rather than stopping the drop.
        const names = rows.map((r) => quoteIdent(r.name)).join(", ");
        if (rows.length > 0) await c.query(`reassign owned by ${names} to current_user; drop owned by ${names}`);
      });
      await db.drop();
    }
    await asOwner(DATABASE_URL, async (c) => {
      for (const role of quoted) await c.query(`drop role if exists ${role}`);
    });
  }
}

/** `fn` on one connection as the owner in DATABASE_URL, which the tests' cluster makes a superuser. */
export async function asOwner<T>(databaseUrl: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: databaseUrl });
  client.on("error", ignoreTerminated);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** A role's name quoted as Postgres's quote_ident() quotes it, for the throwaway names, which the tests make themselves. */
export function quoteIdent(name: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

function nameOfDatabase(url: string): string {
  return new URL(url).pathname.slice(1);
}

/** Warnings go nowhere unless a test asks for them. */
const QUIET: BootLog = { warn: () => undefined };

/**
 * A test database brought up as the server's boot brings one up: the
 * schema as the owner, then the app's role logging in, its password set
 * only when that login is refused.
 */
export async function prepareTestDatabase(databaseUrl: string, log: BootLog = QUIET): Promise<void> {
  await prepareDatabase(testSettings(databaseUrl), log);
}

/**
 * An account made straight in SQL, for tests of what an account can do
 * before any route makes one. Its password hash is no hash at all, so it
 * can never sign in.
 */
export async function insertAccount(q: { query(text: string, values?: unknown[]): Promise<unknown> }, opts: { email?: string; displayName?: string } = {}): Promise<string> {
  const id = randomUUID();
  await q.query("insert into users (id, email, display_name, password_hash) values ($1, $2, $3, 'not-a-hash')", [
    id,
    opts.email ?? `${id.slice(0, 8)}@example.com`,
    opts.displayName ?? "Test account",
  ]);
  return id;
}

/**
 * `count` accounts made in one statement, each a Player of the campaign,
 * sorted. A reader list holds only current Players (D-261207-2), so a
 * test that fills one to 500 needs that many.
 */
export async function insertPlayers(q: pg.Pool | pg.ClientBase, campaign: string, count: number): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `with made as (
       insert into users (id, email, display_name, password_hash)
       select id, id::text || '@example.com', 'Test account', 'not-a-hash' from (select gen_random_uuid() as id from generate_series(1, $2::int)) s
       returning id)
     insert into campaign_members (campaign_id, account_id, role) select $1, id, 'player' from made returning account_id as id`,
    [campaign, count],
  );
  return rows.map((r) => r.id).sort();
}

/**
 * Which refusal a statement met when Postgres answered SQLSTATE 42501,
 * which a row the policies refused and a privilege the role lacks share:
 * told apart by the routine that raised it, which no `lc_messages`
 * translates as it does the message (ExecWithCheckOptions and
 * aclcheck_error on Postgres 17). Null for any other error.
 */
export function refusalOf(err: unknown): "refused" | "no privilege" | null {
  const { code, routine } = err as { code?: string; routine?: string };
  if (code !== "42501") return null;
  if (routine === "ExecWithCheckOptions") return "refused";
  if (routine === "aclcheck_error") return "no privilege";
  return null;
}

/** A new page's body: one empty paragraph (docs/design/m3-pages.md, section 5.2). */
export const EMPTY_BODY = { type: "doc", content: [{ type: "paragraph" }] };

/**
 * A page made straight in SQL, for tests of what the policies let each role
 * read and write before any route makes one. A DM's page has no owner and
 * is `dms` unless `audience` says `party`, or `chosen` with its `readers`
 * (docs/design/m4-audiences.md, section 1), and an only-me page is
 * `author`, owned by `owner`, who made it unless `createdBy` says
 * otherwise. Its one title key is the title's letters and digits in lower
 * case, which matches no real matchKey() rule beyond the simplest names.
 */
export async function insertPage(
  q: { query(text: string, values?: unknown[]): Promise<unknown> },
  opts: {
    campaign: string;
    owner?: string;
    audience?: "dms" | "party" | "chosen";
    readers?: string[];
    createdBy?: string | null;
    type?: string;
    title?: string;
    body?: unknown;
    textBytes?: number;
    trashedAt?: Date | null;
  },
): Promise<string> {
  const id = randomUUID();
  const title = opts.title ?? "Test page";
  // `readers` is named only when given, so a milestone 3 database, which lacks the column, takes the rest.
  await q.query(
    `insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body, text_bytes, trashed_at${opts.readers ? ", readers" : ""})
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11${opts.readers ? ", $12" : ""})`,
    [
      id,
      opts.campaign,
      opts.type ?? "person",
      title,
      [title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")],
      opts.owner === undefined ? (opts.audience ?? "dms") : "author",
      opts.owner ?? null,
      opts.createdBy === undefined ? (opts.owner ?? null) : opts.createdBy,
      JSON.stringify(opts.body ?? EMPTY_BODY),
      opts.textBytes ?? 0,
      opts.trashedAt ?? null,
      ...(opts.readers ? [[...opts.readers].sort()] : []),
    ],
  );
  return id;
}

/**
 * The real argon2id queue, counting each hash and verify as it starts, and
 * holding every verify that starts while `hold` is set until it resolves.
 * A test sees how much work reached the hasher, and can keep a check in
 * flight while something else commits. `holdAnswers` instead holds each
 * verify's answer once it is known, so a burst of checks can all finish at
 * once, and `queue` widens the queue for such a burst.
 */
export class TestHasher extends PasswordHasher {
  verifies = 0;
  hashes = 0;
  hold: Promise<void> | null = null;
  holdAnswers: Promise<void> | null = null;

  constructor(queue: Readonly<HashingQueue> = DEFAULT_HASHING_QUEUE) {
    super(queue);
  }

  override hash(password: string): Promise<string> {
    this.hashes++;
    return super.hash(password);
  }

  override verify(phc: string, password: string): Promise<boolean> {
    return this.semaphore.run(async () => {
      this.verifies++;
      if (this.hold) await this.hold;
      const ok = await verify(phc, password).catch(() => false);
      if (this.holdAnswers) await this.holdAnswers;
      return ok;
    });
  }
}

/** A latch: `wait` resolves once `open()` is called. */
export function latch(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/** An account that can sign in: its password is hashed as a route hashes one, in its NFC form. */
export async function accountWithPassword(pool: pg.Pool, hasher: PasswordHasher, opts: { email: string; password: string; displayName?: string }): Promise<string> {
  const id = randomUUID();
  await pool.query("insert into users (id, email, display_name, password_hash) values ($1, $2, $3, $4)", [id, opts.email, opts.displayName ?? "Test account", await hashPassword(hasher, opts.password)]);
  return id;
}

let nextIp = 0;

/**
 * A client address no other test in the process has used, from the block
 * kept for benchmarks (198.18.0.0/15), so each test's slow limits start
 * empty.
 */
export function freshIp(): string {
  nextIp++;
  return `198.18.${Math.floor(nextIp / 250) % 250}.${(nextIp % 250) + 1}`;
}

/**
 * The pool, recording every statement's text it or a client it lends runs,
 * so a test can compare two requests' statements without their values.
 */
export function recordingPool(pool: pg.Pool, statements: string[]): pg.Pool {
  const bind = <T extends object>(target: T, prop: string | symbol): unknown => {
    const value = Reflect.get(target, prop, target) as unknown;
    return typeof value === "function" ? value.bind(target) : value;
  };
  const recordQuery =
    (target: { query: (text: string, values?: unknown[]) => Promise<unknown> }) =>
    (text: string, values?: unknown[]) => {
      statements.push(text);
      return target.query(text, values);
    };
  return new Proxy(pool, {
    get(target, prop) {
      if (prop === "query") return recordQuery(target as never);
      if (prop === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, { get: (c, p) => (p === "query" ? recordQuery(c as never) : bind(c, p)) });
        };
      }
      return bind(target, prop);
    },
  });
}

/** The origin the email tests' servers run at, which every link must use. */
export const EMAIL_ORIGIN = "https://hoard.example.com";

/**
 * A development config for a server with email. DEV_MAIL_DIR gives it
 * email, and the tests pass buildApp() a transport of their own, so no file
 * is written there.
 */
export function emailConfig(databaseUrl: string, env: Record<string, string> = {}): Config {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: databaseUrl, DATABASE_APP_ROLE: TEST_APP_ROLE, PUBLIC_ORIGIN: EMAIL_ORIGIN, DEV_MAIL_DIR: "unused-with-a-test-transport", ...env });
}

/** The token of the link to `path` in an email, such as `/reset`, under its fragment's `name` (`change` for an email change link), or a failure that names the subject. */
export function linkToken(mail: OutgoingMail | undefined, path: string, name = "token"): string {
  const match = new RegExp(`${EMAIL_ORIGIN.replace(/\./g, "\\.")}${path}#${name}=([A-Za-z0-9_-]{43})\\n`).exec(mail?.email.text ?? "");
  if (!match?.[1]) throw new Error(`no ${path} link in ${mail ? `"${mail.email.subject}"` : "no email"}`);
  return match[1];
}

/**
 * Resolves once every job the app queued has run: a route queues its job
 * once its answer is written (server/mail/jobs.ts), which an injected
 * request reports on the next turn of the event loop.
 */
export async function mailSettled(app: FastifyInstance): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await mailQueueOf(app)?.idle();
}
