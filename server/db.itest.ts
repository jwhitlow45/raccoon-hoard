import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { applySchema, runSchema } from "./db.ts";
import { scratchDatabase } from "./itesting.ts";

/** Milestone 0's db/schema.sql, word for word: the file a database of format 1 was first set up with. */
async function milestone0Schema(): Promise<string> {
  return readFile(new URL("./fixtures/schema-m0.sql", import.meta.url), "utf8");
}

/** Every column of the account tables, with whether it may be null, as docs/design/m1-accounts.md section 1 gives them. */
const ACCOUNT_COLUMNS: Record<string, Record<string, "null" | "not null">> = {
  server_settings: { one: "not null", signup_mode: "not null", updated_at: "not null" },
  users: {
    id: "not null",
    email: "not null",
    email_confirmed_at: "null",
    display_name: "not null",
    password_hash: "not null",
    auth_epoch: "not null",
    created_at: "not null",
  },
  auth_sessions: {
    id: "not null",
    user_id: "not null",
    token_hash: "not null",
    device_label: "not null",
    created_at: "not null",
    last_seen_at: "not null",
    expires_at: "not null",
    previous_token_hash: "null",
    rotated_at: "null",
  },
  signup_invites: {
    id: "not null",
    token_hash: "not null",
    note: "null",
    max_uses: "not null",
    uses: "not null",
    created_at: "not null",
    expires_at: "not null",
    revoked_at: "null",
  },
  email_tokens: {
    token_hash: "not null",
    purpose: "not null",
    email: "not null",
    user_id: "null",
    auth_epoch: "null",
    signup_invite_id: "null",
    session_id: "null",
    created_at: "not null",
    expires_at: "not null",
    used_at: "null",
  },
  rate_events: { key: "not null", at: "not null" },
};

const ACCOUNT_INDEXES = ["auth_sessions_user", "auth_sessions_previous", "email_tokens_user", "email_tokens_email", "rate_events_key_at"];

async function columnsOf(pool: pg.Pool, table: string): Promise<Record<string, "null" | "not null">> {
  const { rows } = await pool.query<{ column_name: string; is_nullable: string }>(
    "select column_name, is_nullable from information_schema.columns where table_schema = 'public' and table_name = $1",
    [table],
  );
  return Object.fromEntries(rows.map((r) => [r.column_name, r.is_nullable === "YES" ? "null" : "not null"]));
}

async function assertAccountTables(pool: pg.Pool): Promise<void> {
  for (const [table, columns] of Object.entries(ACCOUNT_COLUMNS)) {
    assert.deepEqual(await columnsOf(pool, table), columns, table);
  }
  const { rows } = await pool.query<{ indexname: string }>("select indexname from pg_indexes where schemaname = 'public'");
  for (const name of ACCOUNT_INDEXES) assert.ok(rows.some((r) => r.indexname === name), `index ${name}`);
}

async function signupMode(pool: pg.Pool): Promise<{ signup_mode: string }[]> {
  return (await pool.query<{ signup_mode: string }>("select signup_mode from server_settings")).rows;
}

describe("db/schema.sql on a fresh database", () => {
  let db: Awaited<ReturnType<typeof scratchDatabase>>;
  let pool: pg.Pool;

  before(async () => {
    db = await scratchDatabase();
    pool = new pg.Pool({ connectionString: db.url });
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test("applies, then applies again cleanly, as every boot after the first does", async () => {
    await runSchema(pool);
    await runSchema(pool);
    const facts = await pool.query<{ database_format: number }>("select database_format from server_facts");
    assert.deepEqual(facts.rows, [{ database_format: 1 }]);
    await assertAccountTables(pool);
    assert.deepEqual(await signupMode(pool), [{ signup_mode: "invite" }], "one settings row, invite only by default");
  });

  test("refuses a database a newer build set up, and never lowers its format", async () => {
    await pool.query("update server_facts set database_format = 99");
    await assert.rejects(runSchema(pool), /set up by a newer Raccoon Hoard \(database format 99\)/);
    const facts = await pool.query<{ database_format: number }>("select database_format from server_facts");
    assert.deepEqual(facts.rows, [{ database_format: 99 }]);
  });
});

describe("db/schema.sql on milestone 0's database", () => {
  let db: Awaited<ReturnType<typeof scratchDatabase>>;
  let pool: pg.Pool;

  before(async () => {
    db = await scratchDatabase();
    pool = new pg.Pool({ connectionString: db.url });
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test("adds the account tables and keeps the database's facts and format 1", async () => {
    await pool.query(await milestone0Schema());
    const first = await pool.query<{ created_at: Date }>("select created_at from server_facts");
    await runSchema(pool);
    await assertAccountTables(pool);
    const facts = await pool.query<{ database_format: number; created_at: Date }>("select database_format, created_at from server_facts");
    assert.deepEqual(facts.rows, [{ database_format: 1, created_at: first.rows[0]?.created_at }]);
  });

  test("milestone 0's file still applies to it, and no later boot resets the stored sign-up mode", async () => {
    await pool.query("update server_settings set signup_mode = 'closed'");
    // Going back: the older build runs its own file on this database, which it can read.
    await pool.query(await milestone0Schema());
    await runSchema(pool);
    assert.deepEqual(await signupMode(pool), [{ signup_mode: "closed" }]);
  });
});

describe("the account tables refuse rows that break their rules", () => {
  let db: Awaited<ReturnType<typeof scratchDatabase>>;
  let pool: pg.Pool;
  const hash = (n: number) => Buffer.alloc(32, n);
  const later = "now() + interval '1 day'";

  // Postgres's codes for the kinds of refusal these tests expect.
  const CHECK = "23514";
  const UNIQUE = "23505";
  const FOREIGN_KEY = "23503";
  const NOT_NULL = "23502";

  before(async () => {
    db = await scratchDatabase();
    pool = new pg.Pool({ connectionString: db.url });
    await runSchema(pool);
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  async function refuses(sql: string, values: unknown[], code: string, why: string): Promise<void> {
    await assert.rejects(pool.query(sql, values), (err: { code?: string }) => err.code === code, why);
  }

  async function account(email = `${randomUUID()}@example.com`): Promise<string> {
    const id = randomUUID();
    await pool.query("insert into users (id, email, display_name, password_hash) values ($1, $2, 'Bree', 'x')", [id, email]);
    return id;
  }

  async function session(userId: string, n: number): Promise<string> {
    const id = randomUUID();
    await pool.query(`insert into auth_sessions (id, user_id, token_hash, device_label, expires_at) values ($1, $2, $3, 'Firefox on Linux', ${later})`, [id, userId, hash(n)]);
    return id;
  }

  test("server_settings holds one row, with one of the three modes", async () => {
    await refuses("insert into server_settings (one) values (false)", [], CHECK, "a second row");
    await refuses("insert into server_settings (one) values (true)", [], UNIQUE, "a duplicate row");
    await refuses("update server_settings set signup_mode = 'anyone'", [], CHECK, "an unknown mode");
    for (const mode of ["open", "closed", "invite"]) await pool.query("update server_settings set signup_mode = $1", [mode]);
  });

  test("users keep one normalized address each, with an epoch that starts at 1", async () => {
    // btrim takes spaces only. normalizeEmail() (the note's section 1) refuses any other white space.
    for (const email of ["Bree@example.com", " bree@example.com", "bree@example.com "]) {
      await refuses("insert into users (id, email, display_name, password_hash) values ($1, $2, 'Bree', 'x')", [randomUUID(), email], CHECK, JSON.stringify(email));
    }
    const id = await account("bree@example.com");
    await refuses("insert into users (id, email, display_name, password_hash) values ($1, 'bree@example.com', 'Bree', 'x')", [randomUUID()], UNIQUE, "a second account at one address");
    const row = await pool.query<{ auth_epoch: number; email_confirmed_at: Date | null }>("select auth_epoch, email_confirmed_at from users where id = $1", [id]);
    assert.deepEqual(row.rows, [{ auth_epoch: 1, email_confirmed_at: null }]);
    await refuses("insert into users (id, email, password_hash) values ($1, 'cael@example.com', 'x')", [randomUUID()], NOT_NULL, "no display name");
  });

  test("a session belongs to an account, holds a unique token hash and goes with its account", async () => {
    const user = await account();
    await session(user, 1);
    const insert = `insert into auth_sessions (id, user_id, token_hash, device_label, expires_at) values ($1, $2, $3, 'x', ${later})`;
    await refuses(insert, [randomUUID(), user, hash(1)], UNIQUE, "a reused token hash");
    await refuses(insert, [randomUUID(), randomUUID(), hash(2)], FOREIGN_KEY, "no such account");
    await pool.query("delete from users where id = $1", [user]);
    assert.equal((await pool.query("select 1 from auth_sessions where user_id = $1", [user])).rowCount, 0);
  });

  test("a sign-up invite has 1 to 50 uses and is never used past them", async () => {
    const insert = `insert into signup_invites (id, token_hash, max_uses, uses, expires_at) values ($1, $2, $3, $4, ${later})`;
    await refuses(insert, [randomUUID(), hash(10), 0, 0], CHECK, "no uses");
    await refuses(insert, [randomUUID(), hash(11), 51, 0], CHECK, "51 uses");
    await refuses(insert, [randomUUID(), hash(12), 2, 3], CHECK, "used past its uses");
    await refuses(insert, [randomUUID(), hash(13), 2, -1], CHECK, "negative uses");
    const id = randomUUID();
    await pool.query(insert, [id, hash(14), 50, 50]);
    await refuses("update signup_invites set uses = uses + 1 where id = $1", [id], CHECK, "one use past the last");
    await refuses(insert, [randomUUID(), hash(14), 1, 0], UNIQUE, "a reused token hash");
  });

  test("an email link's purpose decides whether it holds an account and an epoch", async () => {
    const user = await account();
    const insert = `insert into email_tokens (token_hash, purpose, email, user_id, auth_epoch, expires_at) values ($1, $2, 'bree@example.com', $3, $4, ${later})`;
    // With an account and no epoch, so only the purpose's own check can refuse it.
    await refuses(insert, [hash(20), "login", user, null], CHECK, "an unknown purpose");
    await refuses(insert, [hash(21), "signup", user, null], CHECK, "a sign-up link for an account");
    for (const purpose of ["confirm", "reset", "email_change"]) await refuses(insert, [hash(22), purpose, null, 1], CHECK, `${purpose} with no account`);
    for (const purpose of ["reset", "email_change"]) await refuses(insert, [hash(23), purpose, user, null], CHECK, `${purpose} with no epoch`);
    await refuses(insert, [hash(24), "signup", null, 1], CHECK, "signup with an epoch");
    await refuses(insert, [hash(24), "confirm", user, 1], CHECK, "confirm with an epoch");
    await pool.query(insert, [hash(25), "signup", null, null]);
    await pool.query(insert, [hash(26), "confirm", user, null]);
    await pool.query(insert, [hash(27), "reset", user, 1]);
    await pool.query(insert, [hash(28), "email_change", user, 1]);
    await refuses(insert, [hash(27), "reset", user, 1], UNIQUE, "a reused token hash");
    await refuses(`insert into email_tokens (token_hash, purpose, email, expires_at) values ($1, 'signup', null, ${later})`, [hash(29)], NOT_NULL, "no address");
  });

  test("an email link goes with its account or its invite, and outlives the session that asked for it", async () => {
    const user = await account();
    const asking = await session(user, 30);
    const inviteId = randomUUID();
    await pool.query(`insert into signup_invites (id, token_hash, max_uses, expires_at) values ($1, $2, 1, ${later})`, [inviteId, hash(31)]);
    await pool.query(`insert into email_tokens (token_hash, purpose, email, user_id, auth_epoch, session_id, expires_at) values ($1, 'email_change', 'new@example.com', $2, 1, $3, ${later})`, [hash(32), user, asking]);
    await pool.query(`insert into email_tokens (token_hash, purpose, email, signup_invite_id, expires_at) values ($1, 'signup', 'cael@example.com', $2, ${later})`, [hash(33), inviteId]);
    await refuses(`insert into email_tokens (token_hash, purpose, email, signup_invite_id, expires_at) values ($1, 'signup', 'x@example.com', $2, ${later})`, [hash(34), randomUUID()], FOREIGN_KEY, "no such invite");

    await pool.query("delete from auth_sessions where id = $1", [asking]);
    const kept = await pool.query<{ session_id: string | null }>("select session_id from email_tokens where token_hash = $1", [hash(32)]);
    assert.deepEqual(kept.rows, [{ session_id: null }], "the link stays, and names no session");

    await pool.query("delete from signup_invites where id = $1", [inviteId]);
    assert.equal((await pool.query("select 1 from email_tokens where token_hash = $1", [hash(33)])).rowCount, 0);
    await pool.query("delete from users where id = $1", [user]);
    assert.equal((await pool.query("select 1 from email_tokens where token_hash = $1", [hash(32)])).rowCount, 0);
  });

  test("a rate event needs its key and its time", async () => {
    await refuses("insert into rate_events (key, at) values (null, now())", [], NOT_NULL, "no key");
    await refuses("insert into rate_events (key, at) values ('k', null)", [], NOT_NULL, "no time");
  });
});

describe("two servers booting at once", () => {
  test("both apply the schema to one fresh database, one after the other, through the lock", async () => {
    const db = await scratchDatabase();
    const pools = [new pg.Pool({ connectionString: db.url }), new pg.Pool({ connectionString: db.url })];
    try {
      await Promise.all(pools.map((p) => applySchema(p)));
      const facts = await pools[0]!.query<{ n: string }>("select count(*) as n from server_facts");
      assert.equal(facts.rows[0]?.n, "1");
      assert.equal((await signupMode(pools[0]!)).length, 1);
    } finally {
      await Promise.all(pools.map((p) => p.end()));
      await db.drop();
    }
  });
});
