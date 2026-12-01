import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The app's database role cannot become the owner, whatever it runs
 * (docs/design/m2-campaigns.md, section 2), so this test is a guard against
 * accidents rather than the defense: no file in server/ switches the role a
 * connection acts as. Tests are left out, since they run these statements
 * on purpose to show the role refuses them (server/appRole.itest.ts).
 */

const SERVER = fileURLToPath(new URL(".", import.meta.url));

const FORBIDDEN = [/\bset\s+(?:local\s+|session\s+)?role\b/i, /\breset\s+role\b/i, /\brole\s+none\b/i, /\bsession\s+authorization\b/i, /\bset_config\s*\(\s*'role'/i];

function forbidden(text: string): string[] {
  return FORBIDDEN.filter((pattern) => pattern.test(text)).map(String);
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.(?:test|itest)\.ts$/.test(entry.name) ? [] : [full];
  });
}

describe("switching roles", () => {
  test("no file in server/ but the tests switches the role a connection acts as", () => {
    const files = sources(SERVER);
    assert.ok(files.some((f) => f.endsWith(`${path.sep}db.ts`)), "the scan reaches server/db.ts");
    for (const file of files) assert.deepEqual(forbidden(readFileSync(file, "utf8")), [], path.relative(SERVER, file));
  });

  test("each statement that switches roles is caught, in any case and spacing, and the app's own settings are not", () => {
    for (const sql of ["SET ROLE hoard", "set local role hoard", "set  session\nrole hoard", "reset role", "set role none", "SET SESSION AUTHORIZATION hoard", "reset session authorization", "select set_config('role', 'hoard', false)", "set_config ( 'role'"]) {
      assert.notDeepEqual(forbidden(sql), [], sql);
    }
    for (const text of ["perform set_config('createrole_self_grant', '', true)", "set_config('hoard.account_id', $1, true)", "the role's name", "set roles aside", "createrole"]) {
      assert.deepEqual(forbidden(text), [], text);
    }
  });
});
