import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { sha256 } from "#core/server/tokens.ts";
import { runSchemaOn } from "./db.ts";
import { forgetSchemaRun } from "./schemaRun.ts";
import { ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE } from "./itesting.ts";
import { keepMade } from "./sso/trips.ts";

/** Milestone 0's db/schema.sql, word for word: the file a database of format 1 was first set up with. */
async function milestone0Schema(): Promise<string> {
  return readFile(new URL("./fixtures/schema-m0.sql", import.meta.url), "utf8");
}

/** Milestone 1's db/schema.sql, word for word: the accounts, before campaigns. */
async function milestone1Schema(): Promise<string> {
  return readFile(new URL("./fixtures/schema-m1.sql", import.meta.url), "utf8");
}

/** The schema as the server's boot runs it, as the owner, for the tests' app role. */
function runSchema(pool: pg.Pool): Promise<void> {
  return runSchemaOn(pool, TEST_APP_ROLE);
}

/** Every column of the account tables, with whether it may be null, as docs/design/m1-accounts.md section 1 and docs/design/sso.md section 2 give them, with the deletion's mark of docs/design/m4-audiences.md (CSL-SOL-06) and the look of docs/design/m6-players.md, section 5.12. */
const ACCOUNT_COLUMNS: Record<string, Record<string, "null" | "not null">> = {
  server_settings: { one: "not null", signup_mode: "not null", updated_at: "not null" },
  users: {
    id: "not null",
    email: "not null",
    email_confirmed_at: "null",
    display_name: "not null",
    password_hash: "null",
    auth_epoch: "not null",
    created_at: "not null",
    deleting: "not null",
    ui_scale: "not null",
    easy_font: "not null",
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
    campaign_invite_id: "null",
    by_owner: "not null",
  },
  rate_events: { key: "not null", at: "not null" },
  sso_identities: { issuer: "not null", subject: "not null", user_id: "not null", label: "not null", created_at: "not null" },
  sso_flows: {
    token_hash: "not null",
    kind: "not null",
    change: "null",
    session_id: "null",
    user_id: "null",
    auth_epoch: "null",
    issuer: "null",
    subject: "null",
    label: "null",
    email: "null",
    created_at: "not null",
    taken: "not null",
    made_session: "null",
  },
  sso_proofs: { token_hash: "not null", change: "not null", session_id: "not null", user_id: "not null", auth_epoch: "not null", created_at: "not null" },
};

const ACCOUNT_INDEXES = [
  "auth_sessions_user", "auth_sessions_previous", "email_tokens_user", "email_tokens_email", "rate_events_key_at",
  "sso_flows_session", "sso_flows_user", "sso_flows_created", "sso_flows_made_session", "sso_proofs_user", "sso_proofs_created",
];

/** Every column of the campaign tables, as docs/design/m2-campaigns.md section 1 gives them. */
const CAMPAIGN_COLUMNS: Record<string, Record<string, "null" | "not null">> = {
  campaigns: { id: "not null", name: "not null", created_by: "null", created_at: "not null", archived_at: "null" },
  campaign_members: { campaign_id: "not null", account_id: "not null", role: "not null", joined_at: "not null" },
  campaign_invites: {
    id: "not null",
    campaign_id: "not null",
    created_by: "not null",
    role: "not null",
    token_hash: "not null",
    code_hash: "null",
    code_expires_at: "null",
    by_email: "not null",
    max_uses: "not null",
    uses: "not null",
    created_at: "not null",
    expires_at: "not null",
    revoked_at: "null",
  },
};

const CAMPAIGN_INDEXES = ["campaign_members_account", "campaign_invites_campaign"];

async function columnsOf(pool: pg.Pool, table: string): Promise<Record<string, "null" | "not null">> {
  const { rows } = await pool.query<{ column_name: string; is_nullable: string }>(
    "select column_name, is_nullable from information_schema.columns where table_schema = 'public' and table_name = $1",
    [table],
  );
  return Object.fromEntries(rows.map((r) => [r.column_name, r.is_nullable === "YES" ? "null" : "not null"]));
}

/**
 * The columns of `users` the app's role may update, each by the server code
 * that changes it, and those it may not, with why, so a new column fails
 * here until it is placed, and not in the running app (CSL-SOL-12,
 * CSL-OPUS-14).
 */
const USERS_UPDATED: Record<string, string> = {
  email: "an email change (server/accounts/account.ts)",
  email_confirmed_at: "an email change and the confirm link (server/accounts/account.ts, server/http/emailLinks.ts)",
  display_name: "a name change (server/accounts/account.ts)",
  password_hash: "a password change and a reset (server/http/account.ts, server/http/emailLinks.ts)",
  auth_epoch: "every password change, reset and email change, beside the column it changes",
  deleting: "the deletion's mark (server/accounts/deleteAccount.ts)",
  ui_scale: "a change of the interface size (server/accounts/account.ts)",
  easy_font: "a change of the easy-read font (server/accounts/account.ts)",
};
const USERS_KEPT: Record<string, string> = {
  id: "an account keeps its ID: a deletion's mark is checked at the commit by the ID it was set under, which a renamed row would leave free for a decoy",
  created_at: "set once, as the account is made",
};

async function assertAccountTables(pool: pg.Pool): Promise<void> {
  for (const [table, columns] of Object.entries({ ...ACCOUNT_COLUMNS, ...CAMPAIGN_COLUMNS })) {
    assert.deepEqual(await columnsOf(pool, table), columns, table);
  }
  const { rows } = await pool.query<{ indexname: string }>("select indexname from pg_indexes where schemaname = 'public'");
  for (const name of [...ACCOUNT_INDEXES, ...CAMPAIGN_INDEXES]) assert.ok(rows.some((r) => r.indexname === name), `index ${name}`);
}

async function signupMode(pool: pg.Pool): Promise<{ signup_mode: string }[]> {
  return (await pool.query<{ signup_mode: string }>("select signup_mode from server_settings")).rows;
}

describe("db/schema.sql on a fresh database", () => {
  let db: Awaited<ReturnType<typeof scratchDatabase>>;
  let pool: pg.Pool;

  before(async () => {
    db = await scratchDatabase();
    pool = ownerPool(db.url);
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test("applies, then applies again cleanly, as every boot after the first does that finds anything changed", async () => {
    await runSchema(pool);
    // The record of the first run would skip the second, which this test means to make whole (server/schemaRun.ts).
    await forgetSchemaRun(pool);
    await runSchema(pool);
    const facts = await pool.query<{ database_format: number }>("select database_format from server_facts");
    assert.deepEqual(facts.rows, [{ database_format: 1 }]);
    await assertAccountTables(pool);
    assert.deepEqual(await signupMode(pool), [{ signup_mode: "invite" }], "one settings row, invite only by default");
  });

  test("the app's role updates only the columns of users the server changes, never an account's ID, also once a run takes back the right to every column, after a grant by hand or the record of another file", async () => {
    await runSchema(pool);
    const granted = async () =>
      (
        await pool.query<{ column: string; update: boolean }>(
          "select a.attname::text as column, has_column_privilege($1, a.attrelid, a.attnum, 'UPDATE') as update from pg_attribute a where a.attrelid = 'users'::regclass and a.attnum > 0 and not a.attisdropped order by 1",
          [TEST_APP_ROLE],
        )
      ).rows;
    const expected = Object.keys({ ...USERS_UPDATED, ...USERS_KEPT })
      .sort()
      .map((column) => ({ column, update: Object.hasOwn(USERS_UPDATED, column) }));
    assert.deepEqual(await granted(), expected, "each column of users on one list, and the role's right to it");
    // As every database from before the secrets limit's review had it, and as an older build's start gives it back
    // (CSL-SOL-14). The grant changes the catalog's state, so this build's next run finds it unlike its record and runs
    // the file whole, with no record to forget.
    await pool.query(`grant update on users to ${TEST_APP_ROLE}`);
    assert.ok((await granted()).every((c) => c.update));
    await runSchema(pool);
    assert.deepEqual(await granted(), expected, "the run takes the whole-table right back");

    // A database from before the grant by column, whose last run recorded another file's key over the catalog as it
    // stands now, the whole-table right included: the key alone runs the file whole.
    await pool.query(`grant update on users to ${TEST_APP_ROLE}`);
    const recorded = await pool.query("update schema_last_run set file_key = 'an older file', state = hoard_schema_state($1)", [TEST_APP_ROLE]);
    assert.equal(recorded.rowCount, 1, "the last run left its record");
    await runSchema(pool);
    assert.deepEqual(await granted(), expected, "the run of another file's key takes the whole-table right back");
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
    pool = ownerPool(db.url);
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test("adds the account and campaign tables and keeps the database's facts and format 1", async () => {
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
    // The record of the last run would skip this run, which this test means to make (server/schemaRun.ts).
    await forgetSchemaRun(pool);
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
    pool = ownerPool(db.url);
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

  test("an identity at the provider belongs to one account, an account has one, and it goes with its account", async () => {
    const insert = "insert into sso_identities (issuer, subject, user_id, label) values ($1, $2, $3, 'bree')";
    const [bree, cael] = [await account(), await account()];
    await pool.query(insert, ["https://auth.example.com", "1", bree]);
    await refuses(insert, ["https://auth.example.com", "1", cael], UNIQUE, "an identity linked twice");
    await refuses(insert, ["https://auth.example.com", "2", bree], UNIQUE, "a second identity");
    await refuses(insert, ["https://old.example.com", "2", bree], UNIQUE, "a second identity at another issuer");
    await refuses(insert, ["https://auth.example.com", "3", randomUUID()], FOREIGN_KEY, "no such account");
    // An issuer is exactly its text, so the same `sub` under another spelling is another identity.
    await pool.query(insert, ["https://auth.example.com/", "1", cael]);
    await pool.query("delete from users where id = $1", [bree]);
    assert.deepEqual((await pool.query("select issuer, subject from sso_identities")).rows, [{ issuer: "https://auth.example.com/", subject: "1" }]);
  });

  test("only a reset link is the owner's", async () => {
    const user = await account();
    const insert = "insert into email_tokens (token_hash, purpose, email, user_id, auth_epoch, by_owner, expires_at) values ($1, $2, 'bree@example.com', $3, $4, $5, now() + interval '1 day')";
    await pool.query(insert, [hash(60), "reset", user, 1, true]);
    await pool.query(insert, [hash(61), "confirm", user, null, false]);
    await refuses(insert, [hash(62), "confirm", user, null, true], CHECK, "a confirmation link of the owner's");
  });

  test("a trip to the provider names a session, an account and an epoch unless it signs in, and a change only when it confirms one", async () => {
    const user = await account();
    const own = await session(user, 40);
    const insert = "insert into sso_flows (token_hash, kind, change, session_id, user_id, auth_epoch) values ($1, $2, $3, $4, $5, $6)";
    await pool.query(insert, [hash(41), "sign_in", null, null, null, null]);
    await pool.query(insert, [hash(42), "link", null, own, user, 1]);
    for (const change of ["password", "email", "delete"]) await pool.query(insert, [Buffer.from(change.padEnd(32)), "confirm", change, own, user, 1]);
    await refuses(insert, [hash(41), "sign_in", null, null, null, null], UNIQUE, "a reused token hash");
    await refuses(insert, [hash(43), "sign_up", null, null, null, null], CHECK, "an unknown kind");
    await refuses(insert, [hash(43), "sign_in", null, own, null, null], CHECK, "a sign-in with a session");
    await refuses(insert, [hash(43), "sign_in", null, null, user, null], CHECK, "a sign-in with an account");
    await refuses(insert, [hash(43), "sign_in", null, null, null, 1], CHECK, "a sign-in with an epoch");
    await refuses(insert, [hash(43), "link", null, null, user, 1], CHECK, "a link with no session");
    await refuses(insert, [hash(43), "link", null, own, null, 1], CHECK, "a link with no account");
    await refuses(insert, [hash(43), "link", null, own, user, null], CHECK, "a link with no epoch");
    await refuses(insert, [hash(43), "link", "email", own, user, 1], CHECK, "a link with a change");
    await refuses(insert, [hash(43), "confirm", null, own, user, 1], CHECK, "a confirm with no change");
    await refuses(insert, [hash(43), "confirm", "name", own, user, 1], CHECK, "a change nothing asks to confirm");
  });

  test("a trip waits on a question with the whole identity or none, never to confirm, and holds an address only for a new account", async () => {
    const user = await account();
    const own = await session(user, 44);
    const insert = "insert into sso_flows (token_hash, kind, change, session_id, user_id, auth_epoch, issuer, subject, label, email) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)";
    const [signIn, link] = [["sign_in", null, null, null, null], ["link", null, own, user, 1]] as const;
    const [bree, at] = [["https://auth.example.com", "1", "bree"], "bree@example.com"] as const;
    await pool.query(insert, [hash(45), ...signIn, ...bree, null]);
    await pool.query(insert, [hash(46), ...signIn, ...bree, at]);
    await pool.query(insert, [hash(47), ...link, ...bree, null]);
    for (const lacking of [0, 1, 2]) await refuses(insert, [hash(48), ...signIn, ...bree.map((v, i) => (i === lacking ? null : v)), null], CHECK, `an identity with no part ${lacking}`);
    await refuses(insert, [hash(48), "confirm", "email", own, user, 1, ...bree, null], CHECK, "a confirm that waits");
    await refuses(insert, [hash(48), ...link, ...bree, at], CHECK, "a link with an address");
    await refuses(insert, [hash(48), ...signIn, null, null, null, at], CHECK, "an address of nobody");
  });

  test("a trip names the session it made only once it was taken to sign somebody in, and goes with it", async () => {
    const user = await account();
    const [own, made] = [await session(user, 55), await session(user, 56)];
    const insert = "insert into sso_flows (token_hash, kind, session_id, user_id, auth_epoch, taken, made_session, issuer, subject, label) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)";
    const nobody = [null, null, null];
    await refuses(insert, [hash(57), "sign_in", null, null, null, false, made, ...nobody], CHECK, "a session of a trip nobody took");
    await refuses(insert, [hash(57), "sign_in", null, null, null, true, made, "https://auth.example.com", "1", "bree"], CHECK, "a session beside a question");
    await refuses(insert, [hash(57), "link", own, user, 1, true, made, ...nobody], CHECK, "a session a link made");
    await pool.query(insert, [hash(57), "sign_in", null, null, null, true, made, ...nobody]);
    await pool.query("delete from auth_sessions where id = $1", [made]);
    assert.equal((await pool.query("select 1 from sso_flows where token_hash = $1", [hash(57)])).rowCount, 0);
  });

  test("a trip and a proof go with the session that made them, and with its account", async () => {
    const user = await account();
    const [gone, kept] = [await session(user, 50), await session(user, 51)];
    const left = async () => [(await pool.query("select 1 from sso_flows where user_id = $1", [user])).rowCount, (await pool.query("select 1 from sso_proofs where user_id = $1", [user])).rowCount];
    for (const [i, id] of [gone, kept].entries()) {
      await pool.query("insert into sso_flows (token_hash, kind, session_id, user_id, auth_epoch) values ($1, 'link', $2, $3, 1)", [hash(52 + i), id, user]);
      await pool.query("insert into sso_proofs (token_hash, change, session_id, user_id, auth_epoch) values ($1, 'email', $2, $3, 1)", [hash(52 + i), id, user]);
    }
    await refuses("insert into sso_proofs (token_hash, change, session_id, user_id, auth_epoch) values ($1, 'name', $2, $3, 1)", [hash(54), kept, user], CHECK, "a proof of no change");
    await refuses("insert into sso_proofs (token_hash, change, session_id, user_id, auth_epoch) values ($1, 'delete', $2, $3, 1)", [hash(54), kept, user], UNIQUE, "a session's second proof");
    await pool.query("delete from auth_sessions where id = $1", [gone]);
    assert.deepEqual(await left(), [1, 1]);
    await pool.query("delete from users where id = $1", [user]);
    assert.deepEqual(await left(), [0, 0]);
  });

  test("no row a backup keeps points at one it leaves out, which a restore's foreign keys would refuse", async () => {
    const script = await readFile(new URL("../docker/backup-images.sh", import.meta.url), "utf8");
    const left = [...new Set([...script.matchAll(/--exclude-table-data=public\.(\w+)/g)].map((m) => m[1]))];
    assert.ok(left.includes("auth_sessions"));
    const { rows } = await pool.query<{ link: string }>(
      `select conrelid::regclass || ' points at ' || confrelid::regclass as link from pg_constraint
       where contype = 'f' and confrelid::regclass::text = any($1) and not conrelid::regclass::text = any($1)`,
      [left],
    );
    assert.deepEqual(rows, []);
  });

  test("a rate event needs its key and its time", async () => {
    await refuses("insert into rate_events (key, at) values (null, now())", [], NOT_NULL, "no key");
    await refuses("insert into rate_events (key, at) values ('k', null)", [], NOT_NULL, "no time");
  });
});

describe("a database upgraded from Postgres 14", () => {
  test("loses the grant that let every role create in public", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    const publicCreates = async () =>
      (await pool.query<{ n: number }>("select count(*)::int as n from pg_namespace n, aclexplode(n.nspacl) a where n.nspname = 'public' and a.grantee = 0 and a.privilege_type = 'CREATE'")).rows[0]?.n;
    try {
      await pool.query("grant create on schema public to public");
      assert.equal(await publicCreates(), 1);
      await runSchema(pool);
      assert.equal(await publicCreates(), 0);
    } finally {
      await pool.end();
      await db.drop();
    }
  });
});

describe("two servers booting at once", () => {
  test("both apply the schema to one fresh database, one after the other, through the lock, and both log in", async () => {
    const db = await scratchDatabase();
    const pool = ownerPool(db.url);
    try {
      await Promise.all([prepareTestDatabase(db.url), prepareTestDatabase(db.url)]);
      const facts = await pool.query<{ n: string }>("select count(*) as n from server_facts");
      assert.equal(facts.rows[0]?.n, "1");
      assert.equal((await signupMode(pool)).length, 1);
    } finally {
      await pool.end();
      await db.drop();
    }
  });
});

describe("db/schema.sql on milestone 1's database", () => {
  let db: Awaited<ReturnType<typeof scratchDatabase>>;
  let pool: pg.Pool;

  before(async () => {
    db = await scratchDatabase();
    pool = ownerPool(db.url);
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test("adds the campaign tables to a database of accounts, keeping its rows and format 1", async () => {
    await pool.query(await milestone1Schema());
    const id = randomUUID();
    await pool.query("insert into users (id, email, display_name, password_hash) values ($1, 'bree@example.com', 'Bree', 'x')", [id]);
    await pool.query("update server_settings set signup_mode = 'closed'");
    await runSchema(pool);
    await assertAccountTables(pool);
    const facts = await pool.query<{ database_format: number }>("select database_format from server_facts");
    assert.deepEqual(facts.rows, [{ database_format: 1 }]);
    assert.deepEqual((await pool.query("select email from users where id = $1", [id])).rows, [{ email: "bree@example.com" }]);
    assert.deepEqual(await signupMode(pool), [{ signup_mode: "closed" }]);
  });

  test("a run gives the trips of a database from before them what a sign-out needs, and keeps their rows, with a question that waits still to be answered", async () => {
    await runSchema(pool);
    await pool.query("alter table sso_flows drop column taken, drop column made_session");
    const insert = "insert into sso_flows (token_hash, kind) values ($1, 'sign_in')";
    await pool.query(insert, [Buffer.alloc(32, 1)]);
    await pool.query("insert into sso_flows (token_hash, kind, issuer, subject, label) values ($1, 'sign_in', 'https://id.example.com', 'bree', 'bree')", [sha256("waits")]);
    await runSchema(pool);
    await assertAccountTables(pool);
    assert.deepEqual((await pool.query("select subject, taken, made_session from sso_flows order by subject nulls first")).rows, [
      { subject: null, taken: false, made_session: null },
      { subject: "bree", taken: true, made_session: null },
    ]);
    const [id, session] = [randomUUID(), randomUUID()];
    await pool.query("insert into users (id, email, display_name) values ($1, $2, 'Bree')", [id, `${id}@example.com`]);
    await pool.query("insert into auth_sessions (id, user_id, token_hash, device_label, expires_at) values ($1, $2, $3, 'x', now() + interval '1 day')", [session, id, Buffer.alloc(32, 2)]);
    assert.equal(await keepMade(pool, "waits", session), true, "its answer signs somebody in");
    assert.equal((await pool.query("select 1 from pg_constraint where conname = 'sso_flows_session_made'")).rowCount, 1);
  });

  test("a later run locks no account table whole, so requests read their sessions while an owner's command runs it", async () => {
    await pool.query(await milestone1Schema());
    await runSchema(pool);
    const client = await pool.connect();
    try {
      // The file itself, inside a transaction the test keeps open to read the run's locks. runSchema() is not for
      // that shape, since its check begins and commits a transaction of its own (server/schemaRun.ts).
      await client.query("begin");
      await client.query("select set_config('hoard.app_role', $1, false)", [TEST_APP_ROLE]);
      await client.query(await readFile(new URL("../db/schema.sql", import.meta.url), "utf8"));
      const { rows } = await client.query<{ table: string }>("select relation::regclass::text as table from pg_locks where pid = pg_backend_pid() and mode = 'AccessExclusiveLock' and relation is not null and granted");
      const whole = rows.map((row) => row.table);
      assert.deepEqual(Object.keys(ACCOUNT_COLUMNS).filter((table) => whole.includes(table)), []);
      assert.ok(whole.includes("campaigns"), "the query finds the campaign tables, whose policies each run makes again");
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  test("a later run waits for no transaction open on users, such as one that goes on to end the account's sessions", { timeout: 60_000 }, async () => {
    await pool.query(await milestone1Schema());
    await runSchema(pool);
    const hold = await pool.connect();
    try {
      await hold.query("begin");
      await hold.query("update users set display_name = display_name");
      // The record of the last run would skip this run, which this test means to make (server/schemaRun.ts).
      await forgetSchemaRun(pool);
      const run = runSchema(pool);
      const waited = new AbortController();
      const ended = await Promise.race([run.then(() => true), sleep(15_000, false, { signal: waited.signal })]);
      waited.abort();
      await hold.query("rollback");
      await run;
      assert.ok(ended, "the run ended while the transaction was open");
    } finally {
      hold.release();
    }
  });

  test("milestone 1's file still applies to it, going back", async () => {
    await pool.query(await milestone1Schema());
    // The record of the last run would skip this run, which this test means to make (server/schemaRun.ts).
    await forgetSchemaRun(pool);
    await runSchema(pool);
    await assertAccountTables(pool);
  });
});

describe("db/schema.sql on a database built before hoard_invite_preview() named its invite's maker", () => {
  let db: Awaited<ReturnType<typeof scratchDatabase>>;
  let pool: pg.Pool;

  before(async () => {
    db = await scratchDatabase();
    pool = ownerPool(db.url);
    await runSchema(pool);
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  test("drops the 8-column function, which `create or replace` cannot change, and makes it again for the app's role", async () => {
    // The function as milestone 2's commit 5 made it, without `made_by`.
    await pool.query("drop function hoard_invite_preview(bytea, boolean)");
    await pool.query(`create function hoard_invite_preview(hash bytea, by_code boolean)
      returns table (id uuid, campaign_id uuid, campaign_name text, role text, invited_by text, expires_at timestamptz, max_uses int, member_role text)
      language sql stable security definer set search_path = pg_catalog, public, pg_temp
      as $$ select i.id, k.id, k.name, i.role, u.display_name, i.expires_at, i.max_uses, null::text
              from public.campaign_invites i join public.campaigns k on k.id = i.campaign_id join public.users u on u.id = i.created_by $$`);
    await runSchema(pool);
    const { rows } = await pool.query<{ names: string[]; app: boolean; anyone: boolean }>(
      `select p.proargnames as names, has_function_privilege($1, p.oid, 'execute') as app,
              exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0) as anyone
         from pg_proc p where p.oid = 'hoard_invite_preview(bytea, boolean)'::regprocedure`,
      [TEST_APP_ROLE],
    );
    assert.equal(rows[0]?.names.includes("made_by"), true);
    assert.equal(rows[0]?.app, true);
    assert.equal(rows[0]?.anyone, false);
  });
});

describe("the campaign tables refuse rows that break their rules", () => {
  let db: Awaited<ReturnType<typeof scratchDatabase>>;
  let pool: pg.Pool;
  let dm: string;
  let campaign: string;
  const hash = (n: number) => Buffer.alloc(32, n);
  const later = "now() + interval '7 days'";
  const CHECK = "23514";
  const FOREIGN_KEY = "23503";

  before(async () => {
    db = await scratchDatabase();
    pool = ownerPool(db.url);
    await runSchema(pool);
    dm = randomUUID();
    campaign = randomUUID();
    await pool.query("insert into users (id, email, display_name, password_hash) values ($1, 'dm@example.com', 'Bree', 'x')", [dm]);
    await pool.query("insert into campaigns (id, name, created_by) values ($1, 'Lanterns of Vel', $2)", [campaign, dm]);
    await pool.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [campaign, dm]);
  });

  after(async () => {
    await pool?.end();
    await db?.drop();
  });

  async function refuses(sql: string, values: unknown[], code: string, why: string): Promise<void> {
    await assert.rejects(pool.query(sql, values), (err: { code?: string }) => err.code === code, why);
  }

  const invite = `insert into campaign_invites (id, campaign_id, created_by, role, token_hash, code_hash, code_expires_at, by_email, max_uses, uses, expires_at)
                  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, ${later})`;
  const soon = new Date(Date.now() + 86_400_000);

  test("an invite's role, uses and code follow D-261201-8 and the email rule", async () => {
    const make = (n: number, role: string, code: boolean, byEmail: boolean, maxUses: number, uses = 0) =>
      [randomUUID(), campaign, dm, role, hash(n), code ? hash(100 + n) : null, code ? soon : null, byEmail, maxUses, uses];
    await refuses(invite, make(1, "dm", false, false, 2), CHECK, "a DM invite for 2");
    await refuses(invite, make(2, "dm", true, false, 1), CHECK, "a code on a DM invite");
    await refuses(invite, make(3, "player", true, true, 1), CHECK, "a code on an email invite");
    await refuses(invite, make(4, "viewer", false, true, 2), CHECK, "an email invite for 2");
    await refuses(invite, make(5, "player", true, false, 6, 7), CHECK, "uses past the limit");
    await refuses(invite, make(6, "player", true, false, 51), CHECK, "51 people");
    await refuses(invite, make(7, "owner", false, false, 1), CHECK, "a role that is none of the three");
    await refuses(invite, [randomUUID(), campaign, dm, "player", hash(8), hash(108), null, false, 6, 0], CHECK, "a code with no expiry");
    for (const args of [make(10, "dm", false, false, 1), make(11, "player", true, false, 50), make(12, "viewer", false, true, 1)]) await pool.query(invite, args);
    const used = make(13, "player", false, false, 1, 1);
    await pool.query(invite, used);
    await refuses("update campaign_invites set uses = uses + 1 where id = $1", [used[0]], CHECK, "one use past the last");
  });

  test("a member has one of the three roles, once per campaign", async () => {
    await refuses("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'owner')", [campaign, dm], CHECK, "an unknown role");
    await refuses("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, dm], "23505", "a second row for one member");
    await refuses("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [randomUUID(), dm], FOREIGN_KEY, "no such campaign");
  });

  test("a sign-up link carries a campaign invite only in place of a sign-up invite", async () => {
    const inviteId = randomUUID();
    await pool.query(invite, [inviteId, campaign, dm, "player", hash(20), null, null, false, 6, 0]);
    const signupInvite = randomUUID();
    await pool.query(`insert into signup_invites (id, token_hash, max_uses, expires_at) values ($1, $2, 1, ${later})`, [signupInvite, hash(21)]);
    const link = `insert into email_tokens (token_hash, purpose, email, user_id, auth_epoch, signup_invite_id, campaign_invite_id, expires_at) values ($1, $2, 'cael@example.com', $3, $4, $5, $6, ${later})`;
    await refuses(link, [hash(22), "reset", dm, 1, null, inviteId], CHECK, "a reset link with a campaign invite");
    await refuses(link, [hash(23), "signup", null, null, signupInvite, inviteId], CHECK, "both invites");
    await pool.query(link, [hash(24), "signup", null, null, null, inviteId]);
    await pool.query("delete from campaign_invites where id = $1", [inviteId]);
    assert.equal((await pool.query("select 1 from email_tokens where token_hash = $1", [hash(24)])).rowCount, 0, "the link goes with its invite");
  });

  test("deleting a campaign takes its members and invites, and deleting an account the invites it made", async () => {
    const other = randomUUID();
    await pool.query("insert into users (id, email, display_name, password_hash) values ($1, 'cael@example.com', 'Cael', 'x')", [other]);
    const doomed = randomUUID();
    await pool.query("insert into campaigns (id, name, created_by) values ($1, 'Doomed', $2)", [doomed, other]);
    await pool.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [doomed, other]);
    await pool.query(invite, [randomUUID(), doomed, other, "player", hash(30), null, null, false, 6, 0]);
    await pool.query(invite, [randomUUID(), campaign, other, "player", hash(31), null, null, false, 6, 0]);
    await pool.query("delete from campaigns where id = $1", [doomed]);
    for (const table of ["campaign_members", "campaign_invites"]) {
      assert.equal((await pool.query(`select 1 from ${table} where campaign_id = $1`, [doomed])).rowCount, 0, table);
    }
    await pool.query("delete from users where id = $1", [other]);
    assert.equal((await pool.query("select 1 from campaign_invites where created_by = $1", [other])).rowCount, 0);
  });
});
