import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import type { ImageFacts } from "#shared/images.ts";
import type { CoverAnswer, PageCover } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { Covers, writeOf, type CoverWrite } from "./covers.ts";

/*
 * A page screen's cover changes over random sequences of picks, cancels,
 * saves, removals, undos, answers of every kind, late answers, the
 * connection going and coming, and the screen ending
 * (docs/design/m4b-covers.md, sections 5.1, 6 and 8). The named
 * invariants:
 *
 * - **One write at a time**: no cover write is sent while another is out
 *   and unanswered, so two taps never race each other at the server.
 * - **One upload at a time**: no picture is sent while another is on its
 *   way, since an account holds one intake slot.
 * - **Cancelled places nothing**: an upload cancelled, or out when the
 *   screen ended, has its request aborted and answers no facts, whatever
 *   lands later.
 * - **Undo sets what was removed**: every write **Undo** sends is the
 *   cover the screen showed just before the removal that left its line.
 * - **Offline sends nothing**: no write or upload is sent while the
 *   connection is down.
 * - **Each answer shown once, in order**: the page is told of a write's
 *   answer only for the write just sent, once, and never after the
 *   screen ended: what it is told is exactly the accepted answers that
 *   landed while the screen stood.
 * - **An ended screen stands still**: once `end()` runs, nothing changes
 *   what the screen shows, a late answer or a dismissal included.
 * - **At rest**: once every request is answered, nothing is busy or
 *   uploading.
 */

type Op =
  | { kind: "pick" }
  | { kind: "cancel" }
  | { kind: "uploadAnswer"; with: "ok" | "refused" | "network" }
  | { kind: "save" }
  | { kind: "remove" }
  | { kind: "undo" }
  | { kind: "writeAnswer"; with: "ok" | "refused" | "moved" | "gone" }
  | { kind: "online"; on: boolean }
  /** Another DM sets or removes the page's alias, and this screen reads it. */
  | { kind: "alias" }
  | { kind: "dismiss" }
  | { kind: "end" };

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 2, arbitrary: fc.constant({ kind: "pick" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "cancel" as const }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("uploadAnswer" as const), with: fc.constantFrom("ok" as const, "refused" as const, "network" as const) }) },
  { weight: 3, arbitrary: fc.constant({ kind: "save" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "remove" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "undo" as const }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("writeAnswer" as const), with: fc.constantFrom("ok" as const, "ok" as const, "refused" as const, "moved" as const, "gone" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("online" as const), on: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ kind: "dismiss" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "alias" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "end" as const }) },
);

type Out<T> = { resolve: (v: T) => void; reject: (e: unknown) => void; answered: boolean };
type WriteOut = Out<CoverAnswer> & { sent: CoverWrite | null; saw: boolean };
type UploadOut = Out<ImageFacts> & { signal: AbortSignal; result: Promise<ImageFacts | null>; cancelled: boolean };

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const cover = (n: number): PageCover => ({ id: `image-${n}`, width: 800, height: 600, phone: false, x: (n % 10) / 10, y: 0.5, description: `Cover ${n}` });

/** How often the runs reached each case that matters, so a generator that never reaches one fails the test. */
const reached = { writes: 0, undos: 0, undosAcross: 0, cancelledLate: 0, refusedWrites: 0, offlineRefused: 0, endedOut: 0, endedAnswers: 0, endedDismissed: 0 };

async function run(ops: readonly Op[]): Promise<void> {
  let online = true;
  let ended = false;
  let shown: PageCover | null = cover(0);
  let next = 1;
  const writes: WriteOut[] = [];
  const uploads: UploadOut[] = [];
  const told: CoverAnswer[] = [];
  /** Each accepted answer that landed while the screen stood, in order: what the page must be told, and nothing else. */
  const accepted: CoverAnswer[] = [];
  /** What the screen showed as it ended. */
  let atEnd: ReturnType<Covers["snapshot"]> | null = null;
  /** The cover shown just before each removal that left a line, in the order the removals were sent. */
  const removedBefore: PageCover[] = [];
  /** What each undo sent, in order. */
  const undos: Array<CoverWrite | null> = [];
  /** Each removal sent: the cover it removed and whether the screen showed an alias then. */
  const removals: Array<{ cover: CoverWrite; sawAlias: boolean }> = [];
  /** Whether the screen shows an alias now. */
  let alias = false;
  let pendingUpload: { signal: AbortSignal; out: Out<ImageFacts> } | null = null;

  const covers = new Covers({
    transport: {
      write: (sent, saw) => {
        assert.ok(online, "offline sends nothing");
        assert.ok(!writes.some((w) => !w.answered), "one write at a time");
        return new Promise<CoverAnswer>((resolve, reject) => writes.push({ sent, saw, resolve, reject, answered: false }));
      },
      upload: (_source, signal) => {
        assert.ok(online, "offline sends nothing");
        assert.ok(!uploads.some((u) => !u.answered && !u.cancelled), "one upload at a time");
        return new Promise<ImageFacts>((resolve, reject) => {
          pendingUpload = { signal, out: { resolve, reject, answered: false } };
        });
      },
    },
    cover: () => shown,
    sawAlias: () => alias,
    changed: (answer) => {
      assert.ok(!ended, "no answer is shown after the screen ended");
      const last = writes.at(-1);
      assert.ok(last !== undefined && last.answered, "an answer is shown only for the write just answered");
      told.push(answer);
      shown = answer.cover;
    },
    moved: () => undefined,
    stands: () => true,
    signedOut: () => undefined,
    online: () => online,
  });

  for (const o of ops) {
    switch (o.kind) {
      case "pick": {
        const result = covers.upload({ kind: "file", file: new Blob([new Uint8Array([1])], { type: "image/png" }) });
        const out = pendingUpload as { signal: AbortSignal; out: Out<ImageFacts> } | null;
        pendingUpload = null;
        if (out !== null) uploads.push({ ...out.out, signal: out.signal, result, cancelled: false });
        else assert.equal(await result, null, "a pick that sent nothing answers nothing");
        break;
      }
      case "cancel": {
        const open = uploads.find((u) => !u.answered && !u.cancelled);
        covers.cancelUpload();
        if (open) open.cancelled = true;
        break;
      }
      case "uploadAnswer": {
        // Answers the oldest upload not yet answered, cancelled ones included, so a late answer lands too.
        const u = uploads.find((x) => !x.answered);
        if (!u) break;
        u.answered = true;
        if (o.with === "ok") u.resolve({ id: `upload-${next++}`, width: 10, height: 10, phone: false, still: false });
        else u.reject(o.with === "refused" ? new ApiError(422, "bad_image", null) : new ApiError(0, "network", null));
        const facts = await u.result;
        if (u.cancelled) {
          reached.cancelledLate += 1;
          assert.equal(facts, null, "a cancelled upload places nothing");
          assert.ok(u.signal.aborted, "and its request was aborted");
        }
        if (o.with !== "ok") assert.equal(facts, null);
        break;
      }
      case "save": {
        if (!online && !covers.snapshot().busy && !ended) reached.offlineRefused += 1;
        const count = writes.length;
        // As a sheet sends what the screen showed as it opened.
        const sheetSaw: boolean = alias;
        void covers.save({ image: `image-${next}`, x: (next % 10) / 10, y: 0.25, description: `Saved ${next++}` }, sheetSaw);
        if (writes.length > count) assert.equal(writes.at(-1)!.saw, sheetSaw, "a save goes with what its sheet saw");
        break;
      }
      case "remove": {
        const before = shown;
        const busy = covers.snapshot().busy;
        const count = writes.length;
        void covers.remove();
        if (writes.length > count && before !== null && !busy) {
          removedBefore.push(before);
          assert.equal(writes.at(-1)!.saw, alias, "a removal goes with what the screen shows as it is made");
          removals.push({ cover: writeOf(before), sawAlias: alias });
        }
        break;
      }
      case "undo": {
        const count = writes.length;
        const offered = covers.snapshot().notice?.undo ?? null;
        void covers.undo();
        if (writes.length > count) {
          reached.undos += 1;
          undos.push(writes.at(-1)!.sent);
          assert.deepEqual(writes.at(-1)!.sent, offered?.cover, "Undo sends the line's cover");
          // On the face it was removed from, whatever the screen shows now (M4C3-ASTRA-09).
          assert.equal(writes.at(-1)!.saw, offered?.sawAlias, "Undo goes with what its removal saw");
          assert.ok(removals.some((r) => JSON.stringify(r) === JSON.stringify(offered)), "Undo offers a removal's cover and face");
          if (offered?.sawAlias !== alias) reached.undosAcross += 1;
        }
        break;
      }
      case "writeAnswer": {
        const w = writes.find((x) => !x.answered);
        if (!w) break;
        w.answered = true;
        reached.writes += 1;
        if (o.with !== "ok") reached.refusedWrites += 1;
        if (o.with === "ok") {
          const answer: CoverAnswer = { cover: w.sent === null ? null : { id: w.sent.image, width: 800, height: 600, phone: false, x: w.sent.x, y: w.sent.y, description: w.sent.description }, updatedAt: `t${next++}` };
          if (ended) reached.endedAnswers += 1;
          else accepted.push(answer);
          w.resolve(answer);
        } else w.reject(o.with === "refused" ? new ApiError(400, "image_refused", null, { ids: [] }) : o.with === "moved" ? new ApiError(409, "page_in_trash", null) : new ApiError(404, "not_found", null));
        break;
      }
      case "online":
        online = o.on;
        break;
      case "dismiss":
        if (atEnd !== null && (atEnd.notice !== null || atEnd.error !== null)) reached.endedDismissed += 1;
        covers.dismiss();
        break;
      case "alias":
        alias = !alias;
        break;
      case "end":
        covers.end();
        ended = true;
        atEnd ??= covers.snapshot();
        for (const u of uploads) if (!u.answered) assert.ok(u.signal.aborted, "an ended screen aborts its upload");
        if (writes.some((w) => !w.answered) || uploads.some((u) => !u.answered)) reached.endedOut += 1;
        break;
    }
    await flush();
    if (atEnd !== null) assert.equal(covers.snapshot(), atEnd, "an ended screen's state stands still");
    assert.deepEqual(told, accepted, "the page is told each accepted answer once, in order, while the screen stands");
  }

  // Every undo that went sent a cover the screen showed before some removal.
  for (const sent of undos) assert.ok(removedBefore.some((c) => sent !== null && JSON.stringify(writeOf(c)) === JSON.stringify(sent)), "Undo sets what was removed");

  // At rest: answer everything still out, and nothing is busy or uploading.
  for (const w of writes) {
    if (w.answered) continue;
    w.answered = true;
    const answer: CoverAnswer = { cover: null, updatedAt: "end" };
    if (ended) reached.endedAnswers += 1;
    else accepted.push(answer);
    w.resolve(answer);
  }
  for (const u of uploads) if (!u.answered) ((u.answered = true), u.reject(new ApiError(0, "network", null)));
  await flush();
  await flush();
  if (atEnd !== null) assert.equal(covers.snapshot(), atEnd, "late answers change nothing once the screen ended");
  assert.deepEqual(told, accepted, "and the page is told nothing of them");
  if (!ended) {
    assert.equal(covers.snapshot().busy, false, "at rest nothing is busy");
    assert.equal(covers.snapshot().uploading, false, "at rest nothing uploads");
  }
}

test("a page screen's cover changes hold their invariants over any order of picks, cancels, writes, late answers and ends", async () => {
  const { seed, runs } = runSettings(process.env);
  await fc.assert(fc.asyncProperty(fc.array(op, { maxLength: 40 }), run), { seed, numRuns: runs ?? 400 });
  for (const [what, n] of Object.entries(reached)) assert.ok(n > 0, `no run reached ${what}`);
});
