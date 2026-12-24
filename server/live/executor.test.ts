import assert from "node:assert/strict";
import { describe, test } from "node:test";
import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import { SOCKET_CAPS, WAITING } from "#shared/live/limits.ts";
import { Executor, Executors, SYSTEM, WaitingInput, type Refusal } from "./executor.ts";

/**
 * The campaign's executor (docs/design/m5-coediting.md, section 5.2,
 * D-261222-132, D-261222-34, D-261222-40): one task at a time, each
 * account's tasks in arrival order with fair turns between accounts, the
 * system's own turn, an account's 200 tasks and 2 MiB on each executor,
 * and the server's waiting input above every account's floor (section 7,
 * Waiting input). The tasks are stand-ins the test starts and releases by
 * hand, so every order is the test's to read.
 */

const { seed, runs } = runSettings(process.env);

const KIB = 1024;
const MIB = 1024 * KIB;

/** One turn of the event loop, after which an executor released before it has started its next task. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Queues tasks the test names, keeps each started task's release, and records the order they started in. */
class Board {
  readonly ex: Executor;
  readonly started: string[] = [];
  readonly #releases = new Map<string, () => void>();

  constructor(ex: Executor) {
    this.ex = ex;
  }

  add(account: string, name: string, bytes = 0): { leave: () => boolean } {
    const queued = this.ex.queue(account, bytes, (release) => {
      this.started.push(name);
      this.#releases.set(name, release);
    });
    if ("refused" in queued) throw new Error(`${name} was refused: ${queued.refused}`);
    return queued;
  }

  release(name: string): void {
    const release = this.#releases.get(name);
    if (!release) throw new Error(`${name} has not started`);
    release();
  }

  /** Releases each task as it starts, until nothing runs or waits. */
  async drain(): Promise<void> {
    await turn();
    for (let i = 0; i < 10_000 && !this.ex.idle; i++) {
      const last = this.started.at(-1);
      if (last !== undefined) this.release(last);
      await turn();
    }
    assert.equal(this.ex.idle, true, "the executor drained");
  }
}

describe("the executor's order", () => {
  test("each account's tasks start in the order they arrived, and the turns go between accounts a task at a time", async () => {
    const one = new Board(new Executor("c", new WaitingInput()));
    for (const name of ["a1", "a2", "a3"]) one.add("a", name);
    one.add("b", "b1");
    await one.drain();
    assert.deepEqual(one.started, ["a1", "b1", "a2", "a3"]);

    const two = new Board(new Executor("c", new WaitingInput()));
    two.add("a", "a1");
    two.add("a", "a2");
    two.add("b", "b1");
    two.add("b", "b2");
    two.add("c", "c1");
    await two.drain();
    assert.deepEqual(two.started, ["a1", "b1", "c1", "a2", "b2"]);
  });

  test("an account that arrives while another's task runs waits at most one more task of that account", async () => {
    const board = new Board(new Executor("c", new WaitingInput()));
    for (const name of ["a1", "a2", "a3"]) board.add("a", name);
    await turn();
    assert.deepEqual(board.started, ["a1"]);
    board.add("b", "b1");
    await board.drain();
    assert.deepEqual(board.started, ["a1", "a2", "b1", "a3"]);
  });

  test("the system's turn is its own, so it never waits behind one account's long queue", async () => {
    const board = new Board(new Executor("c", new WaitingInput()));
    for (let i = 1; i <= 50; i++) board.add("a", `a${i}`);
    board.add(SYSTEM, "check");
    board.add(SYSTEM, "store");
    await board.drain();
    assert.deepEqual(board.started.slice(0, 5), ["a1", "check", "a2", "store", "a3"]);
    assert.equal(board.started.length, 52);
  });

  test("one task at a time: the next starts only once the running one releases, and a release called again changes nothing", async () => {
    const board = new Board(new Executor("c", new WaitingInput()));
    board.add("a", "a1");
    board.add("b", "b1");
    board.add("c", "c1");
    await turn();
    await turn();
    assert.deepEqual(board.started, ["a1"], "b1 waits as long as a1 holds the executor");
    assert.equal(board.ex.running, true);
    board.release("a1");
    board.release("a1");
    await turn();
    assert.deepEqual(board.started, ["a1", "b1"]);
    board.release("a1");
    await turn();
    await turn();
    assert.deepEqual(board.started, ["a1", "b1"], "a1's stale release does not free the executor b1 holds");
    await board.drain();
    assert.deepEqual(board.started, ["a1", "b1", "c1"]);
  });

  test("a task never starts inside queue(), but on the microtask the call queues, so its caller holds the task's handle first", async () => {
    const ex = new Executor("c", new WaitingInput());
    let started = false;
    let seenNext = false;
    const queued = ex.queue("a", 0, (release) => {
      started = true;
      release();
    });
    assert.equal(started, false);
    assert.ok("leave" in queued);
    queueMicrotask(() => (seenNext = started));
    await turn();
    assert.equal(seenNext, true, "started before a microtask queued after the call");
  });

  test("leave() takes a task out only before it starts: true then, false once it started or already left", async () => {
    const board = new Board(new Executor("c", new WaitingInput()));
    const a1 = board.add("a", "a1", 10);
    const a2 = board.add("a", "a2", 20);
    board.add("b", "b1");
    const a3 = board.add("a", "a3", 30);
    await turn();
    assert.equal(a1.leave(), false, "a1 started");
    assert.deepEqual(board.ex.waiting("a"), { tasks: 2, bytes: 50 });
    assert.equal(a2.leave(), true);
    assert.equal(a2.leave(), false, "already left");
    assert.deepEqual(board.ex.waiting("a"), { tasks: 1, bytes: 30 });
    await board.drain();
    assert.deepEqual(board.started, ["a1", "b1", "a3"]);
    assert.equal(a3.leave(), false);
  });

  test("run() answers its task's value, passes on its error, and releases the executor either way", async () => {
    const ex = new Executor("c", new WaitingInput());
    assert.deepEqual(await ex.run("a", 0, async () => 7), { value: 7 });
    await assert.rejects(
      ex.run("a", 0, async () => {
        throw new Error("the write failed");
      }),
      /the write failed/,
    );
    assert.deepEqual(await ex.run("a", 0, async () => 8), { value: 8 }, "the failed task released the executor");
    let ran = false;
    const refused = new Executor("d", new WaitingInput(), { tasks: 0 });
    assert.deepEqual(
      await refused.run("a", 0, async () => {
        ran = true;
      }),
      { refused: "account" },
    );
    assert.equal(ran, false);
  });

  test(
    "run() answers when its task throws before it returns a promise, and frees the executor",
    async () => {
      const ex = new Executor("c", new WaitingInput());
      const throwing = (() => {
        throw new Error("thrown at once");
      }) as () => Promise<never>;
      const answer = await Promise.race([ex.run("a", 0, throwing).then(
        () => "resolved",
        () => "rejected",
      ), new Promise<string>((resolve) => setTimeout(() => resolve("never answered"), 50))]);
      assert.equal(answer, "rejected");
      assert.deepEqual(await ex.run("a", 0, async () => 1), { value: 1 }, "the executor was released");
    },
  );
});

describe("the waiting bounds", () => {
  test("the numbers: 200 tasks and 2 MiB an account on an executor, 64 MiB across the server with 400 floors of 64 KiB, leaving 39 MiB above them", () => {
    assert.deepEqual(WAITING, { tasks: 200, bytes: 2 * MIB, server: 64 * MIB, floor: 64 * KIB });
    assert.equal(SOCKET_CAPS.floorAccounts, 400);
    const input = new WaitingInput();
    assert.equal(input.aboveFloorCap, 39 * MIB);
    assert.deepEqual(new Executor("c", input).limits, { tasks: 200, bytes: 2 * MIB });
  });

  test("an account holds at most 200 tasks and 2 MiB waiting on each executor, and the system's turn is never refused", async () => {
    const input = new WaitingInput();
    const ex = new Executor("c", input);
    const board = new Board(ex);
    board.add(SYSTEM, "blocker");
    await turn();
    for (let i = 0; i < 200; i++) board.add("a", `a${i}`);
    assert.equal(ex.refuses("a", 0), "account");
    assert.deepEqual(
      ex.queue("a", 0, () => undefined),
      { refused: "account" },
    );
    assert.deepEqual(ex.waiting("a"), { tasks: 200, bytes: 0 }, "the refused task left no count");

    board.add("b", "b-full", 2 * MIB);
    assert.deepEqual(
      ex.queue("b", 1, () => undefined),
      { refused: "account" },
    );
    assert.deepEqual(
      ex.queue("c", 2 * MIB + 1, () => undefined),
      { refused: "account" },
      "one task past 2 MiB alone",
    );

    const other = new Board(new Executor("d", input));
    other.add("a", "a-elsewhere");
    other.add("b", "b-elsewhere", 1);
    await other.drain();
    assert.deepEqual(other.started, ["a-elsewhere", "b-elsewhere"], "each executor counts its own 200 tasks and 2 MiB");

    for (let i = 0; i < 300; i++) board.add(SYSTEM, `s${i}`, 3 * MIB);
    assert.equal(ex.refuses(SYSTEM, 64 * MIB), null);
    assert.equal(input.held(SYSTEM), 0, "the system's bytes are not the server's waiting input");
    await board.drain();
    assert.equal(board.started.length, 1 + 200 + 1 + 300);
  });

  test("a task's bytes leave the counts when it starts, or when it leaves the queue unstarted", async () => {
    const input = new WaitingInput();
    const ex = new Executor("c", input);
    const board = new Board(ex);
    board.add(SYSTEM, "blocker");
    await turn();
    board.add("a", "a1", 100);
    const a2 = board.add("a", "a2", 200);
    assert.deepEqual(ex.waiting("a"), { tasks: 2, bytes: 300 });
    assert.equal(input.held("a"), 300);
    assert.equal(a2.leave(), true);
    assert.deepEqual(ex.waiting("a"), { tasks: 1, bytes: 100 });
    assert.equal(input.held("a"), 100);
    board.release("blocker");
    await turn();
    assert.deepEqual(board.started, ["blocker", "a1"]);
    assert.deepEqual(ex.waiting("a"), { tasks: 0, bytes: 0 }, "a1 runs, so its bytes no longer wait");
    assert.equal(input.total, 0);
    await board.drain();
  });

  test("past the room above every floor, only an account above its floor is refused, as the server's", async () => {
    // 3 accounts' floors of 100 bytes, and 300 bytes above them.
    const input = new WaitingInput({ server: 3 * 100 + 300, floor: 100, floorAccounts: 3 });
    assert.equal(input.aboveFloorCap, 300);
    const executors = new Executors({ input, limits: { tasks: 100, bytes: 10_000 } });
    const c1 = new Board(executors.of("c1"));
    const c2 = new Board(executors.of("c2"));
    c1.add(SYSTEM, "blocker1");
    c2.add(SYSTEM, "blocker2");
    await turn();

    c1.add("a", "a-floor", 100);
    c2.add("a", "a-above", 300);
    assert.equal(input.total, 400, "the server's waiting input spans executors");
    assert.equal(executors.of("c1").refuses("a", 1), "server");
    assert.deepEqual(
      executors.queue("c1", "a", 1, () => undefined),
      { refused: "server" },
    );
    c1.add("b", "b-floor", 60);
    c2.add("b", "b-floor-rest", 40);
    assert.deepEqual(
      executors.queue("c1", "b", 1, () => undefined),
      { refused: "server" },
      "b is at its floor, so a byte more is above it",
    );
    c1.add("c", "c-floor", 100);
    assert.equal(input.total, 600);

    // A route's hold counts against the account's own bounds and the hold capacity, not the server's waiting input.
    const hold = executors.queue("c1", "a", 500, () => undefined, false);
    assert.ok("leave" in hold);
    assert.equal(input.held("a"), 400);
    assert.deepEqual(executors.of("c1").waiting("a"), { tasks: 2, bytes: 600 });
    assert.equal(hold.leave(), true);

    c2.release("blocker2");
    await turn();
    assert.deepEqual(c2.started, ["blocker2", "a-above"]);
    assert.equal(input.held("a"), 100);
    c1.add("b", "b-more", 1);
    c1.add("a", "a-more", 299);
    assert.deepEqual(
      executors.queue("c1", "a", 1, () => undefined),
      { refused: "server" },
    );
    await c2.drain();
    await c1.drain();
    assert.equal(input.total, 0);
  });

  test("an idle executor is dropped unless something keeps it", async () => {
    const executors = new Executors();
    assert.deepEqual(await executors.run("c", "a", 0, async () => "done"), { value: "done" });
    await turn();
    assert.equal(executors.find("c"), undefined, "dropped once its last task released it");

    let ran = false;
    const left = executors.queue("d", "a", 0, () => (ran = true));
    assert.ok("leave" in left && left.leave());
    assert.equal(executors.find("d"), undefined, "dropped when its last waiting task left");
    await turn();
    assert.equal(ran, false);

    executors.keep("e");
    executors.keep("e");
    assert.ok(executors.find("e"), "made by its first keep");
    await executors.run("e", "a", 0, async () => undefined);
    await turn();
    assert.ok(executors.find("e"), "kept while idle");
    executors.unkeep("e");
    assert.ok(executors.find("e"), "one keep is left");
    executors.unkeep("e");
    assert.equal(executors.find("e"), undefined);

    executors.keep("f");
    let release: (() => void) | undefined;
    executors.queue("f", "a", 0, (r) => (release = r));
    await turn();
    executors.unkeep("f");
    assert.ok(executors.find("f"), "busy at its last unkeep");
    release?.();
    await turn();
    assert.equal(executors.find("f"), undefined, "dropped once idle");
    assert.deepEqual(executors.campaigns(), []);
  });
});

/** The accounts the random runs use, the system's turn among them. */
const ACCOUNTS = ["a", "b", "c", SYSTEM] as const;

type Step = { kind: "queue"; who: number; bytes: number; input: boolean } | { kind: "leave"; pick: number } | { kind: "release" } | { kind: "stale"; pick: number } | { kind: "turn" };

const steps: fc.Arbitrary<Step[]> = fc.array(
  fc.oneof(
    { arbitrary: fc.record({ kind: fc.constant("queue" as const), who: fc.nat(ACCOUNTS.length - 1), bytes: fc.nat(40), input: fc.boolean() }), weight: 6 },
    { arbitrary: fc.record({ kind: fc.constant("leave" as const), pick: fc.nat() }), weight: 2 },
    { arbitrary: fc.constant({ kind: "release" as const }), weight: 3 },
    { arbitrary: fc.record({ kind: fc.constant("stale" as const), pick: fc.nat() }), weight: 2 },
    { arbitrary: fc.constant({ kind: "turn" as const }), weight: 3 },
  ),
  // "max" spreads lengths up to the bound, where the default size keeps most plans near 10 steps, too few to reach a stale release.
  { maxLength: 80, size: "max" },
);

type Task = {
  readonly account: string;
  readonly bytes: number;
  readonly input: boolean;
  handle: { leave: () => boolean } | null;
  starts: number;
  left: boolean;
  released: boolean;
  /** The executor's own release, called again by a stale step to try its guard. */
  executorRelease: (() => void) | null;
};

describe("the executor at random", () => {
  /**
   * Random queues, leaves, releases, stale releases and turns of the event
   * loop on one executor with small bounds, against a model of what each
   * account holds waiting. Invariants, checked at every step and once the
   * executor drains:
   *
   * - one at a time: no task starts while another holds the executor.
   * - per-account order: each account's tasks start in the order they were queued.
   * - fair turns: while an account has a task waiting, no other account starts twice.
   * - exactly once: every queued task that never left starts once, and one that left never.
   * - the bounds: each refusal is the one the model's counts give.
   * - the counts: each account's waiting tasks and bytes, and the server's waiting input, match the model and return to zero.
   */
  test("one at a time, each account's order, fair turns, every task once, and counts back at zero", async () => {
    const limits = { tasks: 4, bytes: 60 };
    const floor = 20;
    const aboveCap = 25;
    await fc.assert(
      fc.asyncProperty(steps, async (plan) => {
        const input = new WaitingInput({ server: 3 * floor + aboveCap, floor, floorAccounts: 3 });
        const ex = new Executor("c", input, limits);
        const tasks: Task[] = [];
        const violations: string[] = [];
        const model = new Map<string, { tasks: number; bytes: number; input: number }>(ACCOUNTS.map((a) => [a, { tasks: 0, bytes: 0, input: 0 }]));
        /** For each account with a task waiting, how many tasks each other account started since it began waiting or last started. */
        const since = new Map<string, Map<string, number> | null>(ACCOUNTS.map((a) => [a, null]));
        let running: Task | null = null;

        const above = (bytes: number) => Math.max(0, bytes - floor);
        const expected = (account: string, bytes: number, counted: boolean): Refusal | null => {
          if (account === SYSTEM) return null;
          const w = model.get(account)!;
          if (w.tasks + 1 > limits.tasks || w.bytes + bytes > limits.bytes) return "account";
          if (!counted) return null;
          let aboveAll = 0;
          for (const [a, m] of model) if (a !== SYSTEM) aboveAll += above(m.input);
          const growth = above(w.input + bytes) - above(w.input);
          return growth > 0 && aboveAll + growth > aboveCap ? "server" : null;
        };
        const move = (task: Task, sign: 1 | -1) => {
          const m = model.get(task.account)!;
          m.tasks += sign;
          m.bytes += sign * task.bytes;
          if (task.input && task.account !== SYSTEM) m.input += sign * task.bytes;
        };

        // Throwing inside a start would be caught by the executor as a failed start, so the start records what it sees.
        const start = (task: Task) => (release: () => void) => {
          const next = tasks.find((t) => t.account === task.account && t.handle !== null && !t.left && t.starts === 0);
          if (next !== task) violations.push(`${task.account}'s tasks started out of order`);
          if (task.left) violations.push("a task that left started");
          if (running !== null) violations.push("two tasks held the executor at once");
          task.starts++;
          task.executorRelease = release;
          running = task;
          move(task, -1);
          for (const [other, count] of since) {
            if (other === task.account || count === null) continue;
            const n = (count.get(task.account) ?? 0) + 1;
            count.set(task.account, n);
            if (n > 1) violations.push(`${task.account} started twice while ${other} waited`);
          }
          since.set(task.account, model.get(task.account)!.tasks > 0 ? new Map() : null);
        };
        const releaseRunning = () => {
          const task = running;
          if (task === null) return;
          running = null;
          task.released = true;
          task.executorRelease!();
        };
        const check = () => {
          assert.deepEqual(violations, []);
          for (const [account, m] of model) {
            assert.deepEqual(ex.waiting(account), { tasks: m.tasks, bytes: m.bytes }, `${account}'s waiting counts`);
            assert.equal(input.held(account), m.input, `${account}'s waiting input`);
          }
        };

        for (const step of plan) {
          if (step.kind === "queue") {
            const account = ACCOUNTS[step.who]!;
            const task: Task = { account, bytes: step.bytes, input: step.input, handle: null, starts: 0, left: false, released: false, executorRelease: null };
            const want = expected(account, step.bytes, step.input);
            const queued = ex.queue(account, step.bytes, start(task), step.input);
            assert.equal("refused" in queued ? queued.refused : null, want, `${account} queuing ${step.bytes} bytes`);
            if ("leave" in queued) {
              task.handle = queued;
              tasks.push(task);
              move(task, 1);
              if (model.get(account)!.tasks === 1 && since.get(account) === null) since.set(account, new Map());
            }
          } else if (step.kind === "leave") {
            const queued = tasks.filter((t) => !t.left);
            if (queued.length === 0) continue;
            const task = queued[step.pick % queued.length]!;
            const waiting = task.starts === 0;
            assert.equal(task.handle!.leave(), waiting, "leave() is true only before the task starts");
            if (waiting) {
              task.left = true;
              move(task, -1);
              if (model.get(task.account)!.tasks === 0) since.set(task.account, null);
            }
          } else if (step.kind === "release") {
            releaseRunning();
          } else if (step.kind === "stale") {
            const done = tasks.filter((t) => t.released);
            if (done.length > 0) done[step.pick % done.length]!.executorRelease!();
          } else {
            await turn();
          }
          check();
        }

        for (let i = 0; i < 1_000 && !(ex.idle && running === null); i++) {
          releaseRunning();
          await turn();
        }
        check();
        assert.equal(ex.idle, true);
        for (const task of tasks) assert.equal(task.starts, task.left ? 0 : 1, "a task that never left runs exactly once");
        for (const account of ACCOUNTS) assert.deepEqual(ex.waiting(account), { tasks: 0, bytes: 0 });
        assert.equal(input.total, 0);
      }),
      { seed, numRuns: runs ?? 100 },
    );
  });
});
