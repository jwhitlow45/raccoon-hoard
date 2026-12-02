import assert from "node:assert/strict";
import { test } from "node:test";
import { InviteRefresh, onShown, SENT_FAST_MS, SENT_POLL_MS, SENT_SLOW_POLL_MS, SENT_WAIT_MS, type Clock } from "./inviteRefresh.ts";

/** Members' invite list after a send (docs/design/m2-campaigns.md, section 5.4), on a clock the test moves. */

class FakeClock implements Clock {
  time = 0;
  #timers: Array<{ at: number; fn: () => void; handle: number }> = [];
  #next = 0;
  setTimeout(fn: () => void, ms: number): unknown {
    const handle = ++this.#next;
    this.#timers.push({ at: this.time + ms, fn, handle });
    return handle;
  }
  clearTimeout(handle: unknown): void {
    this.#timers = this.#timers.filter((t) => t.handle !== handle);
  }
  /** Moves time on by `ms`, running each timer as its moment comes. */
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      const due = this.#timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.#timers = this.#timers.filter((t) => t !== due);
      this.time = due.at;
      due.fn();
    }
    this.time = end;
  }
  get pending(): number {
    return this.#timers.length;
  }
}

/** A refresh on a page that is on show, with the times since the test began at which it asked. */
function setup() {
  const clock = new FakeClock();
  const asks: number[] = [];
  const refresh = new InviteRefresh(() => asks.push(clock.time), clock);
  refresh.start();
  return { clock, refresh, asks, loads: () => asks.length };
}

/** The times a send at `at` asks, by the rule: at once, every 3 seconds up to 30, then every 10 up to 2 minutes. */
function plan(at: number): number[] {
  const times = [at];
  for (let t = SENT_POLL_MS; t <= SENT_FAST_MS; t += SENT_POLL_MS) times.push(at + t);
  for (let t = SENT_FAST_MS + SENT_SLOW_POLL_MS; t <= SENT_WAIT_MS; t += SENT_SLOW_POLL_MS) times.push(at + t);
  return times;
}

test("a send asks at once, every 3 seconds for the first 30 seconds, then every 10 seconds", () => {
  const { clock, refresh, asks } = setup();
  refresh.sent();
  clock.advance(SENT_POLL_MS - 1);
  assert.deepEqual(asks, [0]);
  clock.advance(1);
  assert.deepEqual(asks, [0, 3_000]);
  clock.advance(SENT_FAST_MS - SENT_POLL_MS);
  assert.deepEqual(asks, [0, 3_000, 6_000, 9_000, 12_000, 15_000, 18_000, 21_000, 24_000, 27_000, 30_000]);
  clock.advance(SENT_SLOW_POLL_MS - 1);
  assert.equal(asks.length, 11, "no ask 3 seconds after the first 30");
  clock.advance(1);
  assert.equal(asks.at(-1), 40_000);
  clock.advance(SENT_SLOW_POLL_MS * 2);
  assert.deepEqual(asks.slice(11), [40_000, 50_000, 60_000]);
});

test("the asking ends 2 minutes after the send, 20 asks in all, whatever the lists held", () => {
  const { clock, refresh, asks } = setup();
  refresh.sent();
  clock.advance(SENT_WAIT_MS);
  assert.deepEqual(asks, plan(0));
  assert.equal(asks.length, 20);
  assert.equal(clock.pending, 0, "nothing is planned past the 2 minutes");
  clock.advance(SENT_WAIT_MS);
  assert.equal(asks.length, 20);
});

test("two sends before either invite is made ask until 2 minutes after the second, so the second's invite shows even once the first's has", () => {
  const { clock, refresh, asks } = setup();
  refresh.sent();
  clock.advance(5_000);
  refresh.sent();
  // The first send's invite shows in the list the page asks for here, and the second's is made 90 seconds later still.
  clock.advance(SENT_WAIT_MS);
  assert.deepEqual(asks, [0, 3_000, ...plan(5_000)]);
  assert.ok(asks.some((t) => t >= 5_000 + 90_000), "still asking when the second invite is made");
  clock.advance(SENT_WAIT_MS);
  assert.equal(asks.at(-1), 5_000 + SENT_WAIT_MS);
});

test("a newer send in the slower asking starts it again at 3 seconds", () => {
  const { clock, refresh, asks } = setup();
  refresh.sent();
  clock.advance(65_000);
  assert.equal(asks.at(-1), 60_000);
  refresh.sent();
  clock.advance(SENT_WAIT_MS * 2);
  assert.deepEqual(asks, [...plan(0).filter((t) => t <= 60_000), ...plan(65_000)]);
});

test("two sends in a row ask once at each send and keep one timer", () => {
  const { clock, refresh, loads } = setup();
  refresh.sent();
  refresh.sent();
  assert.equal(loads(), 2);
  assert.equal(clock.pending, 1);
  clock.advance(SENT_POLL_MS);
  assert.equal(loads(), 3);
});

test("leaving the page stops the asking, and a send answered after that asks nothing until the page is on show again", () => {
  const { clock, refresh, loads } = setup();
  refresh.sent();
  refresh.stop();
  clock.advance(SENT_WAIT_MS);
  assert.equal(loads(), 1);
  assert.equal(clock.pending, 0);
  // The send's answer, which came after the page left.
  refresh.sent();
  clock.advance(SENT_WAIT_MS);
  assert.equal(loads(), 1);
  assert.equal(clock.pending, 0);
  refresh.start();
  refresh.sent();
  assert.equal(loads(), 2);
});

test("a send before the page is on show asks nothing", () => {
  const clock = new FakeClock();
  let loads = 0;
  const refresh = new InviteRefresh(() => loads++, clock);
  refresh.sent();
  clock.advance(SENT_WAIT_MS);
  assert.equal(loads, 0);
  assert.equal(clock.pending, 0);
});

test("only the newest request's answer counts, so an older list that answers late is dropped", () => {
  const { refresh } = setup();
  const first = refresh.ask();
  const second = refresh.ask();
  assert.equal(refresh.isLatest(second), true);
  assert.equal(refresh.isLatest(first), false, "the older answer, arriving after the newer one, is dropped");
  const third = refresh.ask();
  assert.equal(refresh.isLatest(second), false);
  assert.equal(refresh.isLatest(third), true);
});

test("the list is asked for again each time the tab is shown, and not while it is hidden", () => {
  let loads = 0;
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const stop = onShown(doc as unknown as Document, () => loads++);
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(loads, 0);
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(loads, 1);
  stop();
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(loads, 1);
});
