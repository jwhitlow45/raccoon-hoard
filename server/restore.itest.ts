import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { sha256 } from "#core/server/tokens.ts";
import { buildApp } from "./app.ts";
import { seedCampaign, seedInvite } from "./campaigns/fixtures.ts";
import { loadConfig } from "./config.ts";
import { prepareDatabase, runSchemaOn, STARTUP_LOCK_HELD, STARTUP_LOCK_KEY, STARTUP_LOCK_WAIT_MS, STARTUP_LOCKS, tryServingLock } from "./db.ts";
import { PIPELINE } from "./images/budget.ts";
import { deletedAccountsFile, restorePendingFile, storedImagePaths, trashedCampaignFolder } from "./images/paths.ts";
import { trashDay } from "./images/trash.ts";
import { accountWithPassword, freshIp, insertAccount, insertImage, insertPage, insertSecret, ownerPool, pageSession, prepareTestDatabase, refusalOf, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool, testSettings } from "./itesting.ts";
import {
  ChoiceRefused,
  ChoicesNeeded,
  finishRestore,
  readDeletedAccounts,
  recordDeletedAccount,
  RESTORE_IMAGES_ALL_BACK,
  RESTORE_IMAGES_INCOMPLETE,
  RESTORE_LOCK_LOST,
  RESTORE_NOT_AT_END,
  RESTORE_RECORD_GONE,
  RESTORE_UNFINISHED,
  RestoreRefused,
  type OrphanedCampaign,
  type RestoreChoice,
} from "./restore.ts";
import { LogCapture } from "./testing.ts";

/**
 * The restore's records and finish-restore (docs/design/m4b-images.md,
 * section 5.10 and Appendix J, section 12's Backups row): the record of
 * deleted accounts its trigger and the app keep, the server refusing to
 * start mid-restore, and finish-restore's steps, in process and through
 * the admin command as the owner runs it. A restore is staged here as the
 * restore service leaves one: the dump's rows back, its marks set and the
 * deleted accounts' IDs in the records. docker/backup-images.sh itself runs
 * in server/backup.itest.ts.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const PASSWORD = "otter-lantern-maple-harbor-kettle";
const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const ORIGIN = "https://hoard.example.com";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let dir: string;
const hasher = new TestHasher();
const log = new LogCapture();

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  dir = mkdtempSync(path.join(tmpdir(), "hoard-restore-"));
  app = await buildApp({ config: config(), pool, log, dist: null, hasher });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function config() {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, IMAGE_DIR: dir });
}

type Run = { stdout: string; stderr: string; code: number };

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

/** The admin command as the owner runs it, with a piped stdin, so no terminal, and the test's own IMAGE_DIR. */
function admin(args: string[], input = "", settings: Record<string, string> = {}): Promise<Run> {
  const env = { PATH: process.env.PATH ?? "", NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, PUBLIC_ORIGIN: ORIGIN, IMAGE_DIR: dir, ...settings };
  const child = spawn(process.execPath, ["server/admin.ts", ...args], { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (b: Buffer) => (stdout += b.toString("utf8")));
  child.stderr.on("data", (b: Buffer) => (stderr += b.toString("utf8")));
  child.stdin.end(input);
  return new Promise((resolve) => child.on("close", (code) => resolve({ stdout, stderr, code: code ?? -1 })));
}

/** The stderr lines that are JSON, as the server's log writes them. */
function records(stderr: string): Record<string, unknown>[] {
  return stderr
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const { rows } = await owner.query<{ n: number }>(`select count(*)::int as n from (${sql}) as q`, values);
  return rows[0]?.n ?? 0;
}

const recorded = async (id: string) => (await count("select 1 from deleted_accounts where id = $1", [id])) === 1;
const exists = async (id: string) => (await count("select 1 from users where id = $1", [id])) === 1;
const fileIds = () => (existsSync(deletedAccountsFile(dir)) ? readFileSync(deletedAccountsFile(dir), "utf8").split("\n").filter(Boolean) : []);

type Who = { id: string; email: string; cookie: string };

async function signedIn(displayName = "Test account"): Promise<Who> {
  const email = `restore-${randomUUID().slice(0, 8)}@example.com`;
  const id = await accountWithPassword(pool, hasher, { email, password: PASSWORD, displayName });
  const res = await app.inject({ method: "POST", url: "/api/sign-in", remoteAddress: freshIp(), headers: SAME_ORIGIN, payload: JSON.stringify({ email, password: PASSWORD }) });
  assert.equal(res.statusCode, 200, res.body);
  return { id, email, cookie: res.cookies.find((c) => c.name === "hoard")!.value };
}

/** The account's row as a dump taken before its deletion holds it, put back as a restore would. */
async function restoreRow(who: { id: string; email: string }, displayName = "Test account"): Promise<void> {
  await owner.query("insert into users (id, email, display_name, password_hash) values ($1, $2, $3, 'not-a-hash')", [who.id, who.email, displayName]);
}

/**
 * What the restore service leaves once it reached its end: the file mark,
 * holding that end, the row, and the image volume's deleted-accounts file,
 * which it always writes, empty when no account was deleted.
 */
async function markPending(): Promise<void> {
  if (!existsSync(deletedAccountsFile(dir))) writeFileSync(deletedAccountsFile(dir), "");
  writeFileSync(restorePendingFile(dir), "restored\n");
  await owner.query("insert into restore_pending default values on conflict do nothing");
}

async function pendingNow(): Promise<{ row: boolean; file: boolean }> {
  return { row: (await count("select 1 from restore_pending")) === 1, file: existsSync(restorePendingFile(dir)) };
}

/**
 * The backend holding the serving lock, found by its key, since the schema
 * run holds an advisory lock of its own. pg_locks shows a bigint key's high
 * half as `classid` and its low half as `objid`, with `objsubid` 1.
 */
async function servingHolder(): Promise<number | null> {
  const { rows } = await owner.query<{ pid: number }>(
    `select l.pid from pg_locks l
      where l.locktype = 'advisory' and l.granted and l.objsubid = 1
        and l.database = (select oid from pg_database where datname = current_database())
        and ((l.classid::bigint << 32) | l.objid::bigint) = ${STARTUP_LOCK_KEY}`,
    [STARTUP_LOCKS.serving],
  );
  return rows.length === 1 ? rows[0]!.pid : null;
}

/** Every staged restore starts from records of its own: the file and the table hold only what the test puts there. */
async function clearRecords(): Promise<void> {
  rmSync(deletedAccountsFile(dir), { force: true });
  rmSync(restorePendingFile(dir), { force: true });
  await owner.query("delete from deleted_accounts");
  await owner.query("delete from restore_pending");
}

/** `read`'s first answer that is not null, asked every 50 ms for up to 30 seconds. */
async function waitForValue<T>(read: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error("no value within 30 seconds");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const moved: string[][] = [];
const cleanup = { afterDeletion: async (ids: readonly string[]) => void moved.push([...ids]), missingFiles: async () => 0 };

function finishing(choices: ReadonlyMap<string, RestoreChoice> = new Map(), ask: ((c: OrphanedCampaign) => Promise<RestoreChoice>) | null = null) {
  return finishRestore({ pool: owner, dir, schema: () => runSchemaOn(owner, TEST_APP_ROLE), choices, ask, cleanup });
}

describe("the record of deleted accounts (docs/design/m4b-images.md, section 5.10)", () => {
  test("Delete account and the admin command each record the account's ID in deleted_accounts and in the image volume's file, and a refused deletion records nothing", async () => {
    await clearRecords();
    const self = await signedIn();
    const sole = await signedIn();
    await seedCampaign(owner, [[sole.id, "dm"], [self.id, "player"]]);
    const refused = await app.inject({ method: "DELETE", url: "/api/account", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, cookie: `hoard=${sole.cookie}`, ...(await pageSession(pool, sole.cookie)) }, payload: JSON.stringify({ password: PASSWORD }) });
    assert.equal(refused.statusCode, 409, "the only DM is refused");
    assert.equal(await recorded(sole.id), false);
    assert.deepEqual(fileIds(), []);

    const res = await app.inject({ method: "DELETE", url: "/api/account", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, cookie: `hoard=${self.cookie}`, ...(await pageSession(pool, self.cookie)) }, payload: JSON.stringify({ password: PASSWORD }) });
    assert.equal(res.statusCode, 204, res.body);
    assert.equal(await recorded(self.id), true, "the trigger recorded it");
    assert.deepEqual(fileIds(), [self.id], "and the app appended it once the deletion committed");

    const byOwner = { id: await insertAccount(owner), email: "" };
    byOwner.email = (await owner.query<{ email: string }>("select email from users where id = $1", [byOwner.id])).rows[0]!.email;
    const out = await admin(["delete-account", byOwner.email], `${byOwner.email}\n`);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(await recorded(byOwner.id), true);
    assert.deepEqual(fileIds(), [self.id, byOwner.id]);
    const mode = statSync(deletedAccountsFile(dir)).mode & 0o777;
    assert.equal(mode, 0o600, "the file is its user's alone");
  });

  test("a file that can't be written leaves the deletion done, writing a line at warn with the account's ID alone", async () => {
    const other = mkdtempSync(path.join(tmpdir(), "hoard-restore-missing-"));
    rmSync(other, { recursive: true });
    const lines = new LogCapture();
    const elsewhere = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, IMAGE_DIR: other }), pool, log: lines, dist: null, hasher });
    try {
      // The folder the app made at its start goes, as a volume that came loose would.
      rmSync(other, { recursive: true, force: true });
      const who = await signedIn();
      const res = await elsewhere.inject({ method: "DELETE", url: "/api/account", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, cookie: `hoard=${who.cookie}`, ...(await pageSession(pool, who.cookie)) }, payload: JSON.stringify({ password: PASSWORD }) });
      assert.equal(res.statusCode, 204);
      assert.equal(await exists(who.id), false);
      assert.equal(await recorded(who.id), true);
      const line = lines.entries().find((l) => l.msg === "deleted account not recorded");
      assert.deepEqual(line && { level: line.level, accountId: line.accountId, code: line.code }, { level: 40, accountId: who.id, code: "ENOENT" });
      assert.ok(!lines.text.includes(other), "no line names the folder");
    } finally {
      await elsewhere.close();
      rmSync(other, { recursive: true, force: true });
    }
  });

  test("an append after a write cut short starts a new line, and a line that is only the start of an ID is left out with a warning rather than refusing the file (M4B6-OPUS-04)", async () => {
    await clearRecords();
    const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
    // A full disk cut an append short: the start of an ID and no newline.
    writeFileSync(deletedAccountsFile(dir), `${first}\n${second.slice(0, 13)}`);
    await recordDeletedAccount(dir, third);
    assert.equal(readFileSync(deletedAccountsFile(dir), "utf8"), `${first}\n${second.slice(0, 13)}\n${third}\n`);
    assert.deepEqual(await readDeletedAccounts(dir), { ids: [first, third], torn: 1 });
    // A whole ID that lost only its newline is an ID.
    writeFileSync(deletedAccountsFile(dir), `${first}\n${second}`);
    await recordDeletedAccount(dir, third);
    assert.deepEqual(await readDeletedAccounts(dir), { ids: [first, second, third], torn: 0 });

    // Another appender's write, cut short, lands between this one's open and its write (B6-ASTRA-08).
    const cut = second.slice(0, 13);
    writeFileSync(deletedAccountsFile(dir), `${first}\n`);
    const racing = (async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      const write = handle.write.bind(handle);
      handle.write = (async (...w: unknown[]) => {
        appendFileSync(deletedAccountsFile(dir), cut);
        return (write as (...a: unknown[]) => Promise<unknown>)(...w);
      }) as typeof handle.write;
      return handle;
    }) as typeof open;
    await recordDeletedAccount(dir, third, racing);
    assert.equal(readFileSync(deletedAccountsFile(dir), "utf8"), `${first}\n${cut}\n${third}\n`, "its ID on a line of its own");
    assert.deepEqual(await readDeletedAccounts(dir), { ids: [first, third], torn: 1 });
    // And many at once.
    const many = Array.from({ length: 20 }, () => randomUUID());
    await Promise.all(many.map((id) => recordDeletedAccount(dir, id)));
    assert.deepEqual((await readDeletedAccounts(dir))?.ids.sort(), [first, third, ...many].sort());

    // A file written before every append began with a newline can hold the start of an ID, or a whole one, with an ID glued after it (M4B6-OPUS-13).
    writeFileSync(deletedAccountsFile(dir), `${cut}${third}\n${first}${second}\n`);
    assert.deepEqual(await readDeletedAccounts(dir), { ids: [third, first, second], torn: 1 });
    writeFileSync(deletedAccountsFile(dir), `${first}${second.slice(0, 20)}\n`);
    await assert.rejects(readDeletedAccounts(dir), RestoreRefused, "an ID followed by part of one is no line a write leaves");

    // finish-restore deletes again each whole ID, and writes a line at warn for the start it left out.
    await clearRecords();
    const gone = await insertAccount(owner);
    writeFileSync(deletedAccountsFile(dir), `${gone}\n${randomUUID().slice(0, 20)}\n`);
    await markPending();
    const out = await admin(["finish-restore"]);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(await exists(gone), false);
    assert.deepEqual(
      records(out.stderr).filter((r) => r.msg === "deleted accounts file torn").map(({ level, file, lines }) => ({ level, file, lines })),
      [{ level: 40, file: "deleted-accounts", lines: 1 }],
    );
  });

  test("the app's role can neither read nor write the record or the restore's mark", async () => {
    const id = await insertAccount(owner);
    for (const sql of [
      "select * from deleted_accounts",
      `insert into deleted_accounts (id) values ('${id}')`,
      "delete from deleted_accounts",
      "update deleted_accounts set deleted_at = now()",
      "select * from restore_pending",
      "insert into restore_pending default values",
      "delete from restore_pending",
    ]) {
      const err = await pool.query(sql).then(
        () => null,
        (e: unknown) => e,
      );
      assert.equal(refusalOf(err), "no privilege", sql);
    }
  });

  test("hoard_account_gone() attached to a copy of another table is refused, and on users it records the ID once", async () => {
    const client = await owner.connect();
    try {
      await client.query("begin");
      await client.query("create temp table spoof (like users including defaults)");
      await client.query("create trigger spoof_gone after delete on spoof for each row execute function hoard_account_gone()");
      const id = randomUUID();
      await client.query("insert into spoof (id, email, display_name, password_hash) values ($1, $2, 'Spoof', 'x')", [id, `${id}@example.com`]);
      await assert.rejects(client.query("delete from spoof"), (err: { code?: string; message?: string }) => err.code === "42501" && /runs only as the trigger on users/.test(err.message ?? ""));
    } finally {
      await client.query("rollback");
      client.release();
    }
    const id = await insertAccount(owner);
    await owner.query("insert into deleted_accounts (id) values ($1)", [id]);
    await owner.query("delete from users where id = $1", [id]);
    assert.equal(await count("select 1 from deleted_accounts where id = $1", [id]), 1, "a second record of one ID adds nothing");
  });
});

describe("the server's start mid-restore (Appendix J, step 3)", () => {
  test("refuses while restore_pending holds a row or the file is there, before the schema runs, and starts once both are gone", async () => {
    await clearRecords();
    const settings = { ...testSettings(db.url), IMAGE_DIR: dir };
    // A function the schema makes, gone, shows whether the schema ran.
    const probe = "drop function hoard_campaign_rows(uuid[])";
    const schemaRan = async () => (await count("select 1 from pg_proc where proname = 'hoard_campaign_rows'")) === 1;

    await owner.query("insert into restore_pending default values");
    await owner.query(probe);
    await assert.rejects(prepareDatabase(settings, { warn: () => undefined }), { message: RESTORE_UNFINISHED });
    assert.equal(await schemaRan(), false, "the row stops the start before the schema runs");
    await owner.query("delete from restore_pending");

    writeFileSync(restorePendingFile(dir), "");
    await assert.rejects(prepareDatabase(settings, { warn: () => undefined }), { message: RESTORE_UNFINISHED });
    assert.equal(await schemaRan(), false, "and so does the file alone");
    rmSync(restorePendingFile(dir));

    await prepareDatabase(settings, { warn: () => undefined });
    assert.equal(await schemaRan(), true);
  });

  test("a database that lost its tables to a restore still refuses on the row the restore made, and one older than the table does not", async () => {
    const scratch = await scratchDatabase();
    const scratchOwner = ownerPool(scratch.url);
    try {
      await assert.doesNotReject(prepareDatabase({ ...testSettings(scratch.url), IMAGE_DIR: dir }, { warn: () => undefined }), "no table, no file: it starts");
      await scratchOwner.query("drop table restore_pending");
      await scratchOwner.query("create table if not exists public.restore_pending (one boolean primary key default true check (one), started_at timestamptz not null default now()); insert into public.restore_pending default values on conflict do nothing");
      await assert.rejects(prepareDatabase({ ...testSettings(scratch.url), IMAGE_DIR: dir }, { warn: () => undefined }), { message: RESTORE_UNFINISHED });
    } finally {
      await scratchOwner.end();
      await scratch.drop();
    }
  });

  test("the real server stops its boot with the words that name finish-restore", async () => {
    await clearRecords();
    writeFileSync(restorePendingFile(dir), "");
    try {
      const child = spawn(process.execPath, [MAIN], {
        env: { PATH: process.env.PATH ?? "", NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, PORT: String(await freePort()), IMAGE_DIR: dir },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (b: Buffer) => (stderr += b.toString("utf8")));
      // A server that started anyway would listen until stopped.
      const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      const code = await new Promise<number>((resolve) => child.on("close", (c) => resolve(c ?? -1)));
      clearTimeout(timer);
      assert.equal(code, 1);
      const line = JSON.parse(stderr.trim().split("\n").at(-1)!) as { msg: string; err: { message: string } };
      assert.equal(line.msg, "boot failed");
      assert.equal(line.err.message, RESTORE_UNFINISHED);
      assert.match(RESTORE_UNFINISHED, /node server\/admin\.ts finish-restore/);
    } finally {
      rmSync(restorePendingFile(dir), { force: true });
    }
  });
});

describe("finish-restore (Appendix J)", () => {
  test("with no restore pending does nothing, in process and through the admin command", async () => {
    await clearRecords();
    const who = await signedIn();
    const invite = await seedInvite(owner, await seedCampaign(owner, [[who.id, "dm"]]), who.id);
    assert.equal(await finishing(), null);
    const out = await admin(["finish-restore"]);
    assert.equal(out.code, 2);
    assert.equal(out.stderr, "No restore is waiting to be finished, so nothing changed.\n");
    assert.equal(await count("select 1 from auth_sessions where user_id = $1", [who.id]), 1, "no session was deleted");
    assert.equal(await count("select 1 from campaign_invites where id = $1 and revoked_at is null", [invite.id]), 1, "no invite was revoked");
  });

  test("deletes every session and unspent email link and revokes every invite, so an invite revoked after the dump does not join", async () => {
    await clearRecords();
    const dm = await signedIn();
    const campaign = await seedCampaign(owner, [[dm.id, "dm"]]);
    // Revoked after the dump, so the dump holds it working, as the restore put it back.
    const invite = await seedInvite(owner, campaign, dm.id, { code: false });
    const signupToken = randomUUID();
    await owner.query("insert into signup_invites (id, token_hash, max_uses, expires_at) values ($1, $2, 1, now() + interval '1 day')", [randomUUID(), sha256(signupToken)]);
    await owner.query("insert into email_tokens (token_hash, purpose, email, user_id, expires_at) values ($1, 'confirm', $2, $3, now() + interval '1 day')", [sha256(randomUUID()), dm.email, dm.id]);
    await owner.query("insert into email_tokens (token_hash, purpose, email, user_id, expires_at, used_at) values ($1, 'confirm', $2, $3, now() + interval '1 day', now())", [sha256(randomUUID()), dm.email, dm.id]);
    await markPending();

    const done = await finishing();
    assert.ok(done);
    assert.equal(await count("select 1 from auth_sessions"), 0);
    assert.equal(await count("select 1 from email_tokens where used_at is null"), 0);
    assert.equal(await count("select 1 from email_tokens where used_at is not null and user_id = $1", [dm.id]), 1, "a spent link stays, as before");
    assert.equal(await count("select 1 from campaign_invites where revoked_at is null"), 0);
    assert.equal(await count("select 1 from signup_invites where revoked_at is null"), 0);
    assert.ok(done.sessions >= 1 && done.links >= 1 && done.campaignInvites >= 1 && done.signupInvites >= 1);
    assert.deepEqual(await pendingNow(), { row: false, file: false });

    const joiner = await signedIn();
    const join = await app.inject({ method: "POST", url: "/api/campaign-invites/join", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, cookie: `hoard=${joiner.cookie}`, ...(await pageSession(pool, joiner.cookie)) }, payload: JSON.stringify({ invite: invite.token, campaignId: campaign }) });
    assert.equal(join.statusCode, 410, join.body);
    assert.equal(await count("select 1 from campaign_members where campaign_id = $1 and account_id = $2", [campaign, joiner.id]), 0);
  });

  test("deletes again accounts deleted after the dump through Delete account and the admin command, read from deleted_accounts alone and from the volume's file alone", async () => {
    await clearRecords();
    const self = await signedIn();
    const res = await app.inject({ method: "DELETE", url: "/api/account", remoteAddress: freshIp(), headers: { ...SAME_ORIGIN, cookie: `hoard=${self.cookie}`, ...(await pageSession(pool, self.cookie)) }, payload: JSON.stringify({ password: PASSWORD }) });
    assert.equal(res.statusCode, 204);
    const byOwner = await signedIn();
    assert.equal((await admin(["delete-account", byOwner.email], `${byOwner.email}\n`)).code, 0);
    assert.deepEqual(fileIds(), [self.id, byOwner.id]);

    // The dump's moment: both accounts back, each with a link to its address and a campaign it played in.
    await restoreRow(self);
    await restoreRow(byOwner);
    const keeper = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[keeper, "dm"], [self.id, "player"], [byOwner.id, "viewer"]]);
    for (const who of [self, byOwner]) {
      await owner.query("insert into email_tokens (token_hash, purpose, email, expires_at, used_at) values ($1, 'signup', $2, now() + interval '1 day', now())", [sha256(randomUUID()), who.email]);
    }
    // Each record alone: the self-service deletion in the table only, the owner's in the file only.
    await owner.query("delete from deleted_accounts where id = $1", [byOwner.id]);
    writeFileSync(deletedAccountsFile(dir), `${byOwner.id}\n`);
    assert.equal(await recorded(self.id), true);
    await markPending();

    const done = await finishing();
    assert.deepEqual(done?.accounts, [self.id, byOwner.id].sort());
    assert.equal(await exists(self.id), false);
    assert.equal(await exists(byOwner.id), false);
    assert.equal(await count("select 1 from email_tokens where email = any($1)", [[self.email, byOwner.email]]), 0, "every link to their addresses, spent or not");
    assert.equal(await recorded(byOwner.id), true, "the file's ID joined the table");
    assert.deepEqual((await owner.query("select account_id from campaign_members where campaign_id = $1", [campaign])).rows, [{ account_id: keeper }]);
    assert.equal(await exists(keeper), true);
  });

  test("keeps every link to the sign-in provider but those of accounts deleted since, and says that the links are the backup's where the server has a provider", async () => {
    const provider = { OIDC_ISSUER: "https://id.example.com", OIDC_CLIENT_ID: "hoard", OIDC_PROVIDER_NAME: "Example ID" };
    const links = async () => (await owner.query<{ user_id: string }>("select user_id from sso_identities where issuer = $1", [provider.OIDC_ISSUER])).rows.map((r) => r.user_id);
    for (const settings of [provider, {}] as Record<string, string>[]) {
      await clearRecords();
      await owner.query("delete from sso_identities");
      const [kept, gone] = [await insertAccount(owner), await insertAccount(owner)];
      for (const id of [kept, gone]) await owner.query("insert into sso_identities (issuer, subject, user_id, label) values ($1, $2::text, $2::text::uuid, 'bree')", [provider.OIDC_ISSUER, id]);
      await owner.query("update users set password_hash = null where id = $1", [kept]);
      await owner.query("insert into deleted_accounts (id) values ($1)", [gone]);
      await markPending();
      const out = await admin(["finish-restore"], "", settings);
      assert.equal(out.code, 0, out.stderr);
      assert.deepEqual(await links(), [kept]);
      const said = "The accounts linked to Example ID are the backup's too, so one unlinked since is linked again. The accounts command lists them.";
      assert.equal(out.stdout.split("\n").includes(said), settings === provider);
      assert.equal(out.stdout.includes("linked"), settings === provider);
    }
  });

  test("sets every document's history and build count to null, the body's and each secret's, and keeps each state and its struct count, so a writer's first load begins a new history (docs/design/m5-coediting.md, Appendix J)", async () => {
    await clearRecords();
    const dm = await signedIn();
    const campaign = await seedCampaign(owner, [[dm.id, "dm"]]);
    const page = await insertPage(owner, { campaign, createdBy: dm.id });
    const secret = await insertSecret(owner, { campaign, page });
    const state = Buffer.from([0, 0]);
    await owner.query("update pages set body_ydoc = $2, ydoc_id = $3, ydoc_structs = 7, ydoc_build_structs = 5 where id = $1", [page, state, randomUUID()]);
    await owner.query("update page_secrets set ydoc = $3, ydoc_id = $4, ydoc_structs = 4, ydoc_build_structs = 3 where page_id = $1 and id = $2", [page, secret, state, randomUUID()]);
    await markPending();
    assert.ok(await finishing());
    const body = await owner.query("select body_ydoc, ydoc_id, ydoc_structs, ydoc_build_structs from pages where id = $1", [page]);
    assert.deepEqual(body.rows[0], { body_ydoc: state, ydoc_id: null, ydoc_structs: 7, ydoc_build_structs: null });
    const kept = await owner.query("select ydoc, ydoc_id, ydoc_structs, ydoc_build_structs from page_secrets where page_id = $1 and id = $2", [page, secret]);
    assert.deepEqual(kept.rows[0], { ydoc: state, ydoc_id: null, ydoc_structs: 4, ydoc_build_structs: null });
  });

  test("deletes its accounts and campaigns with the schema run's limit, not the pool's limit a query, since one account's delete rewrites every campaign it was in (LEAVE-AT-CAPS)", async () => {
    await clearRecords();
    const gone = await insertAccount(owner);
    const lone = await insertAccount(owner);
    const alone = await seedCampaign(owner, [[lone, "dm"]], { name: "Lone" });
    await owner.query("insert into deleted_accounts (id) values ($1), ($2)", [gone, lone]);
    await markPending();
    // Each delete outlasts the limit a query of the pool below, slowed by a trigger of the test's.
    await owner.query(`create function restore_slowly() returns trigger language plpgsql as $$ begin perform pg_sleep(1.6); return old; end $$;
                       create trigger restore_slowly before delete on users for each row execute function restore_slowly();
                       create trigger restore_slowly before delete on campaigns for each row execute function restore_slowly();`);
    const short = ownerPool(db.url, { query_timeout: 1_200 });
    try {
      const done = await finishRestore({ pool: short, dir, schema: async () => {}, choices: new Map(), ask: null, cleanup });
      assert.deepEqual(done?.accounts, [gone, lone].sort());
      assert.deepEqual(done?.deleted.map((c) => c.id), [alone]);
    } finally {
      await short.end();
      await owner.query("drop function restore_slowly() cascade");
    }
  });

  test("deletes, without asking, a campaign whose only DMs those accounts were and that has no other member, and moves its files once it commits", async () => {
    await clearRecords();
    moved.length = 0;
    const gone = await insertAccount(owner);
    const alone = await seedCampaign(owner, [[gone, "dm"]], { name: "Lone" });
    const image = await insertImage(owner, { campaign: alone });
    await owner.query("insert into deleted_accounts (id) values ($1)", [gone]);
    await markPending();
    const done = await finishing(new Map(), async () => assert.fail("nothing to ask"));
    assert.deepEqual(done?.deleted, [{ id: alone, name: "Lone", chosen: false }]);
    assert.equal(await count("select 1 from campaigns where id = $1", [alone]), 0);
    assert.equal(await exists(gone), false);
    assert.equal(await count("select 1 from assets where id = $1", [image]), 0);
    assert.ok(moved.at(-1)?.includes(alone), "the mover runs for the queue the deletion filled");
  });

  test("keeps a campaign whose DM handed it over and then deleted the account after the dump, once the operator names the later DM, asked at a terminal or with --hand", async () => {
    for (const how of ["ask", "flag", "admin"] as const) {
      await clearRecords();
      const first = await insertAccount(owner, { displayName: "Bree" });
      const later = await insertAccount(owner, { displayName: "Cai" });
      // The dump's moment: Bree the only DM, Cai a Player. Since then Bree handed it to Cai and deleted her account.
      const campaign = await seedCampaign(owner, [[first, "dm"], [later, "player"]], { name: "Driftwood" });
      await owner.query("insert into deleted_accounts (id) values ($1)", [first]);
      await markPending();
      if (how === "admin") {
        const out = await admin(["finish-restore", "--hand", `${campaign.toUpperCase()}=${later}`]);
        assert.equal(out.code, 0, out.stderr);
        assert.match(out.stdout, new RegExp(`^Made ${later} a DM of the campaign ${campaign}, Driftwood\\.$`, "m"));
        assert.match(out.stdout, /The restore is finished\. Start the server: docker compose -f docker-compose\.server\.yml up -d\n$/);
        assert.deepEqual(
          records(out.stderr).filter((r) => r.msg === "restore finished").map(({ accounts, campaignsHanded, campaignsDeleted }) => ({ accounts, campaignsHanded, campaignsDeleted })),
          [{ accounts: 1, campaignsHanded: [campaign], campaignsDeleted: [] }],
        );
      } else {
        const asked: OrphanedCampaign[] = [];
        const done = await finishing(
          how === "flag" ? new Map([[campaign, { kind: "hand", to: later }]]) : new Map(),
          how === "ask"
            ? async (c) => {
                asked.push(c);
                return { kind: "hand", to: later };
              }
            : null,
        );
        assert.deepEqual(done?.handed, [{ id: campaign, name: "Driftwood", to: later }]);
        if (how === "ask") {
          assert.deepEqual(asked, [
            {
              id: campaign,
              name: "Driftwood",
              members: [
                { accountId: first, displayName: "Bree", role: "dm", deleted: true },
                { accountId: later, displayName: "Cai", role: "player", deleted: false },
              ],
            },
          ]);
        }
      }
      assert.deepEqual((await owner.query("select account_id, role from campaign_members where campaign_id = $1", [campaign])).rows, [{ account_id: later, role: "dm" }]);
      assert.equal(await exists(first), false);
      assert.deepEqual(await pendingNow(), { row: false, file: false }, how);
    }
  });

  test("--delete deletes such a campaign as the operator chose", async () => {
    await clearRecords();
    const first = await insertAccount(owner);
    const other = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[first, "dm"], [other, "viewer"]], { name: "Saltmere" });
    await owner.query("insert into deleted_accounts (id) values ($1)", [first]);
    await markPending();
    const out = await admin(["finish-restore", "--delete", campaign]);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, new RegExp(`^Deleted the campaign ${campaign}, Saltmere, as you chose\\.$`, "m"));
    assert.equal(await count("select 1 from campaigns where id = $1", [campaign]), 0);
    assert.equal(await exists(other), true, "its other member keeps the account");
  });

  test("with no terminal and no choice, prints each such campaign with its members, escaped, deletes nothing and stops", async () => {
    await clearRecords();
    const who = await signedIn();
    const first = await insertAccount(owner, { displayName: "Bree\u001b[2J" });
    const later = await insertAccount(owner, { displayName: "Cai" });
    const campaign = await seedCampaign(owner, [[first, "dm"], [later, "player"]], { name: "Drift\u001b]0;wood\u0007" });
    const lone = await insertAccount(owner);
    const alone = await seedCampaign(owner, [[lone, "dm"]]);
    await owner.query("insert into deleted_accounts (id) values ($1), ($2)", [first, lone]);
    await markPending();

    const out = await admin(["finish-restore"]);
    assert.equal(out.code, 2);
    assert.equal(
      out.stdout,
      "Each campaign below lost every DM it had at the backup to an account deleted since, and has other members. Choose for each: delete it, or make one of its members its DM.\n\n" +
        `${campaign}  Drift\\u{1b}]0;wood\\u{7}\n` +
        `  ${first}  dm  Bree\\u{1b}[2J  (deleted since the backup)\n` +
        `  ${later}  player  Cai\n`,
    );
    assert.equal(out.stderr, "The campaign above needs a choice, so nothing changed. Run finish-restore again with --delete <campaign> or --hand <campaign>=<account> for each.\n");
    assert.equal(await count("select 1 from auth_sessions where user_id = $1", [who.id]), 1, "no session was deleted");
    assert.equal(await count("select 1 from campaigns where id = any($1)", [[campaign, alone]]), 2, "not even the campaign it needs no choice for");
    assert.equal(await exists(first), true);
    assert.deepEqual(await pendingNow(), { row: true, file: true });
    await assert.rejects(finishing(), (err: unknown) => err instanceof ChoicesNeeded && err.campaigns.map((c) => c.id).join() === campaign);
  });

  test("a --hand that changes no row, an answer that is no choice, and a choice for a campaign that needs none each refuse the run with words, changing nothing", async () => {
    await clearRecords();
    const who = await signedIn();
    const first = await insertAccount(owner);
    const later = await insertAccount(owner);
    const stranger = await insertAccount(owner);
    const gone = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[first, "dm"], [later, "player"], [gone, "player"]]);
    const fine = await seedCampaign(owner, [[later, "dm"]]);
    await owner.query("insert into deleted_accounts (id) values ($1), ($2)", [first, gone]);
    await markPending();
    const unchanged = async (what: string) => {
      assert.equal(await count("select 1 from auth_sessions where user_id = $1", [who.id]), 1, what);
      assert.equal(await exists(first), true, what);
      assert.deepEqual(await pendingNow(), { row: true, file: true }, what);
    };

    for (const to of [stranger, gone]) {
      const out = await admin(["finish-restore", "--hand", `${campaign}=${to}`]);
      assert.equal(out.code, 2);
      assert.equal(
        out.stderr,
        `The account ${to} is not a member of the campaign ${campaign}, or was deleted since the backup, so nothing changed. Hand the campaign to one of the members listed for it.\n`,
      );
      await unchanged(to);
    }
    const asked = await finishing(new Map(), async () => {
      throw new ChoiceRefused("That is neither delete nor an account ID, so nothing changed.");
    }).catch((e: unknown) => e);
    assert.ok(asked instanceof ChoiceRefused);
    await unchanged("an answer that is no choice");
    const needless = await admin(["finish-restore", "--hand", `${campaign}=${later}`, "--delete", fine]);
    assert.equal(needless.code, 2);
    assert.equal(needless.stderr, `The campaign ${fine} needs no choice: no restore left it without a DM and with other members. Nothing changed.\n`);
    await unchanged("a needless choice");
  });

  test("refuses choices that are not IDs, a campaign given two, any other flag and --no-schema, before reaching the database, repeating nothing typed", async () => {
    const id = randomUUID();
    for (const [args, words] of [
      [["--delete", "Driftwood"], "--delete takes a campaign's ID."],
      [["--delete"], "--delete takes a campaign's ID."],
      [["--hand", `${id}=Cai`], "--hand takes a campaign's ID and a member's account ID, as <campaign>=<account>."],
      [["--hand", `${id}=${id}=${id}`], "--hand takes a campaign's ID and a member's account ID, as <campaign>=<account>."],
      [["--delete", id, "--hand", `${id}=${randomUUID()}`], `The campaign ${id} is given more than one choice.`],
      [["--everyone"], "finish-restore takes --delete, --hand and --images-missing."],
    ] as const) {
      const out = await admin(["finish-restore", ...args]);
      assert.equal(out.code, 2, args.join(" "));
      assert.equal(out.stderr, `${words}\n`);
    }
    const schema = await admin(["--no-schema", "finish-restore"]);
    assert.equal(schema.code, 2);
    assert.equal(schema.stderr, "finish-restore applies the schema itself, as a start does, so it takes no --no-schema.\n");
    assert.ok((await admin(["help"])).stdout.includes("  finish-restore [--delete <campaign>] [--hand <campaign>=<account>] [--images-missing]\n"));
  });

  test("refuses a deleted-accounts file with a line that is no account ID, changing nothing, and runs on the file mark alone when the row is gone", async () => {
    await clearRecords();
    const who = await signedIn();
    writeFileSync(restorePendingFile(dir), "restored\n");
    writeFileSync(deletedAccountsFile(dir), `${who.id}\nnot an id\n`);
    const out = await admin(["finish-restore"]);
    assert.equal(out.code, 1);
    assert.equal(out.stderr, "The image volume's deleted-accounts file has a line that is not an account ID, so nothing changed. It holds one account ID a line.\n");
    assert.equal(await exists(who.id), true);
    await assert.rejects(finishing(), RestoreRefused);

    // A finish-restore stopped between its commit and removing the file: the file alone, at the restore's end, is finished again.
    writeFileSync(deletedAccountsFile(dir), `${who.id}\n\n`);
    const done = await finishing();
    assert.deepEqual(done?.accounts, [who.id]);
    assert.deepEqual(await pendingNow(), { row: false, file: false });
    await assert.doesNotReject(prepareDatabase({ ...testSettings(db.url), IMAGE_DIR: dir }, { warn: () => undefined }), "the server starts again");
  });

  test("refuses at once while a server holds the serving lock, in the words of a second start's refusal, changing nothing", async () => {
    await clearRecords();
    const who = await signedIn();
    const gone = await insertAccount(owner);
    writeFileSync(deletedAccountsFile(dir), `${gone}\n`);
    await markPending();
    const server = new pg.Client({ connectionString: db.url });
    await server.connect();
    try {
      assert.equal(await tryServingLock(server), true);
      const started = Date.now();
      const out = await admin(["finish-restore"]);
      assert.equal(out.code, 1);
      assert.equal(out.stderr, `${STARTUP_LOCK_HELD}\n`);
      assert.ok(Date.now() - started < STARTUP_LOCK_WAIT_MS, "without waiting for the server to stop");
      assert.equal(await exists(gone), true);
      assert.equal(await count("select 1 from auth_sessions where user_id = $1", [who.id]), 1, "no session was deleted");
      assert.deepEqual(await pendingNow(), { row: true, file: true });
    } finally {
      await server.end();
    }
    // With the server gone it finishes, and lets the lock go after.
    const out = await admin(["finish-restore"]);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(await exists(gone), false);
    const check = new pg.Client({ connectionString: db.url });
    await check.connect();
    try {
      assert.equal(await tryServingLock(check), true, "finish-restore let the serving lock go");
    } finally {
      await check.end();
    }
  });

  test("ends at once when the connection holding the serving lock is lost while it works, keeping both marks, and a second run finishes (M5A1-ASTRA-17)", async () => {
    await clearRecords();
    const who = await signedIn();
    const gone = await insertAccount(owner);
    writeFileSync(deletedAccountsFile(dir), `${gone}\n`);
    await markPending();
    // A transaction that holds the sessions' table, so the run's steps wait on it while the run holds the serving lock.
    const blocker = new pg.Client({ connectionString: db.url });
    await blocker.connect();
    await blocker.query("begin");
    await blocker.query("lock table auth_sessions in access exclusive mode");
    const run = admin(["finish-restore"]);
    let ended: Run | null = null;
    try {
      const holder = await waitForValue(async () => {
        const waiting = await count("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()");
        if (waiting === 0) return null;
        return servingHolder();
      });
      await owner.query("select pg_terminate_backend($1)", [holder]);
      // Still blocked, the run can end only by itself, so one that went on waiting is seen here, not as a hang.
      ended = await Promise.race([run, new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000))]);
    } finally {
      await blocker.query("rollback");
      await blocker.end();
    }
    const out = ended ?? (await run);
    assert.ok(ended !== null, `the run went on without its lock: ${out.code} ${out.stderr}`);
    assert.equal(out.code, 1, out.stderr);
    assert.ok(out.stderr.split("\n").includes(RESTORE_LOCK_LOST), out.stderr);
    assert.deepEqual(await pendingNow(), { row: true, file: true }, "no server starts while the marks stand");
    assert.equal(await exists(gone), true, "its open transaction rolled back");
    assert.equal(await count("select 1 from auth_sessions where user_id = $1", [who.id]), 1);
    const again = await admin(["finish-restore"]);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(await exists(gone), false);
    assert.deepEqual(await pendingNow(), { row: false, file: false });
  });

  test("goes on to its end when the connection holding its lock is lost once both marks are gone, as the image files move", async () => {
    await clearRecords();
    const gone = await insertAccount(owner);
    writeFileSync(deletedAccountsFile(dir), `${gone}\n`);
    await markPending();
    // A long queue of files already gone from their places, so the mover is still at work well after the marks go.
    const queued = 30_000;
    const campaign = randomUUID();
    await owner.query("insert into image_files_gone (campaign_id, id, pipeline, phone) select $1, gen_random_uuid(), 1, false from generate_series(1, $2::int)", [campaign, queued]);
    let ended = false;
    const run = admin(["finish-restore"]);
    void run.then(() => (ended = true));
    const holder = await waitForValue(async () => {
      if (ended) throw new Error("the run ended before the test could cut its lock: the queue needs to be longer");
      // The mover took its first batch, which it does only after both marks are gone.
      if ((await count("select 1 from image_files_gone where campaign_id = $1", [campaign])) === queued) return null;
      return servingHolder();
    });
    await owner.query("select pg_terminate_backend($1)", [holder]);
    const out = await run;
    assert.equal(out.code, 0, out.stderr);
    assert.ok(!out.stderr.includes(RESTORE_LOCK_LOST), out.stderr);
    assert.equal(await count("select 1 from image_files_gone where campaign_id = $1", [campaign]), 0, "the mover went on to its end");
    assert.deepEqual(await pendingNow(), { row: false, file: false });
  });

  test("says both marks are gone before it moves the image files the deletions queued, so the lock's watch ends there", async () => {
    await clearRecords();
    const gone = await insertAccount(owner);
    writeFileSync(deletedAccountsFile(dir), `${gone}\n`);
    await markPending();
    const order: string[] = [];
    const done = await finishRestore({
      pool: owner,
      dir,
      schema: () => runSchemaOn(owner, TEST_APP_ROLE),
      choices: new Map(),
      ask: null,
      cleanup: { afterDeletion: async () => void order.push("files"), missingFiles: async () => 0 },
      marksGone: () => {
        order.push("marks");
        assert.equal(existsSync(restorePendingFile(dir)), false, "the file mark is gone");
      },
    });
    assert.ok(done);
    assert.deepEqual(order, ["marks", "files"]);
    assert.deepEqual(await pendingNow(), { row: false, file: false });
  });

  test("refuses a restore that did not write its end into its file mark, the mark empty or gone, changing nothing (D-261212-12)", async () => {
    for (const [what, file, row] of [
      ["both marks, the file empty", "", true],
      ["the row alone", null, true],
      ["the file alone, empty", "", false],
      ["the file holding no end", "marked\n", true],
    ] as const) {
      await clearRecords();
      const who = await signedIn();
      const gone = await insertAccount(owner);
      writeFileSync(deletedAccountsFile(dir), `${gone}\n`);
      if (file !== null) writeFileSync(restorePendingFile(dir), file);
      if (row) await owner.query("insert into restore_pending default values");
      const out = await admin(["finish-restore"]);
      assert.equal(out.code, 1, what);
      assert.equal(out.stderr, `${RESTORE_NOT_AT_END}\n`, what);
      await assert.rejects(finishing(), { message: RESTORE_NOT_AT_END }, what);
      assert.equal(await exists(gone), true, what);
      assert.equal(await count("select 1 from auth_sessions where user_id = $1", [who.id]), 1, `${what}: no session was deleted`);
      assert.deepEqual(await pendingNow(), { row, file: file !== null }, what);
    }
    assert.match(RESTORE_NOT_AT_END, /Run the restore again/);
  });

  test("a restore whose database is back but not every image file is refused without --images-missing, and finished with it, which counts the image files still missing and still deletes every recorded account (D-261212-17)", async () => {
    await clearRecords();
    const gone = await insertAccount(owner);
    // Two images a DM keeps: one whose files the restore put back, and one it could not.
    const keeper = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[keeper, "dm"]]);
    const back = await insertImage(owner, { campaign, phone: true });
    await insertImage(owner, { campaign, phone: true });
    const placed = storedImagePaths(dir, { campaignId: campaign, id: back, pipeline: PIPELINE, phone: true });
    for (const path of [placed.full, placed.phone!, placed.small]) {
      mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
      writeFileSync(path, "image");
    }
    writeFileSync(deletedAccountsFile(dir), `${gone}\n`);
    writeFileSync(restorePendingFile(dir), "database\n");
    await owner.query("insert into restore_pending default values");
    const refused = await admin(["finish-restore"]);
    assert.equal(refused.code, 1);
    assert.equal(refused.stderr, `${RESTORE_IMAGES_INCOMPLETE}\n`);
    assert.equal(await exists(gone), true);

    const out = await admin(["finish-restore", "--images-missing"]);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(await exists(gone), false, "the recorded account goes");
    assert.deepEqual(await pendingNow(), { row: false, file: false });
    // Each image row's files, as the restore lists them, that are not in the folder.
    const { rows } = await owner.query<{ campaign_id: string; id: string; pipeline: number; phone: boolean }>("select campaign_id, id, pipeline, phone from assets");
    const missing = rows
      .flatMap((r) => {
        const p = storedImagePaths(dir, { campaignId: r.campaign_id, id: r.id, pipeline: r.pipeline, phone: r.phone });
        return [p.full, p.phone, r.pipeline >= 2 ? p.small : null];
      })
      .filter((path): path is string => path !== null && !existsSync(path)).length;
    assert.ok(missing >= 3, "the second image's three files at least");
    assert.match(out.stdout, new RegExp(`^${missing} image files are missing, as --images-missing allows\\.$`, "m"));

    // The flag at any other stage.
    for (const [file, code, words] of [
      ["restored\n", 2, RESTORE_IMAGES_ALL_BACK],
      ["", 1, RESTORE_NOT_AT_END],
    ] as const) {
      await clearRecords();
      const kept = await insertAccount(owner);
      writeFileSync(deletedAccountsFile(dir), `${kept}\n`);
      writeFileSync(restorePendingFile(dir), file);
      await owner.query("insert into restore_pending default values");
      const r = await admin(["finish-restore", "--images-missing"]);
      assert.equal(r.code, code, JSON.stringify(file));
      assert.equal(r.stderr, `${words}\n`);
      assert.equal(await exists(kept), true);
      assert.deepEqual(await pendingNow(), { row: true, file: true });
    }
  });

  test("refuses a restore at its end whose deleted-accounts file is gone, since only that file may hold an account deleted since (M4B6-FABLE-11)", async () => {
    await clearRecords();
    const gone = await insertAccount(owner);
    await markPending();
    rmSync(deletedAccountsFile(dir));
    const out = await admin(["finish-restore"]);
    assert.equal(out.code, 1);
    assert.equal(out.stderr, `${RESTORE_RECORD_GONE}\n`);
    assert.equal(await exists(gone), true);
    assert.deepEqual(await pendingNow(), { row: true, file: true });
  });

  test("prints the sign-up mode the backup brought back (D-261212-16)", async () => {
    await clearRecords();
    // The dump's mode, as the restore put it back.
    await owner.query("update server_settings set signup_mode = 'closed'");
    try {
      await markPending();
      const out = await admin(["finish-restore"]);
      assert.equal(out.code, 0, out.stderr);
      assert.match(out.stdout, /^Sign-up is closed: .+ That is the backup's mode\. Change it with signup-mode if it should not be\.$/m);
    } finally {
      await owner.query("update server_settings set signup_mode = 'invite'");
    }
  });

  test("applies the schema before its steps, so it runs on the current schema as a start does", async () => {
    await clearRecords();
    await markPending();
    await owner.query("drop function hoard_campaign_rows(uuid[])");
    await finishing();
    assert.equal(await count("select 1 from pg_proc where proname = 'hoard_campaign_rows'"), 1);
  });

  test("runs the whole schema though the record of the last run matches the file and the catalog, since a dump brings that record back without the grants and the app role its run set up (SCHEMA-RERUN-LOCKS)", async () => {
    await clearRecords();
    await markPending();
    const lastRun = async () => (await owner.query<{ at: Date }>("select at from schema_last_run")).rows[0]?.at;
    await runSchemaOn(owner, TEST_APP_ROLE);
    const first = await lastRun();
    await runSchemaOn(owner, TEST_APP_ROLE);
    assert.deepEqual(await lastRun(), first, "a start would skip the run");
    await finishing();
    const after = await lastRun();
    assert.ok(first !== undefined && after !== undefined && after > first, "finish-restore ran it whole");
  });
});

describe("the image volume's files (docs/design/m4b-images.md, section 1)", () => {
  test("the record and the mark sit at IMAGE_DIR's top, beside campaigns/, tmp/ and trash/, where no sweep reads", () => {
    assert.equal(deletedAccountsFile("/d"), "/d/deleted-accounts");
    assert.equal(restorePendingFile("/d"), "/d/restore-pending");
    const id = randomUUID();
    assert.ok(!storedImagePaths("/d", { campaignId: id, id, pipeline: 2, phone: true }).full.startsWith("/d/deleted-accounts"));
    assert.ok(trashedCampaignFolder("/d", trashDay(new Date(Date.UTC(2026, 11, 12))), id).startsWith("/d/trash/2026-12-12/"));
    mkdirSync(path.join(dir, "campaigns"), { recursive: true });
    assert.ok(readdirSync(dir).every((name) => ["campaigns", "tmp", "trash", "deleted-accounts", "restore-pending"].includes(name)), readdirSync(dir).join());
  });
});
