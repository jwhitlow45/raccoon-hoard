import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { runSchema } from "../db.ts";
import { scratchDatabase, testPool } from "../itesting.ts";
import { SlowLimits } from "./ratelimit.ts";
import { withTx } from "./tx.ts";

/**
 * reserve() under many interleavings: random budgets, rows already in them,
 * and bursts of reservations from two app instances at once, each holding
 * its transaction open for a random time after it reserves, so commits land
 * in every order. Its invariants:
 *
 * - **Never over:** a budget never holds more rows in its window than its limit, unless it already did.
 * - **Every free slot is taken:** as many reservations succeed as the budget had free slots, or as were asked.
 * - **A refusal records nothing** and names a wait of at least a second.
 */

const { seed, runs } = runSettings(process.env);
const HOUR = 3600;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pools: pg.Pool[];

before(async () => {
  db = await scratchDatabase();
  // Two app instances, each with enough connections that no reservation waits for one.
  pools = [testPool({ connectionString: db.url, max: 12 }), testPool({ connectionString: db.url, max: 12 })];
  await runSchema(pools[0]!);
});

after(async () => {
  await Promise.all((pools ?? []).map((p) => p.end()));
  await db?.drop();
});

test("concurrent reservations from two instances never take more than a budget's free slots, and take every one", { timeout: 120_000 }, async () => {
  const limits = pools.map((p) => new SlowLimits(p));
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 6 }),
      fc.integer({ min: 0, max: 7 }),
      fc.array(fc.record({ instance: fc.integer({ min: 0, max: 1 }), holdMs: fc.integer({ min: 0, max: 15 }) }), { minLength: 1, maxLength: 10 }),
      async (limit, already, attempts) => {
        const key = `test:${randomUUID()}`;
        if (already > 0) await pools[0]!.query("insert into rate_events (key, at) select $1, now() from generate_series(1, $2)", [key, already]);
        const verdicts = await Promise.all(
          attempts.map(({ instance, holdMs }) =>
            withTx(pools[instance]!, async (tx) => {
              const verdict = await limits[instance]!.reserve(tx, key, HOUR, limit);
              await new Promise((resolve) => setTimeout(resolve, holdMs));
              return verdict;
            }),
          ),
        );
        const granted = verdicts.filter((v) => v === null).length;
        const { rows } = await pools[0]!.query<{ n: number }>("select count(*)::int as n from rate_events where key = $1", [key]);
        const free = Math.max(0, limit - already);
        assert.equal(granted, Math.min(free, attempts.length), "every free slot is taken, and no more");
        assert.equal(rows[0]?.n, already + granted, "a refusal records nothing");
        assert.ok((rows[0]?.n ?? 0) <= Math.max(limit, already), "never over");
        for (const v of verdicts) if (v !== null) assert.ok(v >= 1, `a wait of ${v}`);
      },
    ),
    { seed, numRuns: runs ?? 40 },
  );
});
