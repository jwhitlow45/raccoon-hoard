import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { DEFAULT_LOOK, LOOK_SCALES, type Account } from "#shared/accounts.ts";
import { buildApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { accountWithPassword, freshIp, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * The account's look (docs/design/m6-players.md, section 5.12): the size of
 * the interface and the easy-read font, set by `POST /api/account/look` and
 * answered with the account.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const PASSWORD = "otter-lantern-maple-harbor-kettle";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let app: FastifyInstance;
const hasher = new TestHasher();
const log = new LogCapture();

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
  app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log, dist: null, hasher });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await db?.drop();
});

type Device = { id: string; email: string; cookie: string; account: Account };

async function signIn(email: string): Promise<{ cookie: string; account: Account }> {
  const res = await app.inject({ method: "POST", url: "/api/sign-in", remoteAddress: freshIp(), headers: SAME_ORIGIN, payload: JSON.stringify({ email, password: PASSWORD }) });
  assert.equal(res.statusCode, 200, res.body);
  const cookie = res.cookies.find((c) => c.name === "hoard")?.value;
  assert.ok(cookie);
  return { cookie, account: res.json<{ account: Account }>().account };
}

async function device(): Promise<Device> {
  const email = `look-${randomUUID().slice(0, 8)}@example.com`;
  const id = await accountWithPassword(pool, hasher, { email, password: PASSWORD });
  return { id, email, ...(await signIn(email)) };
}

function setLook(body: unknown, cookie?: string): Promise<LightMyRequestResponse> {
  return app.inject({ method: "POST", url: "/api/account/look", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, ...(cookie ? { cookie: `hoard=${cookie}` } : {}) }, payload: JSON.stringify(body) });
}

async function lookOf(cookie: string): Promise<unknown> {
  const res = await app.inject({ url: "/api/account", headers: { cookie: `hoard=${cookie}` } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ account: Account }>().account.look;
}

describe("the look", () => {
  test("is 100% in the usual font until the account chooses", async () => {
    const who = await device();
    assert.deepEqual(who.account.look, DEFAULT_LOOK);
    assert.deepEqual(await lookOf(who.cookie), DEFAULT_LOOK);
  });

  test("takes each size with the font on and off, and every device of the account gets it, and no other account", async () => {
    const who = await device();
    const other = await device();
    for (const scale of LOOK_SCALES) {
      for (const easyFont of [true, false]) {
        const res = await setLook({ scale, easyFont }, who.cookie);
        assert.equal(res.statusCode, 200, res.body);
        assert.deepEqual(res.json(), { look: { scale, easyFont } });
        assert.deepEqual(await lookOf(who.cookie), { scale, easyFont });
      }
    }
    await setLook({ scale: 130, easyFont: true }, who.cookie);
    assert.deepEqual((await signIn(who.email)).account.look, { scale: 130, easyFont: true }, "a new device draws in it from its sign-in on");
    assert.deepEqual(await lookOf(other.cookie), DEFAULT_LOOK);
  });

  test("refuses any other size or font, names the field, and changes nothing", async () => {
    const who = await device();
    await setLook({ scale: 115, easyFont: true }, who.cookie);
    for (const scale of [84, 90, 131, 0, -100, 100.5, 1e9, "100", null, [100], undefined]) {
      const res = await setLook({ scale, easyFont: false }, who.cookie);
      assert.equal(res.statusCode, 400, JSON.stringify(scale));
      assert.deepEqual(res.json(), { error: "invalid_body", field: "scale" });
    }
    for (const easyFont of ["true", 1, null, undefined]) {
      const res = await setLook({ scale: 100, easyFont }, who.cookie);
      assert.equal(res.statusCode, 400, JSON.stringify(easyFont));
      assert.deepEqual(res.json(), { error: "invalid_body", field: "easyFont" });
    }
    assert.deepEqual(await lookOf(who.cookie), { scale: 115, easyFont: true });
  });

  test("needs a session", async () => {
    const res = await setLook({ scale: 115, easyFont: true });
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.json(), { error: "no_session" });
  });

  test("is logged as a change by the account's ID, with neither the size nor the font", async () => {
    const who = await device();
    const from = log.lines.length;
    await setLook({ scale: 130, easyFont: true }, who.cookie);
    const lines = log.lines
      .slice(from)
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(
      lines.filter((l) => l.msg === "look changed").map((l) => l.accountId),
      [who.id],
    );
    assert.doesNotMatch(JSON.stringify(lines), /scale|easyFont|easy_font|\b130\b/);
  });
});
