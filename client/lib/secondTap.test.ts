import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { askWords, COUNTS_AFTER_MS, RESTS_AFTER_MS, SecondTap } from "./secondTap.ts";

/** Time that moves only when a test says so. */
class FakeClock {
  now = 0;
  #due = new Map<number, { at: number; run: () => void }>();
  #next = 1;
  set = (run: () => void, ms: number): unknown => {
    this.#due.set(this.#next, { at: this.now + ms, run });
    return this.#next++;
  };
  clear = (handle: unknown): void => void this.#due.delete(handle as number);
  pass(ms: number): void {
    this.now += ms;
    for (const [id, { at, run }] of [...this.#due].sort((a, b) => a[1].at - b[1].at)) {
      if (at > this.now || !this.#due.delete(id)) continue;
      run();
    }
  }
  get waiting(): number {
    return this.#due.size;
  }
}

describe("a second tap on the same spot", () => {
  let clock: FakeClock;
  let acted: number;
  let states: boolean[];
  let keyboardOn: boolean;
  let spot: SecondTap;
  beforeEach(() => {
    clock = new FakeClock();
    acted = 0;
    states = [];
    keyboardOn = false;
    spot = new SecondTap(clock, () => acted++, (armed) => states.push(armed), () => keyboardOn);
  });

  test("the first tap only asks, and the second acts once and rests", () => {
    spot.tap();
    assert.deepEqual([acted, states], [0, [true]]);
    clock.pass(COUNTS_AFTER_MS);
    spot.tap();
    assert.deepEqual([acted, states], [1, [true, false]]);
    assert.equal(clock.waiting, 0);
    clock.pass(60_000);
    assert.equal(acted, 1);
  });

  test("a double tap is one tap, and leaves the question standing", () => {
    assert.equal(COUNTS_AFTER_MS, 500, "slow hands take most of half a second for the second tap of two");
    spot.tap();
    clock.pass(COUNTS_AFTER_MS - 1);
    spot.tap();
    spot.tap();
    assert.deepEqual([acted, states], [0, [true]]);
    clock.pass(1);
    spot.tap();
    assert.equal(acted, 1);
  });

  test("a question nobody answers rests after 10 seconds, and the next tap asks again", () => {
    assert.equal(RESTS_AFTER_MS, 10_000);
    spot.tap();
    clock.pass(RESTS_AFTER_MS - 1);
    assert.deepEqual(states, [true]);
    clock.pass(1);
    assert.deepEqual(states, [true, false]);
    spot.tap();
    assert.equal(acted, 0);
    clock.pass(COUNTS_AFTER_MS);
    spot.tap();
    assert.equal(acted, 1);
  });

  test("a question a key or a screen reader opened waits for its answer, however long that takes", () => {
    spot.tap(false);
    clock.pass(60 * 60_000);
    assert.deepEqual([acted, states], [0, [true]]);
    spot.tap(false);
    assert.deepEqual([acted, states], [1, [true, false]]);
  });

  test("a question a finger opened waits too once the keyboard is on it, and ends as the keyboard leaves", () => {
    spot.tap();
    keyboardOn = true;
    clock.pass(60 * 60_000);
    assert.deepEqual(states, [true]);
    // The control calls this as it loses the focus.
    spot.rest();
    assert.deepEqual([acted, states], [0, [true, false]]);
  });

  test("put to rest, it asks again however long the first tap is ago", () => {
    spot.tap();
    clock.pass(COUNTS_AFTER_MS);
    spot.rest();
    assert.deepEqual(states, [true, false]);
    spot.tap();
    assert.equal(acted, 0);
    spot.rest();
    spot.rest();
    assert.deepEqual(states, [true, false, true, false], "said once each time");
  });

  test("nothing runs once its control is gone", () => {
    spot.tap();
    spot.dispose();
    assert.equal(clock.waiting, 0);
    clock.pass(60_000);
    assert.deepEqual([acted, states], [0, [true]]);
  });
});

test("the question is said with what a second tap does", () => {
  assert.equal(askWords("Revoke"), "Revoke? Tap again to revoke.");
  assert.equal(askWords("Remove", "Warden of the Tarn"), "Remove? Tap again to remove Warden of the Tarn.");
  assert.equal(askWords("Remove", "Status, only you", "It can't be brought back."), "Remove? Tap again to remove Status, only you. It can't be brought back.");
});
