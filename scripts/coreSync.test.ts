import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// core/sync.ts builds the new copy in `.core-sync-*` and moves the old one
// to `.core-old-*`, both in the repository's root. A sync killed partway
// leaves one behind. Core's own check of this skips in an app's copy, since
// the .gitignore that matters is the app's.
test("the .gitignore lists the folders a killed core sync can leave", () => {
  const lines = readFileSync(new URL("../.gitignore", import.meta.url), "utf8").split("\n");
  for (const pattern of [".core-sync-*/", ".core-old-*/"]) assert.ok(lines.includes(pattern), `.gitignore does not list ${pattern}`);
});
