import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { DEVELOPMENT_SECRET_KEY } from "./config.ts";
import pg from "pg";
import { asOneRequest, noteWorkDone, workDoneInRequest } from "./auth/tx.ts";
import { APP_ROLE_CHECK, appPoolConfig, appRolePassword, BOOT_QUERY_MS, checkAppRole, CLOSE_MS, clientLimitedTo, closeClient, endPool, guardPoolWaits, HARMLESS_SETTINGS, onConnectionLost, ownerPoolConfig, PINNED_SETTINGS, PoolBusy, prepareDatabase, provisionLogin, runSchema, runSchemaOn, SCHEMA_QUERY_MS, scramVerifier, startupOptions } from "./db.ts";
import { schemaKey } from "./schemaRun.ts";

/** An owner's connection that answers the version check as `version`, finds the run's lock free and records every other query. */
function ownerClient(version = { num: "170011", version: "17.11" }) {
  const asked: unknown[] = [];
  const client = new EventEmitter();
  Object.assign(client, {
    query: async (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].includes("server_version_num")) return { rows: [version] };
      asked.push(args);
      return { rows: typeof args[0] === "string" && args[0].includes("pg_try_advisory_xact_lock_shared") ? [{ free: true }] : [] };
    },
  });
  return { client, asked };
}

describe("runSchema", () => {
  test("checks the version, finds no record of a run, names the app's role for the session, then runs the whole file, its key set local to the run's transaction at its head, under its own timeout, not the pool's 30 s, and asks nothing after it", async () => {
    const { client, asked } = ownerClient();
    await runSchema(client as unknown as pg.ClientBase, "hoard_app");
    const file = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
    assert.deepEqual(asked, [
      ["begin isolation level read committed read only"],
      ["set local lock_timeout = '5s'"],
      ["select pg_try_advisory_xact_lock_shared(hashtext('raccoon-hoard schema')) as free"],
      ["select to_regclass('public.schema_last_run') is not null and to_regprocedure('public.hoard_schema_state(text)') is not null as present"],
      ["commit"],
      ["select set_config('hoard.app_role', $1, false)", ["hoard_app"]],
      [{ text: `select set_config('hoard.schema_key', '${schemaKey("hoard_app", file)}', true);\n${file}`, query_timeout: SCHEMA_QUERY_MS }],
    ]);
    assert.ok(SCHEMA_QUERY_MS > 30_000);
  });

  test("a run that runs out of time fails at once, though pg holds every later query on its connection behind the run's, which goes on", async () => {
    const { client, asked } = ownerClient();
    const query = (client as unknown as { query: (...args: unknown[]) => Promise<unknown> }).query;
    let ran = false;
    Object.assign(client, {
      query: async (...args: unknown[]) => {
        if (ran) return new Promise(() => undefined);
        if (typeof args[0] === "object") {
          ran = true;
          throw new Error("Query read timeout");
        }
        return query(...args);
      },
    });
    const ended = await Promise.race([
      runSchema(client as unknown as pg.ClientBase, "hoard_app").then(
        () => "passed",
        (err: unknown) => (err as Error).message,
      ),
      new Promise((resolve) => setTimeout(resolve, 2_000, "still waiting")),
    ]);
    assert.equal(ended, "Query read timeout");
    assert.equal(asked.length, 6, "nothing asked after the run");
  });

  test("stops before anything else on a Postgres older than 17, naming the version found and the one needed", async () => {
    for (const version of [
      { num: "160004", version: "16.4" },
      { num: "150010", version: "15.10 (Debian 15.10-1.pgdg120+1)" },
    ]) {
      const { client, asked } = ownerClient(version);
      await assert.rejects(
        runSchema(client as unknown as pg.ClientBase, "hoard_app"),
        new Error(`Raccoon Hoard needs Postgres 17 or later, and the database in DATABASE_URL runs Postgres ${version.version}. Upgrade it, or point DATABASE_URL at a Postgres 17 server.`),
      );
      assert.deepEqual(asked, [], "no statement of the schema runs");
    }
    await runSchema(ownerClient({ num: "170000", version: "17.0" }).client as unknown as pg.ClientBase, "hoard_app");
  });

  test("passes on each warning the run raises, after it ends, and no other notice", async () => {
    const { client } = ownerClient();
    const query = (client as unknown as { query: (q: unknown) => Promise<unknown> }).query;
    Object.assign(client, {
      query: async (q: unknown) => {
        if (typeof q === "object") {
          client.emit("notice", { code: "42P07", message: 'relation "users" already exists, skipping' });
          client.emit("notice", { code: "01000", message: "Removed the settings stored for the database role hoard_app." });
          client.emit("notice", { code: "01007", message: "no privileges were granted" });
        }
        return query(q);
      },
    });
    const warnings: string[] = [];
    await runSchema(client as unknown as pg.ClientBase, "hoard_app", (w) => warnings.push(w));
    assert.deepEqual(warnings, ["Removed the settings stored for the database role hoard_app.", "no privileges were granted"]);
    assert.equal(client.listenerCount("notice"), 0, "the listener goes with the run");
  });
});

/** An ErrorResponse with ReadyForQuery after it: the answer that refuses one statement. */
function refusal(message: string): Buffer {
  const fields = Buffer.from(`SERROR\0CXX000\0M${message}\0\0`);
  const head = Buffer.alloc(5);
  head.write("E");
  head.writeInt32BE(4 + fields.length, 1);
  return Buffer.concat([head, fields, Buffer.from([0x5a, 0, 0, 0, 5, 0x49])]);
}

/**
 * A server that takes a Postgres login and then answers nothing, as a
 * database that went silent, or with `login: false` one that answers not
 * even the login. With `halfOpen` it never closes its side, even once the
 * client has closed its own, as a paused database does, and with `refuse`
 * it refuses every statement, and still never closes.
 */
async function silentPostgres({ login = true, halfOpen = false, refuse = false } = {}): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: halfOpen }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    // AuthenticationOk, then ReadyForQuery, in answer to the startup message: the login is through, and no query
    // after it gets an answer.
    if (login) {
      socket.once("data", () => {
        socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]));
        if (refuse) socket.on("data", () => socket.write(refusal("the stub refuses")));
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `postgres://hoard:hoard@127.0.0.1:${port}/hoard`,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** What `promise` settled with, its error's message or "passed", or "still waiting" after `ms`. */
async function within(ms: number, promise: Promise<unknown>): Promise<string> {
  const waited = new AbortController();
  return Promise.race([
    promise.then(
      () => "passed",
      (err: unknown) => (err as Error).message,
    ),
    sleep(ms, "still waiting", { signal: waited.signal }),
  ]).finally(() => waited.abort());
}

describe("the boot's limits (BOOT-DEADLINES)", () => {
  test("a database that takes the login and then answers nothing fails the boot at its first statement's limit, rather than hold it", async () => {
    const silent = await silentPostgres();
    try {
      const boot = prepareDatabase({ DATABASE_URL: silent.url, appRole: "hoard_app", secretKey: DEVELOPMENT_SECRET_KEY }, { warn: () => undefined }, 200);
      assert.equal(await within(5_000, boot), "Query read timeout");
    } finally {
      await silent.close();
    }
    assert.ok(BOOT_QUERY_MS >= 10_000 && BOOT_QUERY_MS < SCHEMA_QUERY_MS, "the boot's limit is the short statements', below the run's own");
  });

  test("a run on a connection from an owner's pool that fails closes the connection rather than give it back, and one that ends gives it back", async () => {
    for (const fails of [true, false]) {
      const released: unknown[] = [];
      const client = new EventEmitter();
      Object.assign(client, {
        query: async (sql: unknown) => {
          if (fails) throw new Error("Query read timeout");
          if (typeof sql === "string" && sql.includes("server_version_num")) return { rows: [{ num: "170011", version: "17.11" }] };
          if (typeof sql === "string" && sql.includes("pg_try_advisory_xact_lock_shared")) return { rows: [{ free: true }] };
          if (typeof sql === "string" && sql.includes("to_regclass")) return { rows: [{ present: true }] };
          if (typeof sql === "string" && sql.includes("hoard_schema_state")) return { rows: [{ current: true }] };
          return { rows: [] };
        },
        release: (destroy?: unknown) => released.push(destroy),
        end: async () => undefined,
      });
      const pool = { connect: async () => client } as unknown as pg.Pool;
      if (fails) await assert.rejects(runSchemaOn(pool, "hoard_app"), /Query read timeout/);
      else await runSchemaOn(pool, "hoard_app");
      assert.deepEqual(released, [fails ? true : undefined], String(fails));
    }
  });
});

describe("a close that a silent database never answers (WAITING-OPUS-1)", () => {
  const settings = (url: string) => ({ DATABASE_URL: url, appRole: "hoard_app", secretKey: DEVELOPMENT_SECRET_KEY });

  test("a boot whose statement failed on a database that then went silent stops with that statement's error, rather than wait on the goodbye", async () => {
    const db = await silentPostgres({ halfOpen: true, refuse: true });
    try {
      assert.equal(await within(CLOSE_MS + 3_000, prepareDatabase(settings(db.url), { warn: () => undefined })), "the stub refuses");
    } finally {
      await db.close();
    }
  });

  test("the app's login that worked ends its connection, though the database went silent after it", async () => {
    const db = await silentPostgres({ halfOpen: true });
    try {
      // The login works, so the owner's connection is never asked anything.
      assert.equal(await within(CLOSE_MS + 3_000, provisionLogin({} as pg.Client, settings(db.url))), "passed");
    } finally {
      await db.close();
    }
  });

  test("a schema run refused on a database that never closes its side cuts the connection its pool gave up, so the admin command can exit", async () => {
    const db = await silentPostgres({ halfOpen: true, refuse: true });
    const pool = new pg.Pool(ownerPoolConfig(db.url));
    pool.on("error", () => undefined);
    const sockets: Socket[] = [];
    pool.on("connect", (c) => sockets.push((c as unknown as { connection: { stream: Socket } }).connection.stream));
    try {
      assert.equal(await within(CLOSE_MS + 3_000, runSchemaOn(pool, "hoard_app")), "the stub refuses");
      assert.equal(sockets.length, 1);
      assert.equal(sockets[0]!.destroyed, true, "the given-up connection's socket, which the pool's own list no longer holds");
      assert.equal(await within(1_000, endPool(pool, 200)), "passed");
    } finally {
      await db.close();
    }
  });

  test("a client and a pool each end within their wait, their sockets cut, and a close that is answered cuts nothing", async () => {
    const db = await silentPostgres({ halfOpen: true });
    const answers = await silentPostgres();
    try {
      // pg's own socket of each connection, which pg's end() alone leaves open waiting for the database's side.
      const socketOf = (c: object) => (c as { connection: { stream: Socket } }).connection.stream;
      const client = new pg.Client({ connectionString: db.url });
      client.on("error", () => undefined);
      await client.connect();
      const pool = new pg.Pool({ connectionString: db.url });
      pool.on("error", () => undefined);
      const pooled = await pool.connect();
      const sockets = [socketOf(client), socketOf(pooled)];
      pooled.release();
      const started = Date.now();
      await Promise.all([closeClient(client, 200), endPool(pool, 200)]);
      assert.ok(Date.now() - started < 2_000);
      assert.deepEqual(
        sockets.map((socket) => socket.destroyed),
        [true, true],
        "both sockets cut",
      );

      const polite = new pg.Client({ connectionString: answers.url });
      await polite.connect();
      const politeStart = Date.now();
      await closeClient(polite, 5_000);
      assert.ok(Date.now() - politeStart < 1_000, "a database that closes its side is not waited out");
    } finally {
      await Promise.all([db.close(), answers.close()]);
    }
  });
});

describe("a limit the address cannot lift (WAITING-SOL-01)", () => {
  // pg lets each parameter of the address's query outrank the client's own options.
  const lifts = ["?query_timeout=0", "?query_timeout=", "?sslmode=disable&query_timeout=0&application_name=hoard"];

  test("the boot's statements keep their limit whatever query_timeout the address names", async () => {
    const silent = await silentPostgres();
    try {
      for (const lift of lifts) {
        const boot = prepareDatabase({ DATABASE_URL: silent.url + lift, appRole: "hoard_app", secretKey: DEVELOPMENT_SECRET_KEY }, { warn: () => undefined }, 200);
        assert.equal(await within(5_000, boot), "Query read timeout", lift);
      }
    } finally {
      await silent.close();
    }
  });

  test("so do the admin command's, through the owner's pool", async () => {
    for (const lift of lifts) {
      const silent = await silentPostgres();
      const pool = new pg.Pool(ownerPoolConfig(silent.url + lift, 200));
      pool.on("error", () => undefined);
      try {
        assert.equal(await within(5_000, pool.query("select 1")), "Query read timeout", lift);
      } finally {
        // The server goes first, so a statement still waiting fails and the pool's end() has its connection back.
        await silent.close();
        await pool.end();
      }
    }
  });

  test("a statement's own limit still outranks the client's, as the schema run's ten minutes do", async () => {
    const silent = await silentPostgres();
    const Limited = clientLimitedTo(100);
    const client = new Limited({ connectionString: `${silent.url}?query_timeout=0` });
    client.on("error", () => undefined);
    try {
      await client.connect();
      const started = Date.now();
      // @types/pg leaves query_timeout off QueryConfig, though pg's Client.query reads it.
      const own: pg.QueryConfig & { query_timeout: number } = { text: "select 1", query_timeout: 600 };
      await assert.rejects(client.query(own), /Query read timeout/);
      assert.ok(Date.now() - started >= 500, "its own 600 ms, not the client's 100");
    } finally {
      await client.end();
      await silent.close();
    }
  });
});

describe("a wait for a database connection that runs out (POOL-BUSY)", () => {
  test("a checkout that waits past the pool's limit for a connection in use, and a new connection whose login takes too long, are each PoolBusy, through connect() and query()", async () => {
    const silent = await silentPostgres();
    const mute = await silentPostgres({ login: false });
    // Long enough for the held connection's own login on a busy machine.
    const full = guardPoolWaits(new pg.Pool({ connectionString: silent.url, max: 1, connectionTimeoutMillis: 1_000 }));
    // An address that names a wait of its own changes none: pg reads the pool's and the login's from its options alone.
    const slow = guardPoolWaits(new pg.Pool({ connectionString: `${mute.url}?connectionTimeoutMillis=0&connect_timeout=0`, connectionTimeoutMillis: 100 }));
    full.on("error", () => undefined);
    slow.on("error", () => undefined);
    let held: pg.PoolClient | undefined;
    try {
      held = await full.connect();
      for (const [pool, words, which] of [
        [full, "timeout exceeded when trying to connect", "in_use"],
        [slow, "Connection terminated due to connection timeout", "login"],
      ] as const) {
        for (const wait of [() => pool.connect(), () => pool.query("select 1")]) {
          await assert.rejects(
            wait(),
            (err: unknown) =>
              err instanceof PoolBusy && err.afterWork === false && (err.cause as Error).message === words && err.wait === which && err.message === `no database connection free: ${which}`,
            words,
          );
        }
      }
    } finally {
      // A pool's end() waits for every connection it lent, so the held one goes back first, whatever failed.
      held?.release(true);
      await Promise.all([full.end(), slow.end()]);
      await Promise.all([silent.close(), mute.close()]);
    }
  });

  test("a query that runs out of its own time on a connection it has is no wait for a connection, and stays as it is", async () => {
    const silent = await silentPostgres();
    const pool = guardPoolWaits(new pg.Pool({ connectionString: silent.url, connectionTimeoutMillis: 1_000, query_timeout: 100 }));
    pool.on("error", () => undefined);
    try {
      await assert.rejects(pool.query("select 1"), (err: unknown) => !(err instanceof PoolBusy) && (err as Error).message === "Query read timeout");
    } finally {
      await pool.end();
      await silent.close();
    }
  });

  test("a copy made with Object.create() whose connect() a test replaces still has query() take its connection there", async () => {
    const pool = guardPoolWaits(new pg.Pool({ connectionString: "postgres://hoard@127.0.0.1:1/hoard", connectionTimeoutMillis: 1_000 }));
    let taken = 0;
    const hooked = Object.create(pool) as pg.Pool;
    hooked.connect = ((callback: (err: Error) => void) => {
      taken += 1;
      callback(new Error("held by the test"));
    }) as unknown as pg.Pool["connect"];
    try {
      await assert.rejects(hooked.query("select 1"), /held by the test/);
      assert.equal(taken, 1);
    } finally {
      await pool.end();
    }
  });

  test("says whether the request had committed work when the wait ran out, and a write the pool runs outside a transaction is work, a lost one too, a read none", async () => {
    const fake = {
      connect: () => Promise.reject(new Error("timeout exceeded when trying to connect")),
      query: async (sql: unknown) => {
        const text = typeof sql === "string" ? sql : (sql as { text: string }).text;
        if (text.includes("lost")) throw new Error("Query read timeout");
        if (text.includes("never sent")) throw new PoolBusy("in_use", false, new Error("timeout exceeded when trying to connect"));
        return { rows: [] };
      },
    };
    const pool = guardPoolWaits(fake as unknown as pg.Pool);
    const afterWork = async () => {
      const err = await pool.connect().then(
        () => null,
        (e: unknown) => e,
      );
      assert.ok(err instanceof PoolBusy);
      return err.afterWork;
    };
    assert.equal(await afterWork(), false, "outside a request");
    await asOneRequest(async () => {
      assert.equal(await afterWork(), false, "nothing committed yet");
      await pool.query("select 1");
      await pool.query({ text: "  select 2" });
      assert.equal(workDoneInRequest(), false, "a read is no work");
      assert.equal(await afterWork(), false);
      await pool.query("update auth_sessions set last_seen_at = now()");
      assert.equal(workDoneInRequest(), true, "a write is");
      assert.equal(await afterWork(), true);
    });
    for (const write of ["insert into x values (1)", "\n  delete from x", "with gone as (delete from x returning 1) select 1", "MERGE into x using y on true when matched then do nothing"]) {
      await asOneRequest(async () => {
        await pool.query({ text: write });
        assert.equal(workDoneInRequest(), true, write);
      });
    }
    // A write whose answer was lost may have applied. One that never had a connection did not.
    await asOneRequest(async () => {
      await assert.rejects(pool.query("update x set y = 1 where z = 'never sent'"), PoolBusy);
      assert.equal(workDoneInRequest(), false, "a write that never had a connection is none");
      await assert.rejects(pool.query("update x set y = 1 where z = 'lost'"), /Query read timeout/);
      assert.equal(workDoneInRequest(), true, "a write whose answer was lost is");
    });
    await asOneRequest(async () => {
      assert.equal(workDoneInRequest(), false, "each request starts with none");
      noteWorkDone();
      assert.equal(await afterWork(), true);
    });
  });
});

describe("the app's role's password", () => {
  test("is 32 bytes in base64url from the key and the role's name, so a new key or a new name derives another", () => {
    const password = appRolePassword(DEVELOPMENT_SECRET_KEY, "hoard_app");
    assert.match(password, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(appRolePassword(DEVELOPMENT_SECRET_KEY, "hoard_app"), password);
    assert.notEqual(appRolePassword(DEVELOPMENT_SECRET_KEY, "other_app"), password);
    assert.notEqual(appRolePassword(Buffer.alloc(32, 7), "hoard_app"), password);
  });

  test("is set as a SCRAM-SHA-256 verifier that checks RFC 7677's exchange as Postgres would", () => {
    const verifier = scramVerifier("pencil", Buffer.from("W22ZaJ0SNY7soEsUEjb6gQ==", "base64"), 4096);
    const parts = /^SCRAM-SHA-256\$4096:W22ZaJ0SNY7soEsUEjb6gQ==\$([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/.exec(verifier);
    assert.ok(parts, verifier);
    const storedKey = Buffer.from(parts[1]!, "base64");
    const serverKey = Buffer.from(parts[2]!, "base64");
    const nonce = "rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0";
    const authMessage = `n=user,r=rOprNGfwEbeRWgbNEkqO,r=${nonce},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=${nonce}`;
    // The server recovers the client key from the proof and compares its hash with the stored key.
    const proof = Buffer.from("dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=", "base64");
    const signature = createHmac("sha256", storedKey).update(authMessage).digest();
    const clientKey = Buffer.from(proof.map((byte, i) => byte ^ signature[i]!));
    assert.ok(createHash("sha256").update(clientKey).digest().equals(storedKey), "the client's proof checks");
    assert.equal(createHmac("sha256", serverKey).update(authMessage).digest("base64"), "6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=", "the server's signature");
  });

  test("never sends the password, and a new salt each time", () => {
    const password = appRolePassword(DEVELOPMENT_SECRET_KEY, "hoard_app");
    const one = scramVerifier(password);
    assert.ok(!one.includes(password));
    assert.notEqual(scramVerifier(password), one);
  });
});

/**
 * Where a client made from `config` connects, and as whom, as node-postgres
 * resolves it, PG variables and defaults included. A URL is given as the
 * owner's own clients give it, as `{ connectionString }`.
 */
function target(config: string | pg.ClientConfig) {
  const client = new pg.Client(typeof config === "string" ? { connectionString: config } : config);
  return { user: client.user, password: client.password, database: client.database, host: client.host, port: client.port };
}

/** How a client made from `config` reaches its server: TLS, its negotiation, host, port and the name it gives. */
function transport(config: string | pg.ClientConfig) {
  const client = new pg.Client(typeof config === "string" ? { connectionString: config } : config) as unknown as {
    connectionParameters: { ssl: unknown; sslnegotiation: unknown; host: string; port: number };
    getStartupConf(): Record<string, string>;
  };
  const { ssl, sslnegotiation, host, port } = client.connectionParameters;
  return { ssl, sslnegotiation, host, port, application_name: client.getStartupConf().application_name };
}

/** The startup packet node-postgres would send for `config`, which pg's Client builds and @types/pg leaves out. */
function startupPacket(config: pg.ClientConfig): Record<string, string> {
  return (new pg.Client(config) as unknown as { getStartupConf(): Record<string, string> }).getStartupConf();
}

/** `fn` with the PG variables a connection string falls back on set as given, and put back after. */
function withPgEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  try {
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}

describe("appPoolConfig", () => {
  const settings = (url: string) => ({ DATABASE_URL: url, appRole: "hoard_app", secretKey: DEVELOPMENT_SECRET_KEY });
  const password = appRolePassword(DEVELOPMENT_SECRET_KEY, "hoard_app");

  test("logs in as the app's role with its derived password, to the owner's host, port and database, keeping sslmode", () => {
    const url = "postgres://hoard:owner-secret-9c1e@postgres:5432/hoard?sslmode=verify-full";
    const config = appPoolConfig(settings(url));
    assert.deepEqual(target(config), { ...target(url), user: "hoard_app", password });
    assert.deepEqual(config.ssl, {});
    assert.ok(!JSON.stringify(config).includes("owner-secret-9c1e"));
    assert.equal(config.options, startupOptions());
  });

  test("reaches the owner's own database for every form node-postgres reads: no path, a query user, PGDATABASE, no host and its dummy host", () => {
    withPgEnv({ PGDATABASE: undefined, PGUSER: undefined, PGHOST: undefined }, () => {
      for (const url of [
        "postgres://campaigns:example@localhost:5432",
        "postgres://x:pw@localhost:5432?user=owner",
        "postgres:///hoard?host=/var/run/postgresql",
        "postgres://hoard:pw@/hoard?host=/var/run/postgresql",
        "postgres:///?host=/socket/dir",
      ]) {
        assert.deepEqual(target(appPoolConfig(settings(url))), { ...target(url), user: "hoard_app", password }, url);
      }
    });
    withPgEnv({ PGDATABASE: "from_env", PGUSER: undefined }, () => {
      const url = "postgres://campaigns:example@localhost:5432";
      assert.equal(target(url).database, "from_env");
      assert.equal(target(appPoolConfig(settings(url))).database, "from_env");
    });
  });

  test("sends no field of DATABASE_URL's query in the startup packet that could outrank a pin or the app's login", () => {
    const url =
      "postgres://hoard:pw@postgres/hoard?user=hoard&password=pw&options=-c%20search_path%3Dx&statement_timeout=5&lock_timeout=5&idle_in_transaction_session_timeout=5&database=other&application_name=hoard";
    assert.deepEqual(startupPacket(appPoolConfig(settings(url))), { user: "hoard_app", database: "hoard", application_name: "hoard", options: startupOptions() });
  });

  test("a connectionString in DATABASE_URL's query moves neither the app's pool nor the owner's reading of the URL", () => {
    const nested = "postgres://other:other-secret-5d2a@elsewhere:6543/otherdb?options=-c%20row_security%3Doff&replication=database";
    const url = `postgres://hoard:pw@postgres:5432/hoard?connectionString=${encodeURIComponent(nested)}&replication=database`;
    assert.deepEqual(target(url), { user: "hoard", password: "pw", database: "hoard", host: "postgres", port: 5432 });
    const config = appPoolConfig(settings(url));
    assert.deepEqual(target(config), { ...target(url), user: "hoard_app", password });
    assert.deepEqual(startupPacket(config), { user: "hoard_app", database: "hoard", options: startupOptions() });
    assert.ok(!JSON.stringify(config).includes("other-secret-5d2a"));
  });

  test("keeps every field the owner's connection reaches its server with: TLS, its negotiation, a socket host, the port and the application's name", () => {
    withPgEnv({ PGSSLMODE: undefined, PGAPPNAME: undefined, PGHOST: undefined, PGPORT: undefined }, () => {
      for (const url of [
        "postgres://hoard:pw@db.internal:6543/hoard?sslmode=verify-full&sslnegotiation=direct&application_name=hoard-web",
        "postgres://hoard:pw@db.internal/hoard?sslmode=disable&fallback_application_name=hoard-fallback",
        "postgres://hoard:pw@db.internal/hoard?sslmode=no-verify",
        "postgres:///hoard?host=/var/run/postgresql&port=5433",
      ]) {
        assert.deepEqual(transport(appPoolConfig(settings(url))), transport(url), url);
      }
    });
    withPgEnv({ PGSSLMODE: "require", PGAPPNAME: "from-env" }, () => {
      const url = "postgres://hoard:pw@db.internal/hoard";
      assert.deepEqual(transport(appPoolConfig(settings(url))), { ...transport(url), ssl: true, application_name: "from-env" });
    });
  });

  test("pins every setting of PINNED_SETTINGS, with a space in a value escaped and an empty value kept, and lists no setting twice", () => {
    const options = startupOptions();
    assert.ok(options.includes("-c default_transaction_isolation=read\\ committed "), options);
    assert.ok(options.includes("-c DateStyle=ISO,\\ MDY "), options);
    assert.ok(options.includes("-c search_path=public,pg_temp "), options);
    assert.ok(options.includes("-c local_preload_libraries= "), options);
    assert.equal(options.split(/(?<!\\) /).length, 2 * Object.keys(PINNED_SETTINGS).length);
    for (const name of Object.keys(PINNED_SETTINGS)) assert.equal(HARMLESS_SETTINGS[name], undefined, name);
    for (const [name, why] of Object.entries(HARMLESS_SETTINGS)) assert.ok(why.length > 0, name);
  });
});

describe("checkAppRole", () => {
  const answering = (row: Record<string, unknown> | undefined) => ({ query: async (text: string) => (assert.equal(text, APP_ROLE_CHECK), { rows: row ? [row] : [] }) }) as unknown as pg.Pool;
  const app = { role: "hoard_app", superuser: false, bypassrls: false, creates: false, owns: false };

  test("passes the app's own role", async () => {
    await checkAppRole(answering(app), "hoard_app");
  });

  test("refuses another role, a superuser, a role that bypasses row-level security, creates in public or owns anything", async () => {
    await assert.rejects(checkAppRole(answering({ ...app, role: "hoard" }), "hoard_app"), /logs in as another role than hoard_app/);
    await assert.rejects(checkAppRole(answering(undefined), "hoard_app"), /logs in as another role than hoard_app/);
    await assert.rejects(checkAppRole(answering({ ...app, superuser: true }), "hoard_app"), /is a superuser/);
    await assert.rejects(checkAppRole(answering({ ...app, bypassrls: true }), "hoard_app"), /bypasses row-level security/);
    await assert.rejects(checkAppRole(answering({ ...app, creates: true }), "hoard_app"), /can create in the public schema/);
    await assert.rejects(checkAppRole(answering({ ...app, owns: true }), "hoard_app"), /^Error: Refusing to serve requests: the database pool owns database objects\.$/);
  });
});

describe("db/schema.sql", () => {
  const sql = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8").replace(/--.*$/gm, "");

  test("takes the schema lock before anything else", () => {
    assert.match(sql.trim(), /^select pg_advisory_xact_lock\(hashtext\('raccoon-hoard schema'\)\);/);
  });

  test("creates only with `if not exists`, so it can run on any database", () => {
    for (const create of sql.match(/create\s+(?:unique\s+)?(?:table|index|extension|type|sequence)\b[^;]*/gi) ?? []) {
      assert.match(create, /if not exists/i, create.trim().split("\n")[0]);
    }
  });

  test("makes each policy and trigger again, dropping it first, since neither has `if not exists`, or a trigger only once pg_trigger lacks it", () => {
    for (const [, kind, name] of sql.matchAll(/create\s+(policy|trigger)\s+(\w+)/gi)) {
      const dropped = new RegExp(`drop\\s+${kind}\\s+if\\s+exists\\s+${name}\\s`, "i");
      // The trigger on users is never dropped, since a drop locks the table whole at every run (docs/design/m4b-images.md, As built).
      const once = new RegExp(`if\\s+not\\s+exists\\s+\\(select\\s+1\\s+from\\s+pg_trigger\\s+where\\s+tgname\\s*=\\s*'${name}'`, "i");
      assert.ok(dropped.test(sql) || (kind?.toLowerCase() === "trigger" && once.test(sql)), `${kind} ${name}`);
    }
  });
});

describe("onConnectionLost", () => {
  for (const event of ["error", "end"] as const) {
    test(`a connection's ${event} calls it once, and once stopped nothing does`, () => {
      const client = new EventEmitter();
      // pg's own listener, which a client always has, so an error after the stop is never unhandled.
      client.on("error", () => undefined);
      let lost = 0;
      const stop = onConnectionLost(client as unknown as pg.ClientBase, () => lost++);
      client.emit(event, new Error("terminated"));
      assert.equal(lost, 1, `the ${event} alone is the loss`);
      client.emit("error", new Error("terminated"));
      client.emit("end");
      assert.equal(lost, 1, "told once");
      const again = new EventEmitter();
      again.on("error", () => undefined);
      let after = 0;
      const stopAgain = onConnectionLost(again as unknown as pg.ClientBase, () => after++);
      stopAgain();
      again.emit(event, new Error("terminated"));
      assert.equal(after, 0, "the command's own release, after the stop, is no loss");
      assert.equal(again.listenerCount("end"), 0, "the stop takes its listeners off");
      stop();
    });
  }

  test("a stop in an earlier listener of the same event is a stop, though the event still reaches the watch", () => {
    const client = new EventEmitter();
    client.on("error", () => undefined);
    let stop = (): void => undefined;
    // A listener told first stops the watch inside the very event that would report the loss, as a command ending its own connection would.
    client.on("end", () => stop());
    let lost = 0;
    stop = onConnectionLost(client as unknown as pg.ClientBase, () => lost++);
    client.emit("end");
    assert.equal(lost, 0);
  });
});
