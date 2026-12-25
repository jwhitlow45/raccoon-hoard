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
 * 450 MiB the decode gate keeps for it (D-261225-4). Each job has 30
 * seconds, its child's start included: past them the parent answers `503
 * busy` with Retry-After 5, since the server may be the one that is slow,
 * and ends the child. A child that ends during a job answers `422
 * bad_image` and logs `image decoder ended`, and one that cannot start, or
 * ends before it is ready, answers `503 busy`, since the image is not to
 * blame, one that cannot start logging `image decoder not started` with
 * the system's error code, so a cause that lasts shows. However a job ends, it is answered once, and its outputs are
 * deleted unless it succeeded, so no temporary file outlives its job.
 *
 * A child told to end stays counted until its exit, as the container's
 * cgroup counts it: its job waits for that exit, at most CHILD_EXIT_MS,
 * and until it comes every later job answers `503 busy` and no child
 * starts, so two children never live at once.
 */

/** The child's module. */
export const DECODER_MODULE = fileURLToPath(new URL("./decoder.ts", import.meta.url));

/** How long a job may take, its child's start included (section 5.4). */
export const JOB_MS = 30_000;

/** How long a child lives without a job: one a probe started, or a kept one. */
export const IDLE_MS = 5 * 60_000;

/**
 * How long a job waits for the exit of a child it ended: its own, before
 * its answer and the next job, or an idle one the gate refused it for,
 * before it reads the gate again. A killed child is gone in milliseconds,
 * so this only bounds an `exit` that never comes, which a warning then
 * names.
 */
export const CHILD_EXIT_MS = 2_000;

/** How long a client is asked to wait after a decode past its time. */
export const SLOW_RETRY_SECONDS = 5;

/** util-linux's prlimit, by its full path, since the child's empty environment holds no PATH to find it by. The probe's alone. */
export const PRLIMIT = "/usr/bin/prlimit";

/** What the parent needs of a child process, which the tests stand in for. */
export type DecoderChild = {
  /** The process's ID, which a warning about a child that is not gone names. */
  readonly pid?: number | undefined;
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

/** A started child: `ready` settles once it says so or ends, `isReady` says which, and `readied` settles it. */
type Live = { child: DecoderChild; ready: Promise<void>; readied: () => void; isReady: boolean; idle: unknown; ended: boolean };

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
  /**
   * Children told to end whose exit has not come, each still counted by the cgroup, so no child starts beside one, with
   * what settles at that exit.
   */
  readonly #ending = new Map<DecoderChild, Promise<void>>();
  #nextId = 1;
  /** The running job's handlers, which the child's messages and exit reach. `ready` says whether the child had said it was ready. */
  #onReply: ((reply: DecodeReply | ProbeReply) => void) | null = null;
  #onEnd: ((code: number | null, signal: NodeJS.Signals | null, ready: boolean, logged: boolean) => void) | null = null;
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

  /** Whether a child is alive, the live one or one told to end whose exit has not come, for the tests' checks that the parent comes to rest. */
  get childAlive(): boolean {
    return this.#live !== null || this.#ending.size > 0;
  }

  /**
   * Decodes `input` into three new files in `tmpDir`. A job aborted while it
   * waits never starts, and one aborted while it runs finishes and is
   * cleaned up by its caller, as any answer is. `started` is called when
   * the job leaves the queue, and `replied` at the child's reply or the
   * job's failure, before the wait for the child's exit, so a caller can
   * time the decode's own run apart from its wait behind others
   * (D-261211-14) and from the child's end.
   */
  decode(input: string, tmpDir: string, signal?: AbortSignal, started?: () => void, replied?: () => void): Promise<Decoded> {
    if (this.#closed) return Promise.reject(REFUSALS.busy());
    return this.queue.run(() => this.#job(input, tmpDir, started, replied), { signal });
  }

  /**
   * The child's own state, for the tests (section 12, The decoder). It
   * answers as a job does: `503 busy` past the job's time, its child's
   * start included, or at a close, its child ended past that time and
   * waited for. A child it started and heard from stays idle for the next.
   */
  probe(): Promise<ProbeReply> {
    if (this.#closed) return Promise.reject(REFUSALS.busy());
    return this.queue.run(async () => {
      let late = false;
      let timer: unknown = null;
      let mine: DecoderChild | null = null;
      try {
        return await new Promise<ProbeReply>((resolve, reject) => {
          timer = this.#timers.set(() => {
            late = true;
            reject(REFUSALS.busy());
          }, this.jobMs);
          this.#onReply = (reply) => {
            if ("probe" in reply) resolve(reply);
          };
          this.#onEnd = (_code, _signal, ready) => reject(ready ? REFUSALS.bad_image() : REFUSALS.busy());
          this.#onClose = () => reject(REFUSALS.busy());
          const child = this.#child();
          mine = this.#live?.child ?? null;
          child.then((live) => {
            // Ended before it was ready, or by a close: either way the child is not to blame, as for a job.
            if (live.ended) reject(REFUSALS.busy());
            else live.child.send({ probe: true });
          }, reject);
        });
      } finally {
        this.#timers.clear(timer);
        this.#settled();
        await this.#release(mine, late);
      }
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
    void this.#stop("SIGKILL");
  }

  async #job(input: string, tmpDir: string, started?: () => void, replied?: () => void): Promise<Decoded> {
    if (this.#closed) throw REFUSALS.busy();
    await this.#admit();
    started?.();
    const id = this.#nextId++;
    const request = { id, input, copy: tempFile(tmpDir, "copy"), full: tempFile(tmpDir, "full"), phone: tempFile(tmpDir, "phone"), small: tempFile(tmpDir, "small") };
    let answered = false;
    // Past its time the job only answers, and its `finally` ends the child and waits for its exit, as after any answer.
    // So the timer touches no child, and one left by a job that failed to start cannot end the next job's.
    let late = false;
    let timer: unknown = null;
    let mine: DecoderChild | null = null;
    try {
      const reply = await new Promise<DecodeReply>((resolve, reject) => {
        timer = this.#timers.set(() => {
          late = true;
          reject(REFUSALS.busy());
        }, this.jobMs);
        this.#onReply = (reply) => {
          if ("id" in reply && reply.id === id) resolve(reply);
        };
        this.#onEnd = (code, signal, ready, logged) => {
          if (!logged) this.#log.warn({ code, signal }, "image decoder ended");
          reject(ready ? REFUSALS.bad_image() : REFUSALS.busy());
        };
        this.#onClose = () => reject(REFUSALS.busy());
        const child = this.#child();
        mine = this.#live?.child ?? null;
        child.then((live) => {
          if (!live.ended) live.child.send(request);
        }, reject);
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
      this.#timers.clear(timer);
      replied?.();
      this.#settled();
      // The child goes once it answered, so the memory a decode leaves behind never adds to the next one's peak, a kept
      // one too once its job ran past its time, and the next job leaves the queue only after its exit, or `#exitMs`,
      // since the gate counts a process until it is gone.
      await this.#release(mine, !this.#keepChild || late);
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
   * from the signal, and a child whose exit has not come refuses the job
   * before any read. A close during any of these waits starts no child
   * after shutdown, so each wait is followed by a check.
   */
  async #admit(): Promise<void> {
    this.#refuseWhileEnding();
    try {
      await this.#gate();
    } catch (err) {
      if (this.#live === null) throw err;
      await this.#endChild();
      if (this.#closed) throw REFUSALS.busy();
      this.#refuseWhileEnding();
      await this.#gate();
    }
    if (this.#closed) throw REFUSALS.busy();
  }

  /** `503 busy` while a child told to end has not exited, whatever the gate would read. */
  #refuseWhileEnding(): void {
    if (this.#ending.size > 0) throw REFUSALS.busy();
  }

  /**
   * After a job or probe: its child ended when `end` says so, or already
   * told to end, as at an `error` from it, and either way waited for. A
   * close's own ending is not waited for, since the close answers at once.
   */
  async #release(mine: DecoderChild | null, end: boolean): Promise<void> {
    if (mine === null) return;
    if (this.#live?.child === mine) {
      if (end) await this.#endChild();
    } else if (!this.#closed) {
      await this.#waitGone(mine);
    }
  }

  /** Ends the live child and resolves at its exit, or after `#exitMs`. */
  async #endChild(): Promise<void> {
    const child = this.#live?.child;
    if (child === undefined) return;
    void this.#stop("SIGKILL");
    await this.#waitGone(child);
  }

  /** Resolves at the exit of a child told to end, or after `#exitMs` with a warning naming it when none comes. */
  async #waitGone(child: DecoderChild): Promise<void> {
    const gone = this.#ending.get(child);
    if (gone === undefined) return;
    let timer: unknown = null;
    const exited = await Promise.race([gone.then(() => true), new Promise<boolean>((resolve) => (timer = this.#timers.set(() => resolve(false), this.#exitMs)))]);
    this.#timers.clear(timer);
    if (!exited) this.#log.warn({ pid: child.pid ?? null, waitedMs: this.#exitMs }, "image decoder not gone");
  }

  /** The live child, started and ready, or a new one, never after a close or beside a child whose exit has not come. */
  #child(): Promise<Live> {
    if (this.#live) {
      this.#timers.clear(this.#live.idle);
      this.#live.idle = null;
      const live = this.#live;
      return live.ready.then(() => live);
    }
    if (this.#closed || this.#ending.size > 0) return Promise.reject(REFUSALS.busy());
    let child: DecoderChild;
    try {
      child = this.#start();
    } catch (err) {
      // A fork that throws, as at ENOMEM, is the server's trouble, not the image's, and leaves no child to count.
      this.#log.warn({ code: codeOf(err) }, "image decoder not started");
      return Promise.reject(REFUSALS.busy());
    }
    const live: Live = { child, ready: Promise.resolve(), readied: () => undefined, isReady: false, idle: null, ended: false };
    this.#live = live;
    live.ready = new Promise<void>((resolve) => {
      live.readied = resolve;
    });
    child.on("message", (message) => {
      if (typeof message === "object" && message !== null && (message as { ready?: unknown }).ready === true) {
        live.isReady = true;
        live.readied();
        return;
      }
      this.#onReply?.(message as DecodeReply | ProbeReply);
    });
    const ended = (code: number | null, signal: NodeJS.Signals | null, logged = false) => {
      if (live.ended) return;
      live.ended = true;
      child.removeAllListeners();
      child.on("error", () => undefined);
      this.#timers.clear(live.idle);
      if (this.#live === live) this.#live = null;
      // A child that ends before it is ready ends the job waiting on it.
      live.readied();
      this.#onEnd?.(code, signal, live.isReady, logged);
    };
    child.on("exit", ended);
    // A child that could not start at all, as at EAGAIN, has no process ID and no exit to come, and answers as one that
    // ended before it was ready. One that did start, and failed later, as at a send on a closed channel, goes as every
    // other ending does: counted until its exit, its handlers replaced before its one signal, since a refused signal
    // comes back as another `error`, which must not reach this handler again.
    child.on("error", (err) => {
      if (child.pid === undefined) {
        this.#log.warn({ code: codeOf(err) }, "image decoder not started");
        ended(null, null, true);
        return;
      }
      if (this.#live !== live) return;
      const ready = live.isReady;
      void this.#stop("SIGKILL");
      this.#onEnd?.(null, null, ready, false);
    });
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
      if (this.#live === live && this.#onEnd === null) void this.#stop("SIGTERM");
    }, this.#idleMs);
  }

  /**
   * Ends the live child now and counts it among those ending until its
   * exit, which the answer resolves at, or null when no child lives. A
   * job or probe waiting for the child to be ready goes on, and finds it
   * ended.
   */
  #stop(signal: NodeJS.Signals): Promise<void> | null {
    const live = this.#live;
    if (!live) return null;
    this.#live = null;
    live.ended = true;
    this.#timers.clear(live.idle);
    const { child } = live;
    child.removeAllListeners();
    let left = (): void => undefined;
    const gone = new Promise<void>((resolve) => {
      left = () => {
        this.#ending.delete(child);
        resolve();
      };
    });
    this.#ending.set(child, gone);
    child.on("exit", () => left());
    // An `error` must not reach the process as an unhandled event, and one from a refused signal starts no other, while
    // the exit is still heard. A child that never started, with no process ID, has no exit to come: its `error` is its
    // end, so no child stays counted for good.
    child.on("error", () => {
      if (child.pid === undefined) left();
    });
    live.readied();
    child.kill(signal);
    return gone;
  }
}

/** A start's failure as a log line has it: the system's error code, never a message, which can name a path. */
function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}
