import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { livePath } from "#shared/live/limits.ts";
import { buildApp } from "../app.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { liveConfig, rawUpgrade, signedIn, until } from "../fixtures/live.ts";
import { ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { liveOf } from "./socket.ts";

/**
 * Upgrades anywhere but the live route (docs/design/m5-coediting.md,
 * section 7, Connections, and section 12's Upgrade row): each is refused
 * before it becomes a socket, takes no seat, and its connection leaves the
 * HTTP class once its answer is out, so a client that ignores the answer
 * holds nothing. That includes the paths Fastify refuses before any hook,
 * an undecodable one and one whose parameter is too long. No line holds
 * the URL a stranger sent.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance | null = null;
let port: number;
let dist: string;
const log = new LogCapture();

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  dist = mkdtempSync(path.join(tmpdir(), "hoard-live-routes-"));
  mkdirSync(path.join(dist, "assets"));
  writeFileSync(path.join(dist, "index.html"), "<!doctype html>");
  writeFileSync(path.join(dist, "assets", "index-AbCdEf12.js"), "");
  app = await buildApp({ config: liveConfig(db.url), pool, log, dist });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

after(async () => {
  if (app) await closedWithin(app, 10_000).catch(() => undefined);
  await pool?.end();
  await owner?.end();
  await db?.drop();
  rmSync(dist, { recursive: true, force: true });
});

/** `app.close()`, or a failure once `ms` passed without it finishing. */
async function closedWithin(a: FastifyInstance, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([a.close(), new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`app.close() had not finished after ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

type Case = [name: string, method: string, target: string];

/** Sends each upgrade, and finds it refused with `status`, no seat taken, and its connection gone from the HTTP class once the client leaves without a word. */
async function refusedEach(cases: Case[], status: number, cookie: string): Promise<void> {
  const live = liveOf(app!);
  for (const [name, method, target] of cases) {
    const before = live.connections.size;
    const upgrade = await rawUpgrade(port, target, { method, cookie, headers: { "cf-connecting-ip": "198.51.100.40" } });
    assert.equal(await upgrade.status, status, `${name}: refused, not upgraded`);
    assert.equal(live.registry.total, 0, `${name}: no seat`);
    upgrade.socket.end();
    await until(`${name}: its connection gone from the HTTP class`, () => live.connections.size <= before);
    upgrade.socket.destroy();
  }
}

describe("an upgrade on any route but the live one", () => {
  test("to another route, a path no route matches, or the live route by another method, is refused 404 before it becomes a socket", async () => {
    const dm = await signedIn(owner);
    const campaign = await seedCampaign(owner, [[dm.account, "dm"]]);
    await refusedEach(
      [
        ["/healthz", "GET", "/healthz?c=CANARY-HEALTHZ"],
        ["a file of the build", "GET", "/assets/index-AbCdEf12.js?c=CANARY-FILE"],
        ["index.html", "GET", "/index.html?c=CANARY-INDEX"],
        ["an API route", "GET", "/api/account?c=CANARY-API"],
        ["a path no route matches", "GET", "/api/nothing-here?c=CANARY-NONE"],
        ["another method on the live route", "POST", `${livePath(campaign)}?c=CANARY-POST`],
        ["HEAD on the live route", "HEAD", `${livePath(campaign)}?c=CANARY-HEAD`],
      ],
      404,
      dm.cookie,
    );
  });

  test("that Fastify refuses before any hook, an undecodable path or a parameter past its length, has its connection closed once its answer is out", async () => {
    const dm = await signedIn(owner);
    await refusedEach(
      [
        ["an undecodable path", "GET", "/%zz?c=CANARY-ZZ"],
        ["a campaign ID of 200 letters", "GET", `/api/campaigns/${"a".repeat(200)}/live?c=CANARY-LONG`],
      ],
      400,
      dm.cookie,
    );
  });

  test("leaves no line holding a URL it sent, and the app closes in time", async () => {
    assert.doesNotMatch(JSON.stringify(log.entries()), /CANARY/);
    const closing = app!;
    app = null;
    await closedWithin(closing, 10_000);
  });
});
