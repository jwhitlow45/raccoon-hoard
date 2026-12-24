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

/**
 * server/db.ts pins `default_transaction_isolation` to read committed and
 * gives `default_transaction_deferrable` no pin, since that setting moves
 * only a serializable read-only transaction, and no transaction the app
 * begins names another level. A previewed read begins read only
 * (docs/design/m4-audiences.md, section 5.4, D-261206-37), which a
 * deferrable default could only reach at the serializable level, so this
 * scan keeps every BEGIN and SET TRANSACTION in server/ to no level but
 * read committed and to no deferrable mode. The check before the schema
 * run names read committed, since the owner's connection pins nothing
 * (server/schemaRun.ts).
 */
const LEVELS = [
  /\b(?:begin|start\s+transaction|set\s+transaction|set\s+session\s+characteristics\s+as\s+transaction)\b[^;`"']*\b(?:isolation|serializable|repeatable|deferrable)\b/i,
  /\bset(?:_config\s*\(\s*'|\s+(?:local\s+|session\s+)?)(?:default_)?transaction_(?:isolation|deferrable)\b/i,
];

function levels(text: string): string[] {
  const named = text.replace(/\bisolation\s+level\s+read\s+committed\b/gi, "");
  return LEVELS.filter((pattern) => pattern.test(named)).map(String);
}

describe("transaction levels", () => {
  test("no file in server/ but the tests begins a transaction at another isolation level or deferrable, so db.ts's reason for leaving default_transaction_deferrable unpinned holds", () => {
    const files = sources(SERVER);
    assert.ok(files.some((f) => f.endsWith(`${path.sep}scope.ts`)), "the scan reaches the preview's transaction");
    for (const file of files) assert.deepEqual(levels(readFileSync(file, "utf8")), [], path.relative(SERVER, file));
  });

  test("each statement that names another level or a deferrable mode is caught, and one at read committed, a read-only one and the pins are not", () => {
    for (const sql of [
      "BEGIN ISOLATION LEVEL SERIALIZABLE",
      "begin transaction isolation level repeatable read",
      "start transaction read only, deferrable",
      "begin isolation level read committed, deferrable",
      "begin isolation level read uncommitted",
      "set transaction isolation level serializable",
      "SET TRANSACTION SERIALIZABLE",
      "set session characteristics as transaction isolation level serializable",
      "set default_transaction_deferrable = on",
      "set local transaction_isolation = 'serializable'",
      "select set_config('default_transaction_isolation', 'serializable', false)",
      "select set_config('transaction_deferrable', 'on', true)",
    ]) {
      assert.notDeepEqual(levels(sql), [], sql);
    }
    for (const text of ["set transaction read only", "begin", "begin isolation level read committed read only", "default_transaction_isolation: \"read committed\"", "default_transaction_deferrable: \"serializable read-only transactions only\""]) {
      assert.deepEqual(levels(text), [], text);
    }
  });
});
