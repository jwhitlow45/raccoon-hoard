import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The two bounds on a campaign's secrets (docs/design/m4-audiences.md,
 * section 7, D-261223-43): the insert's trigger holds 50,100 against any
 * writer, and the route holds 50,000 by asking `holdSecretsCap()` once a
 * write's deletions are done. The second has no trigger behind it, so this
 * scan keeps it behind every write of the server that adds a secret: each
 * file that calls `insertSecrets()` or `writeSecrets()` calls
 * `holdSecretsCap()` after every such call and every `deleteSecrets()`,
 * and secrets.ts calls `insertSecrets()` only in `writeSecrets()`, whose
 * callers the scan reaches. The tests are left out, since they insert as
 * the owner on purpose.
 */

const SERVER = fileURLToPath(new URL("..", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.ts$/.test(entry.name) && !/\.(?:test|itest)\.ts$/.test(entry.name) ? [full] : [];
  });
}

/** Where `name(` is called in a text, leaving out its definition. */
function calls(text: string, name: string): number[] {
  return [...text.matchAll(new RegExp(`(?<!function )\\b${name}\\(`, "g"))].map((m) => m.index);
}

/** The files whose writes add a secret, each with whether its last `holdSecretsCap()` follows every add and deletion. */
function adders(files: ReadonlyMap<string, string>): Map<string, boolean> {
  const found = new Map<string, boolean>();
  for (const [file, text] of files) {
    if (path.basename(file) === "secrets.ts") continue;
    const adds = [...calls(text, "insertSecrets"), ...calls(text, "writeSecrets")];
    if (adds.length === 0) continue;
    const held = calls(text, "holdSecretsCap");
    const last = held.length === 0 ? -1 : Math.max(...held);
    found.set(path.relative(SERVER, file), [...adds, ...calls(text, "deleteSecrets")].every((at) => at < last));
  }
  return found;
}

test("every write of the server that adds a secret asks the route's count after its insert and its deletions, so a swap at the cap passes and growth past it is refused", () => {
  const files = new Map(sources(SERVER).map((f) => [f, readFileSync(f, "utf8")]));
  const found = adders(files);
  assert.deepEqual([...found.keys()].sort(), ["pages/body.ts", "pages/duplicate.ts"], "the save and Duplicate, the only writes that add a secret");
  for (const [file, held] of found) assert.ok(held, file);
  // In secrets.ts, insertSecrets() is called only inside writeSecrets(), whose callers are scanned above.
  const own = files.get(path.join(SERVER, "pages", "secrets.ts")) ?? "";
  const write = own.indexOf("export async function writeSecrets(");
  const next = own.indexOf("\nexport ", write + 1);
  assert.deepEqual(
    calls(own, "insertSecrets").map((at) => at > write && at < next),
    [true],
  );
});

test("the scan catches a write whose count is missing or comes before its insert or a deletion", () => {
  const check = (text: string) => adders(new Map([[path.join(SERVER, "pages", "x.ts"), text]])).get(path.join("pages", "x.ts"));
  assert.equal(check("await insertSecrets(tx); await holdSecretsCap(tx, 1, 0);"), true);
  assert.equal(check("await writeSecrets(tx); await deleteSecrets(tx); await holdSecretsCap(tx, 1, 1);"), true);
  assert.equal(check("await insertSecrets(tx);"), false, "no count");
  assert.equal(check("await holdSecretsCap(tx, 1, 0); await insertSecrets(tx);"), false, "the count before the insert");
  assert.equal(check("await writeSecrets(tx); await holdSecretsCap(tx, 1, 1); await deleteSecrets(tx);"), false, "the count before a deletion");
  assert.equal(check("await deleteSecrets(tx);"), undefined, "a write that only deletes");
});
