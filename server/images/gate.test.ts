import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import { Decoder, type DecoderChild, type Timers } from "./decode.ts";
import { ImageError } from "./errors.ts";
import { DECODE_RESIDENT_MAX, residentGate, unreclaimable } from "./gate.ts";

/**
 * The decode gate's memory read (docs/design/m5-coediting.md, section 7,
 * Image decodes, D-261222-44): memory the kernel cannot reclaim, the
 * container's `memory.current` less its page cache and reclaimable slab,
 * so file reads never close the gate. The run in the app's Linux image
 * (scripts/liveMemory) reads 600 MiB of files there and decodes after,
 * then decodes two large pictures in a row. The decoder reads the gate as
 * each job leaves the queue, ends an idle child the gate refused it for
 * and reads again once that child has exited, and starts no child after a
 * close, whichever wait the close lands in. A child told to end stays
 * counted until its exit, so a job meanwhile answers `503 busy` with a gate
 * that stays open, after an answer and after a job past its time alike, and
 * a start that fails answers `503 busy` and leaves no timer (D-261225-4).
 */

const MIB = 1024 * 1024;

/** A cgroup's two files as the kernel writes them. */
function cgroup(current: number, stat: Record<string, number>): (path: string) => Promise<string> {
  const lines = Object.entries({ anon: 1, file: 2, kernel: 3, ...stat })
    .map(([k, v]) => `${k} ${v}`)
    .join("\n");
  return async (path) => {
    if (path.endsWith("/memory.current")) return `${current}\n`;
    if (path.endsWith("/memory.stat")) return `${lines}\n`;
    throw Object.assign(new Error("no such file"), { code: "ENOENT" });
  };
}

describe("memory the kernel cannot reclaim", () => {
  test("is memory.current less active_file, inactive_file and slab_reclaimable, and nothing else", async () => {
    const read = cgroup(900 * MIB, { active_file: 300 * MIB, inactive_file: 300 * MIB, slab_reclaimable: 20 * MIB, slab_unreclaimable: 7 * MIB, shmem: 40 * MIB });
    assert.equal(await unreclaimable(read), 280 * MIB);
  });

  test("is null when the files are missing or unreadable, as outside a container", async () => {
    assert.equal(await unreclaimable(async () => Promise.reject(new Error("ENOENT"))), null);
    assert.equal(await unreclaimable(async (p) => (p.endsWith("memory.current") ? "max\n" : "")), null);
  });
});

describe("the gate", () => {
  test("after 600 MiB of file reads the page cache leaves the gate open", async () => {
    // A server at rest, 100 MiB, after reading 600 MiB of files that the kernel keeps as cache.
    const gate = residentGate({ read: cgroup(700 * MIB, { active_file: 250 * MIB, inactive_file: 350 * MIB }) });
    await gate();
  });

  test("refuses with 503 busy and a retry past 574 MiB, and opens again at it", async () => {
    assert.equal(DECODE_RESIDENT_MAX, 574 * MIB);
    const over = residentGate({ read: cgroup(DECODE_RESIDENT_MAX + 1 + 100 * MIB, { inactive_file: 100 * MIB }) });
    await assert.rejects(over(), (err: unknown) => err instanceof ImageError && err.status === 503 && err.code === "busy" && err.retryAfter === 5);
    await residentGate({ read: cgroup(DECODE_RESIDENT_MAX + 100 * MIB, { inactive_file: 100 * MIB }) })();
  });

  test("lets a decode start where no cgroup can be read", async () => {
    await residentGate({ read: async () => Promise.reject(new Error("ENOENT")) })();
  });

  test("the decoder reads it as each job leaves the queue: a refusal starts no child and answers 503 busy", async () => {
    let started = 0;
    let open = false;
    const decoder = new Decoder({
      start: () => {
        started++;
        return fakeChild();
      },
      gate: async () => {
        if (!open) throw new ImageError(503, "busy", { retryAfter: 5 });
      },
    });
    await assert.rejects(decoder.decode("/nowhere/input", "/nowhere"), (err: unknown) => err instanceof ImageError && err.status === 503);
    assert.equal(started, 0);
    open = true;
    await assert.rejects(decoder.decode("/nowhere/input", "/nowhere"), (err: unknown) => err instanceof ImageError && err.code === "bad_image");
    assert.equal(started, 1, "the gate open, the job reaches the child");
    await decoder.close();
  });
});

describe("the gate and the decoder's own child", () => {
  test("a close while the gate reads memory starts no child and answers 503 busy", async () => {
    let started = 0;
    let reading: () => void = () => undefined;
    const read = new Promise<void>((resolve) => (reading = resolve));
    let release: () => void = () => undefined;
    const decoder = new Decoder({
      start: () => {
        started++;
        return new HeldChild();
      },
      gate: () => {
        reading();
        return new Promise<void>((resolve) => (release = resolve));
      },
    });
    const job = outcome(decoder.decode("/nowhere/input", "/nowhere"));
    await read;
    await decoder.close();
    release();
    assert.equal(await job, "503 busy");
    assert.equal(started, 0, "no child starts after the close");
    assert.equal(decoder.childAlive, false);
  });

  test("each job's child ends with its answer, which waits for its exit, so the next job's read never counts it (D-261225-4)", async () => {
    const { decoder, children, reads } = idleChildCounted(undefined, false);
    try {
      const first = outcome(decoder.decode("/nowhere/a", "/nowhere"));
      await until(() => children[0]?.killed != null, first);
      assert.equal(children[0]!.killed, "SIGKILL", "the child is ended once it answered");
      for (let i = 0; i < 5; i++) await flush();
      const second = outcome(decoder.decode("/nowhere/b", "/nowhere"));
      for (let i = 0; i < 5; i++) await flush();
      assert.deepEqual(reads, ["open"], "the next job reads nothing before the first child's exit");
      children[0]!.exit();
      assert.equal(await first, "ok");
      await until(() => children[1]?.killed != null, second);
      children[1]!.exit();
      assert.equal(await second, "ok");
      assert.deepEqual(reads, ["open", "open"]);
      assert.equal(children.length, 2, "each job ran on a child of its own");
    } finally {
      await decoder.close();
    }
  });

  test("a job's child whose exit never comes is waited for a bounded time, and the next job answers 503 busy without a read", async () => {
    const { decoder, children, reads } = idleChildCounted(50, false);
    try {
      assert.equal(await outcome(decoder.decode("/nowhere/a", "/nowhere")), "ok");
      assert.equal(await outcome(decoder.decode("/nowhere/b", "/nowhere")), "503 busy");
      assert.deepEqual(reads, ["open"]);
      assert.equal(children.length, 1, "a refusal starts no child");
    } finally {
      await decoder.close();
    }
  });

  test("a refusal while a kept child idles, the probe's, ends that child, waits for its exit, and reads again, so the next decode runs", async () => {
    const { decoder, children, reads } = idleChildCounted();
    try {
      assert.equal(await outcome(decoder.decode("/nowhere/a", "/nowhere")), "ok");
      assert.equal(decoder.childAlive, true, "the first child waits idle");
      const second = outcome(decoder.decode("/nowhere/b", "/nowhere"));
      await until(() => children[0]!.killed !== null || reads.length > 2, second);
      assert.equal(children[0]!.killed, "SIGKILL", "the idle child is ended");
      // The kill alone frees nothing: a read now would still count the child.
      for (let i = 0; i < 5; i++) await flush();
      assert.deepEqual(reads, ["open", "refused"], "no second read before the child's exit");
      const exited = performance.now();
      children[0]!.exit();
      assert.equal(await second, "ok");
      assert.ok(performance.now() - exited < 1_000, `read again ${Math.round(performance.now() - exited)} ms after the exit, not at it`);
      assert.deepEqual(reads, ["open", "refused", "open"]);
      assert.equal(children.length, 2, "the next decode runs on a new child");
    } finally {
      await decoder.close();
    }
  });

  test("a kept idle child whose exit never comes is waited for a bounded time, and the job answers 503 busy without a second read", async () => {
    const { decoder, children, reads } = idleChildCounted(50);
    try {
      assert.equal(await outcome(decoder.decode("/nowhere/a", "/nowhere")), "ok");
      const waited = performance.now();
      const second = await Promise.race([outcome(decoder.decode("/nowhere/b", "/nowhere")), sleep(2_000).then(() => "still waiting")]);
      assert.equal(second, "503 busy");
      assert.ok(performance.now() - waited < 1_000, `${Math.round(performance.now() - waited)} ms`);
      assert.equal(children[0]!.killed, "SIGKILL");
      assert.deepEqual(reads, ["open", "refused"]);
      assert.equal(children.length, 1, "a refusal starts no child");
    } finally {
      await decoder.close();
    }
  });

  test("a close while the decoder waits for a kept idle child's exit reads nothing more and starts no child", async () => {
    const { decoder, children, reads } = idleChildCounted();
    assert.equal(await outcome(decoder.decode("/nowhere/a", "/nowhere")), "ok");
    const second = outcome(decoder.decode("/nowhere/b", "/nowhere"));
    await until(() => children[0]!.killed !== null || reads.length > 2, second);
    assert.equal(children[0]!.killed, "SIGKILL", "the idle child is ended");
    await decoder.close();
    children[0]!.exit();
    assert.equal(await second, "503 busy");
    assert.deepEqual(reads, ["open", "refused"], "no read after the close");
    assert.equal(children.length, 1, "no child starts after the close");
  });
});

describe("a child told to end, and one that cannot start", () => {
  test("stays counted until its exit: with a gate that stays open, a job meanwhile answers 503 busy, reads nothing and starts no child, and a warning names the child", async () => {
    const children: HeldChild[] = [];
    const warned: string[] = [];
    let reads = 0;
    const decoder = new Decoder({
      start: () => children[children.push(new HeldChild()) - 1]!,
      gate: async () => void reads++,
      exitMs: 50,
      log: { warn: (_f, msg) => void warned.push(msg) },
    });
    try {
      assert.equal(await outcome(decoder.decode("/nowhere/a", "/nowhere")), "ok", "the job's own answer waits 50 ms at most");
      assert.deepEqual(warned, ["image decoder not gone"]);
      assert.equal(decoder.childAlive, true, "the child not gone still counts");
      assert.equal(await outcome(decoder.decode("/nowhere/b", "/nowhere")), "503 busy");
      assert.deepEqual([children.length, reads], [1, 1], "no second child and no read beside it");
      children[0]!.exit();
      assert.equal(await outcome(decoder.decode("/nowhere/c", "/nowhere")), "ok");
      assert.equal(children.length, 2, "once it is gone, the next job runs");
    } finally {
      await decoder.close();
    }
  });

  test("past its time, the job's own child is ended and waited for as after an answer, a kept one too, and the next job runs only once it is gone", async () => {
    for (const keepChild of [false, true]) {
      const children: HeldChild[] = [];
      const decoder = new Decoder({
        start: () => children[children.push(new HeldChild({ answers: children.length > 0 })) - 1]!,
        gate: async () => undefined,
        jobMs: 30,
        keepChild,
      });
      try {
        const first = outcome(decoder.decode("/nowhere/a", "/nowhere"));
        await until(() => children[0]?.killed != null, first);
        assert.equal(children[0]!.killed, "SIGKILL", `the child past its time is ended, kept: ${keepChild}`);
        let settled = false;
        void first.then(() => (settled = true));
        const second = outcome(decoder.decode("/nowhere/b", "/nowhere"));
        for (let i = 0; i < 5; i++) await flush();
        assert.equal(settled, false, "its job waits for the exit");
        assert.equal(children.length, 1, "and the next job with it");
        children[0]!.exit();
        assert.equal(await first, "503 busy");
        assert.equal(await until(() => children[1]?.killed != null || keepChild, second), undefined);
        children[1]?.exit();
        assert.equal(await second, "ok");
        assert.equal(children.length, 2);
      } finally {
        await decoder.close();
      }
    }
  });

  test("past its time with an exit that never comes, the next job answers 503 busy and starts no child until it is gone", async () => {
    const children: HeldChild[] = [];
    const decoder = new Decoder({ start: () => children[children.push(new HeldChild({ answers: children.length > 0 })) - 1]!, gate: async () => undefined, jobMs: 30, exitMs: 50 });
    try {
      assert.equal(await outcome(decoder.decode("/nowhere/a", "/nowhere")), "503 busy");
      assert.equal(await outcome(decoder.decode("/nowhere/b", "/nowhere")), "503 busy");
      assert.equal(children.length, 1);
      children[0]!.exit();
      const third = outcome(decoder.decode("/nowhere/c", "/nowhere"));
      await until(() => children[1]?.killed != null, third);
      children[1]!.exit();
      assert.equal(await third, "ok");
    } finally {
      await decoder.close();
    }
  });

  test("a start that throws, one that fails as an event and a child that exits before it is ready each answer 503 busy, log why and leave no timer", async () => {
    const timers = new CountedTimers();
    const warned: Array<[string, Record<string, unknown>]> = [];
    let n = 0;
    const decoder = new Decoder({
      timers,
      gate: async () => undefined,
      log: { warn: (fields, msg) => void warned.push([msg, fields]) },
      start: () => {
        n++;
        if (n === 1) throw Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" });
        if (n === 2) return new HeldChild({ ready: false, fails: "error" });
        if (n === 3) return new HeldChild({ ready: false, fails: "exit" });
        return new HeldChild({ exitsAtKill: true });
      },
    });
    try {
      for (const job of ["throws", "error", "exit"]) {
        assert.equal(await outcome(decoder.decode("/nowhere/a", "/nowhere")), "503 busy", job);
        assert.equal(timers.live.size, 0, `${job}: no timer is left to end another job's child`);
      }
      assert.deepEqual(warned, [
        ["image decoder not started", { code: "ENOMEM" }],
        ["image decoder not started", { code: "EAGAIN" }],
        ["image decoder ended", { code: 3, signal: null }],
      ]);
      assert.equal(await outcome(decoder.decode("/nowhere/b", "/nowhere")), "ok", "the next start works");
      assert.equal(timers.live.size, 0);
    } finally {
      await decoder.close();
    }
  });

  test("an error from a child that started, as a send on a closed channel, kills it, and its job answers only at its exit", async () => {
    const children: HeldChild[] = [];
    const decoder = new Decoder({ start: () => children[children.push(new HeldChild({ pid: 4242, sendFails: true })) - 1]!, gate: async () => undefined });
    try {
      const job = outcome(decoder.decode("/nowhere/a", "/nowhere"));
      await until(() => children[0]?.killed != null, job);
      assert.equal(children[0]!.killed, "SIGKILL");
      let settled = false;
      void job.then(() => (settled = true));
      for (let i = 0; i < 5; i++) await flush();
      assert.deepEqual([settled, decoder.childAlive], [false, true], "the child counts until its exit");
      children[0]!.exit();
      assert.equal(await job, "422 bad_image", "it was ready, so it ended during the job");
      assert.equal(decoder.childAlive, false);
    } finally {
      await decoder.close();
    }
  });

  test("a signal refused with an `error`, as node reports EPERM, is sent once and heard by no handler that signals again, and the child counts until its exit", async () => {
    for (const sendFails of [true, false]) {
      const children: HeldChild[] = [];
      const decoder = new Decoder({ start: () => children[children.push(new HeldChild({ pid: 4242, sendFails, killFails: true })) - 1]!, gate: async () => undefined });
      try {
        const job = outcome(decoder.decode("/nowhere/a", "/nowhere"));
        await until(() => children[0]?.killed != null, job);
        let settled = false;
        void job.then(() => (settled = true));
        for (let i = 0; i < 5; i++) await flush();
        assert.deepEqual([children[0]!.kills, settled, decoder.childAlive], [1, false, true], `one signal, and the job waits for the exit, send fails: ${sendFails}`);
        children[0]!.exit();
        assert.equal(await job, sendFails ? "422 bad_image" : "ok");
        assert.equal(decoder.childAlive, false);
      } finally {
        await decoder.close();
      }
    }
  });

  test("a child that never started, ended by a close before its `error` came, stops counting at that `error`, since no exit follows", async () => {
    const children: HeldChild[] = [];
    const decoder = new Decoder({ start: () => children[children.push(new HeldChild({ ready: false })) - 1]! });
    const probing = outcome(decoder.probe());
    await until(() => children.length === 1, probing);
    await decoder.close();
    assert.equal(await probing, "503 busy");
    assert.equal(decoder.childAlive, true, "told to end, and not yet known never to have started");
    children[0]!.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    assert.equal(decoder.childAlive, false);
  });

  test("a probe has the job's time, its child's start included, and its child is ended past it and waited for, as is one that fails after it started", async () => {
    for (const child of [{ ready: false }, { answers: false }]) {
      const children: HeldChild[] = [];
      const decoder = new Decoder({ start: () => children[children.push(new HeldChild({ ...child, exitsAtKill: true })) - 1]!, jobMs: 30 });
      try {
        assert.equal(await outcome(decoder.probe()), "503 busy", JSON.stringify(child));
        assert.equal(children[0]!.killed, "SIGKILL");
        assert.equal(decoder.childAlive, false, "gone by the answer");
      } finally {
        await decoder.close();
      }
    }
    const children: HeldChild[] = [];
    const warned: string[] = [];
    const decoder = new Decoder({ start: () => children[children.push(new HeldChild({ pid: 4242, sendFails: true })) - 1]!, exitMs: 50, log: { warn: (_f, msg) => void warned.push(msg) } });
    try {
      assert.equal(await outcome(decoder.probe()), "422 bad_image", "a child that fails at the probe's send, and never exits, holds the queue 50 ms at most");
      assert.deepEqual(warned, ["image decoder not gone"]);
      assert.equal(await outcome(decoder.decode("/nowhere/a", "/nowhere")), "503 busy", "and counts until its exit");
      children[0]!.exit();
      assert.equal(decoder.childAlive, false);
    } finally {
      await decoder.close();
    }
  });

  test("a close that lands between the gate's read and the child's start, from a microtask queued as the gate opens or as the job leaves the queue, starts no child", async () => {
    const nest = (depth: number, fn: () => void): void => {
      if (depth === 0) fn();
      else queueMicrotask(() => nest(depth - 1, fn));
    };
    // Some depth lands in the turn between the last check of the read and the start, the others before or after it.
    let before = 0;
    for (let depth = 0; depth <= 6; depth++) {
      let started = 0;
      let startedAtClose: number | null = null;
      let decoder: Decoder | null = null;
      decoder = new Decoder({
        start: () => {
          started++;
          return new HeldChild({ exitsAtKill: true });
        },
        gate: async () =>
          nest(depth, () => {
            startedAtClose = started;
            void decoder?.close();
          }),
      });
      assert.equal(await outcome(decoder.decode("/nowhere/a", "/nowhere")), "503 busy", `a close ${depth} microtasks after the gate opened`);
      assert.equal(started, startedAtClose, `no start after a close ${depth} microtasks after the gate opened`);
      if (startedAtClose === 0) before++;
    }
    assert.ok(before >= 2, "the closes before the start reach both checks, the read's and the start's");
    let started = 0;
    const decoder: Decoder = new Decoder({
      start: () => {
        started++;
        return new HeldChild();
      },
      gate: async () => undefined,
    });
    assert.equal(await outcome(decoder.decode("/nowhere/a", "/nowhere", undefined, () => void decoder.close())), "503 busy");
    assert.equal(started, 0, "a close as the job leaves the queue");
  });

  test("an idle child told to end that is not gone in time is named though no job waits for it, and its timer stops at its exit (DEC-10)", async () => {
    const children: HeldChild[] = [];
    const warned: Array<[string, Record<string, unknown>]> = [];
    const timers = new CountedTimers();
    const decoder = new Decoder({
      start: () => children[children.push(new HeldChild({ pid: 4242 })) - 1]!,
      gate: async () => undefined,
      keepChild: true,
      idleMs: 20,
      exitMs: 50,
      timers,
      log: { warn: (fields, msg) => void warned.push([msg, fields]) },
    });
    try {
      assert.equal(await outcome(decoder.decode("/nowhere/a", "/nowhere")), "ok");
      await until(() => warned.length > 0, new Promise(() => undefined));
      assert.equal(children[0]!.killed, "SIGTERM", "ended idle");
      assert.deepEqual(warned, [["image decoder not gone", { pid: 4242, waitedMs: 50 }]]);
      assert.equal(decoder.childAlive, true);
      children[0]!.exit();
      assert.deepEqual([decoder.childAlive, timers.live.size], [false, 0]);
    } finally {
      await decoder.close();
    }
  });

  test("no child starts after a close, for a probe either, and a probe waiting on its child's start ends with the close", async () => {
    let started = 0;
    const decoder = new Decoder({
      start: () => {
        started++;
        // Gone at its kill, so no child counted until its exit stands in for the close's own refusal.
        return new HeldChild({ ready: false, exitsAtKill: true });
      },
    });
    const probing = outcome(decoder.probe());
    await until(() => started === 1, probing);
    await decoder.close();
    assert.equal(await probing, "503 busy");
    await until(() => !decoder.childAlive, probing);
    assert.equal(await outcome(decoder.probe()), "503 busy");
    assert.equal(started, 1);
  });

  test("`replied` comes at the child's reply, before the wait for its exit, so a slow end is never charged as a slow decode", async () => {
    const children: HeldChild[] = [];
    const decoder = new Decoder({ start: () => children[children.push(new HeldChild()) - 1]!, gate: async () => undefined });
    try {
      let replied = false;
      const job = outcome(decoder.decode("/nowhere/a", "/nowhere", undefined, undefined, () => (replied = true)));
      await until(() => replied, job);
      let settled = false;
      void job.then(() => (settled = true));
      for (let i = 0; i < 5; i++) await flush();
      assert.deepEqual([replied, settled], [true, false], "the job still waits for the child's exit");
      children[0]!.exit();
      assert.equal(await job, "ok");
    } finally {
      await decoder.close();
    }
  });
});

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** How a decode ended, as text a test can compare. */
function outcome(job: Promise<unknown>): Promise<string> {
  return job.then(
    () => "ok",
    (err: unknown) => (err instanceof ImageError ? `${err.status} ${err.code}` : `other ${String(err)}`),
  );
}

/** Polls `check` until it holds, or until `settled` settles first, which a parent that never reached the step does. */
async function until(check: () => boolean, settled: Promise<unknown>): Promise<void> {
  let done = false;
  void settled.then(() => (done = true));
  const deadline = performance.now() + 2_000;
  while (!check() && !done && performance.now() < deadline) await sleep(5);
}

/**
 * A decoder whose gate counts each child's memory until its process exits,
 * as the container's cgroup does, so it refuses while any child it started
 * is alive past its first job. `reads` holds each read's verdict. It keeps
 * its child between jobs, as the probe's does, unless `keepChild` is false.
 */
function idleChildCounted(exitMs?: number, keepChild = true): { decoder: Decoder; children: HeldChild[]; reads: string[] } {
  const children: HeldChild[] = [];
  const reads: string[] = [];
  const decoder = new Decoder({
    start: () => children[children.push(new HeldChild()) - 1]!,
    gate: async () => {
      const refused = children.some((c) => !c.exited);
      reads.push(refused ? "refused" : "open");
      if (refused) throw new ImageError(503, "busy", { retryAfter: 5 });
    },
    ...(exitMs === undefined ? {} : { exitMs }),
    keepChild,
  });
  return { decoder, children, reads };
}

/**
 * A child that is ready at once and answers each job as written, whose exit comes only when the test calls `exit()`,
 * unless told otherwise: never ready, never answering, failing at start as an `error` event or an exit, failing at
 * a send as an `error` event, refusing its signal as node reports it, with an `error` before kill() returns, or
 * exiting at its kill.
 */
class HeldChild extends EventEmitter implements DecoderChild {
  killed: NodeJS.Signals | null = null;
  exited = false;
  readonly pid: number | undefined;
  kills = 0;
  readonly #answers: boolean;
  readonly #exitsAtKill: boolean;
  readonly #sendFails: boolean;
  readonly #killFails: boolean;

  constructor(opts: { pid?: number; ready?: boolean; answers?: boolean; fails?: "error" | "exit"; exitsAtKill?: boolean; sendFails?: boolean; killFails?: boolean } = {}) {
    super();
    this.pid = opts.pid;
    this.#answers = opts.answers ?? true;
    this.#exitsAtKill = opts.exitsAtKill ?? false;
    this.#sendFails = opts.sendFails ?? false;
    this.#killFails = opts.killFails ?? false;
    setImmediate(() => {
      if (opts.fails === "error") this.emit("error", Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" }));
      else if (opts.fails === "exit") {
        this.exited = true;
        this.emit("exit", 3, null);
      } else if (opts.ready ?? true) this.emit("message", { ready: true });
    });
  }

  send(message: unknown): boolean {
    if (this.#sendFails) {
      setImmediate(() => this.emit("error", new Error("Channel closed")));
      return false;
    }
    const { id } = message as { id: number };
    if (this.#answers) setImmediate(() => this.emit("message", { id, ok: true, format: "png", width: 1, height: 1, fullBytes: 1, phoneBytes: null, smallBytes: 1, still: false }));
    return true;
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.killed = signal ?? "SIGTERM";
    this.kills++;
    // As node's own does when the signal is refused: the `error` comes before kill() returns.
    if (this.#killFails) {
      this.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
      return false;
    }
    if (this.#exitsAtKill) setImmediate(() => this.exit());
    return true;
  }

  /** The process is gone, so the cgroup no longer counts its memory, and the parent hears `exit`. */
  exit(): void {
    if (this.exited) return;
    this.exited = true;
    this.emit("exit", null, this.killed);
  }
}

/** A child that is ready and ends any job it is sent as a crash would. */
function fakeChild(): DecoderChild {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const emit = (event: string, ...args: unknown[]) => {
    for (const l of listeners.get(event) ?? []) l(...args);
  };
  const child: DecoderChild = {
    send() {
      setImmediate(() => emit("exit", 1, null));
      return true;
    },
    kill() {
      return true;
    },
    on(event: string, listener: (...args: never[]) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener as (...args: unknown[]) => void]);
      return child;
    },
    removeAllListeners() {
      listeners.clear();
      return child;
    },
  } as DecoderChild;
  setImmediate(() => emit("message", { ready: true }));
  return child;
}

/** Real timers that keep each one set and not yet fired or cleared, so a test sees none left behind. */
class CountedTimers implements Timers {
  readonly live = new Set<NodeJS.Timeout>();
  set(fn: () => void, ms: number): unknown {
    const t = setTimeout(() => {
      this.live.delete(t);
      fn();
    }, ms);
    this.live.add(t);
    return t;
  }
  clear(handle: unknown): void {
    clearTimeout(handle as NodeJS.Timeout);
    this.live.delete(handle as NodeJS.Timeout);
  }
}
