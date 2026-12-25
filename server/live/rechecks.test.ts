import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Role } from "#shared/campaigns.ts";
import { Executors } from "./executor.ts";
import { Rechecks, type MemberRead } from "./rechecks.ts";
import type { Seat } from "./registry.ts";

/**
 * The timed check's own rules, with no database (docs/design/m5-coediting.md,
 * section 5.2, D-261224-4): a check whose read fails reads once more and
 * ends its seats only when that fails too, while a hold's recheck that
 * fails ends them at once, and the timer spreads the campaigns over its
 * period. What a read finds is server/live/sessions.itest.ts's.
 */

function seat(campaign: string, session: string): Seat {
  return { session, account: `a-${session}`, campaign, address: "x", ended: false, onEnded: null, role: "player", roleRead: 0 } as Seat;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rechecks over fixed seats, whose reads fail as often as `failures` says, each read's campaign and time kept. */
function rechecks(seats: Seat[], opts: { failures?: number; checkMs?: number; retryMs?: number } = {}) {
  let failures = opts.failures ?? 0;
  const reads: Array<{ campaign: string; at: number }> = [];
  const lines: string[] = [];
  const started = Date.now();
  const r = new Rechecks({
    executors: new Executors(),
    seatsOf: (campaign) => seats.filter((s) => s.campaign === campaign),
    readMember: async (_session, _account, campaign): Promise<MemberRead> => {
      reads.push({ campaign, at: Date.now() - started });
      if (failures > 0) {
        failures--;
        throw new Error("the pool had no connection");
      }
      return { turn: 1, live: true, member: { role: "player" as Role, name: "n" } };
    },
    setRole: () => undefined,
    log: { warn: (_f, msg) => lines.push(msg), error: (_f, msg) => lines.push(msg) },
    checkMs: opts.checkMs ?? 3_600_000,
    retryMs: opts.retryMs ?? 50,
  });
  return { r, reads, lines };
}

describe("a timed check whose read fails", () => {
  test("reads once more after its wait, and keeps every seat when that read answers", async () => {
    const seats = [seat("c1", "s1"), seat("c1", "s2")];
    const { r, reads, lines } = rechecks(seats, { failures: 1 });
    try {
      await r.checkNow("c1");
      assert.deepEqual(
        seats.map((s) => s.ended),
        [false, false],
        "one failed read ends nothing",
      );
      assert.deepEqual(lines, ["membership check failed, reading again"]);
      await sleep(150);
      assert.equal(reads.length, 3, "the failed read, then both seats read again");
      assert.deepEqual(
        seats.map((s) => s.ended),
        [false, false],
      );
    } finally {
      r.stop();
    }
  });

  test("ends the seats it was reading when the second read fails too", async () => {
    const seats = [seat("c1", "s1"), seat("c1", "s2")];
    const { r, lines } = rechecks(seats, { failures: 2 });
    try {
      await r.checkNow("c1");
      await sleep(150);
      assert.deepEqual(
        seats.map((s) => s.ended),
        [true, true],
      );
      assert.deepEqual(lines, ["membership check failed, reading again", "membership recheck failed"]);
    } finally {
      r.stop();
    }
  });

  test("while a hold's recheck that fails ends its seats at once", async () => {
    const seats = [seat("c1", "s1")];
    const { r, lines } = rechecks(seats, { failures: 1 });
    try {
      await r.recheck("c1", null);
      assert.equal(seats[0]!.ended, true);
      assert.deepEqual(lines, ["membership recheck failed"]);
    } finally {
      r.stop();
    }
  });
});

describe("the timer", () => {
  test("spreads the campaigns' checks over its period rather than queueing every one at once", async () => {
    const seats = [seat("c1", "s1"), seat("c2", "s2"), seat("c3", "s3")];
    const { r, reads } = rechecks(seats, { checkMs: 600 });
    try {
      for (const s of seats) r.attach({ seat: s });
      await sleep(600 + 1_000);
      const first = new Map<string, number>();
      for (const read of reads) if (!first.has(read.campaign)) first.set(read.campaign, read.at);
      const times = [...first.values()].sort((a, b) => a - b);
      assert.equal(times.length, 3);
      // At the tick, then a third and two thirds of the period after it.
      assert.ok(times[1]! - times[0]! >= 150, `spread: ${times.join(", ")}`);
      assert.ok(times[2]! - times[1]! >= 150, `spread: ${times.join(", ")}`);
    } finally {
      r.stop();
    }
  });
});
