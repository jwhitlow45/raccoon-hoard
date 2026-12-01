import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { randomToken } from "#core/server/tokens.ts";
import { buildApp } from "../app.ts";
import { APP_ROLE_CHECK } from "../db.ts";
import { appRoleAnswer, LogCapture, testConfig } from "../testing.ts";

/**
 * The one case of `GET /api/account` that Postgres cannot stage on demand:
 * an account deleted after the request's session lookup found its session
 * and before its row is read. A pool that answers by statement stands in.
 */
test("an account deleted between the session lookup and the read answers no_session, never an empty account", async () => {
  const session = { id: randomUUID(), user_id: randomUUID(), slide: false, touch: false };
  const pool = {
    query: async (text: string) => (text === APP_ROLE_CHECK ? appRoleAnswer(testConfig().appRole) : { rows: text.includes("from auth_sessions") ? [session] : [], rowCount: 0 }),
    end: async () => undefined,
  };
  const app = await buildApp({ config: testConfig(), pool: pool as never, log: new LogCapture(), dist: null });
  try {
    const res = await app.inject({ url: "/api/account", headers: { cookie: `hoard=${randomToken()}` } });
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.json(), { error: "no_session" });
  } finally {
    await app.close();
  }
});
