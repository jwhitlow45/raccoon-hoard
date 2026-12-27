import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import type { FastifyRequest } from "fastify";
import type pg from "pg";
import { BUSY_RETRY_S, HOLDS } from "#shared/live/limits.ts";
import { HttpError } from "../auth/http.ts";
import { afterCommit, CommitOutcomeUnknown, insideTx, watchCommits, withTx, type CommitRecord } from "../auth/tx.ts";
import { ROUTE_HOLDS } from "../http/holds.ts";
import { Executors, SYSTEM, type ExecutorLimits } from "./executor.ts";
import { HoldCapacity, Holds, routeKey, type HoldLimits, type HoldRequest, type Narrows, type Recheck } from "./holds.ts";
import type { Settler } from "./settle.ts";

/**
 * A route's hold (docs/design/m5-coediting.md, sections 5.2, 5.9 and 7,
 * D-261222-34, D-261222-40, D-261222-180): the hold capacity and its two
 * reserves, one hold an account in each reserve, the wait and
 * the closed connection that end a hold that narrows nothing, the route
 * catalog's declarations, the refusal inside a transaction, and the
 * recheck after a write that committed, settled first when its COMMIT went
 * unanswered. The executors are real, the database is a stand-in pool, and
 * a system task holds a campaign's executor when a hold must wait.
 */

const KIB = 1024;
const MIB = 1024 * KIB;

/** Real catalog keys, one of each kind of declaration. */
const PAGE_NARROWS = "DELETE /api/campaigns/:id/pages/:pageId";
const PAGE_WIDENS = "POST /api/campaigns/:id/pages/:pageId/restore";
const CAMPAIGN_NARROWS = "POST /api/campaigns/:id/leave";
const CAMPAIGN_WIDENS = "POST /api/campaigns/:id/reopen";
const ACCOUNT_DELETION = "DELETE /api/account";
const NO_HOLD = "POST /api/campaigns";

/** One turn of the event loop, after which a released executor has started its next task. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Waits, a turn at a time, until `done` says so, failing after 100 turns. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await turn();
  assert.ok(done(), "the condition came within 100 turns");
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A request's connection, which closes as a socket does: destroyed first, then "close". */
class FakeConnection extends EventEmitter {
  destroyed = false;
  end(): void {
    this.destroyed = true;
    this.emit("close");
  }
}

function request(key: string, connection = new FakeConnection()): FastifyRequest {
  const at = key.indexOf(" ");
  return { method: key.slice(0, at), routeOptions: { url: key.slice(at + 1) }, raw: { socket: connection } } as unknown as FastifyRequest;
}

function need(campaigns: string[], narrows: Narrows, page?: string, record: unknown = { write: "x" }): HoldRequest {
  return page === undefined ? { campaigns, narrows, record } : { campaigns, narrows, page, record };
}

function isBusy(err: unknown): boolean {
  return err instanceof HttpError && err.status === 429 && err.code === "busy" && err.retryAfter === BUSY_RETRY_S;
}

/** A promise's outcome as the test reads it, so a hold still waiting can be told from one that answered. */
function track<T>(p: Promise<T>): { state: "pending" | "resolved" | "rejected"; value: T | undefined; error: unknown; done: Promise<void> } {
  const t = { state: "pending" as "pending" | "resolved" | "rejected", value: undefined as T | undefined, error: undefined as unknown, done: Promise.resolve() };
  t.done = p.then(
    (value) => {
      t.state = "resolved";
      t.value = value;
    },
    (error: unknown) => {
      t.state = "rejected";
      t.error = error;
    },
  );
  return t;
}

function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

function setup(
  opts: { capacity?: HoldCapacity; waitMs?: number; limits?: Partial<ExecutorLimits>; recheck?: Recheck; settles?: "committed" | "aborted" | "unknown"; asks?: boolean; follows?: (record: CommitRecord) => Promise<"committed" | "aborted" | "unknown" | null> } = {},
) {
  const executors = new Executors({ limits: opts.limits ?? {} });
  const order: string[] = [];
  const rechecks: Array<[string, string | null, string]> = [];
  const settled: CommitRecord[] = [];
  const followed: CommitRecord[] = [];
  /** Whether each follow was told the settle had asked for its backend's ending. */
  const followAsked: boolean[] = [];
  const logged: string[] = [];
  const settler = {
    settle: async (record: CommitRecord) => {
      settled.push(record);
      order.push("settle");
      return { outcome: opts.settles ?? "committed", terminated: false, tookMs: 0, asked: opts.asks ?? false };
    },
    // A settler that closes before the outcome reads final, unless the test says when it does.
    follow: async (record: CommitRecord, follow: { asked: boolean; tookMs: number }) => {
      followed.push(record);
      followAsked.push(follow.asked);
      return (await opts.follows?.(record)) ?? null;
    },
  } as unknown as Settler;
  const recheck: Recheck =
    opts.recheck ??
    (async (campaign, page, outcome) => {
      rechecks.push([campaign, page, outcome]);
      order.push(`recheck ${campaign}`);
    });
  const holds = new Holds({ executors, settler, recheck, log: { info: (_fields, msg) => logged.push(msg), error: (_fields, msg) => logged.push(msg) }, capacity: opts.capacity, waitMs: opts.waitMs });
  return { executors, holds, order, rechecks, settled, followed, followAsked, logged };
}

/** Holds a campaign's executor with a system task until the answer is called, so a hold queued behind it waits. */
async function block(executors: Executors, campaign: string): Promise<() => void> {
  let release: (() => void) | undefined;
  const queued = executors.queue(campaign, SYSTEM, 0, (r) => (release = r));
  assert.ok(!("refused" in queued));
  await turn();
  assert.ok(release, "the blocker started");
  return release;
}

/** A pool of one stand-in connection that answers the transaction's statements with the transaction ID the test picks, and whose COMMIT may fail. */
function fakePool(opts: { xid: string | null; commitFails?: boolean }) {
  const statements: string[] = [];
  const client = {
    async query(text: string) {
      statements.push(text.split(" ")[0]!);
      if (text.startsWith("select pg_current_xact_id_if_assigned()")) return { rows: [{ xid: opts.xid, pid: 4242 }] };
      if (text === "commit" && opts.commitFails) throw new Error("the connection dropped");
      return { rows: [] };
    },
    release() {},
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, statements };
}

/** A capacity with the test's own limits. */
function capacity(limits: Partial<HoldLimits>): HoldCapacity {
  return new HoldCapacity(limits);
}

describe("the route catalog's holds used here", () => {
  test("each key the tests use declares what they assume", () => {
    assert.deepEqual(ROUTE_HOLDS.get(PAGE_NARROWS), { hold: "page", narrows: true });
    assert.deepEqual(ROUTE_HOLDS.get(PAGE_WIDENS), { hold: "page", narrows: false });
    assert.deepEqual(ROUTE_HOLDS.get(CAMPAIGN_NARROWS), { hold: "campaign", narrows: true });
    assert.deepEqual(ROUTE_HOLDS.get(CAMPAIGN_WIDENS), { hold: "campaign", narrows: false });
    assert.deepEqual(ROUTE_HOLDS.get(ACCOUNT_DELETION), { hold: "campaigns", narrows: true });
    assert.equal(ROUTE_HOLDS.get(NO_HOLD)?.hold, "none");
    assert.equal(routeKey(request(CAMPAIGN_NARROWS)), CAMPAIGN_NARROWS);
  });
});

describe("the hold capacity", () => {
  test("its numbers: 1,024 holds and 16 MiB, 256 holds and 4 MiB a reserve, a reserve only for a record of at most 16 KiB charged, and a 10-second wait", () => {
    assert.deepEqual(HOLDS, { count: 1_024, bytes: 16 * MIB, reserveCount: 256, reserveBytes: 4 * MIB, reserveRecord: 16 * KIB, recordBase: KIB, waitMs: 10_000 });
  });

  test("a record is charged twice its JSON's bytes plus 1 KiB, so the largest, a 64 KiB request, costs 129 KiB", () => {
    const cap = new HoldCapacity();
    assert.equal(cap.charge({ a: "x" }), 2 * '{"a":"x"}'.length + KIB);
    assert.equal(cap.charge({ t: "é" }), 2 * Buffer.byteLength('{"t":"é"}') + KIB, "bytes, not characters");
    assert.equal(cap.charge(null), 2 * 4 + KIB);
    assert.equal(cap.charge("x".repeat(64 * KIB - 2)), 129 * KIB, "a JSON string of 64 KiB with its quotes");
  });

  test("the common part is 512 holds, 1,024 less both reserves' 256, and 8 MiB, 16 less both reserves' 4", () => {
    const count = new HoldCapacity();
    for (let i = 0; i < 512; i++) assert.equal(count.take(KIB, null), "common");
    assert.equal(count.take(KIB, null), null);
    const bytes = new HoldCapacity();
    assert.equal(bytes.take(8 * MIB, null), "common");
    assert.equal(bytes.take(1, null), null);
    assert.deepEqual(bytes.used("common"), { count: 1, bytes: 8 * MIB });
  });

  test("a narrowing hold takes the common part first and its own reserve only once the common part is full, and never the other reserve", () => {
    // 2 holds in the common part and 2 in each reserve.
    const cap = capacity({ count: 6, reserveCount: 2 });
    assert.equal(cap.take(KIB, "others"), "common");
    assert.equal(cap.take(KIB, "others"), "common");
    assert.equal(cap.take(KIB, "others"), "others");
    assert.equal(cap.take(KIB, "others"), "others");
    assert.equal(cap.take(KIB, "others"), null, "the members' own reserve stays free");
    assert.equal(cap.take(KIB, "own"), "own");
    assert.equal(cap.take(KIB, "own"), "own");
    assert.equal(cap.take(KIB, "own"), null);

    const own = capacity({ count: 6, reserveCount: 2 });
    for (let i = 0; i < 4; i++) own.take(KIB, "own");
    assert.equal(own.take(KIB, "own"), null, "a member's own hold never uses the reserve kept for holds that take others' access");
    assert.deepEqual(own.used("others"), { count: 0, bytes: 0 });
  });

  test("each reserve counts bytes as well as holds", () => {
    // 4 KiB in the common part and 3 KiB in each reserve.
    const cap = capacity({ bytes: 10 * KIB, reserveBytes: 3 * KIB });
    assert.equal(cap.take(4 * KIB, null), "common");
    assert.equal(cap.take(3 * KIB, "others"), "others");
    assert.equal(cap.take(1, "others"), null);
    cap.give("others", 3 * KIB);
    assert.deepEqual(cap.used("others"), { count: 0, bytes: 0 });
    assert.equal(cap.take(1, "others"), "others");
  });

  test("a narrowing record over 16 KiB charged is kept out of both reserves, and a hold that narrows nothing never uses one", () => {
    const cap = capacity({ count: 6, reserveCount: 2 });
    cap.take(KIB, null);
    cap.take(KIB, null);
    assert.equal(cap.take(16 * KIB + 1, "others"), null);
    assert.equal(cap.take(16 * KIB + 1, "own"), null);
    assert.equal(cap.take(KIB, null), null);
    assert.deepEqual([cap.used("others"), cap.used("own")], [{ count: 0, bytes: 0 }, { count: 0, bytes: 0 }]);
    assert.equal(cap.take(16 * KIB, "others"), "others");
    assert.equal(cap.take(16 * KIB, "own"), "own");
  });
});

describe("a route's hold", () => {
  test("past the capacity a hold answers 429 busy before its write runs", async () => {
    const { executors, holds } = setup({ capacity: capacity({ count: 1, reserveCount: 0 }) });
    const unblock = await block(executors, "c1");
    const first = track(holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "others"), async () => "first"));
    await turn();
    assert.deepEqual(holds.capacity.used("common"), { count: 1, bytes: holds.capacity.charge({ write: "x" }) });
    let ran = false;
    await assert.rejects(
      holds.run(request(CAMPAIGN_WIDENS), "b", need(["c2"], null), async () => {
        ran = true;
      }),
      isBusy,
    );
    assert.equal(ran, false);
    assert.equal(executors.find("c2"), undefined, "nothing was queued");
    unblock();
    await first.done;
    assert.equal(first.value, "first");
    assert.deepEqual(holds.capacity.used("common"), { count: 0, bytes: 0 }, "room comes back when the hold ends");
  });

  test("past its account's bounds on the executor a hold answers 429 busy, and its room comes back", async () => {
    const { executors, holds } = setup({ limits: { tasks: 1 } });
    const unblock = await block(executors, "c1");
    const first = track(holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "own"), async () => "first"));
    await turn();
    let ran = false;
    await assert.rejects(
      holds.run(request(CAMPAIGN_WIDENS), "a", need(["c1"], null), async () => {
        ran = true;
      }),
      isBusy,
    );
    assert.equal(ran, false);
    assert.equal(holds.capacity.used("common").count, 1, "only the first hold's room is taken");
    assert.equal(executors.input.total, 0, "a hold's bytes are not the server's waiting input");
    unblock();
    await first.done;
    assert.equal(first.value, "first");
  });

  test("in the common part an account's narrowing holds all queue, so a DM who hides several things in a row meets no refusal (D-261223-136)", async () => {
    const { executors, holds } = setup();
    const unblock = await block(executors, "c1");
    const queued = [1, 2, 3].map((n) => track(holds.run(request(PAGE_NARROWS), "a", need(["c1"], "others", `p${n}`), async () => n)));
    const own = track(holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "own"), async () => "own"));
    await turn();
    assert.deepEqual(holds.capacity.used("common").count, 4);
    unblock();
    await Promise.all([...queued, own].map((t) => t.done));
    assert.deepEqual([...queued.map((t) => t.value), own.value], [1, 2, 3, "own"]);
  });

  test("with the common part full, an account's second hold in a reserve answers 429 busy before its transaction, another account's gets its slot, and a removal still gets its own", async () => {
    // 2 holds in the common part and 2 in each reserve.
    const { executors, holds } = setup({ capacity: capacity({ count: 6, reserveCount: 2 }) });
    const unblock = await block(executors, "c1");
    const fillers = ["x", "y"].map((who) => track(holds.run(request(CAMPAIGN_NARROWS), who, need(["c1"], "others"), async () => who)));
    await turn();
    assert.equal(holds.capacity.used("common").count, 2, "the common part is full");
    const first = track(holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "own"), async () => "a's leave"));
    await turn();
    assert.equal(holds.capacity.used("own").count, 1);
    const { pool, statements } = fakePool({ xid: "7" });
    await assert.rejects(
      holds.run(request(CAMPAIGN_NARROWS), "a", need(["c2"], "own"), () => withTx(pool, async () => "a's second")),
      isBusy,
    );
    assert.deepEqual(statements, [], "the refused hold began no transaction");
    assert.equal(executors.find("c2"), undefined, "and queued nothing");
    assert.equal(holds.capacity.used("own").count, 1, "and took no room");
    const other = track(holds.run(request(CAMPAIGN_NARROWS), "b", need(["c1"], "own"), async () => "b's leave"));
    const removal = track(holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "others"), async () => "a's removal"));
    await turn();
    assert.deepEqual([holds.capacity.used("own").count, holds.capacity.used("others").count], [2, 1]);
    unblock();
    await Promise.all([...fillers, first, other, removal].map((t) => t.done));
    assert.deepEqual([first.value, other.value, removal.value], ["a's leave", "b's leave", "a's removal"]);
    for (const part of ["common", "others", "own"] as const) assert.deepEqual(holds.capacity.used(part), { count: 0, bytes: 0 }, part);
  });

  test("a full reserve refuses a narrowing hold 429 busy before its transaction, and it writes nothing", async () => {
    // No common part: every narrowing hold goes to its reserve, of one hold each.
    const { executors, holds } = setup({ capacity: capacity({ count: 2, reserveCount: 1 }) });
    const unblock = await block(executors, "c1");
    const holder = track(holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "others"), async () => "a"));
    await turn();
    const { pool, statements } = fakePool({ xid: "7" });
    await assert.rejects(
      holds.run(request(CAMPAIGN_NARROWS), "b", need(["c1"], "others"), () => withTx(pool, async () => "b")),
      isBusy,
    );
    assert.deepEqual(statements, []);
    unblock();
    await holder.done;
  });

  test("a hold in a reserve gives its room and its account's mark back on every way out", async () => {
    // No common part, so each hold below takes the reserve, and the next of the same account finds it free only if the last gave it back.
    const { executors, holds } = setup({ capacity: capacity({ count: 2, reserveCount: 1 }), limits: { tasks: 1 }, settles: "unknown" });
    const free = () => assert.deepEqual([holds.capacity.used("others"), holds.capacity.used("own")], [{ count: 0, bytes: 0 }, { count: 0, bytes: 0 }]);
    assert.equal(await holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "others"), async () => "done"), "done");
    free();
    await assert.rejects(
      holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "others"), async () => {
        throw new Error("the write failed");
      }),
      /the write failed/,
    );
    free();
    const lost = fakePool({ xid: "9", commitFails: true });
    await assert.rejects(holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "others"), () => withTx(lost.pool, async () => "x")), CommitOutcomeUnknown);
    free();
    // Refused by its account's bounds on the executor after it took its room: a's own system-free task fills the one place.
    const unblock = await block(executors, "c1");
    const queuedForA = executors.queue("c1", "a", 0, (release) => release());
    assert.ok(!("refused" in queuedForA));
    await assert.rejects(holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "own"), async () => "never"), isBusy);
    free();
    unblock();
    await turn();
    assert.equal(await holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "own"), async () => "again"), "again");
    free();
  });

  test("narrowing holds of several accounts run in the order they arrived", async () => {
    const { executors, holds } = setup();
    const unblock = await block(executors, "c1");
    const ran: string[] = [];
    const all = ["a", "b", "c"].map((account) =>
      holds.run(request(CAMPAIGN_NARROWS), account, need(["c1"], "others"), async () => {
        ran.push(account);
      }),
    );
    await turn();
    unblock();
    await Promise.all(all);
    assert.deepEqual(ran, ["a", "b", "c"]);
  });

  test("a hold that narrows nothing leaves the queue unstarted after its wait, answers 429 busy, and never runs its write", async () => {
    const { executors, holds } = setup({ waitMs: 20 });
    const unblock = await block(executors, "c1");
    let ran = false;
    const began = Date.now();
    const hold = track(
      holds.run(request(PAGE_WIDENS), "a", need(["c1"], null, "p1"), async () => {
        ran = true;
      }),
    );
    // Bounded, so a hold that never leaves fails here rather than hanging the run.
    await Promise.race([hold.done, sleep(1_000)]);
    assert.equal(hold.state, "rejected", "it left at the end of its wait");
    assert.ok(isBusy(hold.error));
    assert.ok(Date.now() - began >= 15, "it waited");
    assert.deepEqual(executors.find("c1")?.waiting("a"), { tasks: 0, bytes: 0 }, "its task left the queue");
    assert.deepEqual(holds.capacity.used("common"), { count: 0, bytes: 0 });
    unblock();
    await turn();
    assert.equal(ran, false, "the executor never started a hold that left");
  });

  test("a hold that narrows nothing leaves the queue when its connection closes, or at once when it already has", async () => {
    const { executors, holds } = setup();
    const unblock = await block(executors, "c1");
    const connection = new FakeConnection();
    let ran = false;
    const hold = track(
      holds.run(request(CAMPAIGN_WIDENS, connection), "a", need(["c1"], null), async () => {
        ran = true;
      }),
    );
    await turn();
    assert.equal(hold.state, "pending");
    connection.end();
    await turn();
    assert.equal(hold.state, "rejected", "at the close, not at the end of its wait");
    assert.ok(isBusy(hold.error));
    assert.equal(connection.listenerCount("close"), 0, "its listener is gone");

    const gone = new FakeConnection();
    gone.destroyed = true;
    const late = track(
      holds.run(request(CAMPAIGN_WIDENS, gone), "b", need(["c1"], null), async () => {
        ran = true;
      }),
    );
    await turn();
    assert.equal(late.state, "rejected", "at once, since its connection closed before it queued");
    assert.ok(isBusy(late.error));
    unblock();
    await turn();
    assert.equal(ran, false);
    assert.deepEqual(holds.capacity.used("common"), { count: 0, bytes: 0 });

    const served = new FakeConnection();
    assert.equal(await holds.run(request(CAMPAIGN_WIDENS, served), "c", need(["c1"], null), async () => "served"), "served");
    assert.equal(served.listenerCount("close"), 0, "a hold that started leaves no listener on a connection that may serve many requests");
  });

  test("a hold over several campaigns takes them in ascending ID, and one that expires or loses its connection releases those it took", async () => {
    const { executors, holds } = setup({ waitMs: 30 });
    const unblock = await block(executors, "c2");
    const expired = track(holds.run(request(ACCOUNT_DELETION), "a", need(["c2", "c1"], null), async () => assert.fail("never runs")));
    await turn();
    await turn();
    assert.equal(executors.find("c1")?.running, true, "c1 taken first");
    assert.equal(executors.find("c2")?.waiting("a").tasks, 1, "then it waits on c2");
    await expired.done;
    assert.ok(isBusy(expired.error));
    await turn();
    assert.equal(executors.find("c1"), undefined, "c1 released, and dropped once idle");

    const connection = new FakeConnection();
    const closed = track(holds.run(request(ACCOUNT_DELETION, connection), "b", need(["c1", "c2"], null), async () => assert.fail("never runs")));
    await turn();
    await turn();
    assert.equal(executors.find("c1")?.running, true);
    connection.end();
    await turn();
    assert.equal(closed.state, "rejected", "at the close, not at the end of its wait");
    assert.ok(isBusy(closed.error));
    assert.deepEqual(await executors.run("c1", "c", 0, async () => "c1 is free"), { value: "c1 is free" });
    unblock();
  });

  test("a narrowing hold never expires, and runs after its connection closed", async () => {
    const { executors, holds } = setup({ waitMs: 10 });
    const unblock = await block(executors, "c1");
    const connection = new FakeConnection();
    const hold = track(holds.run(request(CAMPAIGN_NARROWS, connection), "a", need(["c1"], "own"), async () => "ran"));
    const deletion = track(holds.run(request(ACCOUNT_DELETION, connection), "b", need(["c1", "c0"], "own"), async () => "deleted"));
    connection.end();
    await sleep(40);
    assert.deepEqual([hold.state, deletion.state], ["pending", "pending"]);
    unblock();
    await Promise.all([hold.done, deletion.done]);
    assert.deepEqual([hold.value, deletion.value], ["ran", "deleted"]);
  });

  test("a hold its route does not declare is refused as a bug before it takes any room", async () => {
    const { executors, holds } = setup();
    const cases: Array<[string, HoldRequest, RegExp]> = [
      ["POST /api/nowhere", need(["c1"], null), /declares no hold/],
      ["GET /api/campaigns/:id/leave", need(["c1"], null), /declares no hold/],
      [NO_HOLD, need(["c1"], null), /declares no hold/],
      [PAGE_NARROWS, need(["c1"], "others"), /declares a page's hold/],
      [CAMPAIGN_NARROWS, need(["c1", "c2"], "own"), /declares one campaign's hold/],
      [PAGE_WIDENS, need(["c1", "c2"], null, "p1"), /declares one campaign's hold/],
      [CAMPAIGN_WIDENS, need(["c1"], "others"), /declares a hold that narrows nothing/],
      [PAGE_WIDENS, need(["c1"], "own", "p1"), /declares a hold that narrows nothing/],
      [CAMPAIGN_NARROWS, need([], "own"), /names a campaign/],
    ];
    for (const [key, n, message] of cases) {
      let ran = false;
      await assert.rejects(
        holds.run(request(key), "a", n, async () => {
          ran = true;
        }),
        (err: unknown) => err instanceof Error && !(err instanceof HttpError) && message.test(err.message),
        key,
      );
      assert.equal(ran, false, key);
    }
    assert.deepEqual(holds.capacity.used("common"), { count: 0, bytes: 0 });
    assert.deepEqual([executors.find("c1"), executors.find("c2")], [undefined, undefined]);

    // A hold narrower than its route declares passes.
    assert.equal(await holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], null, "p1"), async () => "narrower"), "narrower");
    assert.equal(await holds.run(request(ACCOUNT_DELETION), "a", need(["c1"], "own"), async () => "one campaign"), "one campaign");
  });
});

describe("holds and transactions", () => {
  test("insideTx() is true only inside withTx(), and an after-commit callback runs outside it", async () => {
    const { pool } = fakePool({ xid: null });
    assert.equal(insideTx(), false);
    const seen: boolean[] = [];
    let after: boolean | undefined;
    await withTx(pool, async (tx) => {
      seen.push(insideTx());
      await Promise.resolve();
      seen.push(insideTx());
      afterCommit(tx, () => (after = insideTx()));
    });
    assert.deepEqual(seen, [true, true]);
    assert.equal(after, false);
    assert.equal(insideTx(), false);
  });

  test("watchCommits() hears a transaction that wrote just before its COMMIT, and none for one that wrote nothing", async () => {
    const wrote = fakePool({ xid: "777" });
    const heard: CommitRecord[] = [];
    await watchCommits(
      (record) => heard.push(record),
      () => withTx(wrote.pool, async () => undefined),
    );
    assert.deepEqual(heard, [{ xid: "777", pid: 4242 }]);
    assert.deepEqual(wrote.statements, ["begin", "select", "commit"]);

    const none = fakePool({ xid: null });
    await watchCommits(
      (record) => heard.push(record),
      () => withTx(none.pool, async () => undefined),
    );
    assert.equal(heard.length, 1);

    const unwatched = fakePool({ xid: "778" });
    await withTx(unwatched.pool, async () => undefined);
    assert.deepEqual(unwatched.statements, ["begin", "commit"], "nothing is read with no watch");
  });

  test("a lost COMMIT carries the record its watch took, and a watch hears nothing once its write has ended", async () => {
    const lost = fakePool({ xid: "31", commitFails: true });
    const heard: CommitRecord[] = [];
    const err = await watchCommits(
      (record) => heard.push(record),
      () => withTx(lost.pool, async () => undefined),
    ).catch((e: unknown) => e);
    assert.ok(err instanceof CommitOutcomeUnknown);
    assert.deepEqual(err.record, { xid: "31", pid: 4242 });
    // Work the write started that outlives it keeps the watch's context, as a background loop does.
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    let later!: Promise<void>;
    const wrote = fakePool({ xid: "32" });
    await watchCommits(
      (record) => heard.push(record),
      async () => {
        later = gate.then(() => withTx(wrote.pool, async () => undefined));
      },
    );
    go();
    await later;
    assert.deepEqual(wrote.statements, ["begin", "select", "commit"], "the later transaction ran in the watch's context");
    assert.deepEqual(
      heard.map((r) => r.xid),
      ["31"],
    );
    const unwatchedErr = await withTx(lost.pool, async () => undefined).catch((e: unknown) => e);
    assert.ok(unwatchedErr instanceof CommitOutcomeUnknown);
    assert.equal(unwatchedErr.record, null);
  });

  test("a hold inside another hold is refused as a bug, its own room and turn given back", async () => {
    const { executors, holds } = setup();
    await assert.rejects(
      holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "others"), () => holds.system("c1", async () => undefined)),
      /a live hold inside another hold/,
    );
    await assert.rejects(
      holds.system("c1", () => holds.run(request(CAMPAIGN_NARROWS), "a", need(["c2"], "others"), async () => undefined)),
      /a live hold inside another hold/,
    );
    await turn();
    for (const part of ["common", "others", "own"] as const) assert.deepEqual(holds.capacity.used(part), { count: 0, bytes: 0 });
    assert.equal(executors.find("c1")?.idle ?? true, true);
  });

  test("work a hold started that outlives its write may take a hold of its own, as its mark ends with the write", async () => {
    const { holds } = setup();
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    let later!: Promise<string>;
    await holds.system("c1", async () => {
      later = gate.then(() => holds.system("c2", async () => "held"));
    });
    go();
    assert.equal(await later, "held");
  });

  test("work a hold started may take a hold of its own while that hold's lost COMMIT settles, as its mark ends with the write", async () => {
    const executors = new Executors();
    let settling!: () => void;
    const atSettle = new Promise<void>((resolve) => (settling = resolve));
    let settled!: () => void;
    const settleDone = new Promise<void>((resolve) => (settled = resolve));
    const settler = {
      settle: async () => {
        settling();
        await settleDone;
        return { outcome: "committed", terminated: false, tookMs: 0, asked: false };
      },
      follow: async () => null,
    } as unknown as Settler;
    const holds = new Holds({ executors, settler, recheck: async () => undefined, log: { info: () => undefined, error: () => undefined } });
    const lost = fakePool({ xid: "41", commitFails: true });
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    let later!: Promise<string>;
    const writing = holds.system("c1", async () => {
      later = gate.then(() => holds.system("c2", async () => "held"));
      return withTx(lost.pool, async () => "x");
    });
    await atSettle;
    go();
    assert.equal(await later, "held");
    settled();
    await assert.rejects(writing, CommitOutcomeUnknown);
  });

  test("a hold inside a transaction is refused, and nothing is queued or charged", async () => {
    const { executors, holds } = setup();
    const { pool } = fakePool({ xid: null });
    let ran = false;
    await assert.rejects(
      withTx(pool, () =>
        holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "others"), async () => {
          ran = true;
        }),
      ),
      /a live hold inside a transaction/,
    );
    await assert.rejects(
      withTx(pool, () =>
        holds.system("c1", async () => {
          ran = true;
        }),
      ),
      /a live hold inside a transaction/,
    );
    assert.equal(ran, false);
    assert.equal(executors.find("c1"), undefined);
    assert.deepEqual(holds.capacity.used("common"), { count: 0, bytes: 0 });
  });
});

describe("a hold's recheck", () => {
  test("a write that committed a transaction is rechecked: a page hold its page, a campaign hold the campaign, several campaigns each", async () => {
    const { holds, rechecks } = setup();
    const { pool } = fakePool({ xid: "1" });
    assert.equal(await holds.run(request(PAGE_NARROWS), "a", need(["c1"], "others", "p1"), () => withTx(pool, async () => "page")), "page");
    assert.equal(await holds.run(request(CAMPAIGN_NARROWS), "b", need(["c1"], "own"), () => withTx(pool, async () => "campaign")), "campaign");
    assert.deepEqual(rechecks, [
      ["c1", "p1", "known"],
      ["c1", null, "known"],
    ]);
    await holds.run(request(ACCOUNT_DELETION), "c", need(["c2", "c1"], "own"), () => withTx(pool, async () => undefined));
    assert.deepEqual(rechecks.slice(2).sort(), [
      ["c1", null, "known"],
      ["c2", null, "known"],
    ]);
  });

  test("a write that wrote nothing, ran no transaction or failed before its COMMIT is not rechecked", async () => {
    const { holds, rechecks, settled } = setup();
    const nothing = fakePool({ xid: null });
    await holds.run(request(PAGE_NARROWS), "a", need(["c1"], "others", "p1"), () => withTx(nothing.pool, async () => undefined));
    await holds.run(request(PAGE_NARROWS), "a", need(["c1"], "others", "p1"), async () => "no transaction");
    const refused = fakePool({ xid: "5" });
    await assert.rejects(
      holds.run(request(PAGE_NARROWS), "a", need(["c1"], "others", "p1"), () =>
        withTx(refused.pool, async () => {
          throw new Error("refused under its locks");
        }),
      ),
      /refused under its locks/,
    );
    assert.deepEqual(refused.statements, ["begin", "rollback"]);
    assert.deepEqual(rechecks, []);
    assert.deepEqual(settled, []);
  });

  test("a lost COMMIT of a transaction that wrote is settled before the recheck, and its error passes on", async () => {
    const { holds, order, settled, logged } = setup();
    const { pool } = fakePool({ xid: "99", commitFails: true });
    await assert.rejects(
      holds.run(request(PAGE_NARROWS), "a", need(["c1"], "others", "p1"), () => withTx(pool, async () => "x")),
      CommitOutcomeUnknown,
    );
    assert.deepEqual(settled, [{ xid: "99", pid: 4242 }]);
    assert.deepEqual(order, ["settle", "recheck c1"]);
    assert.deepEqual(logged, ["commit settled"]);
  });

  test("a lost COMMIT whose outcome stays unknown rechecks as unknown, which closes what the hold covers, and its error passes on (D-261223-134)", async () => {
    const { holds, order, rechecks } = setup({ settles: "unknown" });
    const { pool } = fakePool({ xid: "99", commitFails: true });
    await assert.rejects(
      holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "others"), () => withTx(pool, async () => "x")),
      CommitOutcomeUnknown,
    );
    assert.deepEqual(order, ["settle", "recheck c1"]);
    assert.deepEqual(rechecks, [["c1", null, "unknown"]]);
  });

  test("the follow asks for the backend's ending only where the settle never did (LIVE-ANSWERS-OPUS-14)", async () => {
    for (const asks of [false, true]) {
      const { holds, followed, followAsked } = setup({ settles: "unknown", asks });
      const { pool } = fakePool({ xid: "99", commitFails: true });
      await assert.rejects(holds.run(request(PAGE_NARROWS), "a", need(["c1"], "others", "p1"), () => withTx(pool, async () => "x")), CommitOutcomeUnknown);
      await until(() => followed.length === 1);
      assert.deepEqual(followAsked, [asks]);
    }
  });

  /** Two page holds of c1, on `pages`, whose COMMITs were lost and stay unknown, with each record's outcome landing when the test says. */
  async function twoLost(pages: readonly [string, string] = ["p1", "p1"]) {
    const lands = new Map<string, (outcome: "committed") => void>();
    const s = setup({ settles: "unknown", follows: (record) => new Promise((resolve) => lands.set(record.xid, resolve)) });
    for (const [n, xid] of ["98", "99"].entries()) {
      const { pool } = fakePool({ xid, commitFails: true });
      await assert.rejects(s.holds.run(request(PAGE_NARROWS), "a", need(["c1"], "others", pages[n]), () => withTx(pool, async () => "x")), CommitOutcomeUnknown);
    }
    assert.deepEqual(s.rechecks, [
      ["c1", pages[0], "unknown"],
      ["c1", pages[1], "unknown"],
    ]);
    await turn();
    return { ...s, land: (xid: string) => lands.get(xid)!("committed") };
  }

  test("a write left unknown is followed, a second one widening it to the campaign, and rechecked on its executor as each outcome reads final", async () => {
    const { rechecks, followed, logged, land } = await twoLost();
    assert.deepEqual(
      followed.map((r) => r.xid),
      ["98"],
      "one record is followed at a time",
    );
    land("98");
    await until(() => rechecks.length === 3);
    assert.deepEqual(rechecks[2], ["c1", null, "known"], "the first outcome rechecks with the second still unknown");
    await until(() => followed.length === 2);
    land("99");
    await until(() => rechecks.length === 4);
    assert.deepEqual(rechecks[3], ["c1", null, "known"]);
    assert.equal(logged.filter((m) => m === "commit settled").length, 4);
  });

  test("each followed write covers its own page alone until its outcome reads final, though the recheck widens to the campaign (D-261225-2)", async () => {
    const { holds, rechecks, followed, land } = await twoLost(["p1", "p2"]);
    const covered = () => ["p1", "p2", "p3"].filter((page) => holds.followed("c1", page));
    assert.deepEqual(covered(), ["p1", "p2"], "a page no write touched opens");
    assert.equal(holds.followed("c2", "p1"), false);
    land("98");
    await until(() => followed.length === 2);
    assert.deepEqual(covered(), ["p2"]);
    land("99");
    await until(() => rechecks.length === 4);
    assert.deepEqual(rechecks.slice(2), [
      ["c1", null, "known"],
      ["c1", null, "known"],
    ]);
    assert.deepEqual(covered(), []);
  });

  test("outcomes that read final while a late recheck waits for its turn queue no second one", async () => {
    const { executors, rechecks, followed, land } = await twoLost();
    const release = await block(executors, "c1");
    land("98");
    await until(() => followed.length === 2);
    land("99");
    await turn();
    await turn();
    assert.equal(rechecks.length, 2, "the late recheck waits its turn on the executor");
    assert.deepEqual(executors.find("c1")?.waiting(SYSTEM), { tasks: 1, bytes: 0 }, "one recheck waits for both outcomes");
    release();
    await until(() => rechecks.length === 3);
    await turn();
    await turn();
    assert.equal(rechecks.length, 3);
  });

  test("a lost COMMIT that settles as committed or aborted rechecks as known", async () => {
    for (const settles of ["committed", "aborted"] as const) {
      const { holds, rechecks } = setup({ settles });
      const { pool } = fakePool({ xid: "99", commitFails: true });
      await assert.rejects(holds.run(request(CAMPAIGN_NARROWS), "a", need(["c1"], "others"), () => withTx(pool, async () => "x")), CommitOutcomeUnknown);
      assert.deepEqual(rechecks, [["c1", null, "known"]], settles);
    }
  });

  test("a lost COMMIT of a transaction that wrote nothing is neither settled nor rechecked", async () => {
    const { holds, order } = setup();
    const { pool } = fakePool({ xid: null, commitFails: true });
    await assert.rejects(
      holds.run(request(PAGE_NARROWS), "a", need(["c1"], "others", "p1"), () => withTx(pool, async () => "x")),
      CommitOutcomeUnknown,
    );
    assert.deepEqual(order, []);
  });

  test("nothing else of the campaign runs between a hold's write and the end of its recheck", async () => {
    const order: string[] = [];
    const recheckGate = gate();
    const { executors, holds } = setup({
      recheck: async () => {
        order.push("recheck starts");
        await recheckGate.wait;
        order.push("recheck ends");
      },
    });
    const { pool } = fakePool({ xid: "1" });
    const write = gate();
    const hold = track(
      holds.run(request(PAGE_NARROWS), "a", need(["c1"], "others", "p1"), () =>
        withTx(pool, async () => {
          order.push("write");
          await write.wait;
        }),
      ),
    );
    await turn();
    executors.queue("c1", "b", 0, (release) => {
      order.push("open");
      release();
    });
    write.open();
    await turn();
    await turn();
    assert.deepEqual(order, ["write", "recheck starts"]);
    recheckGate.open();
    await hold.done;
    await turn();
    assert.deepEqual(order, ["write", "recheck starts", "recheck ends", "open"]);
  });

  test("the system's own hold charges no room, takes its own turn and rechecks the campaign", async () => {
    const { executors, holds, rechecks } = setup({ waitMs: 5 });
    const unblock = await block(executors, "c1");
    const { pool } = fakePool({ xid: "3" });
    const purge = track(holds.system("c1", () => withTx(pool, async () => "purged")));
    await sleep(20);
    assert.equal(purge.state, "pending", "it never expires");
    assert.deepEqual(holds.capacity.used("common"), { count: 0, bytes: 0 });
    unblock();
    await purge.done;
    assert.equal(purge.value, "purged");
    assert.deepEqual(rechecks, [["c1", null, "known"]]);
  });

  test("a save's store of its page's room runs only inside its hold, before the write (section 6, rule 3)", async () => {
    const executors = new Executors();
    const settler = { settle: async () => ({ outcome: "committed", terminated: false, tookMs: 0, asked: false }), follow: async () => null } as unknown as Settler;
    const calls: string[] = [];
    const holds = new Holds({ executors, settler, recheck: async () => undefined, log: { info: () => undefined, error: () => undefined }, storeRoom: async (campaign, page) => void calls.push(`store ${campaign} ${page}`) });
    await assert.rejects(holds.storeRoom("c1", "p1"), /outside its hold/);
    const answer = await holds.run(request(PAGE_NARROWS), "a", need(["c1"], "others", "p1"), async () => {
      await holds.storeRoom("c1", "p1");
      calls.push("write");
      return "saved";
    });
    assert.deepEqual([answer, calls], ["saved", ["store c1 p1", "write"]]);
  });
});
