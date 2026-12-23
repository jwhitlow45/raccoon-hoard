import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { afterCommit, CheckoutTimeout, CommitOutcomeUnknown, inTx, withTx } from "./tx.ts";

/** What the transactions of every flow lean on (docs/design/m1-accounts.md, section 4.9). */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  // The app's role creates nothing in public, so the owner makes the table it writes.
  const owner = ownerPool(db.url);
  try {
    await owner.query(`create table probe (n int); grant select, insert on probe to ${TEST_APP_ROLE}`);
  } finally {
    await owner.end();
  }
  pool = testPool({ connectionString: db.url, max: 2 });
});

after(async () => {
  await pool?.end();
  await db?.drop();
});

async function probes(): Promise<number[]> {
  return (await pool.query<{ n: number }>("select n from probe order by n")).rows.map((r) => r.n);
}

describe("withTx", () => {
  test("commits, and runs the after-commit callbacks once it has", async () => {
    const seen: string[] = [];
    const result = await withTx(pool, async (tx) => {
      await tx.query("insert into probe values (1)");
      afterCommit(tx, (known) => seen.push(known ? "committed" : "maybe committed"));
      assert.ok(inTx(tx));
      assert.deepEqual(seen, [], "not before the commit");
      return "done";
    });
    assert.equal(result, "done");
    assert.deepEqual(seen, ["committed"]);
    assert.deepEqual(await probes(), [1]);
  });

  test("rolls back on a failure, rethrows it unchanged, and never runs the callbacks", async () => {
    const seen: string[] = [];
    const failure = new Error("the work failed");
    await assert.rejects(
      withTx(pool, async (tx) => {
        await tx.query("insert into probe values (2)");
        afterCommit(tx, (known) => seen.push(known ? "committed" : "maybe committed"));
        throw failure;
      }),
      (err) => err === failure,
    );
    assert.deepEqual(seen, []);
    assert.deepEqual(await probes(), [1]);
  });

  test("a failed COMMIT is an unknown outcome: its connection is thrown away and the callbacks still run, told so", async () => {
    const seen: string[] = [];
    const removed: unknown[] = [];
    const onRemove = (client: unknown) => removed.push(client);
    pool.on("remove", onRemove);
    let used: unknown;
    try {
      await assert.rejects(
        withTx(pool, async (tx) => {
          used = tx;
          // A deferred check fails at COMMIT itself, standing in for a connection that drops there.
          await tx.query("create temp table deferred_probe (n int unique deferrable initially deferred) on commit drop");
          await tx.query("insert into deferred_probe values (1), (1)");
          afterCommit(tx, (known) => seen.push(known ? "committed" : "maybe committed"));
        }),
        CommitOutcomeUnknown,
      );
      // The pool reports a removal once the connection has closed.
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && !removed.includes(used)) await delay(10);
    } finally {
      pool.off("remove", onRemove);
    }
    assert.deepEqual(seen, ["maybe committed"]);
    assert.ok(removed.includes(used), "the connection never goes back to the pool");
  });

  test("a callback that throws leaves the commit standing and the next callback running", async () => {
    const seen: string[] = [];
    await withTx(pool, async (tx) => {
      await tx.query("insert into probe values (3)");
      afterCommit(tx, () => {
        throw new Error("a broken callback");
      });
      afterCommit(tx, () => seen.push("the next one"));
    });
    assert.deepEqual(seen, ["the next one"]);
    assert.deepEqual(await probes(), [1, 3]);
  });

  test("a pool is no transaction", () => {
    assert.equal(inTx(pool), false);
    assert.throws(() => afterCommit(pool, () => undefined), /needs a transaction from withTx/);
  });

  test("gives up on a pool that never hands out a connection", { timeout: 5_000 }, async () => {
    const stalled = { connect: () => new Promise<never>(() => undefined) } as unknown as pg.Pool;
    const started = Date.now();
    await assert.rejects(
      withTx(stalled, async () => "never", { checkoutMs: 200 }),
      CheckoutTimeout,
    );
    assert.ok(Date.now() - started < 2_000);
  });
});
