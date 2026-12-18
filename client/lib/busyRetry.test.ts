import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ApiError } from "./api.ts";
import { BUSY_RETRY_MS, BusyRetry, retryBusy, type BusyClock } from "./busyRetry.ts";

/*
 * Asking a busy server again (docs/design/m4b-images.md, Appendix C,
 * D-261218-13): the wait after each busy answer, the minute from the first,
 * and retryBusy(), which the cover sheet's upload and fetch go through, on
 * a clock of the test's own. client/lib/imageAdds.prop.test.ts drives the
 * editor's queue through the same waits.
 */

const busy = (retryAfter: number | null = null) => new ApiError(503, "busy", retryAfter);

describe("BusyRetry", () => {
  test("waits the answer's Retry-After, or 2 seconds, never under a second, and stops a minute after the first busy answer", () => {
    const retry = new BusyRetry();
    assert.equal(retry.wait(new ApiError(422, "bad_image", null), 0), null, "an answer that is not busy is not asked again");
    assert.equal(retry.wait(busy(), 1_000), 2_000);
    assert.equal(retry.wait(busy(5), 3_000), 5_000);
    assert.equal(retry.wait(busy(0), 8_000), 1_000, "never sooner than a second");
    assert.equal(retry.wait(busy(3_600), 11_000), BUSY_RETRY_MS - 10_000, "a Retry-After past the minute is held to what is left of it");
    assert.equal(retry.wait(busy(), 1_000 + BUSY_RETRY_MS - 500), 1_000, "at least a second, even near the minute's end");
    assert.equal(retry.wait(busy(), 1_000 + BUSY_RETRY_MS), null, "a minute after the first busy answer");
    assert.equal(retry.wait(new Error("network"), 2_000), null);
  });

  test("counts the minute from the first busy answer, not from an answer before it", () => {
    const retry = new BusyRetry();
    assert.equal(retry.wait(new ApiError(500, "internal", null), 0), null);
    assert.equal(retry.wait(busy(), 30_000), 2_000);
    assert.equal(retry.wait(busy(), 30_000 + BUSY_RETRY_MS - 1), 1_000);
  });
});

/** A clock whose sleeps pass at once, moving its time on, and which records each. */
function testClock(): BusyClock & { slept: number[]; at: number } {
  const clock = {
    at: 0,
    slept: [] as number[],
    now: () => clock.at,
    sleep: async (ms: number, signal: AbortSignal) => {
      if (signal.aborted) throw signal.reason;
      clock.slept.push(ms);
      clock.at += ms;
    },
  };
  return clock;
}

describe("retryBusy", () => {
  test("asks a busy server again until it answers", async () => {
    const clock = testClock();
    let sent = 0;
    const answer = await retryBusy(
      async () => {
        sent++;
        if (sent < 3) throw busy(sent === 1 ? null : 4);
        return "placed";
      },
      new AbortController().signal,
      clock,
    );
    assert.equal(answer, "placed");
    assert.equal(sent, 3);
    assert.deepEqual(clock.slept, [2_000, 4_000]);
  });

  test("throws the busy refusal once a minute has passed since the first, and any other refusal at once", async () => {
    const clock = testClock();
    let sent = 0;
    await assert.rejects(
      retryBusy(
        async () => {
          sent++;
          throw busy(10);
        },
        new AbortController().signal,
        clock,
      ),
      (err: unknown) => err instanceof ApiError && err.code === "busy",
    );
    assert.deepEqual(clock.slept, [10_000, 10_000, 10_000, 10_000, 10_000, 10_000]);
    assert.equal(sent, 7, "the last asked at the minute's end");

    let other = 0;
    await assert.rejects(
      retryBusy(
        async () => {
          other++;
          throw new ApiError(422, "bad_image", null);
        },
        new AbortController().signal,
        testClock(),
      ),
      (err: unknown) => err instanceof ApiError && err.code === "bad_image",
    );
    assert.equal(other, 1);
  });

  test("an abort ends a wait at once and sends nothing after it, with the real clock", async () => {
    const abort = new AbortController();
    let sent = 0;
    const started = Date.now();
    const out = retryBusy(async () => {
      sent++;
      throw busy(30);
    }, abort.signal);
    setTimeout(() => abort.abort(new Error("cancelled")), 20);
    await assert.rejects(out, { message: "cancelled" });
    assert.ok(Date.now() - started < 5_000, "the 30-second wait ended with the abort");
    assert.equal(sent, 1);
  });

  test("a refusal that lands after an abort is thrown as it is, with no wait", async () => {
    const abort = new AbortController();
    const clock = testClock();
    await assert.rejects(
      retryBusy(
        async () => {
          abort.abort();
          throw busy();
        },
        abort.signal,
        clock,
      ),
      (err: unknown) => err instanceof ApiError && err.code === "busy",
    );
    assert.deepEqual(clock.slept, []);
  });
});
