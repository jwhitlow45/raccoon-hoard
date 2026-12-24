import pg from "pg";
import { loadConfig, type Config } from "./config.ts";
import { APP_ROLE_CHECK, type AppRoleAnswer } from "./db.ts";

/**
 * What the unit tests share: a development config and a pool that can
 * never connect (port 1 refuses at once), for tests that build the app but
 * need no database. Its URL holds a canary password, which no log line may
 * show.
 */
export const DEAD_DATABASE_PASSWORD = "canary-db-password-5d1f";

/**
 * The app's database role in every test database on a cluster, with the
 * development key, so they all agree on its password and no run leaves a
 * role behind for each scratch database (docs/design/m2-campaigns.md,
 * section 2). Both harnesses that spawn a server pass it.
 */
export const TEST_APP_ROLE = "hoard_test_app";

/** How the integration and browser tests' stop names the database they want. */
const TEST_DATABASE_HINT = "a database only tests use, such as postgres://hoard:hoard@localhost:5436/hoard_test, never the development database";

/**
 * A setting the integration and browser tests take from the environment
 * alone. A fallback once pointed them at the development database, which
 * holds accounts in use, so with none they stop at import, before their
 * first connection, with one sentence that says what to name.
 */
export function fromEnvironment(name: string, hint: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set: name ${hint}.`);
  return value;
}

/**
 * The integration and browser tests' database, from DATABASE_URL alone. A
 * URL whose path names no database stops them too, since `pg` then takes
 * the user's name, and the development user's is the development
 * database's. So does any URL but a `postgres:` or `postgresql:` one, such
 * as `socket:`, which pg reads in ways of its own, a missing name among
 * them.
 */
export function testDatabaseUrl(): string {
  const url = fromEnvironment("DATABASE_URL", TEST_DATABASE_HINT);
  const parsed = URL.parse(url);
  const named = (parsed?.protocol === "postgres:" || parsed?.protocol === "postgresql:") && /^\/[^/]+$/.test(parsed.pathname);
  if (!named) throw new Error(`DATABASE_URL names no database in a postgres:// URL: name ${TEST_DATABASE_HINT}.`);
  return url;
}

export function testConfig(env: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: `postgres://hoard:${DEAD_DATABASE_PASSWORD}@127.0.0.1:1/hoard`, ...env });
}

/** How the app's own role answers buildApp()'s check of its pool. */
export function appRoleAnswer(role: string): { rows: AppRoleAnswer[]; rowCount: number } {
  return { rows: [{ role, superuser: false, bypassrls: false, creates: false, owns: false }], rowCount: 1 };
}

/**
 * The dead pool, which answers buildApp()'s check of its role as testConfig()'s
 * app role would, since no unit test reaches a database. Every other query
 * fails as a database that does not answer.
 */
export function deadPool(role = testConfig().appRole): pg.Pool {
  const pool = new pg.Pool({ connectionString: `postgres://hoard:${DEAD_DATABASE_PASSWORD}@127.0.0.1:1/hoard`, connectionTimeoutMillis: 1_000 });
  const query = pool.query.bind(pool) as (text: unknown, values?: unknown) => Promise<unknown>;
  Object.assign(pool, { query: (text: unknown, values?: unknown) => (text === APP_ROLE_CHECK ? Promise.resolve(appRoleAnswer(role)) : query(text, values)) });
  return pool;
}

/** Every line the app logged, as written. */
export class LogCapture {
  readonly lines: string[] = [];
  write(line: string): void {
    this.lines.push(line);
  }
  get text(): string {
    return this.lines.join("");
  }
  /** Each line as the JSON object pino wrote. */
  entries(): Record<string, unknown>[] {
    return this.text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}
