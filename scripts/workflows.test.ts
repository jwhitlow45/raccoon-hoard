import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The rules every workflow follows (docs/development.md, "Continuous
 * integration"), read line by line from each file in .github/workflows,
 * since the repository has no YAML parser and the rules are about lines.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIR = path.join(ROOT, ".github", "workflows");
const workflows = readdirSync(DIR)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => ({ name: f, lines: readFileSync(path.join(DIR, f), "utf8").split("\n") }));

/** Each job under `jobs:`, by its id, with its own lines. */
function jobs(lines: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const start = lines.indexOf("jobs:");
  let current: string[] | null = null;
  for (const line of lines.slice(start + 1)) {
    const id = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)?.[1];
    if (id) out.set(id, (current = []));
    else if (/^\S/.test(line)) break;
    else current?.push(line);
  }
  return out;
}

describe("the workflows", () => {
  test("there is at least the CI workflow", () => {
    assert.ok(workflows.some((w) => w.name === "ci.yml"));
  });

  for (const { name, lines } of workflows) {
    describe(name, () => {
      test("every action is pinned by its full commit SHA, with its version in a comment", () => {
        for (const line of lines.filter((l) => /^\s*(-\s+)?uses:/.test(l))) {
          assert.match(line, /uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/, line.trim());
        }
      });

      test("starts with no permissions or read-only contents", () => {
        const at = lines.findIndex((l) => l.startsWith("permissions:"));
        assert.ok(at >= 0 && at < lines.indexOf("jobs:"), "a top-level permissions block before the jobs");
        const block = lines[at] === "permissions: {}" ? [] : lines.slice(at + 1).filter((_, i, rest) => rest.slice(0, i + 1).every((l) => /^\s+\S/.test(l)));
        assert.ok(lines[at] === "permissions: {}" || (block.length === 1 && block[0]!.trim() === "contents: read"), lines.slice(at, at + 3).join("\n"));
      });

      test("never runs on pull_request_target", () => {
        // Comments may name it, as ci.yml's does to say it is never used.
        assert.ok(!lines.some((l) => l.replace(/(^|\s)#.*$/, "").includes("pull_request_target")));
      });

      test("every job has a timeout, and every checkout keeps no credentials", () => {
        const all = jobs(lines);
        assert.ok(all.size > 0);
        for (const [id, body] of all) {
          assert.ok(body.some((l) => /^ {4}timeout-minutes: \d+$/.test(l)), `${id} has timeout-minutes`);
          body.forEach((line, i) => {
            if (!line.includes("uses: actions/checkout@")) return;
            assert.ok(body.slice(i + 1, i + 4).some((l) => l.trim() === "persist-credentials: false"), `${id}'s checkout sets persist-credentials: false`);
          });
        }
      });

      test("every tool it downloads is checked against a SHA-256 written in the workflow", () => {
        lines.forEach((line, i) => {
          if (!/\bcurl\b.*\s-o\s/.test(line)) return;
          assert.ok(lines.slice(i + 1, i + 3).some((l) => /sha256sum -c|shasum -a 256 -c/.test(l)), `checked after: ${line.trim()}`);
        });
      });
    });
  }

  test("CI's webkit job runs the WebKit the installed Playwright drives", () => {
    const { browsers } = JSON.parse(readFileSync(path.join(ROOT, "node_modules", "playwright-core", "browsers.json"), "utf8")) as { browsers: Array<{ name: string; revision: string }> };
    const ci = workflows.find((w) => w.name === "ci.yml")!.lines;
    assert.ok(ci.includes(`  WEBKIT_REVISION: ${browsers.find((b) => b.name === "webkit")!.revision}`), "WEBKIT_REVISION and its checksum follow playwright-core");
  });

  test("every job that runs integration or browser tests names their database, and the browser tests' port", () => {
    // The tests stop at import without them (server/testing.ts).
    const all = jobs(workflows.find((w) => w.name === "ci.yml")!.lines);
    const runs = (body: string[], files: RegExp) => body.some((l) => !/^\s*#/.test(l) && files.test(l));
    let seen = 0;
    for (const [id, body] of all) {
      const browser = runs(body, /\.e2e\.ts\b|e2eShards\.ts/);
      if (!browser && !runs(body, /\.itest\.ts\b/)) continue;
      seen++;
      assert.ok(body.some((l) => /^ {6}DATABASE_URL: postgres:\/\/\S+\/\w+$/.test(l)), `${id} names a database in DATABASE_URL`);
      if (browser) assert.ok(body.some((l) => /^ {6}E2E_PORT: \d+$/.test(l)), `${id} names E2E_PORT`);
    }
    assert.ok(seen >= 3, `${seen} jobs run such tests`);
  });

  test("each of CI's sharded jobs runs shards 1 to N of N, and CI passed needs it, so no file is left out", () => {
    const all = jobs(workflows.find((w) => w.name === "ci.yml")!.lines);
    const needs = all.get("ci-passed")?.find((l) => /^ {4}needs: \[/.test(l)) ?? "";
    const splits: [string, RegExp][] = [
      ["integration", /--test-shard="\$SHARD\/(\d+)"/],
      ["e2e", /scripts\/e2eShards\.ts "\$SHARD" (\d+)/],
    ];
    for (const [id, split] of splits) {
      const body = all.get(id);
      assert.ok(body, id);
      const list = body.map((l) => /^ {8}shard: \[([\d, ]+)\]$/.exec(l)?.[1]).find(Boolean);
      const count = body.map((l) => split.exec(l)?.[1]).find(Boolean);
      assert.ok(list && count, `${id} has a shard matrix and splits its files by it`);
      assert.deepEqual(
        list.split(",").map((n) => Number(n.trim())),
        Array.from({ length: Number(count) }, (_, i) => i + 1),
        `${id}'s matrix lists every shard of ${count}`,
      );
      assert.ok(new RegExp(`[[ ]${id}[,\\]]`).test(needs), `CI passed needs ${id}`);
    }
  });

  test("CI's unit job runs exactly the files `pnpm test` runs", () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const patterns = (text: string) => [...text.matchAll(/"([^"]+\*\.test\.ts)"/g)].map((m) => m[1]);
    const ci = workflows.find((w) => w.name === "ci.yml")!.lines.find((l) => l.includes("node --test") && l.includes("*.test.ts"));
    assert.ok(ci, "the unit job's command");
    assert.deepEqual(patterns(ci), patterns(pkg.scripts.test!));
  });
});
