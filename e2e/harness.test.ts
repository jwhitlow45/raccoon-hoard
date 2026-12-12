import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DEVELOPMENT_IMAGE_DIR } from "../server/config.ts";
import { newImageDir, ROOT, serverEnv } from "./harness.ts";

/*
 * The browser tests' servers each run on a database of the test's own, and
 * a server's hourly cleanup and orphan sweep move to the trash the files
 * under its IMAGE_DIR that no row of its own database names
 * (docs/design/m4b-images.md, section 5.10). So each server gets an empty
 * IMAGE_DIR of its own, never development's folder, whatever the shell
 * sets, which `startServer()` removes once the server exits.
 */

test("each browser test's server gets an empty image folder of its own, outside the repository, whatever the shell's IMAGE_DIR", () => {
  const [one, two] = [newImageDir(), newImageDir()];
  const shell = process.env.IMAGE_DIR;
  try {
    assert.notEqual(one, two);
    for (const dir of [one, two]) {
      assert.deepEqual(readdirSync(dir), [], "made empty");
      assert.equal(statSync(dir).mode & 0o777, 0o700, "and its owner's alone");
      assert.ok(!path.resolve(dir).startsWith(ROOT), "outside the repository, so never development's data/images");
    }
    process.env.IMAGE_DIR = DEVELOPMENT_IMAGE_DIR;
    const env = serverEnv({ port: 4999, databaseUrl: "postgres://hoard:hoard@localhost:5436/hoard_e2e" }, one);
    assert.equal(env.IMAGE_DIR, one);
    assert.equal(env.DATABASE_URL, "postgres://hoard:hoard@localhost:5436/hoard_e2e");
    assert.equal(serverEnv({ port: 4999, databaseUrl: "x", env: { IMAGE_DIR: two } }, one).IMAGE_DIR, two, "a test may still name one itself");
  } finally {
    if (shell === undefined) delete process.env.IMAGE_DIR;
    else process.env.IMAGE_DIR = shell;
    for (const dir of [one, two]) rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(!existsSync(one));
});
