import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions } from "fastify";
import pg from "pg";
import { mintInvite } from "../accounts/invites.ts";
import { buildApp } from "../app.ts";
import { DEVELOPMENT_ORIGIN, loadConfig } from "../config.ts";
import { runSchema } from "../db.ts";
import { accountWithPassword, freshIp, scratchDatabase, TestHasher } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Every route these flows add that changes anything refuses a request that
 * is not provably from the app's own pages (docs/design/m1-accounts.md,
 * sections 3 and 11, CSRF), sign-in and sign-up included, so another site
 * cannot sign a visitor in to an account it controls. Each refused request
 * carries a body that would have acted, and changes nothing.
 */

const PASSWORD = "otter-lantern-maple-harbor-kettle";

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

/** A route, and a body that would act if the request got through, made fresh for each try. */
type Route = { method: "POST" | "DELETE"; url: string; body: () => Promise<unknown> };

const ROUTES: Route[] = [
  {
    method: "POST",
    url: "/api/sign-in",
    body: async () => {
      const email = `csrf-${randomUUID().slice(0, 8)}@example.com`;
      await accountWithPassword(pool, hasher, { email, password: PASSWORD });
      return { email, password: PASSWORD };
    },
  },
  { method: "POST", url: "/api/sign-up-invites/check", body: async () => ({ invite: (await mintInvite(pool, { uses: 1, days: 1, note: null })).token }) },
  {
    method: "POST",
    url: "/api/sign-up/invite",
    body: async () => ({ invite: (await mintInvite(pool, { uses: 1, days: 1, note: null })).token, email: `csrf-${randomUUID().slice(0, 8)}@example.com`, displayName: "Cross Site", password: PASSWORD }),
  },
];

const REFUSED: Array<[string, Record<string, string>]> = [
  ["Sec-Fetch-Site: cross-site", { "sec-fetch-site": "cross-site" }],
  ["Sec-Fetch-Site: same-site", { "sec-fetch-site": "same-site" }],
  ["Sec-Fetch-Site: none", { "sec-fetch-site": "none" }],
  ["a wrong Origin", { origin: "https://evil.example" }],
  ["Origin: null", { origin: "null" }],
  ["no Origin and no Sec-Fetch-Site", {}],
  ["Sec-Fetch-Site: cross-site beside the app's own Origin", { "sec-fetch-site": "cross-site", origin: DEVELOPMENT_ORIGIN }],
];

async function counts(): Promise<{ sessions: number; users: number; uses: number }> {
  const { rows } = await pool.query<{ sessions: number; users: number; uses: number }>(
    "select (select count(*)::int from auth_sessions) as sessions, (select count(*)::int from users) as users, (select coalesce(sum(uses), 0)::int from signup_invites) as uses",
  );
  return rows[0]!;
}

for (const route of ROUTES) {
  describe(`${route.method} ${route.url}`, () => {
    for (const [what, headers] of REFUSED) {
      test(`refuses ${what}, changing nothing`, async () => {
        const body = await route.body();
        const before = await counts();
        const res = await app.inject({ method: route.method, url: route.url, remoteAddress: freshIp(), headers: { "content-type": "application/json", ...headers }, payload: JSON.stringify(body) } as InjectOptions);
        assert.equal(res.statusCode, 403);
        assert.deepEqual(res.json(), { error: "cross_origin" });
        assert.equal(res.headers["set-cookie"], undefined);
        assert.deepEqual(await counts(), before);
      });
    }

    test("refuses text/plain, the body a cross-site form can send without a preflight", async () => {
      const body = await route.body();
      const before = await counts();
      const res = await app.inject({ method: route.method, url: route.url, remoteAddress: freshIp(), headers: { "content-type": "text/plain", "sec-fetch-site": "same-origin" }, payload: JSON.stringify(body) } as InjectOptions);
      assert.equal(res.statusCode, 415);
      assert.deepEqual(await counts(), before);
    });

    test("takes the app's own origin when the browser sends no Sec-Fetch-Site, as over plain http", async () => {
      const body = await route.body();
      const res = await app.inject({ method: route.method, url: route.url, remoteAddress: freshIp(), headers: { "content-type": "application/json", origin: DEVELOPMENT_ORIGIN }, payload: JSON.stringify(body) } as InjectOptions);
      assert.ok(res.statusCode < 300, `${res.statusCode} ${res.body}`);
    });
  });
}
