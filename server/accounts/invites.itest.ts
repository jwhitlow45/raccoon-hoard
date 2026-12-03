import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { sha256 } from "#core/server/tokens.ts";
import { buildApp, CLEANUP_MS, CLEANUP_TIMES } from "../app.ts";
import { loadConfig } from "../config.ts";
import { prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { inviteLink, liveInvites, mintInvite, pruneInvites, revokeInvite } from "./invites.ts";

/** Sign-up invites on Postgres (docs/design/m1-accounts.md, sections 1 and 4.7), as the admin command makes them. */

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

async function exists(id: string): Promise<boolean> {
  const { rows } = await pool.query("select 1 from signup_invites where id = $1", [id]);
  return rows.length === 1;
}

describe("sign-up invites", () => {
  test("a minted invite stores only its token's hash, with its uses, expiry and note", async () => {
    const { invite, token } = await mintInvite(pool, { uses: 3, days: 2, note: "Bree's table" });
    const { rows } = await pool.query("select * from signup_invites where id = $1", [invite.id]);
    const row = rows[0] as Record<string, unknown>;
    assert.deepEqual(row.token_hash, sha256(token));
    assert.equal(row.max_uses, 3);
    assert.equal(row.uses, 0);
    assert.equal(row.note, "Bree's table");
    assert.equal(row.revoked_at, null);
    for (const value of Object.values(row)) assert.ok(!String(value).includes(token));
    const days = ((row.expires_at as Date).getTime() - (row.created_at as Date).getTime()) / 86_400_000;
    assert.equal(days, 2);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  });

  test("its link carries the token in the fragment of PUBLIC_ORIGIN's sign-up page", () => {
    assert.equal(inviteLink("https://hoard.example.com", "t".repeat(43)), `https://hoard.example.com/signup#invite=${"t".repeat(43)}`);
  });

  test("only invites that still work are listed: none revoked, expired or used up", async () => {
    const live = await mintInvite(pool, { uses: 2, days: 7, note: null });
    const revoked = await mintInvite(pool, { uses: 1, days: 7, note: null });
    const expired = await mintInvite(pool, { uses: 1, days: 7, note: null });
    const usedUp = await mintInvite(pool, { uses: 2, days: 7, note: null });
    assert.equal(await revokeInvite(pool, revoked.invite.id), true);
    await pool.query("update signup_invites set expires_at = now() - interval '1 second' where id = $1", [expired.invite.id]);
    await pool.query("update signup_invites set uses = 2 where id = $1", [usedUp.invite.id]);
    await pool.query("update signup_invites set uses = 1 where id = $1", [live.invite.id]);
    const listed = (await liveInvites(pool)).map((i) => i.id);
    assert.ok(listed.includes(live.invite.id));
    for (const gone of [revoked, expired, usedUp]) assert.ok(!listed.includes(gone.invite.id));
  });

  test("revoking keeps the first time and answers false for an unknown invite", async () => {
    const { invite } = await mintInvite(pool, { uses: 1, days: 7, note: null });
    assert.equal(await revokeInvite(pool, invite.id), true);
    const first = (await pool.query<{ revoked_at: Date }>("select revoked_at from signup_invites where id = $1", [invite.id])).rows[0]?.revoked_at;
    await delay(5);
    assert.equal(await revokeInvite(pool, invite.id), true);
    const second = (await pool.query<{ revoked_at: Date }>("select revoked_at from signup_invites where id = $1", [invite.id])).rows[0]?.revoked_at;
    assert.deepEqual(second, first);
    assert.equal(await revokeInvite(pool, randomUUID()), false);
  });

  test("pruning deletes invites that ended over 7 days ago and keeps the rest", async () => {
    const make = async () => (await mintInvite(pool, { uses: 1, days: 30, note: null })).invite.id;
    const [live, revokedLongAgo, revokedLately, expiredLongAgo, expiredLately, usedUpExpiredLongAgo, usedUpLive] = await Promise.all(Array.from({ length: 7 }, make));
    await pool.query("update signup_invites set revoked_at = now() - interval '8 days' where id = $1", [revokedLongAgo]);
    await pool.query("update signup_invites set revoked_at = now() - interval '6 days' where id = $1", [revokedLately]);
    await pool.query("update signup_invites set expires_at = now() - interval '8 days' where id = $1", [expiredLongAgo]);
    await pool.query("update signup_invites set expires_at = now() - interval '6 days' where id = $1", [expiredLately]);
    await pool.query("update signup_invites set uses = 1, expires_at = now() - interval '8 days' where id = $1", [usedUpExpiredLongAgo]);
    await pool.query("update signup_invites set uses = 1 where id = $1", [usedUpLive]);
    assert.ok((await pruneInvites(pool)) >= 3);
    for (const id of [live, revokedLately, expiredLately, usedUpLive]) assert.equal(await exists(id!), true, "kept");
    for (const id of [revokedLongAgo, expiredLongAgo, usedUpExpiredLongAgo]) assert.equal(await exists(id!), false, "deleted");
  });

  test("the app prunes them every hour", async () => {
    const { invite } = await mintInvite(pool, { uses: 1, days: 1, note: null });
    await pool.query("update signup_invites set expires_at = now() - interval '8 days' where id = $1", [invite.id]);
    mock.timers.enable({ apis: ["setInterval"] });
    const app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log: new LogCapture(), dist: null, cleanupTimes: CLEANUP_TIMES });
    try {
      assert.equal(await exists(invite.id), true, "nothing before the hour");
      mock.timers.tick(CLEANUP_MS);
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && (await exists(invite.id))) await delay(20);
      assert.equal(await exists(invite.id), false);
    } finally {
      await app.close();
      mock.timers.reset();
    }
  });
});
