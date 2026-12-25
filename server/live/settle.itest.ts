import assert from "node:assert/strict";
import net, { type AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { appPoolConfig, CLOSE_MS } from "../db.ts";
import { watchCommits, withTx, type CommitRecord } from "../auth/tx.ts";
import { ownerPool, prepareTestDatabase, scratchDatabase, testPool, testSettings } from "../itesting.ts";
import { Settler, type SettleOptions } from "./settle.ts";

/**
 * Settling a COMMIT whose answer was lost (docs/design/m5-coediting.md,
 * section 5.2, section 12's Access row, D-261223-134): each outcome read
 * on the settle's own connection, a transaction still running ended at
 * its deadline, that connection shared by two settles at once, and that
 * connection lost, or held by a database that never answers, which still
 * answers within the settle's bound, a follow that ends a backend the
 * settle never reached and reads again at the first pause after it, and
 * the guard that never signals a backend running another transaction.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
const warned: string[] = [];
const log = { warn: (_fields: Record<string, unknown>, msg: string) => void warned.push(msg) };
/** The app pool's own settings, as the server hands the settler. */
let config: pg.ClientConfig;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  config = appPoolConfig(testSettings(db.url)) as pg.ClientConfig;
  // A table of the test's own, written as the app's role, so the backends the settle reads and ends are that role's.
  const owner = ownerPool(db.url);
  try {
    await owner.query("create table settle_probe (n int)");
    await owner.query("grant select, insert on settle_probe to public");
  } finally {
    await owner.end();
  }
});

after(async () => {
  await pool?.end();
  await db?.drop();
});

/** The record of one write, as a hold's watch takes it just before the COMMIT. */
async function committedWrite(): Promise<CommitRecord> {
  let record: CommitRecord | null = null;
  await watchCommits(
    (r) => (record = r),
    () => withTx(pool, (tx) => tx.query("insert into settle_probe values (1)")),
  );
  assert.ok(record !== null, "a transaction that wrote has a record");
  return record;
}

/** A write still in its transaction on a client of the app's role, as a COMMIT whose answer never came may leave it. */
async function runningWrite(): Promise<{ client: pg.PoolClient; record: CommitRecord }> {
  const client = await pool.connect();
  await client.query("begin");
  await client.query("insert into settle_probe values (2)");
  const { rows } = await client.query<{ xid: string; pid: number }>("select pg_current_xact_id()::text as xid, pg_backend_pid() as pid");
  return { client, record: rows[0]! };
}

/**
 * A TCP relay to the database whose connections the test can cut, or a listener that takes connections and never
 * answers until `wake()`, which cuts those and passes each later one on.
 */
async function relay(silent: boolean): Promise<{ port: number; taken: () => number; cut: () => void; hush: () => void; wake: () => void; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  let taken = 0;
  let quiet = silent;
  const target = { host: String(config.host ?? "localhost"), port: Number(config.port ?? 5432) };
  const server = net.createServer((inbound) => {
    taken += 1;
    sockets.add(inbound);
    inbound.on("close", () => sockets.delete(inbound));
    inbound.on("error", () => undefined);
    if (quiet) return;
    const outbound = net.connect(target);
    sockets.add(outbound);
    outbound.on("close", () => sockets.delete(outbound));
    outbound.on("error", () => inbound.destroy());
    inbound.on("close", () => outbound.destroy());
    outbound.on("close", () => inbound.destroy());
    inbound.pipe(outbound).pipe(inbound);
    pairs.push([inbound, outbound]);
  });
  const pairs: Array<[net.Socket, net.Socket]> = [];
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const cut = () => {
    for (const s of sockets) s.destroy();
  };
  return {
    port: (server.address() as AddressInfo).port,
    taken: () => taken,
    cut,
    wake: () => {
      quiet = false;
      cut();
    },
    // Each connection stays open and passes nothing more either way, as a peer that stopped answering.
    hush: () => {
      for (const [inbound, outbound] of pairs) {
        inbound.unpipe(outbound);
        outbound.unpipe(inbound);
        inbound.pause();
        outbound.pause();
      }
    },
    close: async () => {
      cut();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function settler(over: pg.ClientConfig = {}, opts: SettleOptions = {}): Settler {
  return new Settler({ ...config, ...over }, log, { pollMs: 20, ...opts });
}

describe("settling a COMMIT whose answer was lost", () => {
  test("reads a committed transaction as committed and a rolled-back one as aborted, ending no backend", async () => {
    const s = settler();
    try {
      const committed = await s.settle(await committedWrite());
      assert.equal(committed.outcome, "committed");
      assert.equal(committed.terminated, false);
      const { client, record } = await runningWrite();
      await client.query("rollback");
      client.release();
      assert.deepEqual({ ...(await s.settle(record)), tookMs: 0 }, { outcome: "aborted", terminated: false, tookMs: 0, asked: false });
    } finally {
      await s.close();
    }
  });

  test("connects with the app pool's own settings, as the server hands them over, password included", async () => {
    // pg's pool keeps the password out of a spread of its settings, which once left the settle unable to log in.
    assert.ok(!Object.keys(pool.options).includes("password"));
    const s = new Settler(pool.options, log, { pollMs: 20, unknownAfterMs: 3_000 });
    try {
      assert.equal((await s.settle(await committedWrite())).outcome, "committed");
    } finally {
      await s.close();
    }
  });

  test("ends a transaction still running at its deadline, and reads it aborted", async () => {
    const s = settler({}, { endAfterMs: 300 });
    const { client, record } = await runningWrite();
    client.on("error", () => undefined);
    try {
      const settled = await s.settle(record);
      assert.equal(settled.outcome, "aborted");
      assert.equal(settled.terminated, true);
      assert.ok(settled.tookMs >= 300, "nothing was ended before the deadline");
      const { rows } = await pool.query<{ n: string }>("select count(*)::text as n from settle_probe where n = 2");
      assert.equal(rows[0]?.n, "0", "its write never landed");
    } finally {
      client.release(true);
      await s.close();
    }
  });

  test("opens its connection again once that connection is lost, and still reads how the transaction ended", async () => {
    const r = await relay(false);
    const s = settler({ host: "127.0.0.1", port: r.port });
    const { client, record } = await runningWrite();
    try {
      const settled = s.settle(record);
      // The settle reads it in progress at least once, then its connection is cut and the transaction commits.
      await new Promise((resolve) => setTimeout(resolve, 200));
      r.cut();
      await client.query("commit");
      const answer = await settled;
      assert.equal(answer.outcome, "committed");
      assert.equal(answer.terminated, false);
      assert.equal(r.taken(), 2, "a second connection read it");
    } finally {
      client.release();
      await s.close();
      await r.close();
    }
  });

  test("settles another campaign's COMMIT on the same connection while a first settle still waits", async () => {
    const s = settler({}, { endAfterMs: 5_000, unknownAfterMs: 6_000 });
    const { client, record } = await runningWrite();
    try {
      const waiting = s.settle(record);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const started = Date.now();
      assert.equal((await s.settle(await committedWrite())).outcome, "committed");
      assert.ok(Date.now() - started < 1_000, "the second settle's reads went between the first one's");
      await client.query("rollback");
      assert.deepEqual({ ...(await waiting), tookMs: 0 }, { outcome: "aborted", terminated: false, tookMs: 0, asked: false });
    } finally {
      client.release();
      await s.close();
    }
  });

  test("answers unknown within its bound when its connection never answers, so its caller narrows", async () => {
    const r = await relay(true);
    const s = settler({ host: "127.0.0.1", port: r.port }, { endAfterMs: 200, unknownAfterMs: 800, queryMs: 150 });
    const { client, record } = await runningWrite();
    try {
      const started = Date.now();
      const settled = await s.settle(record);
      assert.equal(settled.outcome, "unknown");
      assert.equal(settled.terminated, false, "nothing could be ended over a connection that never answered");
      assert.ok(Date.now() - started < 3_000, "the bound held, though every connect waited");
      assert.ok(warned.includes("commit status unread"), "each connect that gave up was logged");
    } finally {
      await client.query("rollback");
      client.release();
      await s.close();
      await r.close();
    }
  });

  test("closes within its bound when its connection's peer has stopped answering", async () => {
    const r = await relay(false);
    const s = settler({ host: "127.0.0.1", port: r.port });
    try {
      assert.equal((await s.settle(await committedWrite())).outcome, "committed");
      r.hush();
      const started = Date.now();
      await s.close();
      assert.ok(Date.now() - started < CLOSE_MS + 1_000, "the close cut the socket past its bound");
    } finally {
      await r.close();
    }
  });

  test("follows a transaction a settle left running until it reads final, and stops once the settler closes", async () => {
    const s = settler({}, { lateFirstMs: 20, lateMaxMs: 80 });
    const { client, record } = await runningWrite();
    try {
      // Short of the settle's 10-second deadline, counted from its start, the follow ends nothing.
      const following = s.follow(record, { asked: false, tookMs: 0 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await client.query("commit");
      assert.equal(await following, "committed");
      const again = await runningWrite();
      try {
        const stopped = s.follow(again.record, { asked: true, tookMs: 0 });
        await s.close();
        assert.equal(await stopped, null);
      } finally {
        await again.client.query("rollback");
        again.client.release();
      }
    } finally {
      client.release();
      await s.close();
    }
  });

  test("a follow that ends a backend reads again at the first pause, not the one grown before it (LIVE-ANSWERS-OPUS-18)", async () => {
    // Reads at 50, 150, 350 and 750 ms find the write running, and the last, past the 600 ms deadline, ends its
    // backend. The next read comes 50 ms later, where the grown pause would wait 800.
    const s = settler({}, { endAfterMs: 600, lateFirstMs: 50, lateMaxMs: 5_000 });
    const { client, record } = await runningWrite();
    client.on("error", () => undefined);
    try {
      const began = performance.now();
      assert.equal(await s.follow(record, { asked: false, tookMs: 0 }), "aborted");
      const took = performance.now() - began;
      assert.ok(took < 1_300, `the follow answered ${Math.round(took)} ms after it began`);
    } finally {
      client.release(true);
      await s.close();
    }
  });

  test("a follow after a settle that never reached the database ends the backend still in its transaction, and reads it aborted (LIVE-ANSWERS-OPUS-14)", async () => {
    const r = await relay(true);
    const s = settler({ host: "127.0.0.1", port: r.port }, { endAfterMs: 200, unknownAfterMs: 800, queryMs: 150, lateFirstMs: 20, lateMaxMs: 80 });
    const landed = async () => (await pool.query<{ n: string }>("select count(*)::text as n from settle_probe where n = 2")).rows[0]?.n;
    const before = await landed();
    const { client, record } = await runningWrite();
    client.on("error", () => undefined);
    try {
      const settled = await s.settle(record);
      assert.deepEqual([settled.outcome, settled.asked, settled.terminated], ["unknown", false, false]);
      // The database answers again, and the backend still sits idle in its transaction, as no COMMIT reached it.
      r.wake();
      assert.equal(await s.follow(record, settled), "aborted");
      assert.equal(await landed(), before, "its write never landed");
    } finally {
      client.release(true);
      await s.close();
      await r.close();
    }
  });

  test("answers unknown within its bound when the transaction is still running and cannot be ended, and never signals a backend running another transaction (LIVE-ANSWERS-OPUS-17)", async () => {
    // The record names one write's transaction and a live backend running another, as for a process ID the system
    // gave another backend since: the guard's transaction half alone keeps that backend from the signal.
    const s = settler({}, { endAfterMs: 100, unknownAfterMs: 500 });
    const mine = await runningWrite();
    const other = await runningWrite();
    try {
      const settled = await s.settle({ ...mine.record, pid: other.record.pid });
      assert.deepEqual([settled.outcome, settled.asked, settled.terminated], ["unknown", true, false]);
      assert.equal((await other.client.query<{ n: number }>("select 1 as n")).rows[0]?.n, 1, "the other backend still runs its transaction");
    } finally {
      for (const w of [mine, other]) {
        await w.client.query("rollback");
        w.client.release();
      }
      await s.close();
    }
  });
});
