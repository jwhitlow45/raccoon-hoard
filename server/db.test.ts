import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type pg from "pg";
import { applySchema, runSchema, SCHEMA_QUERY_MS } from "./db.ts";

/** A pool that only counts the queries it is given, failing the first `failures` of them. */
function countingPool(failures = 0): pg.Pool & { calls: number } {
  const fake = {
    calls: 0,
    async query() {
      fake.calls++;
      if (fake.calls <= failures) throw new Error("database down");
      return { rows: [] };
    },
  };
  return fake as unknown as pg.Pool & { calls: number };
}

describe("applySchema", () => {
  test("runs the schema once per pool, however many callers ask at once", async () => {
    const pool = countingPool();
    await Promise.all([applySchema(pool), applySchema(pool), applySchema(pool)]);
    await applySchema(pool);
    assert.equal(pool.calls, 1);
    const other = countingPool();
    await applySchema(other);
    assert.equal(other.calls, 1, "another pool gets its own run");
  });

  test("a failed run is not remembered, so the next caller tries again", async () => {
    const pool = countingPool(1);
    await assert.rejects(applySchema(pool), /database down/);
    await applySchema(pool);
    assert.equal(pool.calls, 2);
  });
});

describe("runSchema", () => {
  test("runs the whole file under its own timeout, not the pool's 30 s", async () => {
    let asked: unknown;
    const pool = { query: async (config: unknown) => ((asked = config), { rows: [] }) } as unknown as pg.Pool;
    await runSchema(pool);
    assert.deepEqual(asked, { text: readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"), query_timeout: SCHEMA_QUERY_MS });
    assert.ok(SCHEMA_QUERY_MS > 30_000);
  });
});

describe("db/schema.sql", () => {
  const sql = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8").replace(/--.*$/gm, "");

  test("takes the schema lock before anything else", () => {
    assert.match(sql.trim(), /^select pg_advisory_xact_lock\(hashtext\('raccoon-hoard schema'\)\);/);
  });

  test("creates only with `if not exists`, so it can run on any database", () => {
    for (const create of sql.match(/create\s+(?:unique\s+)?(?:table|index|extension|type|sequence)\b[^;]*/gi) ?? []) {
      assert.match(create, /if not exists/i, create.trim().split("\n")[0]);
    }
  });
});
