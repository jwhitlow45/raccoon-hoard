import assert from "node:assert/strict";
import { describe, test } from "node:test";
import pg from "pg";
import { DATABASE_URL, ignoreTerminated, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "./itesting.ts";

/** Whether a database of that name still exists on the server. */
async function exists(name: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    return (await client.query("select 1 from pg_database where datname = $1", [name])).rowCount === 1;
  } finally {
    await client.end();
  }
}

function nameOf(url: string): string {
  return new URL(url).pathname.slice(1);
}

describe("the integration tests' own helpers", () => {
  test("a test pool logs in as the app's role, and an owner pool as the owner in DATABASE_URL", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const app = testPool({ connectionString: db.url });
    const owner = ownerPool(db.url);
    try {
      const who = "select current_user as role, current_database() as db";
      assert.deepEqual((await app.query(who)).rows, [{ role: TEST_APP_ROLE, db: nameOf(db.url) }]);
      assert.deepEqual((await owner.query(who)).rows, [{ role: new URL(DATABASE_URL).username, db: nameOf(db.url) }]);
    } finally {
      await app.end();
      await owner.end();
      await db.drop();
    }
  });

  test("a test pool lives on when its idle backend is ended from outside", async () => {
    const db = await scratchDatabase();
    await prepareTestDatabase(db.url);
    const pool = testPool({ connectionString: db.url });
    try {
      const client = await pool.connect();
      const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
      client.release();
      const other = new pg.Client({ connectionString: DATABASE_URL });
      await other.connect();
      await other.query("select pg_terminate_backend($1)", [rows[0]!.pid]);
      await other.end();
      // The pool drops the ended client once its 57P01 arrives. With no
      // listener that error would end the run instead.
      const deadline = Date.now() + 5_000;
      while (pool.totalCount > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(pool.totalCount, 0);
      assert.equal((await pool.query<{ one: number }>("select 1 as one")).rows[0]?.one, 1);
    } finally {
      await pool.end();
      await db.drop();
    }
  });

  test("the pool listener lets only an ended backend's error pass", () => {
    assert.doesNotThrow(() => ignoreTerminated(Object.assign(new Error("terminating connection"), { code: "57P01" })));
    const other = Object.assign(new Error("connection failure"), { code: "08006" });
    assert.throws(() => ignoreTerminated(other), (err) => err === other);
    assert.throws(() => ignoreTerminated(new Error("no code")), /no code/);
  });

  test("drop() waits for a connection that is closing, then drops", async () => {
    const db = await scratchDatabase();
    const client = new pg.Client({ connectionString: db.url });
    await client.connect();
    // As pg-pool's end() leaves a client: still connected, closing soon.
    setTimeout(() => void client.end(), 300);
    await db.drop();
    assert.equal(await exists(nameOf(db.url)), false);
  });

  test("drop() fails, and ends nothing, when a connection stays open", { timeout: 15_000 }, async () => {
    const db = await scratchDatabase();
    const client = new pg.Client({ connectionString: db.url });
    client.on("error", () => undefined);
    await client.connect();
    try {
      await assert.rejects(db.drop(), (err: { code?: string }) => err.code === "55006");
      assert.equal((await client.query<{ one: number }>("select 1 as one")).rows[0]?.one, 1, "the connection still works");
    } finally {
      await client.end();
      await db.drop();
    }
    assert.equal(await exists(nameOf(db.url)), false);
  });
});
