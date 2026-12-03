import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { buildApp, CLEANUP_MS, CLEANUP_TIMES } from "../app.ts";
import { loadConfig } from "../config.ts";
import { prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { SlowLimits, type Verdict } from "./ratelimit.ts";
import { withTx } from "./tx.ts";

/**
 * The slow limits in Postgres (docs/design/m1-accounts.md, sections 4.9 and
 * 6). Hoard's own budgets arrive with their routes, so these use test keys.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let limits: SlowLimits;

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
  limits = new SlowLimits(pool);
});

after(async () => {
  await pool?.end();
  await db?.drop();
});

const HOUR = 3600;

function testKey(): string {
  return `test:${randomUUID()}`;
}

async function insertEvents(key: string, n: number, ago = "1 second"): Promise<void> {
  await pool.query("insert into rate_events (key, at) select $1, now() - $3::interval from generate_series(1, $2)", [key, n, ago]);
}

async function count(key: string, p: pg.Pool = pool): Promise<number> {
  const { rows } = await p.query<{ n: number }>("select count(*)::int as n from rate_events where key = $1", [key]);
  return rows[0]?.n ?? 0;
}

function reserve(key: string, seconds: number, limit: number, p: pg.Pool = pool, using: SlowLimits = limits): Promise<Verdict> {
  return withTx(p, (tx) => using.reserve(tx, key, seconds, limit));
}

describe("reserve()", () => {
  test("takes slots up to the limit, then refuses and records nothing", async () => {
    const key = testKey();
    for (let i = 0; i < 3; i++) assert.equal(await reserve(key, HOUR, 3), null, `slot ${i + 1}`);
    const refused = await reserve(key, HOUR, 3);
    assert.ok(refused !== null && refused > HOUR - 60 && refused <= HOUR, `about an hour, got ${refused}`);
    assert.equal(await count(key), 3);
  });

  test("a refusal waits until the oldest row leaves the window", async () => {
    const key = testKey();
    await insertEvents(key, 1, "50 minutes");
    await insertEvents(key, 1, "5 minutes");
    const wait = await reserve(key, HOUR, 2);
    assert.ok(wait !== null && wait > 590 && wait <= 601, `about 10 minutes, got ${wait}`);
  });

  test("rows older than the window count for nothing", async () => {
    const key = testKey();
    await insertEvents(key, 5, "61 minutes");
    assert.equal(await reserve(key, HOUR, 1), null);
    assert.equal(await count(key), 6);
  });

  test("a slot taken in a transaction that rolls back is given back", async () => {
    const key = testKey();
    await assert.rejects(
      withTx(pool, async (tx) => {
        assert.equal(await limits.reserve(tx, key, HOUR, 1), null);
        throw new Error("the rest of the work failed");
      }),
      /the rest of the work failed/,
    );
    assert.equal(await count(key), 0);
    assert.equal(await reserve(key, HOUR, 1), null);
  });

  test("two app instances at a budget's last slot let one through", async () => {
    // A second pool is a second app instance: its own connections, the same database.
    const other = testPool({ connectionString: db.url });
    const otherLimits = new SlowLimits(other);
    try {
      const key = testKey();
      await insertEvents(key, 4);
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let firstReserved = () => {};
      const reserved = new Promise<void>((resolve) => (firstReserved = resolve));
      // The first instance takes the last slot and holds its transaction open.
      const first = withTx(pool, async (tx) => {
        const verdict = await limits.reserve(tx, key, HOUR, 5);
        firstReserved();
        await held;
        return verdict;
      });
      await reserved;
      // The second asks for the same slot while the first has not committed.
      let secondDone = false;
      const second = reserve(key, HOUR, 5, other, otherLimits).finally(() => (secondDone = true));
      // Wait until the second is held at the lock, or has answered without it.
      let waited = false;
      const deadline = Date.now() + 5_000;
      while (!secondDone && !waited && Date.now() < deadline) {
        waited = await waitingOnAdvisoryLock();
        if (!waited) await delay(10);
      }
      release();
      const verdicts = await Promise.all([first, second]);
      assert.equal(verdicts[0], null, "the first took the slot");
      assert.ok(verdicts[1] !== null && verdicts[1] >= 1, `the second was refused, got ${verdicts[1]}`);
      assert.equal(await count(key), 5);
      assert.ok(waited, "the second waited at the lock while the first held the slot");
    } finally {
      await other.end();
    }
  });
});

async function waitingOnAdvisoryLock(): Promise<boolean> {
  const { rows } = await pool.query<{ n: number }>("select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())");
  return (rows[0]?.n ?? 0) > 0;
}

describe("growing delays", () => {
  test("the first 20 failures in 10 minutes cost nothing", async () => {
    const key = testKey();
    await insertEvents(key, 19);
    assert.equal(await limits.growingDelay(key), null);
    // Older than 15 minutes, a failure counts for nothing.
    await insertEvents(key, 30, "16 minutes");
    assert.equal(await limits.growingDelay(key), null);
  });

  test("past 20, each retry waits 2^(n - 20) seconds after the latest failure", async () => {
    const key = testKey();
    await insertEvents(key, 20, "0 seconds");
    const first = await limits.growingDelay(key);
    assert.equal(first, 1, "2^0 s");
    await insertEvents(key, 5);
    const wait = await limits.growingDelay(key);
    assert.ok(wait !== null && wait > 25 && wait <= 32, `2^5 s after the latest failure, got ${wait}`);
    // The delay runs from the latest failure, so an old enough latest one has served it.
    const served = testKey();
    await insertEvents(served, 21, "3 seconds");
    assert.equal(await limits.growingDelay(served), null, "2 s, already past");
  });

  test("a burst out of the 10-minute window stays held to the 15-minute lockout", async () => {
    const key = testKey();
    await insertEvents(key, 30, "11 minutes");
    const left = await limits.growingDelay(key);
    assert.ok(left !== null && left > 200 && left <= 240, `about 4 minutes of 15 left, got ${left}`);
  });

  test("the delay never passes 15 minutes", async () => {
    const key = testKey();
    await insertEvents(key, 60);
    const wait = await limits.growingDelay(key);
    assert.ok(wait !== null && wait > 890 && wait <= 900, `15 minutes, got ${wait}`);
  });
});

describe("counts in Postgres", () => {
  test("survive a new app on the same database", async () => {
    const budget = testKey();
    const failures = testKey();
    const before = testPool({ connectionString: db.url });
    const old = new SlowLimits(before);
    for (let i = 0; i < 2; i++) assert.equal(await reserve(budget, HOUR, 2, before, old), null);
    await old.record(before, Array.from({ length: 25 }, () => failures));
    await before.end();

    // Another process: a new pool and a new SlowLimits, nothing carried over in memory.
    const restarted = testPool({ connectionString: db.url });
    try {
      const fresh = new SlowLimits(restarted);
      assert.notEqual(await reserve(budget, HOUR, 2, restarted, fresh), null);
      const wait = await fresh.growingDelay(failures, restarted);
      assert.ok(wait !== null && wait > 25, `still delayed, got ${wait}`);
    } finally {
      await restarted.end();
    }
  });

  test("pruning deletes rows older than a day and keeps the rest", async () => {
    const key = testKey();
    await insertEvents(key, 2, "25 hours");
    await insertEvents(key, 1, "23 hours");
    assert.ok((await limits.prune()) >= 2);
    assert.equal(await count(key), 1);
  });

  test("the app prunes every hour", async () => {
    const key = testKey();
    await insertEvents(key, 3, "25 hours");
    await insertEvents(key, 1, "1 hour");
    mock.timers.enable({ apis: ["setInterval"] });
    const app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log: new LogCapture(), dist: null, cleanupTimes: CLEANUP_TIMES });
    try {
      assert.equal(await count(key), 4, "nothing before the hour");
      mock.timers.tick(CLEANUP_MS);
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && (await count(key)) !== 1) await delay(20);
      assert.equal(await count(key), 1);
    } finally {
      await app.close();
      mock.timers.reset();
    }
  });
});
