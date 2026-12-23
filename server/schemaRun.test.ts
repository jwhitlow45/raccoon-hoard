import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type pg from "pg";
import { runSchema } from "./db.ts";
import { schemaKey, schemaRunCurrent } from "./schemaRun.ts";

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

describe("the start's check", () => {
  test("finds a database with no record or no state function stale, asking nothing more", async () => {
    const { client, asked } = ownerClient([{ present: false }]);
    assert.equal(await schemaRunCurrent(client, "k", "hoard_app"), false);
    assert.equal(asked.length, 1);
  });

  test("compares the record's key and state with the file's key and the catalog's state, in one statement, and takes only a clear yes", async () => {
    for (const [answer, current] of [
      [[{ current: true }], true],
      [[{ current: false }], false],
      [[{ current: null }], false],
      [[], false],
    ] as const) {
      const { client, asked } = ownerClient([{ present: true }], [...answer]);
      assert.equal(await schemaRunCurrent(client, "k", "hoard_app"), current, JSON.stringify(answer));
      assert.deepEqual(asked[1], ["select r.file_key = $1 and r.state = public.hoard_schema_state($2) as current from public.schema_last_run r", ["k", "hoard_app"]]);
    }
  });

  test("a start whose record is current runs nothing more, and sets no setting", async () => {
    const { client, asked } = ownerClient([{ present: true }], [{ current: true }]);
    await runSchema(client, "hoard_app");
    assert.equal(asked.length, 2);
    assert.deepEqual(asked[1]?.[1], [schemaKey("hoard_app", FILE), "hoard_app"]);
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
