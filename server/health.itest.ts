import assert from "node:assert/strict";
import net, { type AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { buildApp, HEALTH_DATABASE_MS } from "./app.ts";
import { loadConfig } from "./config.ts";
import { DATABASE_URL, prepareTestDatabase, TEST_APP_ROLE, testPool } from "./itesting.ts";
import { LogCapture } from "./testing.ts";

/**
 * A TCP hop to the development database that can stop passing the
 * database's answers, as a network that drops a connection without closing
 * it would. Queries still reach Postgres, but no answer comes back.
 */
function stallingHop(target: URL) {
  let stalled = false;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on("error", () => undefined);
      s.on("close", () => {
        sockets.delete(s);
        client.destroy();
        upstream.destroy();
      });
    }
    client.on("data", (chunk) => upstream.write(chunk));
    upstream.on("data", (chunk) => {
      if (!stalled) client.write(chunk);
    });
  });
  return {
    server,
    stall: (on: boolean) => (stalled = on),
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

let hop: ReturnType<typeof stallingHop>;
let pool: pg.Pool;
let app: FastifyInstance;

before(async () => {
  await prepareTestDatabase(DATABASE_URL);
  const target = new URL(DATABASE_URL);
  hop = stallingHop(target);
  await new Promise<void>((resolve) => hop.server.listen(0, "127.0.0.1", resolve));
  const through = new URL(DATABASE_URL);
  through.hostname = "127.0.0.1";
  through.port = String((hop.server.address() as AddressInfo).port);
  // The pool's size and connection wait, as server/db.ts sets them, so the
  // stalled checks can fill it.
  pool = testPool({ connectionString: through.toString(), max: 10, connectionTimeoutMillis: 5_000 });
  app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log: new LogCapture(), dist: null });
});

// The hop closes first: a connection still waiting for a dropped answer
// then fails, so the pool can end instead of waiting on it for good.
after(
  async () => {
    await hop?.close();
    await pool?.end().catch(() => undefined);
    await app?.close();
  },
  { timeout: 10_000 },
);

test("health checks the database never answers cannot fill the pool, so it recovers when answers return", { timeout: 30_000 }, async () => {
  // Ten open connections first, so each stalled check takes one that has
  // finished its handshake. A connection still in its handshake would give
  // up by itself after connectionTimeoutMillis.
  await Promise.all(Array.from({ length: 10 }, () => pool.query("select pg_sleep(0.05)")));
  assert.equal(pool.totalCount, 10);
  assert.equal((await app.inject({ url: "/healthz" })).statusCode, 200);

  hop.stall(true);
  const stalled = await Promise.all(Array.from({ length: 10 }, () => app.inject({ url: "/healthz" })));
  assert.deepEqual(
    stalled.map((r) => r.statusCode),
    Array(10).fill(503),
  );

  hop.stall(false);
  // Without the query's own timeout, every connection stays checked out
  // waiting for an answer that was dropped, and each later check waits for
  // a free one until it gives up.
  const deadline = Date.now() + 3 * HEALTH_DATABASE_MS;
  let status = 0;
  while (Date.now() < deadline && status !== 200) {
    status = (await app.inject({ url: "/healthz" })).statusCode;
  }
  assert.equal(status, 200, "the health check answered again");
});
