import { randomBytes, randomUUID } from "node:crypto";
import { verify } from "@node-rs/argon2";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { DEFAULT_HASHING_QUEUE, PasswordHasher, type HashingQueue } from "#core/server/passwords.ts";
import { mailQueueOf } from "./app.ts";
import { hashPassword } from "./auth/passwords.ts";
import { loadConfig, type Config } from "./config.ts";
import type { OutgoingMail } from "./mail/transport.ts";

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
        await client.query(`drop database if exists ${name} with (force)`);
      } finally {
        await client.end();
      }
    },
  };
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
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: databaseUrl, PUBLIC_ORIGIN: EMAIL_ORIGIN, DEV_MAIL_DIR: "unused-with-a-test-transport", ...env });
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
