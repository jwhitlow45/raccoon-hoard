import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

/*
 * The integration and browser tests take their database, and the browser
 * tests their port, from the environment alone: a fallback once pointed a
 * run at the development database, which holds accounts in use.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HARNESS = path.join(ROOT, "e2e", "harness.ts");
const ITESTING = path.join(ROOT, "server", "itesting.ts");

/** Imports `file` in a process of its own, with `env` over this one's minus the tests' settings. */
function importAlone(file: string, env: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
  const base = { ...process.env };
  for (const name of ["DATABASE_URL", "E2E_PORT", "NODE_TEST_CONTEXT"]) delete base[name];
  return new Promise((resolve) => {
    execFile(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(file).href)})`], { cwd: ROOT, env: { ...base, ...env }, timeout: 60_000 }, (err, _stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : null) : 0, stderr });
    });
  });
}

/** A port that counts the connections made to it, as a database that was never meant to be reached. */
async function listener(): Promise<{ url: string; port: number; connections: () => number; close: () => Promise<void> }> {
  const sockets: Socket[] = [];
  const server = createServer((s) => sockets.push(s));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `postgres://hoard@127.0.0.1:${port}/unused`,
    port,
    connections: () => sockets.length,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const NO_DATABASE = "DATABASE_URL is not set: name a database only tests use, such as postgres://hoard:hoard@localhost:5436/hoard_test, never the development database.";
const NO_NAME = "DATABASE_URL names no database in a postgres:// URL: name a database only tests use, such as postgres://hoard:hoard@localhost:5436/hoard_test, never the development database.";
/**
 * URLs `pg` would take to the user's own database, which for the
 * development user is the development database, and any URL of another
 * form, such as a socket's folder, which pg reads in its own way.
 */
const NAMELESS = [
  "postgres://hoard:hoard@localhost:5436",
  "postgres://hoard:hoard@localhost:5436/",
  "postgres://hoard:hoard@localhost:5436/?sslmode=disable",
  "hoard:hoard@localhost:5436",
  "socket:/tmp?user=hoard",
  "socket:/tmp?user=hoard&db=hoard_test",
  "http://localhost:5436/hoard_test",
];

describe("the tests' database and port come from the environment alone", () => {
  test("the integration tests' helpers stop at import, with one sentence, when no database is named, or an empty one", async () => {
    for (const env of [{}, { DATABASE_URL: "" }] as Record<string, string>[]) {
      const run = await importAlone(ITESTING, env);
      assert.notEqual(run.code, 0, run.stderr);
      assert.ok(run.stderr.includes(NO_DATABASE), run.stderr);
    }
  });

  for (const [name, file, env] of [
    ["integration tests' helpers stop", ITESTING, {}],
    ["browser tests' harness stops", HARNESS, { E2E_PORT: "3200" }],
  ] as const) {
    test(`the ${name} at import, with one sentence, when the URL names no database`, async () => {
      for (const url of NAMELESS) {
        const run = await importAlone(file, { ...env, DATABASE_URL: url });
        assert.notEqual(run.code, 0, `${url}: ${run.stderr}`);
        assert.ok(run.stderr.includes(NO_NAME), `${url}: ${run.stderr}`);
      }
    });
  }

  test("the browser tests' harness stops at import, with one sentence, when no database is named", async () => {
    const run = await importAlone(HARNESS, { E2E_PORT: "3200" });
    assert.notEqual(run.code, 0, run.stderr);
    assert.ok(run.stderr.includes(NO_DATABASE), run.stderr);
  });

  test("the harness stops before any connection when no port is named, or one that is not a port", async () => {
    const db = await listener();
    try {
      const none = await importAlone(HARNESS, { DATABASE_URL: db.url });
      assert.notEqual(none.code, 0, none.stderr);
      assert.ok(none.stderr.includes("E2E_PORT is not set: name a free port for the browser tests' server, such as 3200."), none.stderr);
      for (const bad of ["abc", "0", "65536", "32.5"]) {
        const run = await importAlone(HARNESS, { DATABASE_URL: db.url, E2E_PORT: bad });
        assert.notEqual(run.code, 0, `${bad}: ${run.stderr}`);
        assert.ok(run.stderr.includes("E2E_PORT is not a port: name a free one, such as 3200."), `${bad}: ${run.stderr}`);
      }
      assert.equal(db.connections(), 0);
    } finally {
      await db.close();
    }
  });

  test("with both named the harness loads and connects to nothing, in either scheme pg reads", async () => {
    const db = await listener();
    try {
      for (const url of [db.url, db.url.replace(/^postgres:/, "postgresql:")]) {
        const run = await importAlone(HARNESS, { DATABASE_URL: url, E2E_PORT: "3200" });
        assert.equal(run.code, 0, `${url}: ${run.stderr}`);
      }
      assert.equal(db.connections(), 0);
    } finally {
      await db.close();
    }
  });

  test("no entry of the browser or integration tests reads either setting itself", () => {
    const own = /process\.env(?:\.|\[\s*["'`])(?:DATABASE_URL|E2E_PORT)\b/;
    const files = [
      ...readdirSync(path.join(ROOT, "e2e"), { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
        .map((f) => path.join("e2e", f)),
      ...readdirSync(path.join(ROOT, "server"), { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".itest.ts") || f === "itesting.ts" || (f.startsWith(`fixtures${path.sep}`) && f.endsWith(".ts")))
        .map((f) => path.join("server", f)),
    ];
    assert.ok(files.includes(path.join("e2e", "harness.ts")) && files.includes(path.join("server", "itesting.ts")), "the scan reaches both helpers");
    assert.ok(files.some((f) => f.endsWith(".e2e.ts")) && files.some((f) => f.endsWith(".itest.ts")));
    assert.deepEqual(
      files.filter((f) => own.test(readFileSync(path.join(ROOT, f), "utf8"))),
      [],
    );
  });
});
