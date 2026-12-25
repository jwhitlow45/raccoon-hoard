import { fork, type ForkOptions } from "node:child_process";
import { unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { ImageFormat } from "./recognize.ts";
import type { DecodeCode, DecodeReply, ProbeReply } from "./decoder.ts";
import { ImageError } from "./errors.ts";
import { residentGate, type DecodeGate } from "./gate.ts";
import { tempFile } from "./paths.ts";
import { ProcessingQueue } from "./queue.ts";

/*
 * The decoder's parent (docs/design/m4b-images.md, sections 5.4 and 6,
 * D-261208-111): RaccoonVTT's queue in front of one child, which holds 8
 * jobs counting the running one, so one runs and at most 7 wait. Each job
 * runs in a child of its own, started with an empty environment and ended
 * once the job is answered, as RaccoonVTT's is: a kept child grew from 93
 * to 609 MiB at rest over ordinary uploads and peaked at 839 MiB, past the
 * 450 MiB the decode gate keeps for it (DECODER-CHILD-GROWTH, D-261225-4).
 * Each job has 30 seconds, its child's start
 * included: past them the parent kills the child, answers `503 busy` with
 * Retry-After 5, since the server may be the one that is slow, and the
 * next job starts a new child. A child that ends during a job answers
 * `422 bad_image` and logs `image decoder ended`. However a job ends, it
 * is answered once, and its outputs are deleted unless it succeeded, so no
 * temporary file outlives its job.
 */

/** The child's module. */
export const DECODER_MODULE = fileURLToPath(new URL("./decoder.ts", import.meta.url));

/** How long a job may take, its child's start included (section 5.4). */
export const JOB_MS = 30_000;

/** How long a child lives without a job: one a probe started, or a kept one. */
export const IDLE_MS = 5 * 60_000;

/**
 * How long a job waits for an idle child it ended to exit before it reads
 * the gate again. A killed child is gone in milliseconds, so this only
 * bounds an `exit` that never comes.
 */
export const CHILD_EXIT_MS = 2_000;

/** How long a client is asked to wait after a decode past its time. */
export const SLOW_RETRY_SECONDS = 5;

/** util-linux's prlimit, by its full path, since the child's empty environment holds no PATH to find it by. The probe's alone. */
export const PRLIMIT = "/usr/bin/prlimit";

/** What the parent needs of a child process, which the tests stand in for. */
export type DecoderChild = {
  send(message: unknown): boolean;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  removeAllListeners(): unknown;
};

export type StartChild = () => DecoderChild;

/** Timers the parent uses, which the randomized test drives by hand. */
export type Timers = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };

const REAL_TIMERS: Timers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return t;
  },
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export type DecoderLog = { warn(fields: Record<string, unknown>, msg: string): void };

/** A decoded image: its format, the full, phone and small files in `tmp/`, now the caller's, and whether it had more than one frame. */
export type Decoded = {
  format: ImageFormat;
  width: number;
  height: number;
  full: { path: string; bytes: number };
  phone: { path: string; bytes: number } | null;
  small: { path: string; bytes: number };
  still: boolean;
};

/**
 * Starts the child as `node server/images/decoder.ts`, with an empty
 * environment, none of the server's own flags and nothing on its standard
 * streams, so it holds no setting or secret and writes no line of its own.
 * With `dataLimit`, through `prlimit` with `RLIMIT_DATA` set before node
 * starts, so the header's read is under it too. Only the probe
 * (server/images/probe.ts) passes one, to measure what the child needs:
 * the server runs the child without it (D-261208-143).
 */
export function startDecoder(dataLimit: number | null = null, prlimit = PRLIMIT): DecoderChild {
  const options: ForkOptions = { env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "json" };
  if (dataLimit === null) return fork(DECODER_MODULE, [], { ...options, execArgv: [] });
  return fork(DECODER_MODULE, [], { ...options, execPath: prlimit, execArgv: [`--data=${dataLimit}`, "--", process.execPath] });
}

const REFUSALS: Readonly<Record<DecodeCode, () => ImageError>> = {
  unsupported_type: () => new ImageError(415, "unsupported_type"),
  unsupported_avif: () => new ImageError(422, "unsupported_avif"),
  unsupported_webp: () => new ImageError(422, "unsupported_webp"),
  image_too_big: () => new ImageError(422, "image_too_big"),
  bad_image: () => new ImageError(422, "bad_image"),
  busy: () => new ImageError(503, "busy", { retryAfter: SLOW_RETRY_SECONDS }),
};

type Live = { child: DecoderChild; ready: Promise<void>; idle: unknown; ended: boolean };

export class Decoder {
  readonly queue: ProcessingQueue;
  readonly #start: StartChild;
  readonly #timers: Timers;
  readonly #log: DecoderLog;
  readonly #gate: DecodeGate;
  /** How long a job may take. Tests shorten it, and lengthen it again. */
  jobMs: number;
  readonly #idleMs: number;
  readonly #exitMs: number;
  readonly #keepChild: boolean;
  #live: Live | null = null;
  #nextId = 1;
  /** The running job's handlers, which the child's messages and exit reach. */
  #onReply: ((reply: DecodeReply | ProbeReply) => void) | null = null;
  #onEnd: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
  /** Ends the running job with an answer of its own, for a close that cannot wait for it. */
  #onClose: (() => void) | null = null;
  #closed = false;

  /**
   * `keepChild` keeps a child between jobs, idle for up to `idleMs`, for the probe alone, which reads a child's peak
   * after its job and measures what a kept child grows to (server/images/probe.ts).
   */
  constructor(opts: { start?: StartChild; timers?: Timers; log?: DecoderLog; jobMs?: number; idleMs?: number; exitMs?: number; maxJobs?: number; gate?: DecodeGate; keepChild?: boolean } = {}) {
    this.#start = opts.start ?? (() => startDecoder());
    // Read as each job leaves the queue, so a decode starts only while the container's memory leaves the decoder its peak (server/images/gate.ts).
    this.#gate = opts.gate ?? residentGate();
    this.#timers = opts.timers ?? REAL_TIMERS;
    this.#log = opts.log ?? { warn: () => undefined };
    this.jobMs = opts.jobMs ?? JOB_MS;
    this.#idleMs = opts.idleMs ?? IDLE_MS;
    this.#exitMs = opts.exitMs ?? CHILD_EXIT_MS;
    this.#keepChild = opts.keepChild ?? false;
    this.queue = new ProcessingQueue(opts.maxJobs ?? 8);
  }

  /** Whether a child is alive, for the tests' checks that the parent comes to rest. */
  get childAlive(): boolean {
    return this.#live !== null;
  }

  /**
   * Decodes `input` into three new files in `tmpDir`. A job aborted while it
   * waits never starts, and one aborted while it runs finishes and is
   * cleaned up by its caller, as any answer is. `started` is called when
   * the job leaves the queue, so a caller can time the decode's own run
   * apart from its wait behind others (D-261211-14).
   */
  decode(input: string, tmpDir: string, signal?: AbortSignal, started?: () => void): Promise<Decoded> {
    if (this.#closed) return Promise.reject(new ImageError(503, "busy", { retryAfter: SLOW_RETRY_SECONDS }));
    return this.queue.run(() => this.#job(input, tmpDir, started), { signal });
  }

  /** The child's own state, for the tests (section 12, The decoder). */
  probe(): Promise<ProbeReply> {
    return this.queue.run(async () => {
      const live = await this.#child();
      return new Promise<ProbeReply>((resolve, reject) => {
        if (live.ended) {
          reject(new ImageError(422, "bad_image"));
          return;
        }
        this.#onReply = (reply) => {
          if ("probe" in reply) resolve(reply);
        };
        this.#onEnd = () => reject(new ImageError(422, "bad_image"));
        live.child.send({ probe: true });
      }).finally(() => this.#settled());
    });
  }

  /**
   * Ends the child. The running job answers `503 busy` at once, so its
   * caller cleans up before the process stops, and jobs still waiting
   * answer the same. A job still reading the gate, or waiting for an idle
   * child's exit, answers the same when that wait ends, and starts no
   * child.
   */
  async close(): Promise<void> {
    this.#closed = true;
    this.#onClose?.();
    this.#stop("SIGKILL");
  }

  async #job(input: string, tmpDir: string, started?: () => void): Promise<Decoded> {
    if (this.#closed) throw REFUSALS.busy();
    await this.#admit();
    started?.();
    const id = this.#nextId++;
    const request = { id, input, copy: tempFile(tmpDir, "copy"), full: tempFile(tmpDir, "full"), phone: tempFile(tmpDir, "phone"), small: tempFile(tmpDir, "small") };
    let answered = false;
    try {
      const reply = await new Promise<DecodeReply>((resolve, reject) => {
        const timer = this.#timers.set(() => {
          // Past its time: the child goes, and the next job starts a new one.
          this.#stop("SIGKILL");
          reject(REFUSALS.busy());
        }, this.jobMs);
        const done = (fn: () => void) => {
          this.#timers.clear(timer);
          fn();
        };
        this.#onReply = (reply) => {
          if ("id" in reply && reply.id === id) done(() => resolve(reply));
        };
        this.#onEnd = (code, signal) => {
          this.#log.warn({ code, signal }, "image decoder ended");
          done(() => reject(REFUSALS.bad_image()));
        };
        this.#onClose = () => done(() => reject(REFUSALS.busy()));
        this.#child().then(
          (live) => {
            if (!live.ended) live.child.send(request);
          },
          (err: unknown) => done(() => reject(err)),
        );
      });
      if (!reply.ok) throw REFUSALS[reply.code]();
      answered = true;
      return {
        format: reply.format,
        width: reply.width,
        height: reply.height,
        full: { path: request.full, bytes: reply.fullBytes },
        phone: reply.phoneBytes === null ? null : { path: request.phone, bytes: reply.phoneBytes },
        small: { path: request.small, bytes: reply.smallBytes },
        still: reply.still,
      };
    } finally {
      this.#settled();
      // The child goes once it answered, so the memory a decode leaves behind never adds to the next one's peak, and the
      // next job leaves the queue only after its exit, or `#exitMs`, since the gate counts a process until it is gone.
      if (!this.#keepChild && this.#live !== null) await this.#endIdle();
      // The child deletes what it wrote when a job fails, but one killed or crashed midway cannot.
      const gone = answered ? [request.copy] : [request.copy, request.full, request.phone, request.small];
      await Promise.all(gone.map((p) => unlink(p).catch(() => undefined)));
    }
  }

  /**
   * The gate, read as the job leaves the queue. Only one job runs, and a
   * job's child ends with it, so a child alive then is an idle one a probe
   * started or kept, and the gate counts its memory, which a large
   * picture's decode can leave high: refused while one lives, the job ends
   * that child and reads once more, or one large picture would refuse the
   * next for the child's idle minutes. The second read waits for the
   * child's exit, since the cgroup counts a process until it is gone, not
   * from the signal. A close during any of these waits starts no child
   * after shutdown, so each wait is followed by a check.
   */
  async #admit(): Promise<void> {
    try {
      await this.#gate();
    } catch (err) {
      if (this.#live === null) throw err;
      await this.#endIdle();
      if (this.#closed) throw REFUSALS.busy();
      await this.#gate();
    }
    if (this.#closed) throw REFUSALS.busy();
  }

  /** Ends the idle child and resolves at its exit, or after `#exitMs` if none comes. */
  #endIdle(): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = this.#timers.set(resolve, this.#exitMs);
      this.#stop("SIGKILL", () => {
        this.#timers.clear(timer);
        resolve();
      });
    });
  }

  /** The live child, started and ready, or a new one. */
  #child(): Promise<Live> {
    if (this.#live) {
      this.#timers.clear(this.#live.idle);
      this.#live.idle = null;
      const live = this.#live;
      return live.ready.then(() => live);
    }
    const child = this.#start();
    const live: Live = { child, ready: Promise.resolve(), idle: null, ended: false };
    this.#live = live;
    let readied: () => void = () => undefined;
    live.ready = new Promise<void>((resolve) => {
      readied = resolve;
    });
    child.on("message", (message) => {
      if (typeof message === "object" && message !== null && (message as { ready?: unknown }).ready === true) {
        readied();
        return;
      }
      this.#onReply?.(message as DecodeReply | ProbeReply);
    });
    const ended = (code: number | null, signal: NodeJS.Signals | null) => {
      if (live.ended) return;
      live.ended = true;
      child.removeAllListeners();
      child.on("error", () => undefined);
      this.#timers.clear(live.idle);
      if (this.#live === live) this.#live = null;
      // A child that ends before it is ready ends the job waiting on it.
      readied();
      this.#onEnd?.(code, signal);
    };
    child.on("exit", ended);
    // A child that could not start at all answers as one that ended.
    child.on("error", () => ended(null, null));
    return live.ready.then(() => live);
  }

  /** A job or probe is over: a child still alive, a probe's or a kept one, waits idle for the next, and ends after `idleMs` without one. */
  #settled(): void {
    this.#onReply = null;
    this.#onEnd = null;
    this.#onClose = null;
    const live = this.#live;
    if (!live || live.ended) return;
    live.idle = this.#timers.set(() => {
      if (this.#live === live && this.#onEnd === null) this.#stop("SIGTERM");
    }, this.#idleMs);
  }

  /** Ends the live child now, before its exit arrives, so a job that follows starts a new one. `exited` hears that exit. */
  #stop(signal: NodeJS.Signals, exited?: () => void): void {
    const live = this.#live;
    if (!live) return;
    this.#live = null;
    live.ended = true;
    this.#timers.clear(live.idle);
    live.child.removeAllListeners();
    // An error from a child already gone must not reach the process as an unhandled event.
    live.child.on("error", () => undefined);
    if (exited) live.child.on("exit", () => exited());
    live.child.kill(signal);
  }
}
