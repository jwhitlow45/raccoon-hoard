import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type pg from "pg";
import { runSchema } from "./db.ts";
import { schemaKey, schemaRunCurrent, schemaRunText } from "./schemaRun.ts";

const FILE = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");

/** An owner's connection that answers the version check, then each later query in turn from `answers`, and records them. */
function ownerClient(...answers: Array<Array<Record<string, unknown>>>) {
  const asked: unknown[][] = [];
  const client = new EventEmitter();
  Object.assign(client, {
    query: async (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].includes("server_version_num")) return { rows: [{ num: "170011", version: "17.11" }] };
      asked.push(args);
      return { rows: answers.shift() ?? [] };
    },
  });
  return { client: client as unknown as pg.ClientBase, asked };
}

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
  const TRY = "select pg_try_advisory_lock_shared(hashtext('raccoon-hoard schema')) as free";
  const UNLOCK = "select pg_advisory_unlock_shared(hashtext('raccoon-hoard schema'))";

  test("tries the lock the file's first statement takes, and a start that finds it taken, a run under way, runs the file, asking nothing more", async () => {
    assert.ok(FILE.includes("\nselect pg_advisory_xact_lock(hashtext('raccoon-hoard schema'));\n"), "the file's lock is the one the check tries");
    for (const answer of [[{ free: false }], [{ free: null }], []]) {
      const { client, asked } = ownerClient(answer);
      assert.equal(await schemaRunCurrent(client, "k", "hoard_app"), false, JSON.stringify(answer));
      assert.deepEqual(asked, [[TRY]]);
    }
  });

  test("finds a database with no record or no state function stale, asking nothing more, and lets the lock go", async () => {
    const { client, asked } = ownerClient([{ free: true }], [{ present: false }]);
    assert.equal(await schemaRunCurrent(client, "k", "hoard_app"), false);
    assert.equal(asked.length, 3);
    assert.deepEqual(asked[2], [UNLOCK]);
  });

  test("compares the record's key and state with the file's key and the catalog's state, in one statement after the lock's, and takes only a clear yes", async () => {
    for (const [answer, current] of [
      [[{ current: true }], true],
      [[{ current: false }], false],
      [[{ current: null }], false],
      [[], false],
    ] as const) {
      const { client, asked } = ownerClient([{ free: true }], [{ present: true }], [...answer]);
      assert.equal(await schemaRunCurrent(client, "k", "hoard_app"), current, JSON.stringify(answer));
      assert.deepEqual(asked[0], [TRY]);
      assert.deepEqual(asked[2], ["select r.file_key = $1 and r.state = public.hoard_schema_state($2) as current from public.schema_last_run r", ["k", "hoard_app"]]);
      assert.deepEqual(asked.slice(3), [[UNLOCK]]);
    }
  });

  test("finds a database missing something the state reads stale, a table, a function or a column, and lets the lock go, but passes any other failure on", async () => {
    for (const [code, current] of [
      ["42P01", false],
      ["42883", false],
      ["42703", false],
      ["42501", null],
      ["57014", null],
    ] as const) {
      const { client, asked } = ownerClient([{ free: true }], [{ present: true }]);
      const query = (client as unknown as { query: (...args: unknown[]) => Promise<unknown> }).query;
      Object.assign(client, {
        query: async (...args: unknown[]) => {
          if (typeof args[0] === "string" && args[0].includes("hoard_schema_state($2)")) throw Object.assign(new Error("failed"), { code });
          return query(...args);
        },
      });
      const checked = schemaRunCurrent(client, "k", "hoard_app");
      if (current === null) await assert.rejects(checked, { code }, code);
      else assert.equal(await checked, current, code);
      assert.deepEqual(asked.at(-1), [UNLOCK], code);
    }
  });

  test("lets the lock go when the check fails, and passes the failure on", async () => {
    const { client, asked } = ownerClient([{ free: true }]);
    const query = (client as unknown as { query: (...args: unknown[]) => Promise<unknown> }).query;
    Object.assign(client, {
      query: async (...args: unknown[]) => {
        if (typeof args[0] === "string" && args[0].includes("to_regclass")) throw Object.assign(new Error("connection lost"), { code: "08006" });
        return query(...args);
      },
    });
    await assert.rejects(schemaRunCurrent(client, "k", "hoard_app"), /connection lost/);
    assert.deepEqual(asked, [[TRY], [UNLOCK]]);
  });

  test("a start whose record is current runs nothing more, and sets no setting", async () => {
    const { client, asked } = ownerClient([{ free: true }], [{ present: true }], [{ current: true }]);
    await runSchema(client, "hoard_app");
    assert.equal(asked.length, 4);
    assert.deepEqual(asked[2]?.[1], [schemaKey("hoard_app", FILE), "hoard_app"]);
    assert.deepEqual(asked[3], [UNLOCK]);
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
