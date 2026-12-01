import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { DEVELOPMENT_SECRET_KEY } from "./config.ts";
import { appPoolConfig, appRolePassword, prepareDatabase, scramVerifier, type DatabaseSettings } from "./db.ts";
import { asOwner, DATABASE_URL, Throwaways } from "./itesting.ts";

/**
 * Boots of one server's role on up to three databases at once, in random
 * order and timing, from every state the role can be in: missing, made
 * with no password, with the password another key derives, or with the
 * right one already. The boot's login, its password change only after a
 * wrong password, and its one more login after another boot's change meet
 * in every order (docs/design/m2-campaigns.md, section 2, D-261201-100).
 * Its invariants:
 *
 * - **Every boot starts:** each one resolves, whatever the others do.
 * - **One password:** afterwards the key's password logs in to every database a boot used.
 * - **No write when the login works:** a role that had the right password keeps its stored verifier.
 */

const { seed, runs } = runSettings(process.env);
const DATABASES = 3;

const throwaways = new Throwaways();
let urls: string[];

before(async () => {
  urls = [];
  for (let i = 0; i < DATABASES; i++) urls.push((await throwaways.database()).url);
});

after(() => throwaways.cleanup());

async function logsIn(settings: DatabaseSettings): Promise<boolean> {
  const client = new pg.Client(appPoolConfig(settings));
  client.on("error", () => undefined);
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

const stored = (role: string) => asOwner(DATABASE_URL, async (c) => (await c.query<{ p: string | null }>("select rolpassword as p from pg_authid where rolname = $1", [role])).rows[0]?.p ?? null);

test("boots at once on one role all start and agree on its password", { timeout: 600_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("missing", "no password", "another key's", "this key's"),
      fc.array(fc.record({ database: fc.nat({ max: DATABASES - 1 }), wait: fc.nat({ max: 30 }) }), { minLength: 2, maxLength: 5 }),
      async (start, boots) => {
        const role = throwaways.role();
        if (start !== "missing") {
          const password = start === "this key's" ? appRolePassword(DEVELOPMENT_SECRET_KEY, role) : start === "another key's" ? appRolePassword(Buffer.alloc(32, 5), role) : null;
          await asOwner(DATABASE_URL, (c) => c.query(`create role ${role} login noinherit${password === null ? "" : ` password '${scramVerifier(password)}'`}`));
        }
        const before = await stored(role);
        const results = await Promise.allSettled(
          boots.map(async (boot) => {
            await delay(boot.wait);
            await prepareDatabase({ DATABASE_URL: urls[boot.database]!, appRole: role, secretKey: DEVELOPMENT_SECRET_KEY }, { warn: () => undefined });
          }),
        );
        assert.deepEqual(
          results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason)),
          [],
          "every boot starts",
        );
        for (const database of new Set(boots.map((b) => b.database))) {
          assert.ok(await logsIn({ DATABASE_URL: urls[database]!, appRole: role, secretKey: DEVELOPMENT_SECRET_KEY }), `logs in to database ${database}`);
        }
        if (start === "this key's") assert.equal(await stored(role), before, "no boot set a password that worked");
      },
    ),
    { seed, numRuns: runs ?? 20 },
  );
});
