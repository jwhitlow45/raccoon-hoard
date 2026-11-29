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
import { runSchema } from "./db.ts";
import { scratchDatabase, testPool } from "./itesting.ts";

/**
 * The boot line `sign-up mode` (docs/design/m1-accounts.md, section 2 and
 * Appendix I), written by the real server once the schema has run.
 */

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let mailDir: string;

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await runSchema(pool);
  mailDir = mkdtempSync(path.join(tmpdir(), "hoard-boot-mail-"));
});

after(async () => {
  await pool?.end();
  await db?.drop();
  rmSync(mailDir, { recursive: true, force: true });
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
  const child = spawn(process.execPath, [MAIN], {
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "development", DATABASE_URL: db.url, PORT: String(await freePort()), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  try {
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    for await (const text of createInterface({ input: child.stdout })) {
      const line = JSON.parse(text) as Record<string, unknown>;
      if (line.msg === "sign-up mode") {
        clearTimeout(timer);
        return line;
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
});
