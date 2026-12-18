import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import type { ImageFacts } from "#shared/images.ts";
import { ApiError } from "./api.ts";
import { BUSY_RETRY_MS } from "./busyRetry.ts";
import { ImageAdds, type AddEnd, type ImageSource } from "./imageAdds.ts";

/*
 * The images an editor adds, over random sequences of adds, cancels,
 * answers, late answers, busy servers, waits, a tab that stops editing,
 * a close and a reopen, as StrictMode makes
 * (docs/design/m4b-images.md, sections 5.6, 5.8 and 12's Paste and drop
 * and Device copies and offline rows). The named invariants:
 *
 * - **One at a time**: no image is sent while another's request is out
 *   and unanswered, since an account holds one intake slot.
 * - **In order**: each image is first sent after every image added before
 *   it ended or was first sent.
 * - **Each ends once**: every image added is told once how it ended, and
 *   only an image that was added.
 * - **Nothing places after its end**: no image is placed after it was
 *   cancelled or the editor closed, whatever answers later, and only an
 *   answer with facts places one.
 * - **Ended requests are aborted**: an image that ended while its request
 *   was out has that request aborted.
 * - **Busy for a minute**: a busy answer is asked again after its wait for
 *   a minute from the image's first, and then refused with busy words, a
 *   wait never running past that minute by more than its 1 s floor.
 * - **At rest**: once the editor closes and every request is answered,
 *   every image has ended, no wait to ask again is left, and nothing is
 *   pending.
 */

type Op =
  | { kind: "add"; count: number }
  | { kind: "cancel"; pick: number }
  | { kind: "answer"; with: "ok" | "busy" | "refused" | "network"; retryAfter: number | null }
  | { kind: "late"; pick: number; with: "ok" | "refused" | "busy" | "network" }
  | { kind: "tick"; ms: number }
  | { kind: "stop" }
  | { kind: "close" }
  | { kind: "open" };

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("add" as const), count: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("cancel" as const), pick: fc.nat() }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("answer" as const), with: fc.constantFrom("ok" as const, "busy" as const, "busy" as const, "refused" as const, "network" as const), retryAfter: fc.option(fc.oneof(fc.integer({ min: 0, max: 30 }), fc.constant(3_600)), { nil: null }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("late" as const), pick: fc.nat(), with: fc.constantFrom("ok" as const, "refused" as const, "busy" as const, "network" as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("tick" as const), ms: fc.constantFrom(500, 2_000, 5_000, 20_000, 61_000) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("stop" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("close" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("open" as const) }) },
);

const facts = (n: number): ImageFacts => ({ id: `image-${n}`, width: 10, height: 10, phone: false, still: false });

type Sent = { id: number; signal: AbortSignal; answered: boolean; resolve: (f: ImageFacts) => void; reject: (e: unknown) => void };

/** Runs one sequence and checks every invariant after each step and at the end. */
async function run(ops: readonly Op[]): Promise<void> {
  let now = 0;
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  const sent: Sent[] = [];
  const endings = new Map<number, AddEnd[]>();
  const added: number[] = [];
  const stopped = new Set<number>();
  const firstBusy = new Map<number, number>();
  let closed = false;
  const sourceIds = new WeakMap<object, number>();
  let pendingId = 0;
  // Checks inside the queue's callbacks are kept, not thrown, since a throw there would reach the queue, not the test.
  const problems: string[] = [];
  const check = (ok: boolean, problem: string) => {
    if (!ok) problems.push(problem);
  };

  const adds = new ImageAdds({
    send: (source: ImageSource, signal: AbortSignal) =>
      new Promise<ImageFacts>((resolve, reject) => {
        const id = sourceIds.get(source)!;
        // One at a time: no other request is out and unanswered with its signal live.
        const out = sent.filter((s) => !s.answered && !s.signal.aborted);
        check(out.length === 0, `image ${id} was sent while image ${out[0]?.id} was out`);
        // In order: every image added before it has ended or was sent first.
        for (const earlier of added.filter((a) => a < id)) check(endings.has(earlier) || sent.some((s) => s.id === earlier), `image ${id} went before image ${earlier}`);
        sent.push({ id, signal, answered: false, resolve, reject });
      }),
    ended: (id, end) => {
      check(added.includes(id), `image ${id} ended but was never added`);
      const list = endings.get(id) ?? [];
      list.push(end);
      endings.set(id, list);
      check(list.length === 1, `image ${id} ended ${list.length} times`);
      if (end.kind === "placed") check(!stopped.has(id) && !closed, `image ${id} was placed after it was cancelled or closed`);
    },
    words: (err) => (err instanceof ApiError ? `words:${err.code}` : "words:other"),
    schedule: (fn, ms) => {
      const timer = { at: now + ms, run: fn, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    now: () => now,
  });

  const settle = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };

  {
    for (const o of ops) {
      switch (o.kind) {
        case "add": {
          const sources: ImageSource[] = Array.from({ length: o.count }, () => ({ kind: "file", file: new Blob(["x"]) }) as ImageSource);
          // The queue numbers its images from 1 in the order added, which the sources are matched to here.
          const expected = sources.map((source) => {
            sourceIds.set(source, ++pendingId);
            return pendingId;
          });
          added.push(...expected);
          const ids = adds.add(sources);
          assert.deepEqual(ids, expected);
          if (closed) for (const id of ids) assert.deepEqual(endings.get(id), [{ kind: "closed" }]);
          else for (const id of ids) assert.notEqual(endings.get(id)?.[0]?.kind, "closed", "an open queue, a reopened one included, takes what is added");
          break;
        }
        case "cancel": {
          const open = added.filter((id) => !endings.has(id));
          if (open.length === 0) break;
          const id = open[o.pick % open.length]!;
          stopped.add(id);
          adds.cancel(id);
          assert.deepEqual(endings.get(id), [{ kind: "cancelled" }]);
          for (const s of sent.filter((x) => x.id === id && !x.answered)) assert.ok(s.signal.aborted, "a cancelled image's request is aborted");
          break;
        }
        case "answer": {
          const out = sent.find((s) => !s.answered && !s.signal.aborted);
          if (out === undefined) break;
          out.answered = true;
          if (o.with === "ok") out.resolve(facts(out.id));
          else if (o.with === "busy") {
            firstBusy.set(out.id, firstBusy.get(out.id) ?? now);
            out.reject(new ApiError(503, "busy", o.retryAfter));
          } else if (o.with === "refused") out.reject(new ApiError(422, "bad_image", null));
          else out.reject(new ApiError(0, "network", null));
          await settle();
          const end = endings.get(out.id)?.[0];
          if (o.with === "ok") assert.equal(end?.kind, "placed");
          if (o.with === "busy") {
            // Busy for a minute: asked again within it, refused with busy words after it, and never waiting past it.
            if (now - firstBusy.get(out.id)! < BUSY_RETRY_MS) {
              assert.equal(end, undefined, "a busy answer within the minute is asked again");
              const wait = timers.filter((t) => t.live).at(-1)!;
              assert.ok(wait.at <= Math.max(now + 1_000, firstBusy.get(out.id)! + BUSY_RETRY_MS), `a wait of ${wait.at - now} ms runs past the minute`);
            } else assert.deepEqual(end, { kind: "refused", words: "words:busy" });
          }
          if (o.with === "refused") assert.deepEqual(end, { kind: "refused", words: "words:bad_image" });
          break;
        }
        case "late": {
          // An answer for a request of an image that already ended, as one that crossed a cancel.
          const old = sent.filter((s) => endings.has(s.id) && !s.answered);
          if (old.length === 0) break;
          const s = old[o.pick % old.length]!;
          s.answered = true;
          const before = JSON.stringify(endings.get(s.id));
          const liveTimers = timers.filter((t) => t.live).length;
          if (o.with === "ok") s.resolve(facts(s.id));
          else if (o.with === "busy") s.reject(new ApiError(503, "busy", 1));
          else if (o.with === "network") s.reject(new ApiError(0, "network", null));
          else s.reject(new ApiError(422, "bad_image", null));
          await settle();
          assert.equal(JSON.stringify(endings.get(s.id)), before, "a late answer changes nothing");
          assert.equal(timers.filter((t) => t.live).length, liveTimers, "a late answer sets no wait to ask again");
          break;
        }
        case "tick": {
          now += o.ms;
          for (const t of timers.filter((x) => x.live && x.at <= now)) {
            t.live = false;
            t.run();
          }
          break;
        }
        case "stop": {
          // The tab stops editing: every image on its way is refused, and nothing places later.
          const open = added.filter((id) => !endings.has(id));
          for (const id of open) stopped.add(id);
          adds.stopAll("words:stopped");
          for (const id of open) assert.deepEqual(endings.get(id), [{ kind: "refused", words: "words:stopped" }]);
          break;
        }
        case "close":
          closed = true;
          adds.close();
          break;
        case "open":
          closed = false;
          adds.open();
          break;
      }
      await settle();
      assert.deepEqual(problems, [], `after ${o.kind}`);
      // Ended requests are aborted.
      for (const s of sent) if (!s.answered && endings.has(s.id) && endings.get(s.id)![0]!.kind !== "placed") assert.ok(s.signal.aborted, `image ${s.id} ended with its request out and live`);
      assert.equal(adds.pending(), added.filter((id) => !endings.has(id)).length);
    }
    // At rest.
    closed = true;
    adds.close();
    for (const s of sent.filter((x) => !x.answered)) {
      s.answered = true;
      s.resolve(facts(s.id));
    }
    await settle();
    assert.deepEqual(problems, [], "at rest");
    for (const id of added) assert.equal(endings.get(id)?.length, 1, `image ${id} ended once`);
    assert.equal(adds.pending(), 0);
    assert.equal(timers.filter((t) => t.live).length, 0, "no wait to ask again is left");
  }
}

test("images added, cancelled, answered late, refused, met by a busy server and closed keep the queue's invariants", async () => {
  const { seed, runs } = runSettings(process.env);
  await fc.assert(fc.asyncProperty(fc.array(op, { maxLength: 40 }), (ops) => run(ops)), { seed, numRuns: runs ?? 600 });
});

test("a busy server is asked again after its Retry-After, and a minute from the first busy answer the image is refused with busy words", async () => {
  let now = 0;
  const timers: Array<{ at: number; run: () => void }> = [];
  const ends: AddEnd[] = [];
  let sends = 0;
  const adds = new ImageAdds({
    send: () => {
      sends++;
      return Promise.reject(new ApiError(503, "busy", 5));
    },
    ended: (_id, end) => ends.push(end),
    words: (err) => (err instanceof ApiError ? `words:${err.code}` : "other"),
    schedule: (fn, ms) => {
      timers.push({ at: now + ms, run: fn });
      return () => undefined;
    },
    now: () => now,
  });
  adds.add([{ kind: "file", file: new Blob(["x"]) }]);
  for (let i = 0; i < 20 && ends.length === 0; i++) {
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(adds.retrying(), ends.length === 0);
    const timer = timers.shift();
    if (timer === undefined) break;
    now = timer.at;
    timer.run();
  }
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(ends, [{ kind: "refused", words: "words:busy" }]);
  assert.equal(sends, 13, "asked at 0 and every 5 seconds to 60, then refused");
});
