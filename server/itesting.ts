import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";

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
