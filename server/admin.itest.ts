import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { sha256 } from "#core/server/tokens.ts";
import { typedNameMatches } from "#shared/campaigns.ts";
import { buildApp } from "./app.ts";
import { SessionStore, type SessionRequest } from "./auth/sessions.ts";
import { withTx } from "./auth/tx.ts";
import { deleteNamedCampaign } from "./campaigns/deletion.ts";
import { seedCampaign, seedInvite } from "./campaigns/fixtures.ts";
import { onMembershipChanged } from "./campaigns/membership.ts";
import { lockCampaign } from "./campaigns/scope.ts";
import { DEVELOPMENT_SECRET_KEY, loadConfig } from "./config.ts";
import { prepareDatabase } from "./db.ts";
import { makeCertificate, startConnectProxy, startSmtpStub, type Certificate, type ConnectProxy, type SmtpStub } from "./fixtures/smtpStub.ts";
import { PIPELINE } from "./images/budget.ts";
import { storedImagePaths, trashedImagePaths } from "./images/paths.ts";
import { asOwner, insertAccount, insertImage, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool, Throwaways } from "./itesting.ts";
import { LogCapture } from "./testing.ts";

/**
 * The admin command (docs/design/m1-accounts.md, section 4.7), run as the
 * owner runs it: a process of its own, with the server's environment, on
 * a database of the test's own.
 */

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ORIGIN = "https://hoard.example.com";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
// The command acts as the owner, and pg_stat_activity shows the app's role only its own sessions' waits.
let owner: pg.Pool;
// Everything the command's stderr must never hold.
const canaries: string[] = [];
let allStderr = "";

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  await prepareTestDatabase(db.url);
});

after(async () => {
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Run = { stdout: string; stderr: string; code: number };

async function admin(args: string[], databaseUrl = db.url, extra: Record<string, string> = {}): Promise<Run> {
  const env = { PATH: process.env.PATH ?? "", NODE_ENV: "development", DATABASE_URL: databaseUrl, DATABASE_APP_ROLE: TEST_APP_ROLE, PUBLIC_ORIGIN: ORIGIN, ...extra };
  let out: Run;
  try {
    const { stdout, stderr } = await run(process.execPath, ["server/admin.ts", ...args], { cwd: ROOT, env });
    out = { stdout, stderr, code: 0 };
  } catch (err) {
    const e = err as { stdout: string; stderr: string; code: number };
    out = { stdout: e.stdout, stderr: e.stderr, code: e.code };
  }
  allStderr += out.stderr;
  return out;
}

/** The command with `input` on its stdin, as the owner types an answer at its prompt. */
async function adminTyping(args: string[], input: string, extra: Record<string, string> = {}): Promise<Run> {
  const env = { PATH: process.env.PATH ?? "", NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, PUBLIC_ORIGIN: ORIGIN, ...extra };
  const child = spawn(process.execPath, ["server/admin.ts", ...args], { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (b: Buffer) => (stdout += b.toString("utf8")));
  child.stderr.on("data", (b: Buffer) => (stderr += b.toString("utf8")));
  child.stdin.end(input);
  const code = await new Promise<number>((resolve) => child.on("close", (c) => resolve(c ?? -1)));
  allStderr += stderr;
  return { stdout, stderr, code };
}

/** The stderr lines that are JSON, as the server's log writes them. */
function records(stderr: string): Record<string, unknown>[] {
  return stderr
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const request = (): SessionRequest => ({ cookies: {}, headers: { "user-agent": "curl/8.7.1" }, log: { info: () => undefined } });
async function signIn(accountId: string): Promise<void> {
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, request(), accountId));
  assert.ok(row);
  canaries.push(row.token);
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`select count(*)::int as n from (${sql}) as q`, values);
  return rows[0]?.n ?? 0;
}

describe("usage", () => {
  test("help and no command print the usage", async () => {
    for (const args of [[], ["help"], ["--help"]]) {
      const out = await admin(args);
      assert.equal(out.code, 0);
      assert.match(out.stdout, /^Usage: node server\/admin\.ts \[--no-schema\] <command>/);
      for (const command of ["invite ", "invites ", "revoke-invite ", "signup-mode ", "accounts ", "sign-out ", "recover ", "test-email "]) assert.ok(out.stdout.includes(`  ${command}`), command);
    }
  });

  test("an unknown command is a mistake in the command, exit 2", async () => {
    const out = await admin(["make-admin"]);
    assert.equal(out.code, 2);
    assert.match(out.stderr, /^That is not a command\.\n\nUsage: node server\/admin\.ts/);
  });

  test("a setting that fails its check is a mistake in the command, with the check's own message", async () => {
    const out = await admin(["invites"], "");
    assert.equal(out.code, 2);
    assert.match(out.stderr, /^Invalid environment:/);
    assert.match(out.stderr, /DATABASE_URL/);
    assert.equal(records(out.stderr).length, 0);
  });

  test("--no-schema leaves the schema as it is", async () => {
    const empty = await scratchDatabase();
    try {
      const skipped = await admin(["--no-schema", "invites"], empty.url);
      assert.equal(skipped.code, 1, "no tables, since nothing applied them");
      assert.ok(records(skipped.stderr).some((r) => r.msg === "admin command failed"));
      const applied = await admin(["invites"], empty.url);
      assert.equal(applied.code, 0, applied.stderr);
      assert.equal(applied.stdout, "No sign-up invites work now.\n");
    } finally {
      await empty.drop();
    }
  });

  test("its schema run writes a schema warning line to stderr for settings stored on the app's role", async () => {
    const throwaways = new Throwaways();
    try {
      const scratch = await throwaways.database();
      const app = throwaways.role();
      await prepareDatabase({ DATABASE_URL: scratch.url, appRole: app, secretKey: DEVELOPMENT_SECRET_KEY }, { warn: () => undefined });
      await asOwner(scratch.url, (c) => c.query(`alter role ${app} set statement_timeout = '1ms'`));
      const out = await admin(["invites"], scratch.url, { DATABASE_APP_ROLE: app });
      assert.equal(out.code, 0, out.stderr);
      assert.deepEqual(
        records(out.stderr).map((r) => ({ level: r.level, msg: r.msg, warning: r.warning })),
        [{ level: 40, msg: "schema warning", warning: `Removed the settings stored for the database role ${app}.` }],
      );
    } finally {
      await throwaways.cleanup();
    }
  });
});

describe("invite", () => {
  test("makes a 1-use, 7-day invite by default and prints its link once", async () => {
    const out = await admin(["invite"]);
    assert.equal(out.code, 0, out.stderr);
    const [summary, link, note] = out.stdout.trimEnd().split("\n");
    const id = /^Sign-up invite ([0-9a-f-]{36}): 1 use, until \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/.exec(summary ?? "")?.[1];
    assert.ok(id, summary);
    const token = /^https:\/\/hoard\.example\.com\/signup#invite=([A-Za-z0-9_-]{43})$/.exec(link ?? "")?.[1];
    assert.ok(token, link);
    canaries.push(token);
    assert.equal(note, "The link is shown only now. Send it to the person it is for.");

    const { rows } = await pool.query<{ token_hash: Buffer; max_uses: number; days: number; note: string | null }>(
      "select token_hash, max_uses, (extract(epoch from expires_at - created_at) / 86400)::float8 as days, note from signup_invites where id = $1",
      [id],
    );
    assert.deepEqual(rows[0], { token_hash: sha256(token), max_uses: 1, days: 7, note: null });
    assert.deepEqual(
      records(out.stderr).map(({ msg, inviteId, uses, days }) => ({ msg, inviteId, uses, days })),
      [{ msg: "invite made", inviteId: id, uses: 1, days: 7 }],
    );
    assert.ok(!out.stderr.includes(token));
  });

  test("takes its uses, days and note within their bounds", async () => {
    const out = await admin(["invite", "--uses", "50", "--days", "30", "--note", "  Bree's table  "]);
    assert.equal(out.code, 0, out.stderr);
    const id = /^Sign-up invite ([0-9a-f-]{36}): 50 uses, /.exec(out.stdout)?.[1];
    const { rows } = await pool.query<{ max_uses: number; days: number; note: string }>(
      "select max_uses, (extract(epoch from expires_at - created_at) / 86400)::float8 as days, note from signup_invites where id = $1",
      [id],
    );
    assert.deepEqual(rows[0], { max_uses: 50, days: 30, note: "Bree's table" });
    assert.ok(!out.stderr.includes("Bree"), "the note stays out of the stderr line");
  });

  test("refuses uses, days and notes out of bounds, and any other flag, making nothing", async () => {
    const before = await count("select 1 from signup_invites");
    for (const args of [
      ["--uses", "0"],
      ["--uses", "51"],
      ["--uses", "1.5"],
      ["--uses", "two"],
      ["--uses", "-1"],
      ["--uses"],
      ["--days", "0"],
      ["--days", "31"],
      ["--days", "1e1"],
      ["--note", ""],
      ["--note", "   "],
      ["--note", "x".repeat(101)],
      ["--note", "bell\u0007"],
      ["--note", "rtl\u202eoverride"],
      ["--note"],
      ["--forever"],
      ["extra"],
    ]) {
      const out = await admin(["invite", ...args]);
      assert.equal(out.code, 2, JSON.stringify(args));
      assert.equal(out.stdout, "", JSON.stringify(args));
    }
    assert.equal(await count("select 1 from signup_invites"), before);
    assert.equal((await admin(["invite", "--note", "x".repeat(100)])).code, 0, "100 characters is the most");
  });

  test("an invite works for its uses at sign-up, then answers invite_gone", async () => {
    const out = await admin(["invite", "--uses", "2"]);
    const token = /#invite=([A-Za-z0-9_-]{43})$/m.exec(out.stdout)?.[1];
    assert.ok(token, out.stdout);
    canaries.push(token);
    const app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log: new LogCapture(), dist: null });
    try {
      const post = (url: string, body: unknown) =>
        app.inject({ method: "POST", url, headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" }, payload: JSON.stringify(body) });
      const signUp = (n: number) => {
        const email = `invited-${n}-${randomUUID().slice(0, 8)}@example.com`;
        canaries.push(email);
        return post("/api/sign-up/invite", { invite: token, email, displayName: `Invited ${n}`, password: "otter-lantern-maple-harbor-kettle" });
      };
      assert.equal((await post("/api/sign-up-invites/check", { invite: token })).statusCode, 204);
      assert.equal((await signUp(1)).statusCode, 201);
      assert.equal((await signUp(2)).statusCode, 201);
      assert.equal((await post("/api/sign-up-invites/check", { invite: token })).statusCode, 410);
      const third = await signUp(3);
      assert.equal(third.statusCode, 410);
      assert.deepEqual(third.json(), { error: "invite_gone" });
      assert.equal((await admin(["invites"])).stdout.includes(" 2 of 2 uses"), false, "a used-up invite is no longer listed");
    } finally {
      await app.close();
    }
  });
});

describe("invites and revoke-invite", () => {
  test("lists the invites that still work, with notes printed safely, and revoking stops one at once", async () => {
    const made = await admin(["invite", "--uses", "3", "--note", "Table one"]);
    const id = /^Sign-up invite ([0-9a-f-]{36})/.exec(made.stdout)?.[1] ?? "";
    // A note can only arrive by this command's rules, but a row written some other way still prints escaped.
    const odd = randomUUID();
    await pool.query("insert into signup_invites (id, token_hash, note, max_uses, expires_at) values ($1, $2, $3, 1, now() + interval '1 day')", [odd, sha256(odd), "\u001b]0;pwned\u0007"]);

    let out = await admin(["invites"]);
    assert.equal(out.code, 0, out.stderr);
    const line = out.stdout.split("\n").find((l) => l.startsWith(id));
    assert.match(line ?? "", new RegExp(`^${id}  0 of 3 uses taken  until \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC  Table one$`));
    assert.ok(out.stdout.includes("\\u{1b}]0;pwned\\u{7}"));
    assert.ok(!out.stdout.includes("\u001b"));

    out = await admin(["revoke-invite", id.toUpperCase()]);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(out.stdout, `Invite ${id} is revoked. Its link no longer works.\n`);
    assert.deepEqual(
      records(out.stderr).map(({ msg, inviteId }) => ({ msg, inviteId })),
      [{ msg: "invite revoked", inviteId: id }],
    );
    assert.equal(await count("select 1 from signup_invites where id = $1 and revoked_at is not null", [id]), 1);
    assert.ok(!(await admin(["invites"])).stdout.includes(id));
  });

  test("refuses an ID that is not one, or names no invite", async () => {
    for (const args of [[], ["nope"], ["1 or 1=1"], [randomUUID()]]) {
      const out = await admin(["revoke-invite", ...args]);
      assert.equal(out.code, 2, JSON.stringify(args));
      assert.equal(records(out.stderr).length, 0);
    }
  });
});

describe("signup-mode", () => {
  const stored = async () => (await pool.query<{ signup_mode: string }>("select signup_mode from server_settings")).rows[0]?.signup_mode;

  test("shows invite only by default, and sets closed and invite", async () => {
    let out = await admin(["signup-mode"]);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(out.stdout, "Sign-up is invite only: only someone with an invite can make an account.\n");

    out = await admin(["signup-mode", "closed"]);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(out.stdout, "Sign-up is closed: only a sign-up invite from this command makes an account, and a campaign invite takes existing accounts only.\n");
    assert.equal(await stored(), "closed");
    assert.deepEqual(
      records(out.stderr).map(({ msg, mode }) => ({ msg, mode })),
      [{ msg: "sign-up mode set", mode: "closed" }],
    );
    assert.match((await admin(["signup-mode"])).stdout, /^Sign-up is closed/);

    out = await admin(["signup-mode", "invite"]);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(await stored(), "invite");
  });

  test("with the settings row gone, a set under --no-schema fails and says so, and the command's own schema run puts the row back and sets the mode", async () => {
    await owner.query("delete from server_settings");
    try {
      let out = await admin(["--no-schema", "signup-mode", "closed"]);
      assert.equal(out.code, 1, out.stderr);
      assert.equal(await stored(), undefined);
      assert.deepEqual(
        records(out.stderr).map(({ msg, err }) => ({ msg, message: (err as { message?: unknown } | undefined)?.message })),
        [{ msg: "admin command failed", message: "server_settings holds no row, so the sign-up mode is unchanged. The next schema run puts the row back." }],
      );

      out = await admin(["signup-mode", "closed"]);
      assert.equal(out.code, 0, out.stderr);
      assert.equal(await stored(), "closed");
    } finally {
      await owner.query("insert into server_settings (one) values (true) on conflict (one) do update set signup_mode = 'invite'");
    }
  });

  test("refuses open on a server without email, and any other word, leaving the mode as it was", async () => {
    for (const mode of ["open", "Open", "everyone"]) {
      const out = await admin(["signup-mode", mode]);
      assert.equal(out.code, 2, mode);
      assert.equal(await stored(), "invite");
      assert.equal(records(out.stderr).length, 0);
    }
    assert.match((await admin(["signup-mode", "open"])).stderr, /^Open sign-up needs email, and this server has no SMTP settings/);
  });

  test("sets open on a server with email, and a stored open then shows as open", async () => {
    const mailDir = path.join(tmpdir(), `hoard-admin-mail-${randomUUID()}`);
    try {
      const out = await admin(["signup-mode", "open"], db.url, { DEV_MAIL_DIR: mailDir });
      assert.equal(out.code, 0, out.stderr);
      assert.equal(await stored(), "open");
      assert.deepEqual(
        records(out.stderr).map(({ msg, mode }) => ({ msg, mode })),
        [{ msg: "sign-up mode set", mode: "open" }],
      );
      assert.match((await admin(["signup-mode"], db.url, { DEV_MAIL_DIR: mailDir })).stdout, /^Sign-up is open: anyone who reaches the site/);
    } finally {
      await pool.query("update server_settings set signup_mode = 'invite'");
    }
  });

  test("a stored open on a server without email shows as invite only, and says why", async () => {
    await pool.query("update server_settings set signup_mode = 'open'");
    try {
      const out = await admin(["signup-mode"]);
      assert.equal(out.stdout, "Sign-up is invite only: only someone with an invite can make an account.\nThe stored mode is open, which needs email, and this server has none.\n");
    } finally {
      await pool.query("update server_settings set signup_mode = 'invite'");
    }
  });
});

describe("accounts and sign-out", () => {
  test("accounts lists every account with its devices and last use, a name with control characters printed safely", async () => {
    const empty = await scratchDatabase();
    try {
      assert.equal((await admin(["accounts"], empty.url)).stdout, "No accounts.\n");
    } finally {
      await empty.drop();
    }
    const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
    const name = "Bree\u001b[2J\u001b]0;owned\u0007\u202eUnderhill";
    canaries.push(email);
    const a = await insertAccount(pool, { email, displayName: name });
    const b = await insertAccount(pool, { email: `canary-${randomUUID().slice(0, 8)}@example.com` });
    await signIn(a);
    await signIn(a);
    // An expired session is no device, and its use is no last use.
    await signIn(b);
    await pool.query("update auth_sessions set expires_at = now() - interval '1 second' where user_id = $1", [b]);
    await pool.query("update users set email_confirmed_at = '2026-11-02 10:30:00+00' where id = $1", [b]);

    const out = await admin(["accounts"]);
    assert.equal(out.code, 0, out.stderr);
    const lines = out.stdout.trimEnd().split("\n");
    assert.equal(lines[0], "id\temail\tname\tmade\tconfirmed\tdevices\tlast use\tpassword\tlinked");
    const mine = lines.find((l) => l.startsWith(a))?.split("\t");
    assert.equal(mine?.[1], email);
    assert.equal(mine?.[2], "Bree\\u{1b}[2J\\u{1b}]0;owned\\u{7}\\u{202e}Underhill");
    assert.match(mine?.[3] ?? "", /^\d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    assert.equal(mine?.[4], "no");
    assert.equal(mine?.[5], "2");
    assert.match(mine?.[6] ?? "", /^\d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    const theirs = lines.find((l) => l.startsWith(b))?.split("\t");
    assert.deepEqual(theirs?.slice(4), ["2026-11-02 10:30 UTC", "0", "never", "yes", "no"]);
    assert.ok(!out.stdout.includes("\u001b") && !out.stdout.includes("\u202e"));
  });

  test("sign-out ends every session of the account, found by any case or spacing of its address, and no other", async () => {
    const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(email);
    const a = await insertAccount(pool, { email });
    const other = await insertAccount(pool, { email: `canary-${randomUUID().slice(0, 8)}@example.com` });
    for (let i = 0; i < 3; i++) await signIn(a);
    await signIn(other);

    let out = await admin(["sign-out", `  ${email.toUpperCase()} `]);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(out.stdout, `Signed out 3 devices of ${email}.\n`);
    assert.equal(await count("select 1 from auth_sessions where user_id = $1", [a]), 0);
    assert.equal(await count("select 1 from auth_sessions where user_id = $1", [other]), 1);
    assert.deepEqual(
      records(out.stderr).map(({ msg, accountId, count: n, reason }) => ({ msg, accountId, count: n, reason })),
      [{ msg: "sessions ended", accountId: a, count: 3, reason: "admin" }],
    );

    out = await admin(["sign-out", email]);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(out.stdout, `${email} has no signed-in devices.\n`);
  });

  test("sign-out waits for the account's row lock, as the server's flows do", async () => {
    const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(email);
    const a = await insertAccount(pool, { email });
    await signIn(a);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked = () => {};
    const hasLock = new Promise<void>((resolve) => (locked = resolve));
    const change = withTx(pool, async (tx) => {
      await tx.query("select 1 from users where id = $1 for update", [a]);
      locked();
      await held;
    });
    await hasLock;
    let done = false;
    const signingOut = admin(["sign-out", email]).finally(() => (done = true));
    // Long enough for the command to start, connect and reach the lock.
    const deadline = Date.now() + 5_000;
    let waiting = false;
    while (Date.now() < deadline && !waiting && !done) {
      const { rows } = await owner.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
      waiting = (rows[0]?.n ?? 0) > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(done, false, "the command waits");
    assert.ok(waiting, "on the account's row");
    assert.equal(await count("select 1 from auth_sessions where user_id = $1", [a]), 1);
    release();
    await change;
    const out = await signingOut;
    assert.equal(out.code, 0, out.stderr);
    assert.equal(await count("select 1 from auth_sessions where user_id = $1", [a]), 0);
  });

  test("sign-out refuses what is not an address, and an address no account uses", async () => {
    const words = new Map([
      ["", "That command needs an email address."],
      ["bree", "That is not an email address."],
      ["a@b@example.com", "That is not an email address."],
      ["nobody-here@example.com", "No account uses that address."],
    ]);
    for (const [arg, said] of words) {
      const out = await admin(["sign-out", ...(arg === "" ? [] : [arg])]);
      assert.equal(out.code, 2, arg);
      assert.equal(out.stderr, `${said}\n`, `${arg}: the error names no address`);
    }
  });
});

describe("delete-account", () => {
  async function plantedAccount(): Promise<{ id: string; email: string }> {
    const email = `doomed-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(email);
    const id = await insertAccount(pool, { email, displayName: "Doomed\u001b]0;owned\u0007" });
    const store = new SessionStore(pool, { name: "hoard", secure: false });
    for (let i = 0; i < 2; i++) {
      const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
      canaries.push(row!.token);
    }
    // A sign-up link to the address names no account, and goes too.
    await pool.query("insert into email_tokens (token_hash, purpose, email, expires_at) values ($1, 'signup', $2, now() + interval '1 day')", [sha256(randomUUID()), email]);
    await pool.query("insert into email_tokens (token_hash, purpose, email, user_id, expires_at) values ($1, 'confirm', $2, $3, now() + interval '1 day')", [sha256(randomUUID()), email, id]);
    return { id, email };
  }

  test("deletes the account, its sessions and every link sent to its address once the address is typed again", async () => {
    const doomed = await plantedAccount();
    const kept = await plantedAccount();
    const out = await adminTyping(["delete-account", doomed.email.toUpperCase()], ` ${doomed.email.toUpperCase()} \n`);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /^This deletes the account of Doomed\\u\{1b\}\]0;owned\\u\{7\}, doomed-/, "the name prints escaped");
    assert.match(out.stdout, /Type the address again to delete it: \nDeleted the account that used doomed-[0-9a-f]{8}@example\.com\.\n$/);
    assert.equal(await count("select 1 from users where id = $1", [doomed.id]), 0);
    assert.equal(await count("select 1 from auth_sessions where user_id = $1", [doomed.id]), 0);
    assert.equal(await count("select 1 from email_tokens where email = $1", [doomed.email]), 0, "the sign-up link went too");
    assert.equal(await count("select 1 from users where id = $1", [kept.id]), 1);
    assert.equal(await count("select 1 from email_tokens where email = $1", [kept.email]), 2);
    assert.deepEqual(
      records(out.stderr).map(({ msg, accountId, count: n, reason, by }) => ({ msg, accountId, count: n, reason, by })),
      [
        { msg: "sessions ended", accountId: doomed.id, count: 2, reason: "deleted", by: undefined },
        { msg: "account deleted", accountId: doomed.id, count: undefined, reason: undefined, by: "owner" },
      ],
    );
  });

  test("a mistyped address, no answer, or an address no account uses deletes nothing", async () => {
    const doomed = await plantedAccount();
    for (const input of ["someone-else@example.com\n", "\n", ""]) {
      const out = await adminTyping(["delete-account", doomed.email], input);
      assert.equal(out.code, 2, JSON.stringify(input));
      assert.match(out.stderr, /^The addresses differ, so nothing was deleted\.$/m);
      assert.equal(records(out.stderr).length, 0);
    }
    assert.equal(await count("select 1 from users where id = $1", [doomed.id]), 1);
    assert.equal(await count("select 1 from auth_sessions where user_id = $1", [doomed.id]), 2);
    const nobody = `nobody-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(nobody);
    const unknown = await adminTyping(["delete-account", nobody], `${nobody}\n`);
    assert.equal(unknown.code, 2);
    assert.equal(unknown.stderr, "No account uses that address.\n", "the error names no address");
    const bad = await adminTyping(["delete-account", "not-an-address@"], "");
    assert.equal(bad.code, 2);
    assert.equal(bad.stderr, "That is not an email address.\n", "nor repeats what was typed");
  });

  test("help lists it", async () => {
    assert.ok((await admin(["help"])).stdout.includes("  delete-account <email>  "));
  });

  test("refuses the only DM of a campaign before its prompt, printing each campaign escaped, and deletes once it is handed on", async () => {
    const doomed = await plantedAccount();
    const other = await insertAccount(pool);
    const [solo, shared, coRun] = [randomUUID(), randomUUID(), randomUUID()];
    await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Solo', $4), ($2, $5, $4), ($3, 'Co-run', $4)", [solo, shared, coRun, doomed.id, "Lanterns\u001b[2J of Vel"]);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $4, 'dm'), ($2, $4, 'dm'), ($2, $5, 'player'), ($3, $4, 'dm'), ($3, $5, 'dm')", [solo, shared, coRun, doomed.id, other]);
    // No answer is typed: the refusal comes before the prompt.
    const refused = await adminTyping(["delete-account", doomed.email], "");
    assert.equal(refused.code, 2, refused.stderr);
    assert.equal(refused.stdout, `${shared}  Lanterns\\u{1b}[2J of Vel\n${solo}  Solo\n`);
    assert.equal(refused.stderr, "The account is the only DM of the 2 campaigns above, so nothing was deleted. Another member must become a DM of each, or it must be deleted, first.\n");
    assert.equal(await count("select 1 from users where id = $1", [doomed.id]), 1);
    await owner.query("delete from campaigns where id = $1", [solo]);
    const one = await adminTyping(["delete-account", doomed.email], "");
    assert.equal(one.stdout, `${shared}  Lanterns\\u{1b}[2J of Vel\n`);
    assert.match(one.stderr, /^The account is the only DM of the campaign above, so nothing was deleted\./);
    await owner.query("update campaign_members set role = 'dm' where campaign_id = $1 and account_id = $2", [shared, other]);
    const out = await adminTyping(["delete-account", doomed.email], `${doomed.email}\n`);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(await count("select 1 from users where id = $1", [doomed.id]), 0);
    const { rows } = await owner.query<{ campaign_id: string; role: string }>("select campaign_id, role from campaign_members where account_id = $1 order by campaign_id", [other]);
    assert.deepEqual(new Set(rows.map((r) => `${r.campaign_id} ${r.role}`)), new Set([`${shared} dm`, `${coRun} dm`]));
  });

  test("locks every campaign the account is a member of, in any role, while it deletes", async () => {
    const doomed = await plantedAccount();
    const other = await insertAccount(pool);
    const [played, watched, unrelated] = [randomUUID(), randomUUID(), randomUUID()];
    await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Played', $4), ($2, 'Watched', $4), ($3, 'Unrelated', $4)", [played, watched, unrelated, other]);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $4, 'dm'), ($2, $4, 'dm'), ($3, $4, 'dm'), ($1, $5, 'player'), ($2, $5, 'viewer')", [played, watched, unrelated, other, doomed.id]);
    // The deletion stops at its links' delete, after its locks, while this holds a link's row.
    const hold = await owner.connect();
    await hold.query("begin");
    await hold.query("select 1 from email_tokens where email = $1 for update", [doomed.email]);
    let done = false;
    // Without its schema run, whose table locks would wait on the held row first.
    const deleting = adminTyping(["--no-schema", "delete-account", doomed.email], `${doomed.email}\n`).finally(() => (done = true));
    try {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const { rows } = await owner.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
        if ((rows[0]?.n ?? 0) > 0) break;
        assert.ok(Date.now() < deadline && !done, "the command waits on the held link");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // A lock for its own statement only, which ends with it.
      const free = async (id: string) => (await owner.query<{ got: boolean }>("select pg_try_advisory_xact_lock(hoard_campaign_lock($1)) as got", [id])).rows[0]!.got;
      assert.deepEqual([await free(played), await free(watched), await free(unrelated)], [false, false, true]);
    } finally {
      await hold.query("commit");
      hold.release();
    }
    const out = await deleting;
    assert.equal(out.code, 0, out.stderr);
    assert.equal(await count("select 1 from users where id = $1", [doomed.id]), 0);
  });
});

describe("the image files a deletion queued", () => {
  test("delete-account and delete-campaign move them to the image trash once the deletion commits, with their lines (docs/design/m4b-images.md, section 5.10)", async () => {
    const imageDir = mkdtempSync(path.join(tmpdir(), "hoard-admin-images-"));
    try {
      const dm = await insertAccount(pool);
      const email = `doomed-${randomUUID().slice(0, 8)}@example.com`;
      canaries.push(email);
      const doomed = await insertAccount(pool, { email });
      const id = await seedCampaign(owner, [
        [dm, "dm"],
        [doomed, "player"],
      ]);
      /** An image seeded as the owner with its three files in place, and where they wait in today's trash. */
      const image = async (owned: string | null) => {
        const stored = { campaignId: id, id: await insertImage(owner, { campaign: id, ...(owned ? { owner: owned } : { createdBy: dm }) }), pipeline: PIPELINE, phone: true };
        const files = storedImagePaths(imageDir, stored);
        for (const file of [files.full, files.phone!, files.small]) {
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, "bytes");
        }
        return { files: [files.full, files.phone!, files.small], trashed: () => Object.values(trashedImagePaths(imageDir, new Date().toISOString().slice(0, 10), stored)) };
      };
      const [hers, theirs] = [await image(doomed), await image(null)];
      const gone = await adminTyping(["delete-account", email], `${email}\n`, { IMAGE_DIR: imageDir });
      assert.equal(gone.code, 0, gone.stderr);
      assert.ok(hers.files.every((file) => !existsSync(file)) && hers.trashed().every((file) => file !== null && existsSync(file)), "her own image's files wait in the trash");
      assert.ok(theirs.files.every((file) => existsSync(file)), "the DMs' image stays");
      assert.deepEqual(
        records(gone.stderr)
          .filter(({ msg }) => msg === "image files moved")
          .map(({ campaignId, count: n }) => ({ campaignId, count: n })),
        [{ campaignId: id, count: 3 }],
      );
      await owner.query("update campaigns set name = 'Gone' where id = $1", [id]);
      const out = await adminTyping(["delete-campaign", id], "Gone\n", { IMAGE_DIR: imageDir });
      assert.equal(out.code, 0, out.stderr);
      assert.ok(theirs.files.every((file) => !existsSync(file)) && theirs.trashed().every((file) => file !== null && existsSync(file)), "the campaign's folder moved, merging into the day");
      assert.equal((await owner.query("select 1 from image_files_gone where campaign_id = $1", [id])).rowCount, 0, "and the queue is empty");
      assert.ok(!out.stderr.includes(imageDir) && !gone.stderr.includes(imageDir), "no line names a file");
    } finally {
      rmSync(imageDir, { recursive: true, force: true });
    }
  });
});

describe("campaigns and delete-campaign", () => {
  /** A campaign name unique to the test, kept as a canary, since names belong on stdout only. */
  function campaignName(prefix: string): string {
    const name = `${prefix} ${randomUUID().slice(0, 8)}`;
    canaries.push(name);
    return name;
  }

  /** A count as the owner, since the app's role reads no campaign row outside a scope. */
  async function ownerCount(sql: string, values: unknown[]): Promise<number> {
    const { rows } = await owner.query<{ n: number }>(`select count(*)::int as n from (${sql}) as q`, values);
    return rows[0]?.n ?? 0;
  }

  /** The command waiting on the campaign's lock, which `hold` holds, while `under` changes the campaign there, then commits. */
  async function heldWhile(campaignId: string, run: () => Promise<Run>, under: (hold: pg.PoolClient) => Promise<unknown>): Promise<Run> {
    const hold = await owner.connect();
    await hold.query("begin");
    await hold.query("select pg_advisory_xact_lock(hoard_campaign_lock($1))", [campaignId]);
    let done = false;
    const running = run().finally(() => (done = true));
    try {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const { rows } = await owner.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'");
        if ((rows[0]?.n ?? 0) > 0) break;
        assert.ok(Date.now() < deadline && !done, "the command waits on the campaign's lock");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await under(hold);
    } finally {
      await hold.query("commit");
      hold.release();
    }
    return running;
  }

  test("help lists them", async () => {
    const { stdout } = await admin(["help"]);
    assert.ok(stdout.includes("  campaigns                                   every campaign: id, name, members, archived, made\n"));
    assert.ok(stdout.includes("  delete-campaign <id>                        delete a campaign, after typing its name again\n"));
  });

  test("campaigns lists every campaign, oldest first, with its members, when it was archived and when it was made, its name printed safely", async () => {
    const empty = await scratchDatabase();
    try {
      assert.equal((await admin(["campaigns"], empty.url)).stdout, "No campaigns.\n");
    } finally {
      await empty.drop();
    }
    const dm = await insertAccount(pool);
    const player = await insertAccount(pool);
    const [open, archived] = [randomUUID(), randomUUID()];
    const tag = campaignName("Vel");
    await owner.query(
      `insert into campaigns (id, name, created_by, created_at, archived_at) values
         ($1, $3, $5, '2026-11-02 10:30:00+00', null), ($2, $4, $5, '2026-11-01 08:00:00+00', '2026-11-20 12:15:00+00')`,
      [open, archived, `Lanterns\u001b[2J\u001b]0;owned\u0007\u202e${tag}`, `Old road ${tag}`, dm],
    );
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $3, 'dm'), ($1, $4, 'player'), ($2, $3, 'dm')", [open, archived, dm, player]);

    const out = await admin(["campaigns"]);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(records(out.stderr).length, 0, "a listing changes nothing, so it records nothing");
    const lines = out.stdout.trimEnd().split("\n");
    assert.equal(lines[0], "id\tname\tmembers\tarchived\tmade");
    const row = (id: string) => lines.find((l) => l.startsWith(id))?.split("\t");
    assert.deepEqual(row(open), [open, `Lanterns\\u{1b}[2J\\u{1b}]0;owned\\u{7}\\u{202e}${tag}`, "2", "no", "2026-11-02 10:30 UTC"]);
    assert.deepEqual(row(archived), [archived, `Old road ${tag}`, "1", "2026-11-20 12:15 UTC", "2026-11-01 08:00 UTC"]);
    assert.ok(lines.findIndex((l) => l.startsWith(archived)) < lines.findIndex((l) => l.startsWith(open)), "oldest first");
    assert.ok(!out.stdout.includes("\u001b") && !out.stdout.includes("\u202e"));
  });

  test("delete-campaign deletes nothing for a name typed wrong, and the campaign with everything in it once its name is typed again", async () => {
    const dm = await insertAccount(pool);
    const player = await insertAccount(pool);
    const tag = randomUUID().slice(0, 8);
    // A stored name prints escaped, whatever it holds, though the app refuses a control character in a new one.
    const name = `Caf\u00e9\u001b[2J ${tag}`;
    canaries.push(name);
    const id = await seedCampaign(owner, [[dm, "dm"], [player, "player"]], { name });
    const invite = await seedInvite(owner, id, dm);
    canaries.push(invite.token);
    await owner.query("insert into email_tokens (token_hash, purpose, email, campaign_invite_id, expires_at) values ($1, 'signup', $2, $3, now() + interval '1 day')", [sha256(randomUUID()), `new-${tag}@example.com`, invite.id]);
    const other = await seedCampaign(owner, [[dm, "dm"]], { name: campaignName("Kept") });

    // Case counts, a character missing or added fails, an e without its accent fails, and no answer is no name.
    for (const typed of [name.toUpperCase(), name.slice(0, -1), `${name}s`, `Cafe\u001b[2J ${tag}`]) {
      const out = await adminTyping(["delete-campaign", id], `${typed}\n`);
      assert.equal(out.code, 2, JSON.stringify(typed));
      assert.equal(out.stderr, "That isn't the campaign's name, so nothing was deleted.\n");
      assert.equal(out.stdout, `This deletes the campaign Caf\u00e9\\u{1b}[2J ${tag}, with its 2 members and everything in it. This can't be undone.\nType the campaign's name to delete it: \n`);
    }
    const unanswered = await adminTyping(["delete-campaign", id], "");
    assert.equal(unanswered.code, 2);
    assert.equal(unanswered.stderr, "That isn't the campaign's name, so nothing was deleted.\n");
    assert.equal(await ownerCount("select 1 from campaigns where id = $1", [id]), 1);
    assert.equal(await ownerCount("select 1 from campaign_members where campaign_id = $1", [id]), 2);

    // Trimmed and composed, as a DM's Delete campaign compares it: an e and its accent typed as two characters are the stored \u00e9.
    const out = await adminTyping(["delete-campaign", id.toUpperCase()], `  Cafe\u0301\u001b[2J ${tag}  \n`);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, new RegExp(`Type the campaign's name to delete it: \\nDeleted the campaign ${id}, with everything in it\\.\\n$`));
    assert.deepEqual(
      records(out.stderr).map(({ msg, campaignId, by, accountId }) => ({ msg, campaignId, by, accountId })),
      [{ msg: "campaign deleted", campaignId: id, by: "owner", accountId: undefined }],
    );
    assert.equal(await ownerCount("select 1 from campaigns where id = $1", [id]), 0);
    assert.equal(await ownerCount("select 1 from campaign_members where campaign_id = $1", [id]), 0);
    assert.equal(await ownerCount("select 1 from campaign_invites where campaign_id = $1", [id]), 0);
    assert.equal(await ownerCount("select 1 from email_tokens where campaign_invite_id = $1", [invite.id]), 0, "the sign-up link that carried its invite went too");
    assert.equal(await count("select 1 from users where id = any($1)", [[dm, player]]), 2, "its members' accounts stay");
    assert.equal(await ownerCount("select 1 from campaigns where id = $1", [other]), 1);
  });

  test("delete-campaign takes a name typed as its prompt printed it, escapes and all, which a private-use character needs", async () => {
    const dm = await insertAccount(pool);
    const tag = randomUUID().slice(0, 8);
    // The app takes a private-use character, such as one a font draws as a logo, and the prompt prints it as an escape.
    const name = `Caf\u00e9\ue000 Road ${tag}`;
    canaries.push(name);
    const id = await seedCampaign(owner, [[dm, "dm"]], { name });
    const printed = `Caf\u00e9\\u{e000} Road ${tag}`;
    const wrong = await adminTyping(["delete-campaign", id], `${printed.replace("Road", "road")}\n`);
    assert.equal(wrong.code, 2);
    assert.equal(wrong.stderr, "That isn't the campaign's name, so nothing was deleted.\n");
    assert.match(wrong.stdout, new RegExp(`^This deletes the campaign Caf\u00e9\\\\u\\{e000\\} Road ${tag}, `));
    // Typed as printed, with spaces around and its accent as a combining mark, as a typed name is compared.
    const out = await adminTyping(["delete-campaign", id], `  Cafe\u0301\\u{e000} Road ${tag}  \n`);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(await ownerCount("select 1 from campaigns where id = $1", [id]), 0);
  });

  test("delete-campaign refuses no ID, what is not an ID, and an ID no campaign has, before its prompt", async () => {
    for (const [args, words] of [
      [[], "That command needs a campaign ID. `campaigns` lists them.\n"],
      [["nope"], "That is not a campaign ID. `campaigns` lists them.\n"],
      [["1 or 1=1"], "That is not a campaign ID. `campaigns` lists them.\n"],
    ] as const) {
      const out = await adminTyping(["delete-campaign", ...args], "anything\n");
      assert.equal(out.code, 2, JSON.stringify(args));
      assert.equal(out.stderr, words);
      assert.equal(out.stdout, "");
    }
    const unknown = randomUUID();
    const out = await adminTyping(["delete-campaign", unknown], "anything\n");
    assert.equal(out.code, 2);
    assert.equal(out.stderr, `No campaign has the ID ${unknown}.\n`);
    assert.equal(out.stdout, "", "no prompt for a campaign that is not there");
  });

  test("delete-campaign waits for the campaign's lock and decides under it, so a deletion or a rename meanwhile deletes nothing", async () => {
    const dm = await insertAccount(pool);
    const name = campaignName("Locked");
    // Without its schema run, whose own advisory lock heldWhile would count as the command's wait.
    const typing = (id: string) => () => adminTyping(["--no-schema", "delete-campaign", id], `${name}\n`);

    const deletedMeanwhile = await seedCampaign(owner, [[dm, "dm"]], { name });
    const gone = await heldWhile(deletedMeanwhile, typing(deletedMeanwhile), (hold) => hold.query("delete from campaigns where id = $1", [deletedMeanwhile]));
    assert.equal(gone.code, 2, gone.stderr);
    assert.equal(gone.stderr, `No campaign has the ID ${deletedMeanwhile}.\n`);
    assert.match(gone.stdout, /Type the campaign's name to delete it: \n$/, "it had asked for the name");

    const renamedMeanwhile = await seedCampaign(owner, [[dm, "dm"]], { name });
    const renamed = await heldWhile(renamedMeanwhile, typing(renamedMeanwhile), (hold) => hold.query("update campaigns set name = $2 where id = $1", [renamedMeanwhile, `${name} II`]));
    assert.equal(renamed.code, 2, renamed.stderr);
    assert.equal(renamed.stderr, "That isn't the campaign's name, so nothing was deleted.\n");
    assert.equal(await ownerCount("select 1 from campaigns where id = $1", [renamedMeanwhile]), 1);

    const waited = await seedCampaign(owner, [[dm, "dm"]], { name });
    const deleted = await heldWhile(waited, typing(waited), async () => undefined);
    assert.equal(deleted.code, 0, deleted.stderr);
    assert.equal(await ownerCount("select 1 from campaigns where id = $1", [waited]), 0);
  });

  test("its deletion names every member to membershipChanged() once it commits, and no one when it rolls back, is refused or finds no campaign", async () => {
    const changes: { campaignId: string; accountIds: string[] }[] = [];
    const stop = onMembershipChanged((campaignId, accountIds) => changes.push({ campaignId, accountIds: [...accountIds] }));
    try {
      const members = [await insertAccount(pool), await insertAccount(pool), await insertAccount(pool)];
      const name = campaignName("Heard");
      const id = await seedCampaign(owner, [[members[0]!, "dm"], [members[1]!, "player"], [members[2]!, "viewer"]], { name });
      const logged: string[] = [];
      // As the command runs it: the owner's transaction, under the campaign's lock.
      const attempt = (typed: string, fail = false) =>
        withTx(owner, async (tx) => {
          await lockCampaign(tx, id);
          const outcome = await deleteNamedCampaign(tx, id, (stored) => typedNameMatches(typed, stored), (campaignId) => logged.push(campaignId));
          if (fail) throw new Error("rolled back");
          return outcome;
        });
      await assert.rejects(attempt(name, true), /rolled back/);
      assert.equal(await ownerCount("select 1 from campaigns where id = $1", [id]), 1);
      assert.equal(await attempt(`${name}!`), "name_mismatch");
      assert.deepEqual([changes, logged], [[], []]);
      assert.equal(await attempt(name), "deleted");
      assert.deepEqual(changes, [{ campaignId: id, accountIds: [...members].sort() }]);
      assert.deepEqual(logged, [id]);
      assert.equal(await attempt(name), "gone");
      assert.equal(changes.length, 1);
    } finally {
      stop();
    }
  });

  test("a spam account's campaigns: delete-account names them, delete-campaign deletes each, and then delete-account deletes the account", async () => {
    const email = `spam-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(email);
    const spam = await insertAccount(pool, { email });
    const player = await insertAccount(pool);
    const solo = await seedCampaign(owner, [[spam, "dm"]], { name: campaignName("Free gold") });
    const joined = await seedCampaign(owner, [[spam, "dm"], [player, "player"]], { name: campaignName("Free gems") });

    const refused = await adminTyping(["delete-account", email], "");
    assert.equal(refused.code, 2, refused.stderr);
    const named = refused.stdout.trimEnd().split("\n").map((line) => line.split("  ")[0]);
    assert.deepEqual(new Set(named), new Set([solo, joined]));
    const listed = (await admin(["campaigns"])).stdout;
    for (const id of named) {
      assert.match(listed, new RegExp(`^${id}\\t`, "m"));
      const name = (await owner.query<{ name: string }>("select name from campaigns where id = $1", [id])).rows[0]?.name ?? "";
      const out = await adminTyping(["delete-campaign", id!], `${name}\n`);
      assert.equal(out.code, 0, out.stderr);
    }
    const out = await adminTyping(["delete-account", email], `${email}\n`);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(await count("select 1 from users where id = $1", [spam]), 0);
    assert.equal(await count("select 1 from users where id = $1", [player]), 1, "the player's account stays");
    assert.doesNotMatch((await admin(["campaigns"])).stdout, new RegExp(`${solo}|${joined}`));
  });
});

describe("a refusal repeats nothing typed", () => {
  // Error messages go to stderr, which the owner may keep as a record, and a misplaced argument can be a campaign's name, an address or a link with its token.
  const name = `Free gold ${randomUUID().slice(0, 8)}`;
  const address = `stray-${randomUUID().slice(0, 8)}@example.com`;
  const token = `canary${randomUUID().replaceAll("-", "")}`;
  const link = `${ORIGIN}/signup#invite=${token}`;
  before(() => canaries.push(name, address, token));

  test("an ID argument that is not one, for every command that takes an ID", async () => {
    for (const [command, words] of [
      ["delete-campaign", "That is not a campaign ID. `campaigns` lists them.\n"],
      ["revoke-invite", "That is not an invite ID. `invites` lists them.\n"],
    ] as const) {
      for (const value of [name, address, link]) {
        const out = await adminTyping([command, value], "anything\n");
        assert.equal(out.code, 2, `${command} ${value}`);
        assert.equal(out.stderr, words, `${command} ${value}`);
        assert.equal(out.stdout, "");
      }
    }
  });

  test("a command that takes an ID and is given none says what it needs", async () => {
    for (const [command, words] of [
      ["delete-campaign", "That command needs a campaign ID. `campaigns` lists them.\n"],
      ["revoke-invite", "That command needs an invite ID. `invites` lists them.\n"],
    ] as const) {
      const out = await adminTyping([command], "anything\n");
      assert.equal(out.code, 2, command);
      assert.equal(out.stderr, words, command);
      assert.equal(out.stdout, "");
    }
  });

  test("a command, a flag or a mode that is not one", async () => {
    for (const value of [name, address, link]) {
      const command = await admin([value]);
      assert.equal(command.code, 2);
      assert.match(command.stderr, /^That is not a command\.\n\nUsage: /);
      const invite = await admin(["invite", value]);
      assert.equal(invite.code, 2);
      assert.equal(invite.stderr, "invite takes --uses, --days and --note.\n");
      const mode = await admin(["signup-mode", value]);
      assert.equal(mode.code, 2);
      assert.equal(mode.stderr, "signup-mode takes open, invite or closed.\n");
      for (const out of [command, invite, mode]) assert.ok(!out.stderr.includes(value) && !out.stderr.includes(token));
    }
  });
});

describe("test-email", () => {
  const HOST = "smtp.hoard.test";
  const PASSWORD = "canary-smtp-password-61d0";
  let cert: Certificate;

  before(() => {
    cert = makeCertificate(HOST);
  });

  after(() => cert?.drop());

  /** The command with SMTP settings, its CONNECT going to a proxy of the test's own that tunnels it to a stub relay, whose certificate the command's Node trusts. */
  async function withRelay(stubOptions: { refuseLogin?: boolean; refuseRecipient?: boolean }, check: (out: Run, stub: SmtpStub, proxy: ConnectProxy) => Promise<void> | void) {
    const stub = await startSmtpStub({ certificate: cert, tlsMode: "starttls", ...stubOptions });
    const proxy = await startConnectProxy({ host: "127.0.0.1", port: stub.port });
    try {
      const out = await admin(["test-email", "Bree@Example.com"], "postgres://hoard:x@127.0.0.1:1/none", {
        SMTP_HOST: HOST,
        SMTP_FROM: "hoard@example.com",
        SMTP_USER: "hoard",
        SMTP_PASSWORD: PASSWORD,
        EGRESS_STRICT_PROXY: proxy.url,
        NODE_EXTRA_CA_CERTS: cert.certPath,
      });
      await check(out, stub, proxy);
      for (const text of [out.stdout, out.stderr]) assert.ok(!text.includes(PASSWORD) && !text.includes(Buffer.from(`\0hoard\0${PASSWORD}`).toString("base64")), text);
    } finally {
      await proxy.close();
      await stub.close();
    }
  }

  test("sends one email through the strict proxy with the SMTP settings, needing no database", async () => {
    await withRelay({}, (out, stub, proxy) => {
      assert.equal(out.code, 0, out.stderr);
      assert.equal(out.stdout, `Sent a test email to bree@example.com through ${HOST} on port 587. If it doesn't arrive, look in its spam folder and the relay's own log.\n`);
      assert.deepEqual(proxy.connects, [`CONNECT ${HOST}:587 HTTP/1.1`]);
      assert.deepEqual(stub.logins, [{ user: "hoard", pass: PASSWORD }]);
      assert.equal(stub.messages.length, 1);
      assert.deepEqual(stub.messages[0]?.to, ["bree@example.com"]);
      assert.match(stub.messages[0]?.data ?? "", /^Subject: Test email from Raccoon Hoard$/m);
      assert.match(stub.messages[0]?.data ?? "", /The SMTP settings on hoard\.example\.com work\./);
      assert.deepEqual(
        records(out.stderr).map(({ msg, kind }) => ({ msg, kind })),
        [{ msg: "email sent", kind: "test" }],
      );
    });
  });

  test("reports a refused login in its own words, with the relay's code and never the password", async () => {
    await withRelay({ refuseLogin: true }, (out, stub) => {
      assert.equal(out.code, 1);
      assert.equal(stub.messages.length, 0);
      assert.match(out.stderr, /^No test email went out\. The relay refused the login \(535\)\. Check SMTP_USER and SMTP_PASSWORD\.$/m);
      assert.ok(!out.stderr.includes("@"), "the error names no address");
      assert.deepEqual(
        records(out.stderr).map(({ msg, kind, responseCode }) => ({ msg, kind, responseCode })),
        [{ msg: "email failed", kind: "test", responseCode: 535 }],
      );
    });
  });

  test("reports a refused recipient, and its stderr line holds the code and not the address the relay quoted", async () => {
    await withRelay({ refuseRecipient: true }, (out) => {
      assert.equal(out.code, 1);
      assert.match(out.stderr, /The relay refused the sender or the recipient \(550\)\./);
      const lines = out.stderr.split("\n").filter((l) => l.startsWith("{"));
      assert.equal(lines.length, 1);
      assert.ok(!lines[0]?.includes("bree"), lines[0]);
      assert.ok(!out.stderr.includes("Recipient address rejected"), "never the relay's text");
    });
  });

  test("with DEV_MAIL_DIR, writes the email to a file there", async () => {
    const mailDir = path.join(tmpdir(), `hoard-admin-mail-${randomUUID()}`);
    try {
      const out = await admin(["test-email", "bree@example.com"], "postgres://hoard:x@127.0.0.1:1/none", { DEV_MAIL_DIR: mailDir });
      assert.equal(out.code, 0, out.stderr);
      assert.equal(out.stdout, `Wrote a test email for bree@example.com to ${mailDir}, since DEV_MAIL_DIR is set.\n`);
      const files = readdirSync(mailDir);
      assert.equal(files.length, 1);
      const mail = JSON.parse(readFileSync(path.join(mailDir, files[0] ?? ""), "utf8")) as { subject: string; to: unknown };
      assert.equal(mail.subject, "Test email from Raccoon Hoard");
      assert.deepEqual(mail.to, [{ name: "", address: "bree@example.com" }]);
    } finally {
      rmSync(mailDir, { recursive: true, force: true });
    }
  });

  test("refuses on a server without email, and an argument that is not one address", async () => {
    const none = await admin(["test-email", "bree@example.com"]);
    assert.equal(none.code, 2);
    assert.match(none.stderr, /^This server has no SMTP settings, so it sends no email\./);
    for (const args of [[], ["bree"], ["a@example.com, b@example.com"]]) {
      const out = await admin(["test-email", ...args], db.url, { DEV_MAIL_DIR: path.join(tmpdir(), `hoard-admin-mail-${randomUUID()}`) });
      assert.equal(out.code, 2, JSON.stringify(args));
      assert.match(out.stderr, /^(That is not an email address|That command needs an email address)\.\n$/);
      assert.equal(records(out.stderr).length, 0);
    }
  });
});

describe("reset-link", () => {
  test("prints a link that works once for 24 hours, voids the account's older links and spends no mail budget", async () => {
    const email = `forgetful-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(email);
    const id = await insertAccount(pool, { email });
    const store = new SessionStore(pool, { name: "hoard", secure: false });
    const session = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
    canaries.push(session!.token);
    const token = (out: Run) => {
      const found = new RegExp(`^${ORIGIN.replace(/\./g, "\\.")}/reset#token=([A-Za-z0-9_-]{43})$`, "m").exec(out.stdout)?.[1];
      assert.ok(found, out.stdout);
      canaries.push(found);
      return found;
    };
    const first = await admin(["reset-link", email.toUpperCase()]);
    assert.equal(first.code, 0, first.stderr);
    const older = token(first);
    const second = await admin(["reset-link", ` ${email} `]);
    const newer = token(second);
    assert.match(second.stdout, /for 24 hours/);
    assert.deepEqual(
      records(second.stderr).map(({ msg, accountId }) => ({ msg, accountId })),
      [{ msg: "reset link made", accountId: id }],
    );
    const { rows } = await pool.query<{ hours: number }>("select extract(epoch from expires_at - created_at) / 3600 as hours from email_tokens where token_hash = $1", [sha256(newer)]);
    assert.equal(Math.round(rows[0]!.hours), 24, "D-261129-15");
    assert.equal(await count("select 1 from rate_events where key like 'mail:%' or key like 'notice:%'"), 0, "printed, not mailed, so no mail budget");

    const app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log: new LogCapture(), dist: null });
    try {
      const reset = (t: string) =>
        app.inject({ method: "POST", url: "/api/password/reset", headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" }, payload: JSON.stringify({ token: t, password: "otter-lantern-maple-harbor-kettle" }) });
      assert.equal((await reset(older)).statusCode, 410, "the newer link voided the older");
      assert.equal((await reset(newer)).statusCode, 204);
      assert.equal((await reset(newer)).statusCode, 410, "once");
      assert.equal(await count("select 1 from auth_sessions where user_id = $1", [id]), 0, "every device signed out");
    } finally {
      await app.close();
    }
  });

  test("refuses what is not an address, and an address no account uses, making nothing and naming no address", async () => {
    const before = await count("select 1 from email_tokens");
    const words = new Map([
      ["", "That command needs an email address."],
      ["not an address", "That is not an email address."],
      ["nobody@example.com", "No account uses that address."],
    ]);
    for (const [arg, said] of words) {
      const out = await admin(["reset-link", ...(arg === "" ? [] : [arg])]);
      assert.equal(out.code, 2, arg);
      assert.equal(out.stderr, `${said}\n`, `${arg}: the error names no address`);
    }
    assert.equal(await count("select 1 from email_tokens"), before);
  });

  test("marks the link as the owner's, and says what else it does where the provider signs people in", async () => {
    const provider = { OIDC_ISSUER: "https://id.example.com", OIDC_CLIENT_ID: "hoard", OIDC_PROVIDER_NAME: "Example ID" };
    const email = `forgetful-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(email);
    const id = await insertAccount(pool, { email });
    await pool.query("update users set password_hash = null where id = $1", [id]);
    await pool.query("insert into sso_identities (issuer, subject, user_id, label) values ($1, $2::text, $2::text::uuid, 'forgetful')", [provider.OIDC_ISSUER, id]);
    const rowOf = async (env: Record<string, string>) => (await admin(["accounts"], db.url, env)).stdout.split("\n").find((l) => l.startsWith(id))?.split("\t").slice(-2);
    assert.deepEqual([await rowOf({}), await rowOf(provider)], [["no", "no"], ["no", "yes"]]);

    const on = await admin(["reset-link", email], db.url, provider);
    assert.match(on.stdout, /Every device is signed out when it is used:\n/);
    assert.match(on.stdout, /\nIt also unlinks Example ID, if the account is linked there\.\nIf somebody else gets into the account, they can end this link before it is used\. Run `recover` for the account instead\.\n$/);
    const off = await admin(["reset-link", email], db.url, { ...provider, OIDC_PASSWORD_LOGIN: "false" });
    assert.match(off.stdout, /Whoever uses it is signed in to the account, and every other device is signed out:\n/);
    assert.equal(await count("select 1 from email_tokens where user_id = $1 and purpose = 'reset' and by_owner and used_at is null", [id]), 1);
    const without = (await admin(["reset-link", email])).stdout;
    assert.doesNotMatch(without, /unlink/);
    assert.match(without, /Run `recover` for the account instead\.\n$/);
  });

  test("help lists it", async () => {
    assert.ok((await admin(["help"])).stdout.includes("  reset-link <email>  "));
  });
});

describe("recover", () => {
  const provider = { OIDC_ISSUER: "https://id.example.com", OIDC_CLIENT_ID: "hoard", OIDC_PROVIDER_NAME: "Example ID" };

  /** An account somebody else gets into: with a password and a link, on that many devices. */
  async function overrun(devices: number): Promise<{ id: string; email: string }> {
    const email = `overrun-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(email);
    const id = await insertAccount(pool, { email });
    await pool.query("insert into sso_identities (issuer, subject, user_id, label) values ($1, $2::text, $2::text::uuid, 'overrun')", [provider.OIDC_ISSUER, id]);
    for (let i = 0; i < devices; i++) await signIn(id);
    return { id, email };
  }
  const left = async (id: string) => ({
    passwords: await count("select 1 from users where id = $1 and password_hash is not null", [id]),
    links: await count("select 1 from sso_identities where user_id = $1", [id]),
    sessions: await count("select 1 from auth_sessions where user_id = $1", [id]),
  });

  // What each part ends, alone and in a race, is server/accounts/recover.itest.ts's. This is the command around it.
  test("ends every way into that account alone, and prints a link that opens it, with single sign-on or without", async () => {
    const other = await overrun(1);
    for (const [env, opens] of [[{}, "Every device is signed out when it is used:"], [provider, "Every device is signed out when it is used:"], [{ ...provider, OIDC_PASSWORD_LOGIN: "false" }, "Whoever uses it is signed in to the account, and every other device is signed out:"]] as const) {
      const a = await overrun(2);
      const earlier = /#token=(\S+)/.exec((await admin(["reset-link", a.email], db.url, env)).stdout)?.[1] ?? "";
      const out = await admin(["recover", ` ${a.email.toUpperCase()} `], db.url, env);
      assert.equal(out.code, 0, out.stderr);
      const token = /#token=([A-Za-z0-9_-]{43})$/m.exec(out.stdout)?.[1] ?? "";
      canaries.push(earlier, token);
      assert.equal(
        out.stdout,
        [
          `Ended every way into the account of ${a.email}: its password, its link to a sign-in provider, every link sent for it, and 2 signed-in devices. Its pages and campaigns are as they were.`,
          `A link that sets a new password for ${a.email}, for 24 hours. ${opens}`,
          `${ORIGIN}/reset#token=${token}`,
          "The link is shown only now. Send it to the person it is for, and only to their own address or in person.",
          "",
        ].join("\n"),
      );
      assert.deepEqual(
        records(out.stderr).map(({ msg, accountId, reason, count: n }) => ({ msg, accountId, reason, n })),
        [
          { msg: "sessions ended", accountId: a.id, reason: "recovered", n: 2 },
          { msg: "account recovered", accountId: a.id, reason: undefined, n: undefined },
        ],
      );
      assert.deepEqual(await left(a.id), { passwords: 0, links: 0, sessions: 0 });
      const { rows } = await pool.query<{ token_hash: Buffer; by_owner: boolean; hours: number }>("select token_hash, by_owner, round(extract(epoch from expires_at - created_at) / 3600)::int as hours from email_tokens where user_id = $1", [a.id]);
      assert.deepEqual(rows, [{ token_hash: sha256(token), by_owner: true, hours: 24 }]);
    }
    assert.deepEqual(await left(other.id), { passwords: 1, links: 1, sessions: 1 });
  });

  test("with a new address moves the account there, and refuses one another account uses, or that is no address, changing nothing", async () => {
    const mailDir = mkdtempSync(path.join(tmpdir(), "hoard-recover-"));
    try {
      const [a, other] = [await overrun(1), await overrun(0)];
      const own = `own-${randomUUID().slice(0, 8)}@example.com`;
      canaries.push(own);
      const before = await pool.query("select * from users where id = $1", [a.id]);
      for (const [typed, words] of [
        [other.email, "Another account uses the new address, so nothing was changed. If its person doesn't need that account, delete it first with `delete-account`. Otherwise use another address of theirs."],
        ["bree", "That is not an email address."],
        [` ${a.email.toUpperCase()}`, "Both addresses are the same. To keep the address the account has, give it once."],
      ] as const) {
        const refused = await admin(["recover", a.email, typed], db.url, { DEV_MAIL_DIR: mailDir });
        assert.deepEqual([refused.code, refused.stdout, refused.stderr], [2, "", `${words}\n`]);
      }
      assert.deepEqual([(await pool.query("select * from users where id = $1", [a.id])).rows, await left(a.id)], [before.rows, { passwords: 1, links: 1, sessions: 1 }]);

      const out = await admin(["recover", a.email, ` ${own.toUpperCase()} `], db.url, { DEV_MAIL_DIR: mailDir });
      assert.equal(out.code, 0, out.stderr);
      canaries.push(/#token=([A-Za-z0-9_-]{43})$/m.exec(out.stdout)?.[1] ?? "");
      const [ended, moved, link] = out.stdout.split("\n");
      assert.ok(ended!.startsWith(`Ended every way into the account of ${a.email}: `));
      assert.deepEqual([moved, link], [`Its address is ${own} now.`, `A link that sets a new password for ${own}, for 24 hours. Every device is signed out when it is used:`]);
      assert.doesNotMatch(out.stdout, /Forgot password/, "nobody else reads the mail there");
      assert.deepEqual(records(out.stderr).map(({ msg }) => msg), ["email changed", "sessions ended", "account recovered"]);
      assert.deepEqual((await pool.query("select email, email_confirmed_at from users where id = $1", [a.id])).rows, [{ email: own, email_confirmed_at: null }]);
      assert.equal(readdirSync(mailDir).length, 0, "it sends no mail");

      // With the address kept, whoever reads the mail there can still ask for a link, where Forgot password works.
      const warned = /\nWhoever reads the mail at that address can still get in with Forgot password, and gets a mail when the link is used\. If somebody changed the address, run `recover` again with the person's own address after it\.\n$/;
      assert.match((await admin(["recover", own], db.url, { DEV_MAIL_DIR: mailDir })).stdout, warned);
      assert.doesNotMatch((await admin(["recover", own], db.url, { ...provider, OIDC_PASSWORD_LOGIN: "false", DEV_MAIL_DIR: mailDir })).stdout, /Forgot password/);
      assert.doesNotMatch((await admin(["recover", own])).stdout, /Forgot password/, "nor without mail");
    } finally {
      rmSync(mailDir, { recursive: true, force: true });
    }
  });

  test("works on an account with nothing left to end, and refuses an address no account uses", async () => {
    const a = await overrun(0);
    await admin(["recover", a.email]);
    const again = await admin(["recover", a.email]);
    assert.match(again.stdout, /, and 0 signed-in devices\. .*\nA link that sets a new password for /);
    assert.deepEqual(records(again.stderr).map(({ msg }) => msg), ["account recovered"]);
    assert.equal(await count("select 1 from email_tokens where user_id = $1", [a.id]), 1);
    const nobody = `nobody-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(nobody);
    const none = await admin(["recover", nobody], db.url, provider);
    assert.deepEqual([none.code, none.stdout, none.stderr], [2, "", "No account uses that address.\n"]);
  });
});

describe("an account that moves while a command waits for its lock", () => {
  /**
   * Runs a command against an account whose row another transaction holds,
   * as the server's email change does, and moves the account to another
   * address under that lock once the command waits on it: the command
   * found the account by the address typed before the move, and must not
   * act on it after.
   */
  async function movedUnderLock(accountId: string, run: () => Promise<Run>): Promise<Run> {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked = () => {};
    const hasLock = new Promise<void>((resolve) => (locked = resolve));
    const moved = `moved-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(moved);
    const change = withTx(pool, async (tx) => {
      await tx.query("select 1 from users where id = $1 for update", [accountId]);
      locked();
      await held;
      await tx.query("update users set email = $2 where id = $1", [accountId, moved]);
    });
    await hasLock;
    let done = false;
    const running = run().finally(() => (done = true));
    const deadline = Date.now() + 5_000;
    let waiting = false;
    while (Date.now() < deadline && !waiting && !done) {
      const { rows } = await owner.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
      waiting = (rows[0]?.n ?? 0) > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(waiting && !done, "the command waits on the account's row");
    release();
    await change;
    return running;
  }

  async function signedInAccount(): Promise<{ id: string; email: string }> {
    const email = `mover-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(email);
    const id = await insertAccount(pool, { email });
    const store = new SessionStore(pool, { name: "hoard", secure: false });
    const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
    canaries.push(row!.token);
    return { id, email };
  }

  test("reset-link prints nothing and leaves the account's links as they were", async () => {
    const a = await signedInAccount();
    await pool.query("insert into email_tokens (token_hash, purpose, email, user_id, auth_epoch, expires_at) values ($1, 'reset', $2, $3, 0, now() + interval '30 minutes')", [sha256(randomUUID()), a.email, a.id]);
    const out = await movedUnderLock(a.id, () => admin(["reset-link", a.email]));
    assert.equal(out.code, 2);
    assert.equal(out.stderr, "No account uses that address.\n");
    assert.doesNotMatch(out.stdout, /reset#token=/);
    assert.equal(await count("select 1 from email_tokens where user_id = $1 and purpose = 'reset'", [a.id]), 1, "the older link was not voided");
  });

  test("sign-out ends no session", async () => {
    const a = await signedInAccount();
    const out = await movedUnderLock(a.id, () => admin(["sign-out", a.email]));
    assert.equal(out.code, 2);
    assert.equal(out.stderr, "No account uses that address.\n");
    assert.equal(await count("select 1 from auth_sessions where user_id = $1", [a.id]), 1);
  });

  test("recover prints nothing, and leaves the password, the link and the session", async () => {
    const a = await signedInAccount();
    await pool.query("insert into sso_identities (issuer, subject, user_id, label) values ('https://id.example.com', $1::text, $1::text::uuid, 'mover')", [a.id]);
    const out = await movedUnderLock(a.id, () => admin(["recover", a.email]));
    assert.deepEqual([out.code, out.stdout, out.stderr], [2, "", "No account uses that address.\n"]);
    const { rows } = await pool.query("select password_hash is not null as password, auth_epoch from users where id = $1", [a.id]);
    assert.deepEqual(rows, [{ password: true, auth_epoch: 1 }]);
    assert.deepEqual([await count("select 1 from sso_identities where user_id = $1", [a.id]), await count("select 1 from auth_sessions where user_id = $1", [a.id])], [1, 1]);
  });

  test("delete-account deletes nothing", async () => {
    const a = await signedInAccount();
    const out = await movedUnderLock(a.id, () => adminTyping(["delete-account", a.email], `${a.email}\n`));
    assert.equal(out.code, 2);
    assert.match(out.stderr, /^No account uses that address\.$/m);
    assert.equal(records(out.stderr).length, 0);
    assert.equal(await count("select 1 from users where id = $1", [a.id]), 1);
    assert.equal(await count("select 1 from auth_sessions where user_id = $1", [a.id]), 1);
  });
});

describe("the command's stderr", () => {
  test("holds no token, address or campaign name from any run above", () => {
    assert.ok(canaries.length > 5);
    for (const canary of canaries) assert.ok(!allStderr.includes(canary), `stderr holds ${canary.slice(0, 12)}...`);
  });
});
