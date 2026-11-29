import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import fc from "fast-check";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { normalizeEmail } from "#shared/accounts.ts";
import { buildApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { runSchema } from "../db.ts";
import { accountWithPassword, freshIp, scratchDatabase, TestHasher } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * The same answer for every address (docs/design/m1-accounts.md, sections
 * 4.8 and 11, Same answer), over generated addresses in generated case and
 * spacing: a wrong password to a live account, to a deleted one and to an
 * address that never had one answers the same status, body and headers,
 * the date aside, after exactly one verify each. On a server without email
 * every account is unconfirmed, so the live accounts are unconfirmed ones.
 */

const { seed, runs } = runSettings(process.env);

const ATOM_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&'*+/=?^_`{|}~-".split("");
const atom = fc.array(fc.constantFrom(...ATOM_CHARS), { minLength: 1, maxLength: 10 }).map((c) => c.join(""));
const local = fc.array(atom, { minLength: 1, maxLength: 3 }).map((a) => a.join("."));
const label = fc.array(fc.constantFrom(..."abcxyz019".split("")), { minLength: 1, maxLength: 8 }).map((c) => c.join(""));
const host = fc.tuple(fc.array(label, { minLength: 1, maxLength: 2 }), fc.constantFrom("com", "org", "example")).map(([labels, top]) => [...labels, top].join("."));
const address = fc.tuple(local, host).map(([l, h]) => `${l}@${h}`);
/** The address as someone might type it: any case, with spaces or tabs around it. */
const typed = fc.tuple(address, fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }), fc.constantFrom("", " ", "\t", "  ")).map(([a, flips, pad]) => `${pad}${[...a].map((c, i) => (flips[i % 8] ? c.toUpperCase() : c)).join("")}${pad}`);

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let app: FastifyInstance;
const hasher = new TestHasher();

before(async () => {
  db = await scratchDatabase();
  pool = new pg.Pool({ connectionString: db.url });
  await runSchema(pool);
  app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url }), pool, log: new LogCapture(), dist: null, hasher });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await db?.drop();
});

function wrongSignIn(email: string): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: "/api/sign-in",
    remoteAddress: freshIp(),
    headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
    payload: JSON.stringify({ email, password: "not-the-password-at-all" }),
  });
}

function answer(res: LightMyRequestResponse): { status: number; body: string; headers: Record<string, unknown> } {
  const { date: _date, ...headers } = res.headers;
  return { status: res.statusCode, body: res.body, headers };
}

test("a live, a deleted and an unknown address answer a wrong password alike, after one verify each", { timeout: 120_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(typed, typed, typed, async (live, deleted, unknown) => {
      const [liveEmail, deletedEmail, unknownEmail] = [live, deleted, unknown].map((t) => normalizeEmail(t) ?? "");
      fc.pre(new Set([liveEmail, deletedEmail, unknownEmail, ""]).size === 4);
      await pool.query("delete from users where email = any($1)", [[liveEmail, deletedEmail, unknownEmail]]);
      await accountWithPassword(pool, hasher, { email: liveEmail!, password: "otter-lantern-maple-harbor-kettle" });
      const gone = await accountWithPassword(pool, hasher, { email: deletedEmail!, password: "otter-lantern-maple-harbor-kettle" });
      await pool.query("delete from users where id = $1", [gone]);

      const answers = [];
      for (const email of [live, deleted, unknown]) {
        const before = hasher.verifies;
        answers.push(answer(await wrongSignIn(email)));
        assert.equal(hasher.verifies - before, 1);
      }
      assert.equal(answers[0]?.status, 401);
      assert.deepEqual(answers[1], answers[0]);
      assert.deepEqual(answers[2], answers[0]);
    }),
    { seed, numRuns: runs ?? 25 },
  );
});
