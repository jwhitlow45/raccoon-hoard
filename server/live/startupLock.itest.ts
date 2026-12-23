import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { CLOSE } from "#shared/live/limits.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { DEVELOPMENT_SECRET_KEY } from "../config.ts";
import {
  appPoolConfig,
  prepareDatabase,
  startDatabase,
  STARTUP_LOCK_HELD,
  STARTUP_LOCK_KEY,
  STARTUP_LOCK_WAIT_MS,
  STARTUP_LOCKS,
  type BootLog,
  type DatabaseSettings,
  type StartStep,
  type StartupLock,
} from "../db.ts";
import { openSocket, signedIn, until } from "../fixtures/live.ts";
import { asOwner, DATABASE_URL, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testSettings, Throwaways } from "../itesting.ts";

/**
 * The startup lock (docs/design/m5-coediting.md, section 6, rule 2,
 * D-261222-145, section 12's Upgrade row): one server a database, a second
 * waiting and then refusing to start, and a server whose lock's
 * connection dies closing every socket `1012` and exiting, so the next
 * process starts with the lock.
 *
 * Its two locks (review hoard-m5a1, H-M5A1-01): a start takes the boot
 * lock, then the serving lock, before it changes anything, and its app's
 * connection takes the serving lock over while the boot lock is still
 * held. A second start beside the first at each step must change nothing,
 * neither the schema nor the app role's password, and must refuse while
 * the first serves. The admin command's schema run and the test helpers'
 * take neither lock.
 */

const MAIN = fileURLToPath(new URL("../main.ts", import.meta.url));
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const OWNER = new URL(DATABASE_URL).username;
const QUIET: BootLog = { warn: () => undefined };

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

/** Who holds one of the startup locks in a database: each holder's backend and the role it logged in as. */
async function holders(url: string, lock: keyof typeof STARTUP_LOCKS): Promise<Array<{ pid: number; role: string }>> {
  return asOwner(url, async (c) => {
    // pg_locks shows a bigint key's high half as `classid` and its low half as `objid`, with `objsubid` 1.
    const { rows } = await c.query<{ pid: number; role: string }>(
      `select l.pid, a.usename as role from pg_locks l join pg_stat_activity a using (pid)
        where l.locktype = 'advisory' and l.granted and l.objsubid = 1
          and l.database = (select oid from pg_database where datname = current_database())
          and ((l.classid::bigint << 32) | l.objid::bigint) = ${STARTUP_LOCK_KEY}`,
      [STARTUP_LOCKS[lock]],
    );
    return rows;
  });
}

/** The roles holding each lock, boot first. */
async function held(url: string): Promise<{ boot: string[]; serving: string[] }> {
  return { boot: (await holders(url, "boot")).map((h) => h.role), serving: (await holders(url, "serving")).map((h) => h.role) };
}

describe("the lock", () => {
  test("a second start waits, then refuses, and starts once the first lets go", async () => {
    const settings = testSettings(db.url);
    const first = await startDatabase(settings, QUIET, { onLost: lostNever });
    let waiting: Promise<StartupLock> | undefined;
    try {
      const started = Date.now();
      await assert.rejects(startDatabase(settings, QUIET, { onLost: lostNever, waitMs: 400, pollMs: 50 }), { message: STARTUP_LOCK_HELD });
      assert.ok(Date.now() - started >= 400, "it waited first");
      waiting = startDatabase(settings, QUIET, { onLost: lostNever, waitMs: 10_000, pollMs: 50 });
      await delay(200);
      await first.release();
      await (await waiting).release();
    } finally {
      await first.release();
      await waiting?.then((lock) => lock.release(), () => undefined);
    }
  });

  test("holds one connection of its own as the app's role once started, and tells of its loss once when that connection ends", async () => {
    const settings = testSettings(db.url);
    let lost = 0;
    const lock = await startDatabase(settings, QUIET, { onLost: () => lost++ });
    try {
      const { rows } = await owner.query<{ pid: number; role: string }>(
        "select l.pid, a.usename as role from pg_locks l join pg_stat_activity a using (pid) where l.locktype = 'advisory' and l.database = (select oid from pg_database where datname = current_database())",
      );
      assert.deepEqual(rows.map((r) => r.role), [TEST_APP_ROLE], "the serving lock alone, the boot lock gone with the owner's connection");
      await owner.query("select pg_terminate_backend($1)", [rows[0]!.pid]);
      await until("the loss", () => lost > 0);
      await delay(100);
      assert.equal(lost, 1);
    } finally {
      await lock.release().catch(() => undefined);
    }
    // The lock went with its connection.
    const again = await startDatabase(settings, QUIET, { onLost: lostNever, waitMs: 1_000, pollMs: 50 });
    await again.release();
  });

  test("a start that stops at any step leaves neither lock held", async () => {
    const steps: StartStep[] = ["boot", "both", "prepared", "handed", "serving"];
    for (const at of steps) {
      const stopping = startDatabase(testSettings(db.url), QUIET, {
        onLost: lostNever,
        step: async (s) => {
          if (s === at) throw new Error(`stopped at ${s}`);
        },
      });
      await assert.rejects(stopping, { message: `stopped at ${at}` });
      await until(`no lock left after ${at}`, async () => {
        const now = await held(db.url);
        return now.boot.length === 0 && now.serving.length === 0;
      });
    }
  });

  test("a start whose serving lock another session took in its hand-over refuses at once", async () => {
    const pause = holdAt("handed");
    const start = startDatabase(testSettings(db.url), QUIET, { onLost: lostNever, waitMs: 5_000, pollMs: 50, step: pause.step });
    const outcome = settle(start);
    const intruder = new pg.Client({ connectionString: db.url });
    await intruder.connect();
    try {
      await pause.reached(start);
      await intruder.query(`select pg_advisory_lock(${STARTUP_LOCK_KEY})`, [STARTUP_LOCKS.serving]);
      const going = Date.now();
      pause.go();
      // Let go soon after, so a start that waited for the lock here would take it.
      await delay(300);
      await intruder.query(`select pg_advisory_unlock(${STARTUP_LOCK_KEY})`, [STARTUP_LOCKS.serving]);
      await assert.rejects(start, { message: STARTUP_LOCK_HELD });
      assert.ok(outcome.at !== null && outcome.at - going < 300, "it refused without waiting");
      await until("its boot lock gone", async () => (await holders(db.url, "boot")).length === 0);
    } finally {
      pause.go();
      await start.then((lock) => lock.release(), () => undefined);
      await intruder.end();
    }
  });
});

describe("the owner's connection through the hand-over", () => {
  test("a start whose owner's connection died after it gave up the serving lock fails, and lets the serving lock go", async () => {
    const pause = holdAt("handed");
    const start = startDatabase(testSettings(db.url), QUIET, { onLost: lostNever, waitMs: 5_000, pollMs: 50, step: pause.step });
    settle(start);
    try {
      await pause.reached(start);
      // With its session gone the boot lock is gone, and another start could have taken both locks and run its schema by now.
      const [boot] = await holders(db.url, "boot");
      assert.ok(boot, "the owner's connection holds the boot lock at the hand-over");
      await asOwner(db.url, (c) => c.query("select pg_terminate_backend($1)", [boot.pid]));
      pause.go();
      await assert.rejects(start);
      await until("no lock left", async () => {
        const now = await held(db.url);
        return now.boot.length === 0 && now.serving.length === 0;
      });
    } finally {
      pause.go();
      await start.then((lock) => lock.release(), () => undefined);
    }
  });
});

/** A start's step hook that holds it at `at` until `go()`. */
function holdAt(at: StartStep | null) {
  let arrive = () => {};
  let go = () => {};
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const gone = new Promise<void>((resolve) => (go = resolve));
  return {
    step: async (s: StartStep) => {
      if (s !== at) return;
      arrive();
      await gone;
    },
    go: () => go(),
    /** Resolves once the start is held at its step, and fails if it started, or failed, without reaching it. */
    reached: (start: Promise<unknown>) =>
      Promise.race([
        arrived,
        start.then(
          () => assert.fail(`the start never reached ${at}`),
          (err: unknown) => assert.fail(`the start failed before ${at}: ${String(err)}`),
        ),
      ]),
  };
}

/** When a promise settled, null until it has, without leaving its rejection unhandled. */
function settle(p: Promise<unknown>): { at: number | null } {
  const out: { at: number | null } = { at: null };
  p.then(
    () => (out.at = Date.now()),
    () => (out.at = Date.now()),
  );
  return out;
}

/** Another SECRET_KEY, whose start would set the app role's password if it got that far. */
const OTHER_KEY = Buffer.alloc(32, 7);

/** How long the second start waits: past the step's hold, the first's remaining boot and the checks between. */
const SECOND_WAIT_MS = 8_000;

/**
 * What a start can change, read as the owner: the settings stored for the
 * role, which every schema run removes, and a hash of the role's stored
 * verifier, which a password change replaces with a new salt. The hash
 * keeps the verifier out of a failure's message.
 */
async function probe(role: string): Promise<{ stored: number; password: string | null }> {
  return asOwner(DATABASE_URL, async (c) => {
    const { rows } = await c.query<{ stored: number; password: string | null }>(
      "select (select count(*)::int from pg_db_role_setting s where s.setrole = r.oid) as stored, encode(sha256(convert_to(r.rolpassword, 'UTF8')), 'hex') as password from pg_authid r where r.rolname = $1",
      [role],
    );
    return rows[0]!;
  });
}

/** A setting stored for the role in the test's database, the mark the next schema run removes. */
async function plant(url: string, role: string): Promise<void> {
  await asOwner(url, (c) => c.query(`alter role ${role} in database ${new URL(url).pathname.slice(1)} set work_mem = '4MB'`));
}

/** Null when the app's role logs in with these settings, else the error's code. */
async function loginCode(settings: DatabaseSettings): Promise<string | null> {
  const client = new pg.Client(appPoolConfig(settings));
  client.on("error", () => undefined);
  try {
    await client.connect();
    return null;
  } catch (err) {
    return String((err as { code?: unknown }).code);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Each step of the first start, and the locks it holds there, boot then serving, by role. */
const STEPS: Array<{ at: StartStep | "served"; words: string; locks: (role: string) => { boot: string[]; serving: string[] } }> = [
  { at: "boot", words: "holds the boot lock alone", locks: () => ({ boot: [OWNER], serving: [] }) },
  { at: "both", words: "holds both locks, before its schema run", locks: () => ({ boot: [OWNER], serving: [OWNER] }) },
  { at: "prepared", words: "holds both locks, after its schema run and password check", locks: () => ({ boot: [OWNER], serving: [OWNER] }) },
  { at: "handed", words: "gave up the owner's serving lock and still holds the boot lock", locks: () => ({ boot: [OWNER], serving: [] }) },
  { at: "serving", words: "holds the boot lock and its app's connection holds the serving lock", locks: (role) => ({ boot: [OWNER], serving: [role] }) },
  { at: "served", words: "serves, its boot lock gone", locks: (role) => ({ boot: [], serving: [role] }) },
];

describe("a second start beside a first at each step", () => {
  for (const { at, words, locks } of STEPS) {
    test(`changes nothing while the first ${words}, and refuses while the first serves`, { timeout: 60_000 }, async () => {
      const throwaways = new Throwaways();
      const pause = holdAt(at === "served" ? null : at);
      let firstStart: Promise<StartupLock> | undefined;
      let secondStart: Promise<StartupLock> | undefined;
      try {
        const scratch = await throwaways.database();
        const role = throwaways.role();
        const settings = (secretKey: Buffer): DatabaseSettings => ({ DATABASE_URL: scratch.url, appRole: role, secretKey });
        // The role as an earlier start left it, logging in with the first's key.
        await prepareDatabase(settings(DEVELOPMENT_SECRET_KEY), QUIET);
        firstStart = startDatabase(settings(DEVELOPMENT_SECRET_KEY), QUIET, { onLost: lostNever, step: pause.step });
        if (at === "served") await firstStart;
        else await pause.reached(firstStart);
        assert.deepEqual(await held(scratch.url), locks(role), "the first holds what its step says");
        const firstBoot = (await holders(scratch.url, "boot")).map((h) => h.pid);

        await plant(scratch.url, role);
        const untouched = await probe(role);
        assert.equal(untouched.stored, 1);
        const warnings: string[] = [];
        secondStart = startDatabase(settings(OTHER_KEY), { warn: (_fields, msg) => warnings.push(msg) }, { onLost: lostNever, waitMs: SECOND_WAIT_MS, pollMs: 50 });
        const outcome = settle(secondStart);
        await delay(1_000);
        assert.deepEqual(await probe(role), untouched, "the second ran no schema and set no password");
        assert.equal(outcome.at, null, "the second still waits");

        pause.go();
        const first = await firstStart;
        // A first held before its schema run removes the mark when it goes on, so it is stored again.
        if (at === "boot" || at === "both") await plant(scratch.url, role);
        await until("the second passes the boot lock", async () => (await holders(scratch.url, "boot")).some((h) => !firstBoot.includes(h.pid)), 10_000);
        assert.deepEqual(await probe(role), untouched, "the second ran no schema and set no password");
        assert.equal(outcome.at, null, "the second waits for the serving lock");

        await assert.rejects(secondStart, { message: STARTUP_LOCK_HELD });
        assert.deepEqual(await probe(role), untouched, "the refused start changed nothing");
        assert.deepEqual(warnings, []);
        // The first serves on: its app's connection holds the serving lock, and its key still logs in.
        assert.deepEqual(await held(scratch.url), { boot: [], serving: [role] });
        assert.equal(await loginCode(settings(DEVELOPMENT_SECRET_KEY)), null);
        await first.release();
      } finally {
        pause.go();
        await firstStart?.then((lock) => lock.release().catch(() => undefined), () => undefined);
        await secondStart?.then((lock) => lock.release(), () => undefined);
        await throwaways.cleanup();
      }
    });
  }
});

const run = promisify(execFile);

describe("schema runs outside the server's start", () => {
  test("the admin command's and the test helpers' wait for neither lock beside a serving server", { timeout: 60_000 }, async () => {
    const throwaways = new Throwaways();
    let first: StartupLock | undefined;
    try {
      const scratch = await throwaways.database();
      const role = throwaways.role();
      const settings: DatabaseSettings = { DATABASE_URL: scratch.url, appRole: role, secretKey: DEVELOPMENT_SECRET_KEY };
      first = await startDatabase(settings, QUIET, { onLost: lostNever });
      await plant(scratch.url, role);
      const started = Date.now();
      const env = { PATH: process.env.PATH ?? "", NODE_ENV: "development", DATABASE_URL: scratch.url, DATABASE_APP_ROLE: role, PUBLIC_ORIGIN: "https://hoard.example.com" };
      const { stdout, stderr } = await run(process.execPath, ["server/admin.ts", "invites"], { cwd: ROOT, env });
      assert.equal(stdout, "No sign-up invites work now.\n");
      assert.match(stderr, /schema warning/);
      assert.equal((await probe(role)).stored, 0, "the command's schema ran");
      await plant(scratch.url, role);
      await prepareDatabase(settings, QUIET);
      assert.equal((await probe(role)).stored, 0, "the helpers' schema ran");
      assert.ok(Date.now() - started < STARTUP_LOCK_WAIT_MS, "neither waited out the lock");
      assert.deepEqual(await held(scratch.url), { boot: [], serving: [role] }, "the server holds its lock throughout");
    } finally {
      await first?.release();
      await throwaways.cleanup();
    }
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
