import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { CLOSE } from "#shared/live/limits.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { holdStartupLock, STARTUP_LOCK_HELD } from "../db.ts";
import { openSocket, signedIn, until } from "../fixtures/live.ts";
import { ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testSettings } from "../itesting.ts";

/**
 * The startup lock (docs/design/m5-coediting.md, section 6, rule 2,
 * D-261222-145, section 12's Upgrade row): one server a database, a second
 * waiting and then refusing to start, and a server whose lock's
 * connection dies closing every socket `1012` and exiting, so the next
 * process starts with the lock.
 */

const MAIN = fileURLToPath(new URL("../main.ts", import.meta.url));

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let imageDir: string;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  imageDir = mkdtempSync(path.join(tmpdir(), "hoard-lock-images-"));
});

after(async () => {
  await owner?.end();
  await db?.drop();
  rmSync(imageDir, { recursive: true, force: true });
});

const lostNever = () => assert.fail("the lock was lost");

describe("the lock", () => {
  test("a second holder waits, then refuses, and takes the lock once the first lets it go", async () => {
    const settings = testSettings(db.url);
    const first = await holdStartupLock(settings, { onLost: lostNever });
    const started = Date.now();
    await assert.rejects(holdStartupLock(settings, { onLost: lostNever, waitMs: 400, pollMs: 50 }), new RegExp(STARTUP_LOCK_HELD.slice(0, 40)));
    assert.ok(Date.now() - started >= 400, "it waited first");
    const waiting = holdStartupLock(settings, { onLost: lostNever, waitMs: 5_000, pollMs: 50 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await first.release();
    const second = await waiting;
    await second.release();
  });

  test("holds one connection of its own, and tells of its loss once when that connection ends", async () => {
    const settings = testSettings(db.url);
    let lost = 0;
    const lock = await holdStartupLock(settings, { onLost: () => lost++ });
    const { rows } = await owner.query<{ pid: number }>("select pid from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())");
    assert.equal(rows.length, 1);
    await owner.query("select pg_terminate_backend($1)", [rows[0]!.pid]);
    await until("the loss", () => lost > 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(lost, 1);
    await lock.release().catch(() => undefined);
    // The lock went with its connection.
    const again = await holdStartupLock(settings, { onLost: lostNever, waitMs: 1_000, pollMs: 50 });
    await again.release();
  });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

type Booted = { child: ChildProcess; port: number; output: () => string; exited: Promise<number | null> };

async function boot(): Promise<Booted> {
  const port = await freePort();
  const child = spawn(process.execPath, [MAIN], {
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, PORT: String(port), HOST: "127.0.0.1", PUBLIC_ORIGIN: "https://hoard.example.com", IMAGE_DIR: imageDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout?.on("data", (b: Buffer) => (out += b.toString()));
  child.stderr?.on("data", (b: Buffer) => (out += b.toString()));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  return { child, port, output: () => out, exited };
}

async function healthy(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/healthz`)).ok;
  } catch {
    return false;
  }
}

describe("servers on one database", () => {
  test("a second server waits while the first runs and starts once the first stops", async () => {
    const a = await boot();
    try {
      await until("the first serves", () => healthy(a.port), 20_000);
      const b = await boot();
      try {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        assert.equal(await healthy(b.port), false, "the second does not serve while the first holds the lock");
        a.child.kill("SIGTERM");
        assert.equal(await a.exited, 0);
        await until("the second serves", () => healthy(b.port), 20_000);
      } finally {
        b.child.kill("SIGTERM");
        await b.exited;
      }
    } finally {
      a.child.kill("SIGKILL");
      await a.exited;
    }
  });

  test("a server whose lock's connection dies closes its sockets 1012 and exits 1", async () => {
    const a = await boot();
    try {
      await until("it serves", () => healthy(a.port), 20_000);
      const dm = await signedIn(owner);
      const campaign = await seedCampaign(owner, [[dm.account, "dm"]]);
      const s = await openSocket({ port: a.port, campaign, cookie: dm.cookie });
      await s.hello(dm);
      const { rows } = await owner.query<{ pid: number }>("select pid from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())");
      assert.equal(rows.length, 1, "one lock");
      await owner.query("select pg_terminate_backend($1)", [rows[0]!.pid]);
      assert.equal((await s.closed).code, CLOSE.restarting);
      assert.equal(await a.exited, 1);
      assert.match(a.output(), /startup lock lost/);
    } finally {
      a.child.kill("SIGKILL");
      await a.exited;
    }
  });
});
