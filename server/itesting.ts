import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { verify } from "@node-rs/argon2";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { DEFAULT_HASHING_QUEUE, PasswordHasher, type HashingQueue } from "#core/server/passwords.ts";
import { sha256 } from "#core/server/tokens.ts";
import { nameKeys, PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { mailQueueOf } from "./app.ts";
import { hashPassword } from "./auth/passwords.ts";
import type { Queryable } from "./auth/tx.ts";
import { DEVELOPMENT_SECRET_KEY, loadConfig, type Config } from "./config.ts";
import { appPoolConfig, guardPoolWaits, prepareDatabase, type BootLog, type DatabaseSettings } from "./db.ts";
import { PIPELINE } from "./images/budget.ts";
import type { OutgoingMail } from "./mail/transport.ts";
import { TEST_APP_ROLE, testDatabaseUrl } from "./testing.ts";

export { TEST_APP_ROLE };

/**
 * What the integration tests share: the database DATABASE_URL names, one
 * only tests use, and throwaway databases beside it for tests that need a
 * fresh one.
 */
export const DATABASE_URL = testDatabaseUrl();

/**
 * Runs `write` behind another write of the page (M4C4-SOL-03): a
 * transaction holds the page's row as a write does, `write` starts and
 * waits for it, and only then does the other write take its content time,
 * the page's own, and commit. Answers that time as Postgres's text, which
 * keeps its microseconds, past which every content time `write` sets must
 * fall, with `write`'s answer.
 */
export async function behindPage<T>(owner: pg.Pool, page: string, write: () => Promise<T>): Promise<{ held: string; answer: T }> {
  const holder = await owner.connect();
  try {
    await holder.query("begin");
    await holder.query("select 1 from pages where id = $1 for no key update", [page]);
    const pending = write();
    let waiting = false;
    for (let i = 0; i < 500 && !waiting; i++) {
      // A wait of this database's alone, never another test file's on the same server (M4B-FLAKE-5).
      waiting = ((await owner.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rowCount ?? 0) > 0;
      if (!waiting) await delay(10);
    }
    if (!waiting) throw new Error("the write never waited for the page");
    const { rows } = await holder.query<{ at: string }>("update pages set updated_at = clock_timestamp() where id = $1 returning updated_at::text as at", [page]);
    await holder.query("commit");
    return { held: rows[0]!.at, answer: await pending };
  } finally {
    await holder.query("rollback").catch(() => undefined);
    holder.release();
  }
}

/**
 * Which of a page's content times fall past `held`, by what holds each:
 * the page, its secrets, true values and fields, its stamps (`dms` for the
 * DMs' row) and its order changes.
 */
export async function contentTimesPast(owner: pg.Pool, page: string, held: string): Promise<Record<string, boolean>> {
  const { rows } = await owner.query<{ what: string; past: boolean }>(
    `select 'page' as what, updated_at > $2::timestamptz as past from pages where id = $1
     union all select 'secret ' || id, updated_at > $2::timestamptz from page_secrets where page_id = $1
     union all select 'value ' || part, updated_at > $2::timestamptz from page_true_values where page_id = $1
     union all select 'field ' || key, updated_at > $2::timestamptz from page_fields where page_id = $1
     union all select 'stamp ' || coalesce(reader::text, 'dms'), stamped_at > $2::timestamptz from secret_stamps where page_id = $1
     union all select 'order ' || first_id || ' ' || second_id, changed_at > $2::timestamptz from secret_order_changes where page_id = $1`,
    [page, held],
  );
  return Object.fromEntries(rows.map((r) => [r.what, r.past]));
}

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
 * A pool for a test as the app's own role, through appPoolConfig() and
 * guardPoolWaits() as the server's runtime pool is, with the listener
 * above, so every integration test runs as the app does, under row-level
 * security. `connectionString` is the owner's URL of the test database,
 * whose credentials the app role's replace. Every integration test makes
 * its pools here or with ownerPool().
 */
export function testPool(config: pg.PoolConfig & { connectionString: string }): pg.Pool {
  const { connectionString, ...rest } = config;
  const pool = guardPoolWaits(new pg.Pool({ ...appPoolConfig(testSettings(connectionString)), ...rest }));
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
 * The counted bytes a seeded image holds unless a test gives its own: two 4
 * KiB blocks and 1 KiB for its row (docs/design/m4b-images.md, section 1).
 * A seeded count, not an upload's: an upload of `PIPELINE` 2 with a phone
 * file, as `insertImage()` seeds by default, writes three files and counts
 * a block more, so a test that compares with an upload's count gives
 * `bytes` itself.
 */
export const SMALL_IMAGE_BYTES = 2 * 4096 + 1024;

/**
 * An image made straight in SQL, as an upload's commit would leave its row
 * but for its counted bytes, `SMALL_IMAGE_BYTES` unless `bytes` gives them
 * (docs/design/m4b-images.md, section 1), for tests of what the policies
 * let each role read and write before any route makes one. The DMs' unless
 * `owner` names a member's own budget, made by `createdBy` or else the
 * owner, a random digest, and 1,024 × 768 with a phone file unless the
 * options give its ID, size and phone flag. It starts
 * unused, as every new image does, so its uses come from `insertUse()`,
 * whose trigger counts them.
 */
export async function insertImage(
  q: { query(text: string, values?: unknown[]): Promise<unknown> },
  opts: { campaign: string; owner?: string; createdBy?: string | null; sha256?: Buffer; bytes?: number; still?: boolean; id?: string; width?: number; height?: number; phone?: boolean },
): Promise<string> {
  const id = opts.id ?? randomUUID();
  await q.query(
    `insert into assets (campaign_id, id, owner_id, sha256, pipeline, width, height, phone, still, bytes, created_by)
     values ($1, $2, $3, $4, ${PIPELINE}, $8, $9, $10, $5, $6, $7)`,
    [
      opts.campaign,
      id,
      opts.owner ?? null,
      opts.sha256 ?? randomBytes(32),
      opts.still ?? false,
      opts.bytes ?? SMALL_IMAGE_BYTES,
      opts.createdBy === undefined ? (opts.owner ?? null) : opts.createdBy,
      opts.width ?? 1024,
      opts.height ?? 768,
      opts.phone ?? true,
    ],
  );
  return id;
}

/**
 * A use of `image` by `page`'s body, made straight in SQL, as a save's uses sync would write it, or by one of
 * its secrets when `secret` names it (docs/design/m4b-images.md, section 11). The secret's column is named only
 * when given, so a milestone 4b database, which lacks it, takes the rest.
 */
export async function insertUse(q: { query(text: string, values?: unknown[]): Promise<unknown> }, campaign: string, page: string, image: string, secret?: string): Promise<void> {
  if (secret === undefined) await q.query("insert into asset_uses (campaign_id, page_id, asset_id) values ($1, $2, $3)", [campaign, page, image]);
  else await q.query("insert into asset_uses (campaign_id, page_id, asset_id, source_secret) values ($1, $2, $3, $4)", [campaign, page, image, secret]);
}

/** A secret's body when a test gives none: one paragraph of text. */
export const SECRET_BODY = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "The harbormaster is Mira Vell." }] }] };

/**
 * A secret of a DM page, made straight in SQL, for tests of what the policies
 * let each role read and write before any route makes one
 * (docs/design/m4-audiences.md, Appendix K): only you unless `audience` says
 * `party`, or `chosen` with its `readers`, at the page's first index unless
 * `at` says otherwise, with an anchor of one byte, since no test of the
 * policies resolves one.
 */
export async function insertSecret(
  q: { query(text: string, values?: unknown[]): Promise<unknown> },
  opts: { campaign: string; page: string; id?: string; audience?: "dms" | "party" | "chosen"; readers?: string[]; body?: unknown; at?: number; place?: number },
): Promise<string> {
  const id = opts.id ?? randomUUID();
  await q.query("insert into page_secrets (campaign_id, page_id, id, audience, readers, body, anchor, at, place) values ($1, $2, $3, $4, $5, $6, '\\x01', $7, $8)", [
    opts.campaign,
    opts.page,
    id,
    opts.audience ?? "dms",
    [...(opts.readers ?? [])].sort(),
    JSON.stringify(opts.body ?? SECRET_BODY),
    opts.at ?? 0,
    opts.place ?? 0,
  ]);
  return id;
}

/**
 * A true value of a DM page's title or of one of its fields, made straight in SQL
 * (docs/design/m4-audiences.md, Appendix K): only you unless `audience` says otherwise, with no keys unless
 * `keys` gives them.
 */
export async function insertTrueValue(
  q: { query(text: string, values?: unknown[]): Promise<unknown> },
  opts: { campaign: string; page: string; part: string; value: unknown; audience?: "dms" | "party" | "chosen"; readers?: string[]; keys?: string[] },
): Promise<string> {
  const id = randomUUID();
  await q.query("insert into page_true_values (campaign_id, page_id, id, part, value, keys, audience, readers) values ($1, $2, $3, $4, $5, $6, $7, $8)", [
    opts.campaign,
    opts.page,
    id,
    opts.part,
    JSON.stringify(opts.value),
    opts.keys ?? null,
    opts.audience ?? "dms",
    [...(opts.readers ?? [])].sort(),
  ]);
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
 * The header in which the app's own pages name the session they were read
 * under, for the device this cookie's token signs in, and none for a token
 * that opens no session. A test of a page left open sends another's.
 */
export async function pageSession(q: Queryable, token: string | undefined): Promise<Record<string, string>> {
  if (token === undefined) return {};
  const { rows } = await q.query<{ id: string }>("select id from auth_sessions where token_hash = $1", [sha256(token)]);
  return rows[0] ? { [PAGE_SESSION_HEADER]: rows[0].id } : {};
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

/**
 * A campaign world as the twin test seeds it, row for row, into each of
 * its two databases (docs/design/m4-audiences.md, section 12, Twins). Every
 * ID, time, revision and counted byte is the world's own, never a default
 * of the database, so two databases seeded from one world hold the same
 * rows, and a twin seeded from a changed copy differs only where the copy
 * does.
 */
export type SeedWorld = {
  accounts: Array<{ id: string; email: string; displayName: string }>;
  /** Signed-in devices, by the token their cookie holds. */
  sessions: Array<{ id: string; account: string; token: string }>;
  campaigns: Array<{ id: string; name: string; createdBy: string; createdAt: Date }>;
  members: Array<{ campaign: string; account: string; role: "dm" | "player" | "viewer"; joinedAt: Date }>;
  /** Members who left, whose only-me pages wait for the purge (docs/design/m3-pages.md, section 5.11). */
  departures: Array<{ campaign: string; account: string; id: string; departedAt: Date }>;
  pages: SeedPage[];
  fields: Array<{ campaign: string; page: string; key: string; value: unknown; matchKeys: string[] | null; updatedAt: Date }>;
  /**
   * Link rows, each of its source page's body or a field, or of a secret by its ID (docs/design/m4-audiences.md, section 1,
   * Links), with the server's label of a mention's or a pages field entry's row and the marks of the other mentions its
   * sentence holds (section 5.11). A row with neither is one stored before milestone 4c. A row of a pages field's value
   * only some read names that value by `value` (M4C3-OPUS-9).
   */
  links: Array<{
    campaign: string;
    source: string;
    id: string;
    part: string;
    target: string | null;
    sentence: string;
    at: number;
    len: number;
    detachedAt: Date | null;
    secret?: string;
    value?: string;
    label?: string | null;
    marks?: Array<[string, number, number]> | null;
  }>;
  /** Changes of audience, each of its page or, since milestone 4c, of one of its items: a secret by ID, the real name, or a field's value by its key. */
  reveals: Array<{ campaign: string; page: string; id: string; item?: "page" | "secret" | "title" | "field"; secret?: string; key?: string; from: string; fromReaders: string[]; to: string; toReaders: string[]; by: string | null; seq: number; at: Date }>;
  /** Images and the pages that use them (docs/design/m4b-images.md, section 1), for the worlds that hold any. */
  images?: SeedImage[];
  /** Uses by a page's body, or by one of its secrets when `secret` names it (docs/design/m4b-images.md, section 11). */
  uses?: Array<{ campaign: string; page: string; image: string; secret?: string }>;
  /**
   * Pages' covers (docs/design/m4b-covers.md, section 1), each a use of part
   * `cover` of an image of its page's own budget, with its focal point in
   * ten-thousandths and its description, at most one a page.
   */
  covers?: SeedCover[];
  /** DM pages' secrets (docs/design/m4-audiences.md, Appendix K), for the worlds that hold any. */
  secrets?: SeedSecret[];
  /** Order changes between two secrets of one page at one index, first by ID. */
  orders?: Array<{ campaign: string; page: string; first: string; second: string; changedAt: Date }>;
  /** DM pages' real names and values only some of their readers read (docs/design/m4-audiences.md, section 5.10, Appendix K), for the worlds that hold any. */
  trueValues?: SeedTrueValue[];
  /** Deleted secrets' stamps (M4C2-SEC-05): one a page for its DMs, `reader` null, and one for each Player a deleted secret was shared with by name. */
  stamps?: Array<{ campaign: string; page: string; reader: string | null; at: Date }>;
};

/**
 * A page's value only some of its readers read as a world seeds it: its
 * part, `title` for a real name or a field's key, its value in the field
 * kind's shape, its `matchKey()` keys for a title or a names list, its
 * audience with its chosen Players, and its own time.
 */
export type SeedTrueValue = {
  campaign: string;
  page: string;
  id: string;
  part: string;
  value: unknown;
  keys: string[] | null;
  audience: "dms" | "party" | "chosen";
  readers: string[];
  updatedAt: Date;
};

/**
 * A secret as a world seeds it: its page, its audience with its chosen
 * Players, its body, its index and order there, and its times. Its anchor
 * is one byte, since only a save, which writes every anchor afresh, and
 * milestone 5 resolve one.
 */
export type SeedSecret = {
  campaign: string;
  page: string;
  id: string;
  audience: "dms" | "party" | "chosen";
  readers: string[];
  body: unknown;
  at: number;
  place: number;
  createdAt: Date;
  updatedAt: Date;
};

/** A page's cover as a world seeds it: its image, its point in ten-thousandths, and its description, `''` for a decorative one. */
/** A page's cover, or with `part` its true cover, the face that goes with the real name while an alias stands (docs/design/m4-audiences.md, section 5.10). */
export type SeedCover = { campaign: string; page: string; image: string; x: number; y: number; description: string; part?: "true_cover" };

/**
 * An image's row, with what its files hold, base64, which a twin writes
 * under its own IMAGE_DIR. Its digest is hex, so a clone of the world keeps
 * it as it was.
 */
export type SeedImage = {
  id: string;
  campaign: string;
  owner: string | null;
  sha256: string;
  width: number;
  height: number;
  phone: boolean;
  still: boolean;
  bytes: number;
  createdBy: string | null;
  createdAt: Date;
  unusedSince: Date;
  file: string;
};

export type SeedPage = {
  id: string;
  campaign: string;
  type: string;
  title: string;
  audience: "dms" | "party" | "chosen" | "author";
  owner: string | null;
  /** Current Players of the campaign, each once, for `chosen` alone. */
  readers: string[];
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  body: unknown;
  bodyRev: number;
  textBytes: number;
  trashedAt: Date | null;
  trashedBy: string | null;
};

/**
 * Seeds a world as the owner, past the policies, in the order its foreign
 * keys need. A session expires 180 days on and was last used now, so no
 * request slides or touches it while a test runs. Each page's title keys
 * are `nameKeys()` of its title, as the routes store them.
 */
export async function seedWorld(owner: pg.Pool, world: SeedWorld): Promise<void> {
  for (const a of world.accounts) await owner.query("insert into users (id, email, display_name, password_hash) values ($1, $2, $3, 'not-a-hash')", [a.id, a.email, a.displayName]);
  for (const s of world.sessions) {
    await owner.query("insert into auth_sessions (id, user_id, token_hash, device_label, expires_at) values ($1, $2, $3, 'Test device', now() + interval '180 days')", [
      s.id,
      s.account,
      sha256(s.token),
    ]);
  }
  for (const c of world.campaigns) await owner.query("insert into campaigns (id, name, created_by, created_at) values ($1, $2, $3, $4)", [c.id, c.name, c.createdBy, c.createdAt]);
  for (const m of world.members) await owner.query("insert into campaign_members (campaign_id, account_id, role, joined_at) values ($1, $2, $3, $4)", [m.campaign, m.account, m.role, m.joinedAt]);
  for (const d of world.departures) {
    await owner.query("insert into page_owner_departures (campaign_id, account_id, id, departed_at) values ($1, $2, $3, $4)", [d.campaign, d.account, d.id, d.departedAt]);
  }
  for (const p of world.pages) {
    await owner.query(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, readers, created_by, created_at, updated_at, body, body_rev, text_bytes, trashed_at, trashed_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [p.id, p.campaign, p.type, p.title, nameKeys(p.title), p.audience, p.owner, [...p.readers].sort(), p.createdBy, p.createdAt, p.updatedAt, JSON.stringify(p.body), p.bodyRev, p.textBytes, p.trashedAt, p.trashedBy],
    );
  }
  for (const f of world.fields) {
    await owner.query("insert into page_fields (campaign_id, page_id, key, value, match_keys, updated_at) values ($1, $2, $3, $4, $5, $6)", [
      f.campaign,
      f.page,
      f.key,
      JSON.stringify(f.value),
      f.matchKeys,
      f.updatedAt,
    ]);
  }
  // Secrets before the links and uses inside them, and their order changes after.
  for (const sc of world.secrets ?? []) {
    await owner.query(
      `insert into page_secrets (campaign_id, page_id, id, audience, readers, body, anchor, at, place, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, '\\x01', $7, $8, $9, $10)`,
      [sc.campaign, sc.page, sc.id, sc.audience, [...sc.readers].sort(), JSON.stringify(sc.body), sc.at, sc.place, sc.createdAt, sc.updatedAt],
    );
  }
  for (const o of world.orders ?? []) {
    await owner.query("insert into secret_order_changes (campaign_id, page_id, first_id, second_id, changed_at) values ($1, $2, $3, $4, $5)", [o.campaign, o.page, o.first, o.second, o.changedAt]);
  }
  for (const t of world.stamps ?? []) {
    await owner.query("insert into secret_stamps (campaign_id, page_id, reader, stamped_at) values ($1, $2, $3, $4)", [t.campaign, t.page, t.reader, t.at]);
  }
  for (const v of world.trueValues ?? []) {
    await owner.query(
      `insert into page_true_values (campaign_id, page_id, id, part, value, keys, audience, readers, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [v.campaign, v.page, v.id, v.part, JSON.stringify(v.value), v.keys, v.audience, [...v.readers].sort(), v.updatedAt],
    );
  }
  for (const l of world.links) {
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at, label, sentence_marks, source_secret, source_value)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [l.source, l.id, l.campaign, l.part, l.target, l.sentence, l.at, l.len, l.detachedAt, l.label ?? null, l.marks == null ? null : JSON.stringify(l.marks), l.secret ?? null, l.value ?? null],
    );
  }
  for (const r of world.reveals) {
    await owner.query(
      // A field's change names the value its field holds, as the audience route records it.
      `insert into reveals (campaign_id, page_id, id, item, secret_id, field_key, value_id, from_audience, from_readers, to_audience, to_readers, by_id, seq, at)
       select $1, $2, $3, $4, $5, $6, (select v.id from page_true_values v where v.page_id = $2 and v.part = $6 and $4 = 'field'), $7, $8, $9, $10, $11, $12, $13`,
      [r.campaign, r.page, r.id, r.item ?? "page", r.secret ?? null, r.key ?? null, r.from, [...r.fromReaders].sort(), r.to, [...r.toReaders].sort(), r.by, r.seq, r.at],
    );
  }
  // Each image unused at first, its time given, so the use trigger's own change to it is the same in every world seeded alike.
  for (const i of world.images ?? []) {
    await owner.query(
      `insert into assets (campaign_id, id, owner_id, sha256, pipeline, width, height, phone, still, bytes, created_by, created_at, unused_since)
       values ($1, $2, $3, $4, ${PIPELINE}, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [i.campaign, i.id, i.owner, Buffer.from(i.sha256, "hex"), i.width, i.height, i.phone, i.still, i.bytes, i.createdBy, i.createdAt, i.unusedSince],
    );
  }
  for (const u of world.uses ?? []) await insertUse(owner, u.campaign, u.page, u.image, u.secret);
  for (const cv of world.covers ?? []) {
    await owner.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, $3, $4, $5, $6, $7)", [
      cv.campaign,
      cv.page,
      cv.part ?? "cover",
      cv.image,
      cv.x,
      cv.y,
      cv.description,
    ]);
  }
}
