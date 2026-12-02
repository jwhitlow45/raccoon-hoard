import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The zod that Hoard's schemas, and core's, were last checked with. A zod
 * release can change what a schema accepts with no change to Hoard or core,
 * so a bump (Dependabot's included) fails here and is checked on purpose.
 * Hoard pins zod rather than core, so a zod bump in one app never waits on
 * a core tag. RaccoonVTT pins it the same way, beside its OP_VERSION.
 */
const ZOD = "4.6.7";

test("zod resolves to the version Hoard's schemas were checked with", () => {
  const { version } = JSON.parse(readFileSync(fileURLToPath(import.meta.resolve("zod/package.json")), "utf8")) as { version: string };
  assert.equal(
    version,
    ZOD,
    `zod is now ${version}, pinned ${ZOD}. A zod change changes how display names, campaign names, stat block files and every request body are checked. ` +
      "Move this pin in a change of its own, after reading zod's release notes for string, refine and error changes, " +
      "with the unit, integration and e2e suites green, and with jitless mode still keeping eval off the pages (shared/accounts.ts).",
  );
});
