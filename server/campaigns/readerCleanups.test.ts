import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type pg from "pg";
import { HttpError } from "../auth/http.ts";
import { CLEANUP_BATCH, ReaderCleanups, waitingForCleanup } from "./readerCleanups.ts";

/*
 * The queue of reader cleanups on its own (D-261223-44, rules 2, 3 and 13),
 * over a pool that answers `hoard_clean_readers()` from a script, so the
 * order of calls, the one loop and the log lines are seen exactly.
 * server/campaigns/readerCleanups.itest.ts runs it against the database.
 */

type Answer = { taken: number; left_open: boolean } | { code: string; constraint?: string };

/** A call that leaves the cleanup open, a full batch unless it says otherwise. */
const more = (taken: number = CLEANUP_BATCH): Answer => ({ taken, left_open: true });
/** A call that ended the cleanup. */
const ended = (taken: number): Answer => ({ taken, left_open: false });

/** A pool whose calls answer from each cleanup's script, in order, recording each call and how many ran at once, and telling `onCall` of each. */
function scripted(scripts: Record<string, Answer[]>, open: Array<{ campaign_id: string; account_id: string }> = [], onCall: (key: string) => void = () => undefined) {
  const calls: string[] = [];
  let running = 0;
  let most = 0;
  const client = {
    async query(sql: string, values?: unknown[]) {
      if (sql === "begin" || sql === "commit" || sql === "rollback") return { rows: [], rowCount: 0 };
      const key = `${String(values?.[0])} ${String(values?.[1])}`;
      calls.push(key);
      onCall(key);
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      const answer = scripts[key]?.shift() ?? ended(0);
      if ("code" in answer) throw Object.assign(new Error("refused"), answer);
      return { rows: [answer], rowCount: 1 };
    },
    release() {},
  };
  const pool = {
    connect: async () => client,
    query: async () => ({ rows: open, rowCount: open.length }),
  } as unknown as pg.Pool;
  return { pool, calls, most: () => most };
}

function logs() {
  const lines: Array<{ level: "warn" | "error"; fields: Record<string, unknown>; msg: string }> = [];
  return {
    lines,
    log: {
      warn: (fields: Record<string, unknown>, msg: string) => lines.push({ level: "warn", fields, msg }),
      error: (fields: Record<string, unknown>, msg: string) => lines.push({ level: "error", fields, msg }),
    },
  };
}

describe("the queue of reader cleanups", () => {
  test("runs one call at a time, puts a cleanup with rows left at the back, and moves a refused rejoin's cleanup to the front without a second loop", async () => {
    const { pool, calls, most } = scripted({ "c1 a": [more(), more(), ended(5)], "c2 x": [ended(3)], "c3 y": [ended(1)] });
    const { lines, log } = logs();
    const cleanups = new ReaderCleanups({ pool, log, pauseMs: 0 });
    cleanups.after("c1", ["a"]);
    cleanups.after("c2", ["x"]);
    cleanups.hurry("c3", "y");
    // Queued already, so neither adds a second entry.
    cleanups.after("c2", ["x"]);
    cleanups.hurry("c3", "y");
    await cleanups.drained();
    assert.deepEqual(calls, ["c1 a", "c3 y", "c2 x", "c1 a", "c1 a"]);
    assert.equal(most(), 1, "one loop");
    assert.deepEqual(lines, []);
  });

  test("a cleanup stands in the queue once whatever the case of its IDs, since a route's campaign comes from its path as sent", async () => {
    const { pool, calls } = scripted({});
    const cleanups = new ReaderCleanups({ pool, log: logs().log, pauseMs: 0 });
    // The first call starts at once, so the three below meet a queue that holds them.
    cleanups.after("c0", ["z"]);
    cleanups.after("C1", ["A"]);
    cleanups.after("c1", ["a"]);
    cleanups.hurry("c1", "A");
    await cleanups.drained();
    assert.equal(calls.length, 2);
  });

  test("a cleanup moved to the front while its call runs is called once after it, not twice", async () => {
    const { pool, calls } = scripted({ "c1 a": [more(), ended(1)], "c2 b": [ended(1)] });
    const cleanups = new ReaderCleanups({ pool, log: logs().log, pauseMs: 0 });
    cleanups.after("c1", ["a"]);
    cleanups.after("c2", ["b"]);
    cleanups.hurry("c1", "a");
    await cleanups.drained();
    assert.deepEqual(calls, ["c1 a", "c1 a", "c2 b"]);
  });

  test("a failed call is a warning with both IDs and its code, a Player again is an error, and either leaves the cleanup to the next sweep", async () => {
    const { pool, calls } = scripted({ "c1 a": [{ code: "57014" }], "c2 b": [{ code: "23514", constraint: "reader_cleanups_player" }], "c3 c": [ended(1)] });
    const { lines, log } = logs();
    const cleanups = new ReaderCleanups({ pool, log, pauseMs: 0 });
    cleanups.after("c1", ["a"]);
    cleanups.after("c2", ["b"]);
    cleanups.after("c3", ["c"]);
    await cleanups.drained();
    assert.deepEqual(calls, ["c1 a", "c2 b", "c3 c"], "a failure stops neither the loop nor the others");
    assert.deepEqual(lines, [
      { level: "warn", fields: { campaignId: "c1", accountId: "a", code: "57014" }, msg: "reader cleanup batch failed" },
      { level: "error", fields: { campaignId: "c2", accountId: "b" }, msg: "reader cleanup left open: the account is a Player there again" },
    ]);
  });

  test("a short call that leaves the cleanup open is called again, not left to the sweep, and a cleanup whose calls take nothing three times in a row is a warning and waits for the sweep", async () => {
    const stuck = more(0);
    const { pool, calls } = scripted({ "c1 a": [more(5), stuck, more(1), stuck, stuck, stuck, ended(0)], "c2 b": [ended(1)] });
    const { lines, log } = logs();
    const cleanups = new ReaderCleanups({ pool, log, pauseMs: 0 });
    cleanups.after("c1", ["a"]);
    cleanups.after("c2", ["b"]);
    await cleanups.drained();
    assert.deepEqual(calls, ["c1 a", "c2 b", "c1 a", "c1 a", "c1 a", "c1 a", "c1 a"], "a call that took rows counts the stalls afresh");
    assert.deepEqual(lines, [{ level: "warn", fields: { campaignId: "c1", accountId: "a" }, msg: "reader cleanup took nothing in three calls and waits for the sweep" }]);
    cleanups.after("c1", ["a"]);
    await cleanups.drained();
    assert.equal(calls.length, 8, "queued again, it is called again");
  });

  test("a refused rejoin's move to the front keeps the count of calls that took nothing, and a call is counted though a rejoin queued its cleanup again while it ran", async () => {
    const stuck = more(0);
    const warning = { level: "warn", fields: { campaignId: "c1", accountId: "a" }, msg: "reader cleanup took nothing in three calls and waits for the sweep" };
    let cleanups!: ReaderCleanups;
    // A rejoin refused while each of the first four calls runs, so a queue that never counts them still ends.
    const during = logs();
    const retried = scripted({ "c1 a": [stuck, stuck, stuck, ended(0)] }, [], (key) => {
      if (key === "c1 a" && retried.calls.length <= 4) cleanups.hurry("c1", "a");
    });
    cleanups = new ReaderCleanups({ pool: retried.pool, log: during.log, pauseMs: 0 });
    cleanups.after("c1", ["a"]);
    await cleanups.drained();
    assert.deepEqual(retried.calls, ["c1 a", "c1 a", "c1 a"]);
    assert.deepEqual(during.lines, [warning]);
    // A rejoin refused while the cleanup waits in the queue behind another.
    const queued = logs();
    const moved = scripted({ "c1 a": [stuck, stuck, stuck, ended(0)], "c2 b": [ended(1)] }, [], (key) => {
      if (key === "c2 b") cleanups.hurry("c1", "a");
    });
    cleanups = new ReaderCleanups({ pool: moved.pool, log: queued.log, pauseMs: 0 });
    cleanups.after("c1", ["a"]);
    cleanups.after("c2", ["b"]);
    await cleanups.drained();
    assert.deepEqual(moved.calls, ["c1 a", "c2 b", "c1 a", "c1 a"]);
    assert.deepEqual(queued.lines, [warning]);
  });

  test("the pause comes before the next cleanup is taken, so a move to the front during it runs first and a close during it starts no call", async () => {
    let cleanups!: ReaderCleanups;
    const hurried = scripted({ "c1 a": [more(), ended(1)], "c2 b": [ended(1)], "c3 c": [ended(1)] }, [], (key) => {
      if (key === "c1 a" && hurried.calls.length === 1) setTimeout(() => cleanups.hurry("c3", "c"), 5);
    });
    cleanups = new ReaderCleanups({ pool: hurried.pool, log: logs().log, pauseMs: 50 });
    cleanups.after("c1", ["a"]);
    cleanups.after("c2", ["b"]);
    await cleanups.drained();
    assert.deepEqual(hurried.calls, ["c1 a", "c3 c", "c2 b", "c1 a"]);

    const closing = scripted({ "c1 a": [ended(1)], "c2 b": [ended(1)] }, [], (key) => {
      if (key === "c1 a") setTimeout(() => void cleanups.close(), 5);
    });
    cleanups = new ReaderCleanups({ pool: closing.pool, log: logs().log, pauseMs: 50 });
    cleanups.after("c1", ["a"]);
    cleanups.after("c2", ["b"]);
    await cleanups.drained();
    assert.deepEqual(closing.calls, ["c1 a"], "closed during the pause, so the cleanup behind waits for the next start");
  });

  test("the sweep queues every open cleanup behind those queued already, and a closed queue starts no call", async () => {
    const open = [
      { campaign_id: "c2", account_id: "b" },
      { campaign_id: "c1", account_id: "a" },
    ];
    const { pool, calls } = scripted({ "c1 a": [more(), ended(1)] }, open);
    const cleanups = new ReaderCleanups({ pool, log: logs().log, pauseMs: 0 });
    cleanups.after("c1", ["a"]);
    await cleanups.sweep();
    await cleanups.drained();
    assert.deepEqual(calls, ["c1 a", "c2 b", "c1 a"]);
    await cleanups.close();
    cleanups.after("c9", ["z"]);
    await cleanups.drained();
    assert.deepEqual(calls, ["c1 a", "c2 b", "c1 a"], "closed");
  });

  test("a write the cleanup's trigger refuses answers 429 busy with Retry-After and moves the cleanup to the front, and any other error passes through", async () => {
    const hurried: string[] = [];
    const cleanups = { hurry: (campaignId: string, accountId: string) => void hurried.push(`${campaignId} ${accountId}`) };
    const waits = Object.assign(new Error("open"), { code: "23514", constraint: "campaign_member_waits" });
    await assert.rejects(
      waitingForCleanup(cleanups, "c1", "a", () => Promise.reject(waits)),
      (err: unknown) => err instanceof HttpError && err.status === 429 && err.code === "busy" && err.retryAfter === 2,
    );
    assert.deepEqual(hurried, ["c1 a"]);
    const other = Object.assign(new Error("other"), { code: "23514", constraint: "pages_readers_players" });
    await assert.rejects(waitingForCleanup(cleanups, "c1", "a", () => Promise.reject(other)), (err: unknown) => err === other);
    assert.equal(await waitingForCleanup(cleanups, "c1", "a", async () => "joined"), "joined");
    assert.deepEqual(hurried, ["c1 a"]);
  });
});
