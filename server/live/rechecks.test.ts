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
 * fails ends them at once, and each campaign's own timer checks it within
 * a period of its first socket and of its last check's start. What a read
 * finds is server/live/sessions.itest.ts's.
 */

function seat(campaign: string, session: string): Seat {
  return { session, account: `a-${session}`, campaign, address: "x", ended: false, onEnded: null, role: "player", roleRead: 0 } as Seat;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rechecks over fixed seats, whose reads fail as often as `failures` says and take `readMs`, each read's campaign and start kept. */
function rechecks(seats: Seat[], opts: { failures?: number; checkMs?: number; retryMs?: number; readMs?: (campaign: string) => number } = {}) {
  let failures = opts.failures ?? 0;
  const reads: Array<{ campaign: string; at: number }> = [];
  const lines: string[] = [];
  const unloaded: Array<[string, string | null]> = [];
  const started = Date.now();
  const r = new Rechecks({
    executors: new Executors(),
    seatsOf: (campaign) => seats.filter((s) => s.campaign === campaign),
    // No page is open in these tests, whose sockets only keep their campaigns checked.
    pages: { recheck: async () => undefined, drop: () => 0, unload: (campaign, page) => unloaded.push([campaign, page]) },
    readMember: async (_session, _account, campaign): Promise<MemberRead> => {
      reads.push({ campaign, at: Date.now() - started });
      await sleep(opts.readMs?.(campaign) ?? 0);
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
  return { r, reads, lines, unloaded };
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
    const { r, lines, unloaded } = rechecks(seats, { failures: 2 });
    try {
      await r.checkNow("c1");
      assert.deepEqual(unloaded, [], "a first failed read keeps the rooms");
      await sleep(150);
      assert.deepEqual(
        seats.map((s) => s.ended),
        [true, true],
      );
      assert.deepEqual(lines, ["membership check failed, reading again", "membership recheck failed"]);
      assert.deepEqual(unloaded, [["c1", null]], "and the second unloads the campaign's rooms");
    } finally {
      r.stop();
    }
  });

  test("sets no second read once the server stopped", async () => {
    const seats = [seat("c1", "s1")];
    const { r, reads } = rechecks(seats, { failures: 2 });
    r.stop();
    await r.checkNow("c1");
    await sleep(150);
    assert.equal(reads.length, 1, "the failed read alone");
  });

  test("while a hold's recheck that fails ends its seats at once and unloads the campaign's rooms, which the write may have left stale (ROOMS-OPUS-2)", async () => {
    const seats = [seat("c1", "s1")];
    const { r, lines, unloaded } = rechecks(seats, { failures: 1 });
    try {
      await r.recheck("c1", null);
      assert.equal(seats[0]!.ended, true);
      assert.deepEqual(lines, ["membership recheck failed"]);
      assert.deepEqual(unloaded, [["c1", null]]);
    } finally {
      r.stop();
    }
  });

  test("and a campaign hold whose outcome stayed unknown unloads the campaign's rooms with no read, as a page hold's takes its page's (ROOMS-OPUS-2)", async () => {
    const seats = [seat("c1", "s1")];
    const { r, reads, unloaded } = rechecks(seats);
    try {
      await r.recheck("c1", null, "unknown");
      assert.equal(seats[0]!.ended, true);
      assert.equal(reads.length, 0);
      assert.deepEqual(unloaded, [["c1", null]]);
    } finally {
      r.stop();
    }
  });

  test("while a page hold's recheck that fails ends at once only the sockets that hold its page", async () => {
    const seats = [seat("c1", "s1"), seat("c1", "s2")];
    const lines: string[] = [];
    const unloaded: Array<[string, string | null]> = [];
    const r = new Rechecks({
      executors: new Executors(),
      seatsOf: (campaign) => seats.filter((s) => s.campaign === campaign),
      pages: {
        recheck: () => Promise.reject(new Error("the pool had no connection")),
        drop: () => 0,
        unload: (campaign, page) => unloaded.push([campaign, page]),
      },
      readMember: async (): Promise<MemberRead> => ({ turn: 1, live: true, member: { role: "player" as Role, name: "n" } }),
      setRole: () => undefined,
      log: { warn: (_f, msg) => lines.push(msg), error: (_f, msg) => lines.push(msg) },
      checkMs: 3_600_000,
    });
    try {
      r.attach({ seat: seats[0]!, closing: false, pages: new Set(["p1"]) });
      r.attach({ seat: seats[1]!, closing: false, pages: new Set(["p2"]) });
      await r.recheck("c1", "p1");
      assert.deepEqual(
        seats.map((s) => s.ended),
        [true, false],
      );
      assert.deepEqual(lines, ["membership recheck failed"]);
      assert.deepEqual(unloaded, [["c1", "p1"]], "the page's room goes, which the write may have left stale");
    } finally {
      r.stop();
    }
  });
});

describe("each campaign's timer", () => {
  const P = 400;
  // What a loaded machine's timers and the executor's turn may add to a period.
  const MARGIN = 150;

  test("checks it within a period of its first socket and of its last check's start, while campaigns come and go and one read outlasts its share", async () => {
    const seats = ["c1", "c2", "c3", "c4", "c5", "c6"].map((c) => seat(c, `s-${c}`));
    const of = (c: string) => seats.find((s) => s.campaign === c)!;
    // Longer than a sixth of the period, the share a spread over one tick for every campaign would give it.
    const { r, reads } = rechecks(seats, { checkMs: P, readMs: (c) => (c === "c3" ? 0.6 * P : 0) });
    const started = Date.now();
    const now = () => Date.now() - started;
    const open = new Map<string, { seat: Seat; closing: false; pages: Set<string> }>();
    const spans: Array<{ campaign: string; from: number; to: number | null }> = [];
    const attach = (c: string) => {
      const s = { seat: of(c), closing: false as const, pages: new Set<string>() };
      open.set(c, s);
      r.attach(s);
      spans.push({ campaign: c, from: now(), to: null });
    };
    const detach = (c: string) => {
      r.detach(open.get(c)!);
      open.delete(c);
      spans.findLast((span) => span.campaign === c)!.to = now();
    };
    const at = async (ms: number) => sleep(Math.max(0, ms - now()));
    try {
      for (const c of ["c1", "c2", "c3"]) attach(c);
      await at(0.4 * P);
      attach("c4");
      await at(1.3 * P);
      attach("c5");
      await at(1.7 * P);
      detach("c2");
      await at(2.2 * P);
      detach("c4");
      await at(2.5 * P);
      attach("c2");
      await at(2.9 * P);
      attach("c6");
      await at(5 * P);
      for (const c of [...open.keys()]) detach(c);
      const closedAt = now();
      await sleep(1.5 * P);

      for (const span of spans) {
        const to = span.to!;
        const times = reads.filter((read) => read.campaign === span.campaign && read.at >= span.from && read.at <= to).map((read) => read.at);
        const marks = [span.from, ...times, to];
        for (let i = 1; i < marks.length; i++) {
          assert.ok(marks[i]! - marks[i - 1]! <= P + MARGIN, `${span.campaign} from ${span.from} to ${to}: a gap past a period in ${marks.join(", ")}`);
        }
      }
      // A campaign's last socket takes its timer, so nothing starts once every socket closed.
      assert.deepEqual(
        reads.filter((read) => read.at > closedAt + 20),
        [],
      );
    } finally {
      r.stop();
    }
  });

  test("starts a check that came due while the last one still ran right after it", async () => {
    const seats = [seat("c1", "s1")];
    const readMs = 1.5 * P;
    const { r, reads } = rechecks(seats, { checkMs: P, readMs: () => readMs });
    const s = { seat: seats[0]!, closing: false as const, pages: new Set<string>() };
    try {
      r.attach(s);
      await sleep(P + 3 * readMs);
      const times = reads.map((read) => read.at);
      assert.ok(times.length >= 3, `reads at ${times.join(", ")}`);
      for (let i = 1; i < times.length; i++) {
        const gap = times[i]! - times[i - 1]!;
        assert.ok(gap >= readMs - 20 && gap <= readMs + MARGIN, `each check starts as the last one ends: ${times.join(", ")}`);
      }
    } finally {
      r.detach(s);
      r.stop();
    }
  });
});
