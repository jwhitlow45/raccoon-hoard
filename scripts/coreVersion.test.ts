import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// core/integrity.test.ts skips when core/VERSION is missing, as it is in
// raccoon-core itself. Here it must exist, or a deleted VERSION would
// switch the integrity check off without a failure.
test("core/VERSION names the raccoon-core tag, commit and hash that core/ came from", () => {
  const version = JSON.parse(readFileSync(new URL("../core/VERSION", import.meta.url), "utf8")) as Record<string, unknown>;
  assert.match(String(version.tag), /^v\d+\.\d+\.\d+$/);
  assert.match(String(version.commit), /^[0-9a-f]{40}$/);
  assert.match(String(version.sha256), /^[0-9a-f]{64}$/);
});
