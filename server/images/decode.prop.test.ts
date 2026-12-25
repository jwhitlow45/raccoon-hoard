import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import { Decoder, type DecoderChild, type Timers } from "./decode.ts";
import type { DecodeRequest } from "./decoder.ts";
import { ImageError } from "./errors.ts";

/*
 * The decoder's parent over many sequences of events (docs/design/m4b-images.md,
 * section 6's randomized test, section 12's Decoder row): jobs submitted,
 * aborted while they wait, children that start, answer, refuse, crash, exit
 * at start or hang past their time, and idle children ended, in a seeded
 * order, against children and timers this test drives by hand. Each run
 * draws whether the decoder keeps its child between jobs, as the probe's
 * does, so a child idles there, or ends it after each job, as the
 * server's does. The decode gate's reads are answered by the test too,
 * open or refused, and a killed child's exit comes at a step of its own or
 * never, so a refusal lands while an idle child lives and the parent waits
 * for that child's exit or its bound, and a close may land during a read
 * or that wait. It holds seven invariants. Each job is answered once, with
 * the code its ending calls for. No child holds two jobs at once. At most
 * one child lives, counted until its exit, not its kill (D-261225-4). No
 * gate is read while a child the parent killed has not exited. No child
 * starts after a close. No temporary file outlives its job. The queue, the
 * timers and the child come back to rest. FC_SEED picks other sequences
 * and FC_RUNS sets how many.
 */

const { seed, runs } = runSettings(process.env);
/** Every kill of a child across the runs, so a read of the gate can tell whether one came since the last. */
let kills = 0;
const dir = mkdtempSync(join(tmpdir(), "hoard-decode-prop-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A child driven by the test: it records what it was sent and answers, crashes or ends when told. A killed child's
 * `exit` waits for the test's `reap` step, as a process the kernel has yet to tear down, and may never come.
 */
class FakeChild extends EventEmitter implements DecoderChild {
  readonly sent: DecodeRequest[] = [];
  readonly answered = new Set<number>();
  ended = false;
  /** Whether its `exit` was sent: the process is gone, and only then does it stop counting. */
  exited = false;
  isReady = false;
  /** The signal of a kill whose `exit` has not been sent yet. */
  dying: NodeJS.Signals | null = null;

  send(message: unknown): boolean {
    if (this.ended) {
      setImmediate(() => this.emit("error", new Error("channel closed")));
      return false;
    }
    const m = message as DecodeRequest & { probe?: boolean };
    if (m.probe !== true) this.sent.push(m);
    return true;
  }

  kill(signal?: NodeJS.Signals): boolean {
    if (this.ended) return false;
    kills++;
    this.ended = true;
    this.dying = signal ?? "SIGTERM";
    return true;
  }

  /** A killed child's process is gone. */
  reap(): void {
    const signal = this.dying;
    if (signal === null) return;
    this.dying = null;
    setImmediate(() => {
      this.exited = true;
      this.emit("exit", null, signal);
    });
  }

  end(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.ended) return;
    this.ended = true;
    setImmediate(() => {
      this.exited = true;
      this.emit("exit", code, signal);
    });
  }

  ready(): void {
    if (this.ended || this.isReady) return;
    this.isReady = true;
    this.emit("message", { ready: true });
  }

  /** The job sent and not answered, if any. */
  pending(): DecodeRequest[] {
    return this.sent.filter((j) => !this.answered.has(j.id));
  }

  /** Answers the pending job: its files written, as a real child's are, or a refusal, which leaves none. */
  answer(ok: boolean, partial = false): void {
    const job = this.pending()[0];
    if (!job || this.ended) return;
    this.answered.add(job.id);
    if (ok || partial) writeFileSync(job.full, "full");
    if (ok) writeFileSync(job.phone, "phone");
    if (partial) return;
    this.emit("message", ok ? { id: job.id, ok: true, format: "png", width: 10, height: 10, fullBytes: 4, phoneBytes: 5, still: false } : { id: job.id, ok: false, code: "bad_image" });
  }
}

/** Timers the test fires by hand. */
class HandTimers implements Timers {
  readonly live = new Set<{ fn: () => void; ms: number }>();
  set(fn: () => void, ms: number): unknown {
    const t = { fn, ms };
    this.live.add(t);
    return t;
  }
  clear(handle: unknown): void {
    this.live.delete(handle as { fn: () => void; ms: number });
  }
  /** Fires the earliest-set timer of `ms`, if any. */
  fire(ms: number): boolean {
    const t = [...this.live].find((x) => x.ms === ms);
    if (!t) return false;
    this.live.delete(t);
    t.fn();
    return true;
  }
}

const JOB = 30_000;
const IDLE = 300_000;
const EXIT = 2_000;

type Step =
  | { kind: "submit"; abortable: boolean }
  | { kind: "gate"; open: boolean }
  | { kind: "ready" }
  | { kind: "answer"; ok: boolean }
  | { kind: "partialCrash" }
  | { kind: "crash" }
  | { kind: "reap" }
  | { kind: "fireJob" }
  | { kind: "fireIdle" }
  | { kind: "fireExit" }
  | { kind: "abort"; pick: number };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("submit" as const), abortable: fc.boolean() }) },
  { weight: 3, arbitrary: fc.constant({ kind: "gate" as const, open: true }) },
  { weight: 2, arbitrary: fc.constant({ kind: "gate" as const, open: false }) },
  { weight: 4, arbitrary: fc.constant({ kind: "ready" as const }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("answer" as const), ok: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ kind: "partialCrash" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "crash" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "reap" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "fireJob" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "fireIdle" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "fireExit" as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("abort" as const), pick: fc.nat() }) },
);

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const settle = async () => {
  for (let i = 0; i < 6; i++) await flush();
};

describe("the decoder's parent over random sequences of events", () => {
  test("each job is answered once, no child holds two, none starts after a close, no temporary file outlives its job, and everything comes to rest", async () => {
    let run = 0;
    /** Reads of the gate after a refusal and a kill since it: an idle child ended for a job the gate refused, read again. */
    let rereads = 0;
    await fc.assert(
      // Sequences long enough that a job can finish and the next meet a refusal while its child idles. `closeAt` is
      // spread evenly, and past the last step means no close until the end.
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 60, size: "medium" }), fc.noBias(fc.nat({ max: 90 })), fc.boolean(), async (steps, closeAt, keepChild) => {
        const tmp = join(dir, `run${run++}`);
        rmSync(tmp, { recursive: true, force: true });
        mkdirSync(tmp, { recursive: true });
        const timers = new HandTimers();
        const children: FakeChild[] = [];
        const ended: string[] = [];
        /** The gate's reads still waiting for the test's answer, oldest first. */
        const reads: Array<(open: boolean) => void> = [];
        /** How many children had started when the decoder closed. */
        let startedAtClose: number | null = null;
        /** Gate reads made while a child the parent killed had not exited, which the cgroup would still count. */
        let readsBesideDying = 0;
        let lastRefused = false;
        let killsAtRead = kills;
        const decoder = new Decoder({
          start: () => {
            const child = new FakeChild();
            children.push(child);
            return child;
          },
          timers,
          log: { warn: (_f, msg) => void ended.push(msg) },
          jobMs: JOB,
          idleMs: IDLE,
          exitMs: EXIT,
          keepChild,
          gate: () => {
            if (children.some((c) => c.dying !== null)) readsBesideDying++;
            if (lastRefused && kills > killsAtRead) rereads++;
            killsAtRead = kills;
            return new Promise<void>((resolve, reject) =>
              reads.push((open) => {
                lastRefused = !open;
                if (open) resolve();
                else reject(new ImageError(503, "busy", { retryAfter: 5 }));
              }),
            );
          },
        });
        type Job = { settled: number; outcome: string | null; controller: AbortController; files: string[] };
        const jobs: Job[] = [];
        const current = () => children.at(-1);
        const submit = (abortable: boolean) => {
          const job: Job = { settled: 0, outcome: null, controller: new AbortController(), files: [] };
          jobs.push(job);
          const input = join(tmp, `input-${jobs.length}`);
          writeFileSync(input, "x");
          decoder.decode(input, tmp, abortable ? job.controller.signal : undefined).then(
            (d) => {
              job.settled++;
              job.outcome = "ok";
              job.files.push(d.full.path, ...(d.phone ? [d.phone.path] : []));
            },
            (err: unknown) => {
              job.settled++;
              job.outcome = err instanceof ImageError ? `${err.status} ${err.code}` : `other ${String(err)}`;
            },
          );
        };
        const check = (where: string) => {
          for (const c of children) assert.ok(c.pending().length <= 1, `${where}: a child holds at most one job`);
          assert.ok(decoder.queue.size <= decoder.queue.maxJobs, `${where}: the queue holds at most 8`);
          assert.ok(children.filter((c) => !c.exited).length <= 1, `${where}: at most one child lives until its exit`);
          assert.equal(readsBesideDying, 0, `${where}: no gate read while a killed child has not exited`);
          for (const j of jobs) assert.ok(j.settled <= 1, `${where}: a job is answered at most once`);
          if (startedAtClose !== null) assert.equal(children.length, startedAtClose, `${where}: no child starts after a close`);
        };

        for (const [i, step] of steps.entries()) {
          if (i === closeAt) {
            startedAtClose = children.length;
            void decoder.close();
            await settle();
            check(`step ${i} close`);
          }
          const c = current();
          if (step.kind === "submit") submit(step.abortable);
          else if (step.kind === "gate") reads.shift()?.(step.open);
          else if (step.kind === "ready") c?.ready();
          else if (step.kind === "answer") c?.answer(step.ok);
          else if (step.kind === "partialCrash") {
            c?.answer(false, true);
            c?.end(1, null);
          } else if (step.kind === "crash") c?.end(null, "SIGSEGV");
          else if (step.kind === "reap") for (const k of children) k.reap();
          else if (step.kind === "fireJob") timers.fire(JOB);
          else if (step.kind === "fireIdle") timers.fire(IDLE);
          else if (step.kind === "fireExit") timers.fire(EXIT);
          else if (step.kind === "abort") jobs[step.pick % Math.max(1, jobs.length)]?.controller.abort();
          await settle();
          check(`step ${i} ${step.kind}`);
        }

        // Drain: every read of the gate answered open, every child that waits made ready and every job answered, and a
        // wait for a killed child's exit ended by its bound, until all jobs have their answer. A job's
        // answer waits for its temporary files' unlink on libuv's thread pool, which a loaded machine can hold past any
        // count of turns of the event loop (M4B-FLAKE-3). So a round that changes nothing waits on a real timer, and the
        // drain gives up after 2 seconds with no change, or after rounds no run that comes to rest needs.
        const progress = () => `${jobs.filter((j) => j.settled > 0).length} ${children.length} ${children.reduce((n, c) => n + c.sent.length + c.answered.size, 0)} ${reads.length}`;
        let stalledSince = Date.now();
        for (let round = 0; round < 10_000 && jobs.some((j) => j.settled === 0) && Date.now() - stalledSince < 2_000; round++) {
          const before = progress();
          const c = current();
          if (reads.length > 0) reads.shift()!(true);
          else if (c && !c.ended) {
            c.ready();
            c.answer(true);
          } else if (!timers.fire(JOB) && !timers.fire(EXIT)) {
            await settle();
          }
          await settle();
          check(`drain ${round}`);
          if (progress() !== before) stalledSince = Date.now();
          else await new Promise((resolve) => setTimeout(resolve, 5));
        }
        for (const [i, j] of jobs.entries()) {
          assert.equal(j.settled, 1, `job ${i} is answered once`);
          assert.ok(j.outcome === "ok" || /^(422 bad_image|503 busy|400 upload_aborted)$/.test(j.outcome ?? ""), `job ${i}: ${j.outcome}`);
        }
        // The callers delete what a success handed them, as the upload does.
        for (const j of jobs) for (const f of j.files) rmSync(f, { force: true });
        const left = readdirSync(tmp).filter((f) => !f.startsWith("input-"));
        assert.deepEqual(left, [], "no temporary file outlives its job");
        assert.equal(decoder.queue.size, 0, "the queue is empty");
        while (timers.fire(IDLE));
        for (const k of children) k.reap();
        await settle();
        assert.equal(decoder.childAlive, false, "an idle child ends, and every child told to end is gone");
        assert.equal(timers.live.size, 0, "no timer is left");
        assert.ok(children.every((c) => c.ended), "every child ended");
        await decoder.close();
      }),
      { seed, numRuns: runs ?? 300 },
    );
    // A few runs replayed by hand can miss it, but the default's 300 must end an idle child and read again.
    if ((runs ?? 300) >= 100) assert.ok(rereads > 0, "a refusal while a kept child idled ended it and read the gate again");
  });
});
