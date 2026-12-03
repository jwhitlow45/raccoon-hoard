import assert from "node:assert/strict";
import { after, before, describe, mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import { buildApp, CLEANUP_MS, CLEANUP_TIMES } from "../app.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { insertAccount, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { ADMIN_RESET_MINUTES, mintConfirmLink, mintResetLink, mintSignupLink, pruneEmailLinks, readLink, ROUTE_PURPOSES } from "./emailLinks.ts";

/**
 * Email links on Postgres (docs/design/m1-accounts.md, sections 1, 4.1
 * and 6): what each one stores, and the hourly cleanup of spent and
 * expired ones. The flows that use them are tested through their routes
 * (server/http/signUpEmail.itest.ts, server/http/emailLinks.itest.ts) and
 * against a model (emailLinks.prop.itest.ts).
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
});

after(async () => {
  await pool?.end();
  await db?.drop();
});

async function row(token: string): Promise<Record<string, unknown> | undefined> {
  const { rows } = await pool.query("select * from email_tokens where token_hash = $1", [sha256(token)]);
  return rows[0] as Record<string, unknown> | undefined;
}

describe("email links", () => {
  test("each stores only its token's hash, bound to what it may act on, for its lifetime", async () => {
    const email = "bree@example.com";
    const id = await insertAccount(pool, { email });
    const signup = await withTx(pool, (tx) => mintSignupLink(tx, "corin@example.com", null));
    const reset = (await withTx(pool, (tx) => mintResetLink(tx, id, 30)))!.token;
    const owners = (await withTx(pool, (tx) => mintResetLink(tx, id, ADMIN_RESET_MINUTES)))!.token;
    const confirm = (await withTx(pool, (tx) => mintConfirmLink(tx, id, email)))!;
    const minutes = async (token: string) => {
      const { rows } = await pool.query<{ m: number }>("select round(extract(epoch from expires_at - created_at) / 60) as m from email_tokens where token_hash = $1", [sha256(token)]);
      return Number(rows[0]?.m);
    };
    assert.deepEqual([await minutes(signup), await minutes(owners), await minutes(confirm)], [24 * 60, 24 * 60, 24 * 60]);
    assert.equal(await row(reset), undefined, "a newer reset link replaced the older");
    const stored = await row(owners);
    assert.equal(stored?.purpose, "reset");
    assert.equal(stored?.email, email);
    assert.equal(stored?.user_id, id);
    assert.equal(stored?.auth_epoch, 1);
    for (const token of [signup, owners, confirm]) {
      for (const value of Object.values((await row(token))!)) assert.ok(!String(value).includes(token), "no column holds the token");
    }
    assert.equal((await row(signup))?.user_id, null, "a sign-up link names no account");
  });

  test("a token of any other shape names no link and never reaches the query", async () => {
    let queries = 0;
    const counting = { query: async () => ((queries += 1), { rows: [] }) } as unknown as pg.Pool;
    for (const token of ["", "short", `${randomToken()}x`, "a".repeat(43).replace(/a$/, "!")]) assert.equal(await readLink(counting, token, ROUTE_PURPOSES.reset), null);
    assert.equal(queries, 0);
  });

  test("the cleanup deletes spent and expired links and keeps the rest", async () => {
    const email = "spent@example.com";
    const id = await insertAccount(pool, { email });
    const live = await withTx(pool, (tx) => mintSignupLink(tx, "live@example.com", null));
    const expired = await withTx(pool, (tx) => mintSignupLink(tx, "expired@example.com", null));
    const spent = (await withTx(pool, (tx) => mintConfirmLink(tx, id, email)))!;
    await pool.query("update email_tokens set used_at = now() where token_hash = $1", [sha256(spent)]);
    await pool.query("update email_tokens set expires_at = now() - interval '1 second' where token_hash = $1", [sha256(expired)]);
    assert.ok((await pruneEmailLinks(pool)) >= 2);
    assert.ok(await row(live), "kept");
    assert.equal(await row(spent), undefined, "spent");
    assert.equal(await row(expired), undefined, "expired");
  });

  test("the app runs the cleanup every hour", async () => {
    const token = await withTx(pool, (tx) => mintSignupLink(tx, "late@example.com", null));
    await pool.query("update email_tokens set expires_at = now() - interval '1 second' where token_hash = $1", [sha256(token)]);
    mock.timers.enable({ apis: ["setInterval"] });
    const app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log: new LogCapture(), dist: null, cleanupTimes: CLEANUP_TIMES });
    try {
      assert.ok(await row(token), "nothing before the hour");
      mock.timers.tick(CLEANUP_MS);
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && (await row(token))) await delay(20);
      assert.equal(await row(token), undefined);
    } finally {
      await app.close();
      mock.timers.reset();
    }
  });
});
