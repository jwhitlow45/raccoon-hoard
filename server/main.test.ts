import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const PASSWORD = "canary-boot-password-71aa";

test("a failed boot exits 1 with one scrubbed line, never Node's dump of the error", () => {
  // Port 1 refuses at once, so the schema step fails the way an unreachable database does.
  const run = spawnSync(process.execPath, [MAIN], {
    env: { PATH: process.env.PATH, NODE_ENV: "development", DATABASE_URL: `postgres://hoard:${PASSWORD}@127.0.0.1:1/hoard` },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(run.status, 1, run.stderr);
  const last = JSON.parse(run.stderr.trim().split("\n").at(-1)!) as { msg: string; err: Record<string, unknown> };
  assert.equal(last.msg, "boot failed");
  assert.deepEqual(Object.keys(last.err).sort(), ["code", "message", "stack", "type"]);
  assert.equal(last.err.code, "ECONNREFUSED");
  assert.ok(!run.stderr.includes(PASSWORD));
  assert.ok(!run.stderr.includes("syscall"), "Node's dump of the error's properties stays out");
});
