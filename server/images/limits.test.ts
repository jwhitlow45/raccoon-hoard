import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { budgetOf, countedBytes, ROW_BYTES } from "./budget.ts";
import { ImageError } from "./errors.ts";
import { DM_IMAGES_PER_HOUR, IMAGES_PER_HOUR, newImageChecks, WindowLimiter } from "./limits.ts";
import { ProcessingQueue } from "./queue.ts";
import { IntakeSlots } from "./slots.ts";

/*
 * The intake's bounds (docs/design/m4b-images.md, sections 1, 5.2 and 7):
 * slots per account, campaign and server, the hourly windows and their
 * keys, the queue's 8, and the counted bytes of an image.
 */

describe("intake slots", () => {
  test("one an account, two a campaign and four on the server, each given back once", () => {
    const slots = new IntakeSlots();
    const a = slots.acquire({ campaignId: "c1", accountId: "a1" });
    assert.equal(slots.tryAcquire({ campaignId: "c2", accountId: "a1" }), null, "an account holds one");
    const b = slots.acquire({ campaignId: "c1", accountId: "a2" });
    assert.equal(slots.tryAcquire({ campaignId: "c1", accountId: "a3" }), null, "a campaign holds two");
    const c = slots.acquire({ campaignId: "c2", accountId: "a3" });
    const d = slots.acquire({ campaignId: "c2", accountId: "a4" });
    assert.equal(slots.tryAcquire({ campaignId: "c3", accountId: "a5" }), null, "the server holds four");
    assert.throws(
      () => slots.acquire({ campaignId: "c3", accountId: "a5" }),
      (err: unknown) => err instanceof ImageError && err.status === 503 && err.code === "busy" && err.retryAfter === 2,
    );
    a();
    a();
    assert.equal(slots.inUse, 3, "a release counts once");
    const e = slots.acquire({ campaignId: "c3", accountId: "a5" });
    for (const release of [b, c, d, e]) release();
    assert.equal(slots.inUse, 0);
    assert.equal(slots.held("campaign", "c1") + slots.held("account", "a1"), 0);
  });
});

describe("the hourly limits", () => {
  test("a window counts per key, refuses at its limit with the seconds until room, and forgets after an hour", () => {
    let now = 1_000_000;
    const hourly = new WindowLimiter(3_600_000, () => now);
    const checks = newImageChecks("acct", "camp", true);
    assert.deepEqual(
      checks.map((c) => [c.key, c.limit]),
      [
        ["images:new:acct", IMAGES_PER_HOUR],
        ["images:new:dms:camp", DM_IMAGES_PER_HOUR],
      ],
    );
    for (let i = 0; i < IMAGES_PER_HOUR; i++) {
      assert.equal(hourly.retryAfter(checks), 0);
      hourly.record(checks);
      now += 1_000;
    }
    assert.equal(hourly.retryAfter(checks), 3_600 - IMAGES_PER_HOUR);
    now += 3_600_000;
    assert.equal(hourly.retryAfter(checks), 0);
  });

  test("an only-me page spends the account's count alone, so a member never meets the DMs'", () => {
    assert.deepEqual(
      newImageChecks("acct", "camp", false).map((c) => c.key),
      ["images:new:acct"],
    );
    const hourly = new WindowLimiter(3_600_000);
    for (let i = 0; i < DM_IMAGES_PER_HOUR; i++) hourly.record([{ key: "images:new:dms:camp", limit: DM_IMAGES_PER_HOUR }]);
    assert.equal(hourly.retryAfter(newImageChecks("player", "camp", false)), 0);
    assert.ok(hourly.retryAfter(newImageChecks("dm", "camp", true)) > 0);
  });
});

describe("the decode queue", () => {
  test("holds 8 counting the running job, refuses the ninth busy with Retry-After 5, and never starts a job aborted while it waits", async () => {
    const queue = new ProcessingQueue();
    const releases: Array<() => void> = [];
    const started: number[] = [];
    const job = (n: number) => () =>
      new Promise<number>((resolve) => {
        started.push(n);
        releases.push(() => resolve(n));
      });
    const aborted = new AbortController();
    const runs = Array.from({ length: 8 }, (_, n) => queue.run(job(n), n === 3 ? { signal: aborted.signal } : {}));
    const settled = Promise.allSettled(runs);
    await assert.rejects(queue.run(job(9)), (err: unknown) => err instanceof ImageError && err.status === 503 && err.retryAfter === 5);
    aborted.abort();
    for (let i = 0; i < 7; i++) {
      await new Promise((r) => setImmediate(r));
      releases.shift()?.();
    }
    const outcomes = await settled;
    assert.deepEqual(started, [0, 1, 2, 4, 5, 6, 7], "the aborted job never started");
    assert.equal(outcomes[3]!.status, "rejected");
    assert.equal(queue.size, 0);
  });
});

describe("counted bytes", () => {
  test("each file rounded up to 4 KiB, the small one too, and 1 KiB for the row", () => {
    assert.equal(countedBytes(1, null, 1), 4_096 + 4_096 + ROW_BYTES);
    assert.equal(countedBytes(4_096, 4_097, 4_095), 4_096 + 8_192 + 4_096 + ROW_BYTES);
    // Appendix A's 12 MP photo: 577,536 and 106,496 rounded, and a small file at the noise's ceiling of 24,576, 709,632
    // in all (docs/design/m4b-covers.md, section 1).
    assert.equal(countedBytes(577_000, 106_000, 24_576), 709_632);
  });

  test("a page with no owner counts in the DMs' budget, and an only-me page in its owner's", () => {
    const config = { IMAGE_BYTES_DMS: 10, IMAGE_BYTES_PER_PLAYER: 2 };
    assert.deepEqual(budgetOf(null, config), { max: 10, cap: "dms" });
    assert.deepEqual(budgetOf("someone", config), { max: 2, cap: "player" });
  });
});
