import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import pg from "pg";
import { setSignupMode } from "./accounts/signupMode.ts";
import { DEVELOPMENT_SECRET_KEY } from "./config.ts";
import { prepareDatabase } from "./db.ts";
import { asOwner, insertAccount, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool, Throwaways } from "./itesting.ts";

/**
 * The boot line `sign-up mode` (docs/design/m1-accounts.md, section 2 and
 * Appendix I), written by the real server once the schema has run.
 */

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let mailDir: string;
/** The servers' own IMAGE_DIR, since each runs on a scratch database and would treat development's images as no row's. */
let imageDir: string;

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
  mailDir = mkdtempSync(path.join(tmpdir(), "hoard-boot-mail-"));
  imageDir = mkdtempSync(path.join(tmpdir(), "hoard-boot-images-"));
});

after(async () => {
  await pool?.end();
  await db?.drop();
  rmSync(mailDir, { recursive: true, force: true });
  rmSync(imageDir, { recursive: true, force: true });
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

/** Boots the server, returns its `sign-up mode` line, and stops it. */
async function bootLine(env: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const lines = await bootLines(env);
  return lines.at(-1)!;
}

/** Boots the server, returns every stdout line up to its `sign-up mode` line, and stops it. */
async function bootLines(env: Record<string, string> = {}): Promise<Record<string, unknown>[]> {
  const child = spawn(process.execPath, [MAIN], {
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, PORT: String(await freePort()), IMAGE_DIR: imageDir, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const lines: Record<string, unknown>[] = [];
  try {
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    for await (const text of createInterface({ input: child.stdout })) {
      const line = JSON.parse(text) as Record<string, unknown>;
      lines.push(line);
      if (line.msg === "sign-up mode") {
        clearTimeout(timer);
        return lines;
      }
    }
    clearTimeout(timer);
    throw new Error(`the server wrote no sign-up mode line: ${stderr}`);
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
}

test("names the stored and the effective mode, and a stored open reads as invite without email", async () => {
  let line = await bootLine();
  assert.equal(line.level, 30);
  assert.deepEqual({ stored: line.stored, effective: line.effective }, { stored: "invite", effective: "invite" });

  await setSignupMode(pool, "open");
  line = await bootLine();
  assert.deepEqual({ stored: line.stored, effective: line.effective }, { stored: "open", effective: "invite" });

  // DEV_MAIL_DIR gives a development server email.
  line = await bootLine({ DEV_MAIL_DIR: mailDir });
  assert.deepEqual({ stored: line.stored, effective: line.effective }, { stored: "open", effective: "open" });

  await setSignupMode(pool, "closed");
  line = await bootLine();
  assert.deepEqual({ stored: line.stored, effective: line.effective }, { stored: "closed", effective: "closed" });

  // The server ran as the tests' shared role, and left none behind for this scratch database.
  const owner = ownerPool(db.url);
  try {
    const { rows } = await owner.query<{ n: number }>("select count(*)::int as n from pg_roles where rolname = $1 || '_app'", [new URL(db.url).pathname.slice(1)]);
    assert.equal(rows[0]?.n, 0);
  } finally {
    await owner.end();
  }
});

test("warns how many accounts have no way to sign in, and says nothing while each has one", async () => {
  const scratch = await scratchDatabase();
  try {
    const provider = { DATABASE_URL: scratch.url, OIDC_ISSUER: "https://id.example.com", OIDC_CLIENT_ID: "hoard" };
    const lockedOut = async (env: Record<string, string>) =>
      (await bootLines(env)).filter((l) => l.msg === "accounts with no way to sign in").map(({ level, accounts, passwordLogin }) => ({ level, accounts, passwordLogin }));
    assert.deepEqual(await lockedOut({ ...provider, OIDC_PASSWORD_LOGIN: "false" }), []);
    await asOwner(scratch.url, async (c) => {
      const [byPassword, linked] = [await insertAccount(c), await insertAccount(c)];
      assert.notEqual(byPassword, linked);
      await c.query("update users set password_hash = null where id = $1", [linked]);
      await c.query("insert into sso_identities (issuer, subject, user_id, label) values ($1, 'bree', $2, 'bree')", [provider.OIDC_ISSUER, linked]);
    });
    assert.deepEqual(await lockedOut(provider), []);
    assert.deepEqual(await lockedOut({ ...provider, OIDC_PASSWORD_LOGIN: "false" }), [{ level: 40, accounts: 1, passwordLogin: false }]);
    assert.deepEqual(await lockedOut({ DATABASE_URL: scratch.url }), [{ level: 40, accounts: 1, passwordLogin: true }], "with the provider turned off");
  } finally {
    await scratch.drop();
  }
});

test("writes a schema warning line at warn for settings stored on the app's role, before it serves", async () => {
  const throwaways = new Throwaways();
  try {
    const scratch = await throwaways.database();
    const app = throwaways.role();
    await prepareDatabase({ DATABASE_URL: scratch.url, appRole: app, secretKey: DEVELOPMENT_SECRET_KEY }, { warn: () => undefined });
    await asOwner(scratch.url, (c) => c.query(`alter role ${app} set statement_timeout = '1ms'`));
    const lines = await bootLines({ DATABASE_URL: scratch.url, DATABASE_APP_ROLE: app });
    const warnings = lines.filter((l) => l.msg === "schema warning");
    assert.deepEqual(
      warnings.map((l) => ({ level: l.level, warning: l.warning })),
      [{ level: 40, warning: `Removed the settings stored for the database role ${app}.` }],
    );
    assert.equal(lines.at(-1)?.msg, "sign-up mode", "and then it boots");
  } finally {
    await throwaways.cleanup();
  }
});
