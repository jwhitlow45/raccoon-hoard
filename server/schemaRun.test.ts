import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type pg from "pg";
import { runSchema } from "./db.ts";
import { schemaKey, schemaRunCurrent, schemaRunText } from "./schemaRun.ts";

const FILE = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");

describe("the key of a schema run", () => {
  test("is the SHA-256 of the app role's name and the file, so another role or another file gives another key", () => {
    const key = schemaKey("hoard_app", FILE);
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.equal(schemaKey("hoard_app", FILE), key);
    assert.notEqual(schemaKey("other_app", FILE), key);
    assert.notEqual(schemaKey("hoard_app", `${FILE}\n`), key);
    // The two parts stand apart, so no name and file run together into another's.
    assert.notEqual(schemaKey("hoard_ap", `p${FILE}`), key);
  });
});

describe("the text of a run", () => {
  test("sets the key local to the run's transaction, then holds the whole file", () => {
    const key = schemaKey("hoard_app", FILE);
    assert.equal(schemaRunText(key, FILE), `select set_config('hoard.schema_key', '${key}', true);\n${FILE}`);
  });

  test("refuses a key that is not 64 hex digits, since it goes into the text as a literal", () => {
    const key = schemaKey("hoard_app", FILE);
    for (const bad of ["", key.slice(1), `${key}0`, key.toUpperCase(), `${key.slice(2)}'0`, `${key.slice(1)}\n`]) {
      assert.throws(() => schemaRunText(bad, FILE), new Error("A schema run's key is 64 hex digits."), JSON.stringify(bad));
    }
  });
});

describe("the start's check", () => {
  const BEGIN = "begin isolation level read committed read only";
  const TIMEOUT = "set local lock_timeout = '5s'";
  const TRY = "select pg_try_advisory_xact_lock_shared(hashtext('raccoon-hoard schema')) as free";
  const PRESENT = "select to_regclass('public.schema_last_run') is not null and to_regprocedure('public.hoard_schema_state(text)') is not null as present";
  const COMPARE = "select r.file_key = $1 and r.state = public.hoard_schema_state($2) as current from public.schema_last_run r";

  type Script = { free?: unknown; present?: unknown; current?: unknown[]; fails?: Error; rollbackFails?: boolean };

  /** An owner's connection that answers the check's statements by their text, as `script` says, and records them. */
  function checkClient(script: Script) {
    const asked: unknown[][] = [];
    const client = new EventEmitter();
    Object.assign(client, {
      query: async (...args: unknown[]) => {
        const sql = args[0];
        if (typeof sql === "string" && sql.includes("server_version_num")) return { rows: [{ num: "170011", version: "17.11" }] };
        asked.push(args);
        if (sql === TRY) return { rows: [{ free: script.free }] };
        if (sql === PRESENT) return { rows: [{ present: script.present }] };
        if (sql === COMPARE) {
          if (script.fails) throw script.fails;
          return { rows: script.current ?? [] };
        }
        if (sql === "rollback" && script.rollbackFails) throw new Error("Client was closed and is not queryable");
        return { rows: [] };
      },
    });
    return { client: client as unknown as pg.ClientBase, asked };
  }

  test("begins a read-only transaction of its own at read committed with a lock timeout, tries the lock the file's first statement takes for that transaction alone, and a start that finds it taken, a run under way, runs the file, asking nothing more", async () => {
    assert.ok(FILE.includes("\nselect pg_advisory_xact_lock(hashtext('raccoon-hoard schema'));\n"), "the file's lock is the one the check tries");
    for (const free of [false, null, undefined]) {
      const { client, asked } = checkClient({ free });
      assert.equal(await schemaRunCurrent(client, "k", "hoard_app"), false, String(free));
      assert.deepEqual(asked, [[BEGIN], [TIMEOUT], [TRY], ["commit"]]);
    }
  });

  test("finds a database with no record or no state function stale, asking nothing more", async () => {
    const { client, asked } = checkClient({ free: true, present: false });
    assert.equal(await schemaRunCurrent(client, "k", "hoard_app"), false);
    assert.deepEqual(asked, [[BEGIN], [TIMEOUT], [TRY], [PRESENT], ["commit"]]);
  });

  test("compares the record's key and state with the file's key and the catalog's state, in one statement after the lock's, and takes only a clear yes", async () => {
    for (const [answer, current] of [
      [[{ current: true }], true],
      [[{ current: false }], false],
      [[{ current: null }], false],
      [[], false],
    ] as const) {
      const { client, asked } = checkClient({ free: true, present: true, current: [...answer] });
      assert.equal(await schemaRunCurrent(client, "k", "hoard_app"), current, JSON.stringify(answer));
      assert.deepEqual(asked, [[BEGIN], [TIMEOUT], [TRY], [PRESENT], [COMPARE, ["k", "hoard_app"]], ["commit"]]);
    }
  });

  test("finds a database missing something the state reads, a table, a function or a column, or a table held past the lock timeout, stale, but passes any other failure on, and rolls back either way", async () => {
    for (const [code, current] of [
      ["42P01", false],
      ["42883", false],
      ["42703", false],
      ["55P03", false],
      ["42501", null],
      ["57014", null],
    ] as const) {
      const { client, asked } = checkClient({ free: true, present: true, fails: Object.assign(new Error("failed"), { code }) });
      const checked = schemaRunCurrent(client, "k", "hoard_app");
      if (current === null) await assert.rejects(checked, { code }, code);
      else assert.equal(await checked, current, code);
      assert.deepEqual(asked.at(-1), ["rollback"], code);
      assert.ok(!asked.some(([sql]) => sql === "commit"), code);
    }
  });

  test("passes on the check's own failure when the rollback after it fails too, as on a connection that ended", async () => {
    const ended = Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
    const { client } = checkClient({ free: true, present: true, fails: ended, rollbackFails: true });
    await assert.rejects(schemaRunCurrent(client, "k", "hoard_app"), ended);
    const missing = checkClient({ free: true, present: true, fails: Object.assign(new Error("gone"), { code: "42P01" }), rollbackFails: true });
    assert.equal(await schemaRunCurrent(missing.client, "k", "hoard_app"), false);
  });

  test("a start whose record is current runs nothing more, and sets no setting", async () => {
    const { client, asked } = checkClient({ free: true, present: true, current: [{ current: true }] });
    await runSchema(client, "hoard_app");
    assert.deepEqual(asked, [[BEGIN], [TIMEOUT], [TRY], [PRESENT], [COMPARE, [schemaKey("hoard_app", FILE), "hoard_app"]], ["commit"]]);
  });
});

describe("db/schema.sql", () => {
  test("ends with the run's record, which reads the key server/db.ts sets, so the state it records is the state the run leaves", () => {
    const statements = FILE.replace(/--[^\n]*/g, "").trim();
    assert.ok(
      statements.endsWith(
        "delete from schema_last_run;\ninsert into schema_last_run (file_key, state)\n  select k, hoard_schema_state(current_setting('hoard.app_role'))\n    from (select current_setting('hoard.schema_key', true) as k) s\n   where k <> '';",
      ),
      statements.slice(-400),
    );
    assert.equal([...statements.matchAll(/hoard\.schema_key/g)].length, 1, "only the record reads the key");
  });
});
