import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import { Decoder, type DecoderChild } from "./decode.ts";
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
 * close, whichever wait the close lands in.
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

  test("a job's child whose exit never comes is waited for a bounded time, and the next job's read decides", async () => {
    const { decoder, children, reads } = idleChildCounted(50, false);
    try {
      assert.equal(await outcome(decoder.decode("/nowhere/a", "/nowhere")), "ok");
      assert.equal(await outcome(decoder.decode("/nowhere/b", "/nowhere")), "503 busy");
      assert.deepEqual(reads, ["open", "refused"]);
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

  test("a kept idle child whose exit never comes is waited for a bounded time, and the gate's second read decides", async () => {
    const { decoder, children, reads } = idleChildCounted(50);
    try {
      assert.equal(await outcome(decoder.decode("/nowhere/a", "/nowhere")), "ok");
      const waited = performance.now();
      const second = await Promise.race([outcome(decoder.decode("/nowhere/b", "/nowhere")), sleep(2_000).then(() => "still waiting")]);
      assert.equal(second, "503 busy");
      assert.ok(performance.now() - waited < 1_000, `${Math.round(performance.now() - waited)} ms`);
      assert.equal(children[0]!.killed, "SIGKILL");
      assert.deepEqual(reads, ["open", "refused", "refused"]);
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

/** A child that is ready at once and answers each job as written, whose exit comes only when the test calls `exit()`. */
class HeldChild extends EventEmitter implements DecoderChild {
  killed: NodeJS.Signals | null = null;
  exited = false;

  constructor() {
    super();
    setImmediate(() => this.emit("message", { ready: true }));
  }

  send(message: unknown): boolean {
    const { id } = message as { id: number };
    setImmediate(() => this.emit("message", { id, ok: true, format: "png", width: 1, height: 1, fullBytes: 1, phoneBytes: null, smallBytes: 1, still: false }));
    return true;
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.killed = signal ?? "SIGTERM";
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
