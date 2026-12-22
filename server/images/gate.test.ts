import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Decoder, type DecoderChild } from "./decode.ts";
import { ImageError } from "./errors.ts";
import { DECODE_RESIDENT_MAX, residentGate, unreclaimable } from "./gate.ts";

/**
 * The decode gate's memory read (docs/design/m5-coediting.md, section 7,
 * Image decodes, D-261222-44): memory the kernel cannot reclaim, the
 * container's `memory.current` less its page cache and reclaimable slab,
 * so file reads never close the gate. The run in the app's Linux image
 * (scripts/liveMemory) reads 600 MiB of files there and decodes after.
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
