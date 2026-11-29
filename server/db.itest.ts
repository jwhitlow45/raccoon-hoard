import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { applySchema, runSchema } from "./db.ts";
import { scratchDatabase } from "./itesting.ts";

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
  });

  test("refuses a database a newer build set up, and never lowers its format", async () => {
    await pool.query("update server_facts set database_format = 99");
    await assert.rejects(runSchema(pool), /set up by a newer Raccoon Hoard \(database format 99\)/);
    const facts = await pool.query<{ database_format: number }>("select database_format from server_facts");
    assert.deepEqual(facts.rows, [{ database_format: 99 }]);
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
    } finally {
      await Promise.all(pools.map((p) => p.end()));
      await db.drop();
    }
  });
});
