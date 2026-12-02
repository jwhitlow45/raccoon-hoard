import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { treeHash } from "../../sync.ts";
import { STAT_BLOCK_SCHEMA_VERSION } from "./statBlock.ts";

/**
 * The files that make the stat block's shape, by their paths inside core/.
 * An app hashes the same five beside its own versions, so a shape that
 * changes here without a raised STAT_BLOCK_SCHEMA_VERSION fails in core
 * before any app syncs it. image.ts and imageBounds.ts count too, though a
 * stat block file holds no image: an app's gate counts all five, so a change
 * to them alone must raise the version as well.
 */
const SHAPE_FILES = ["rules/text.ts", "rules/imageBounds.ts", "rules/image.ts", "rules/dnd5e/cr.ts", "rules/dnd5e/statBlock.ts"];

/**
 * One row per shape a tag has carried, oldest first. Add a row with each
 * change to a shape file, and never edit one, since each holds what a tag
 * shipped. The version only rises, and a raise that changes nothing in a
 * file costs no reader anything, since the writer writes the lowest version
 * that holds a block. The hash is `treeHash` over SHAPE_FILES, as in
 * core/VERSION, so `shasum -a 256` over the five files from inside core/,
 * sorted by path, then over its output, checks it by hand.
 */
const SHAPES = [{ sha256: "79b1071695a63e222a33d0c0200195a613fe1d85e19d8d05b45f33e956f7da25", schemaVersion: 1 }];

const coreDir = fileURLToPath(new URL("../../", import.meta.url));

function shapeHash(): string {
  return treeHash(SHAPE_FILES.map((file) => ({ path: file, content: readFileSync(path.join(coreDir, file)) })));
}

/**
 * Specifiers a file imports as values, read as RaccoonVTT's
 * client/lib/serverImports.test.ts reads them. Only a whole `import type` or
 * `export type` is erased: `import { type A } from` still loads the module.
 */
function valueImports(source: string): string[] {
  const found: string[] = [];
  for (const m of source.matchAll(/(?:^|[;\n])\s*(?:import|export)(\s+type\b)?[^"';]*?\bfrom\s*["']([^"']+)["']/g)) if (!m[1] && m[2]) found.push(m[2]);
  for (const m of source.matchAll(/(?:^|[;\n])\s*import\s*["']([^"']+)["']/g)) if (m[1]) found.push(m[1]);
  for (const m of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g)) if (m[1]) found.push(m[1]);
  return found;
}

/** The imports in a shape file's source that name anything but zod or another shape file. */
function outsideImports(file: string, source: string): string[] {
  return valueImports(source).filter((specifier) => {
    if (specifier === "zod") return false;
    if (!specifier.startsWith(".")) return true;
    return !SHAPE_FILES.includes(path.posix.join(path.posix.dirname(file), specifier));
  });
}

describe("the stat block's shape and its schema version", () => {
  test("the five shape files hash to the last row of SHAPES, which names STAT_BLOCK_SCHEMA_VERSION", () => {
    const actual = shapeHash();
    const last = SHAPES.at(-1)!;
    assert.equal(
      actual,
      last.sha256,
      `core's stat block shape changed (sha256 ${actual}, pinned ${last.sha256}). ` +
        "Raise STAT_BLOCK_SCHEMA_VERSION in rules/dnd5e/statBlock.ts, then add a row to SHAPES in rules/dnd5e/schemaVersion.test.ts with the new version and the hash this test prints after the raise, in the same change. " +
        "The raise edits a shape file, so the hash moves again. See the comment above SHAPES.",
    );
    assert.equal(last.schemaVersion, STAT_BLOCK_SCHEMA_VERSION, `STAT_BLOCK_SCHEMA_VERSION is ${STAT_BLOCK_SCHEMA_VERSION}, but the last row of SHAPES names ${last.schemaVersion}`);
  });

  test("each row of SHAPES raises the version and holds a new hash", () => {
    for (let i = 1; i < SHAPES.length; i++) {
      assert.ok(SHAPES[i]!.schemaVersion > SHAPES[i - 1]!.schemaVersion, `row ${i} must raise schemaVersion past ${SHAPES[i - 1]!.schemaVersion}`);
      assert.notEqual(SHAPES[i]!.sha256, SHAPES[i - 1]!.sha256, `row ${i} holds the hash of the row before it`);
    }
    for (const row of SHAPES) assert.match(row.sha256, /^[0-9a-f]{64}$/);
  });

  test("the guard reads imports however they are written, and leaves type-only ones alone", () => {
    const outside = (source: string) => outsideImports("rules/text.ts", source);
    assert.deepEqual(outside('import { z } from "zod";\nimport { ICON_KEY_RE } from "./imageBounds.ts";\nimport { CR_VALUES } from "./dnd5e/cr.ts";'), []);
    assert.deepEqual(outside('import { ddbSheetUrl } from "./dnd5e/ddbLink.ts";'), ["./dnd5e/ddbLink.ts"]);
    assert.deepEqual(outside('export { ddbSheetUrl } from "./dnd5e/ddbLink.ts";'), ["./dnd5e/ddbLink.ts"]);
    assert.deepEqual(outside('const m = await import("./dnd5e/ddbLink.ts");'), ["./dnd5e/ddbLink.ts"]);
    assert.deepEqual(outside('import "./dnd5e/ddbLink.ts";'), ["./dnd5e/ddbLink.ts"]);
    assert.deepEqual(outside('import { type A } from "./dnd5e/ddbLink.ts";'), ["./dnd5e/ddbLink.ts"]);
    assert.deepEqual(outside('import { x } from "#core/rules/text.ts";'), ["#core/rules/text.ts"]);
    assert.deepEqual(outside('import { readFileSync } from "node:fs";'), ["node:fs"]);
    assert.deepEqual(outside('import { x } from "../sync.ts";'), ["../sync.ts"]);
    assert.deepEqual(outside('import type { A } from "./dnd5e/ddbLink.ts";'), []);
  });

  test("each shape file imports only zod or another shape file", () => {
    const offenders = SHAPE_FILES.flatMap((file) => outsideImports(file, readFileSync(path.join(coreDir, file), "utf8")).map((specifier) => `${file}: ${specifier}`));
    assert.deepEqual(offenders, [], "a shape file that imports another file lets an edit there change the shape without changing the hash");
  });
});
