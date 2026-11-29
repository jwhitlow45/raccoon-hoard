import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readTree } from "./sync.ts";

/**
 * Every app carries core/, and the SRD's license wants its notice wherever
 * its material goes. So NOTICE.md lands in the tag that first moves SRD
 * material, and until then CREDITS.md says that it will.
 */
const coreDir = fileURLToPath(new URL(".", import.meta.url));

test("NOTICE.md comes with the first SRD file, and CREDITS.md says so until then", { skip: existsSync(path.join(coreDir, "NOTICE.md")) ? "NOTICE.md is here" : false }, () => {
  const srd = readTree(coreDir).filter((file) => file.path.split("/").some((part) => /srd/i.test(part)));
  assert.deepEqual(srd.map((file) => file.path), [], "SRD material ships only with core/NOTICE.md");
  assert.match(readFileSync(path.join(coreDir, "CREDITS.md"), "utf8"), /NOTICE\.md/, "CREDITS.md says when NOTICE.md arrives");
});
