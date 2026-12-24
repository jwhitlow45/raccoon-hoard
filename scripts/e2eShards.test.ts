import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, globSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { e2eFiles, NEW_FILE_SECONDS, SECONDS, secondsOf, shards } from "./e2eShards.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts", "e2eShards.ts");

describe("the browser tests' shards", () => {
  const files = e2eFiles();

  test("the files are the ones the e2e glob matches", () => {
    const globbed = globSync("e2e/**/*.e2e.ts", { cwd: ROOT }).map((f) => f.split(path.sep).join("/")).sort();
    assert.ok(files.length > 20, `${files.length} files`);
    assert.deepEqual(files, globbed);
  });

  test("every file's path is plain, since `node --test` reads each argument as a glob too", () => {
    // A space or a glob character would let the job run another file than the one named, or none, with no error.
    for (const file of files) assert.match(file, /^[\w./-]+$/);
  });

  test("a file in a folder under e2e/ counts, and a helper does not", () => {
    const root = mkdtempSync(path.join(tmpdir(), "hoard-e2e-shards-"));
    try {
      mkdirSync(path.join(root, "e2e", "nested"), { recursive: true });
      for (const f of ["e2e/top.e2e.ts", "e2e/nested/deep.e2e.ts", "e2e/helper.ts", "e2e/unit.test.ts"]) writeFileSync(path.join(root, f), "");
      assert.deepEqual(e2eFiles(root), ["e2e/nested/deep.e2e.ts", "e2e/top.e2e.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("every file lands in exactly one shard, for any count", () => {
    for (let count = 1; count <= 4; count++) {
      const all = shards(files, count).flat();
      assert.deepEqual([...all].sort(), files, `${count} shards`);
      assert.equal(new Set(all).size, all.length, `${count} shards: no file twice`);
    }
  });

  test("a file the table does not name still lands in a shard, at the default seconds", () => {
    const more = [...files, "e2e/aNewOne.e2e.ts", "e2e/nested/another.e2e.ts"];
    const all = shards(more, 2).flat();
    assert.ok(all.includes("e2e/aNewOne.e2e.ts") && all.includes("e2e/nested/another.e2e.ts"));
    assert.equal(secondsOf("e2e/aNewOne.e2e.ts"), NEW_FILE_SECONDS);
  });

  test("the table names only files that exist, so a renamed file's seconds are not lost", () => {
    for (const name of Object.keys(SECONDS)) assert.ok(existsSync(path.join(ROOT, "e2e", name)), name);
  });

  test("two shards take about as long by the table: neither more than 52 percent of the whole", () => {
    const [one, two] = shards(files, 2).map((s) => s.reduce((sum, f) => sum + secondsOf(f), 0));
    const whole = one! + two!;
    assert.ok(Math.max(one!, two!) <= whole * 0.52, `${one} s and ${two} s`);
  });

  test("the longest file goes first, and a tie goes to the first lightest shard", () => {
    assert.deepEqual(shards(["e2e/a.e2e.ts", "e2e/b.e2e.ts", "e2e/c.e2e.ts"], 2, { "a.e2e.ts": 1, "b.e2e.ts": 1, "c.e2e.ts": 2 }), [["e2e/c.e2e.ts"], ["e2e/a.e2e.ts", "e2e/b.e2e.ts"]]);
    assert.deepEqual(shards(["e2e/a.e2e.ts", "e2e/b.e2e.ts"], 2, { "a.e2e.ts": 5, "b.e2e.ts": 5 }), [["e2e/a.e2e.ts"], ["e2e/b.e2e.ts"]]);
  });

  test("the script prints each shard's files, one a line, which together are every file", () => {
    const printed = [1, 2].flatMap((shard) => execFileSync(process.execPath, [SCRIPT, String(shard), "2"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n"));
    assert.deepEqual(printed.sort(), files);
  });

  test("the script refuses a shard outside 1 to count, so the job stops rather than run no file", () => {
    for (const args of [["0", "2"], ["3", "2"], ["1"], ["a", "2"], ["1.5", "2"]]) {
      const run = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });
      assert.notEqual(run.status, 0, args.join(" "));
      assert.equal(run.stdout, "", args.join(" "));
    }
  });
});
