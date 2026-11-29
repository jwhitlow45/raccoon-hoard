import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readTree, readVersion, treeHash } from "./sync.ts";

/**
 * An app carries core/ as a copy of a raccoon-core tag, so an edit made in
 * the copy would be lost at the next sync and would split the apps' code.
 * This fails the app's CI on any such edit. Inside raccoon-core, core/ is
 * the source and has no VERSION, so it skips.
 */
const coreDir = fileURLToPath(new URL(".", import.meta.url));
const version = readVersion(coreDir);

test("core/ is exactly the raccoon-core tag its VERSION names", { skip: version === null ? "no core/VERSION, as in raccoon-core itself" : false }, () => {
  assert.ok(version);
  const actual = treeHash(readTree(coreDir));
  assert.equal(
    actual,
    version.sha256,
    `core/ no longer matches raccoon-core ${version.tag} (commit ${version.commit}): its files hash to ${actual}, not ${version.sha256}. ` +
      "core/ is a copy, so make the change in raccoon-core, tag it, and run `pnpm core:sync <path-to-raccoon-core> <tag>` here to replace the copy. " +
      "Comparing core/ with that tag in a raccoon-core clone shows what differs.",
  );
});
