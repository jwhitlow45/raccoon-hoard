import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { inPlace, movedPlaces, PRESS_AGAIN_MS, PressGuard, rowsMoved, SteeredPresses } from "./pressAgain.ts";

describe("a press just after a list's rows changed", () => {
  test("does nothing for as long as a double tap takes, and counts from then on", () => {
    const guard = new PressGuard();
    assert.equal(guard.refuses("list", 1000), false, "nothing has changed yet");
    guard.moved("list", 1000);
    assert.equal(guard.refuses("list", 1000), true);
    assert.equal(guard.refuses("list", 1000 + PRESS_AGAIN_MS - 1), true);
    assert.equal(guard.refuses("list", 1000 + PRESS_AGAIN_MS), false);
  });

  test("is judged by when the finger made it, so one a slow page runs late still does nothing", () => {
    const guard = new PressGuard();
    // The rows changed at 1650 on a page that was busy, and the tap waiting behind it was made at 1200.
    guard.moved("list", 1650);
    assert.equal(guard.refuses("list", 1200), true);
  });

  test("counts from the change and not from the tap, so an answer that took a second still has its moment", () => {
    const guard = new PressGuard();
    const tap = 1000;
    guard.moved("list", tap + 1000);
    assert.equal(guard.refuses("list", tap + 1000 + 250), true);
  });

  test("a later change starts the moment again", () => {
    const guard = new PressGuard();
    guard.moved("list", 1000);
    guard.moved("list", 1300);
    assert.equal(guard.refuses("list", 1000 + PRESS_AGAIN_MS), true);
    assert.equal(guard.refuses("list", 1300 + PRESS_AGAIN_MS), false);
  });

  test("each place has its own moment, and a place that has gone is forgotten", () => {
    const guard = new PressGuard<number>();
    guard.moved(1, 1000);
    assert.equal(guard.refuses(1, 1100), true);
    assert.equal(guard.refuses(2, 1100), false);
    guard.keepOnly(new Set([2]));
    assert.equal(guard.refuses(1, 1100), false);
  });
});

describe("presses by keys", () => {
  const BY_KEYS = 0;
  const BY_FINGER = 1;

  test("Enter, Tab, Enter: the second was steered to its control", () => {
    const presses = new SteeredPresses();
    assert.equal(presses.press(BY_KEYS), true, "the first is always meant");
    presses.key("Enter");
    presses.key("Tab");
    presses.key("Enter");
    assert.equal(presses.press(BY_KEYS), true);
  });

  test("Enter, Enter: the second was not, nor with a modifier held or by Space", () => {
    const presses = new SteeredPresses();
    presses.press(BY_KEYS);
    for (const key of ["Enter", " ", "Shift", "Control", "Alt", "Meta"]) presses.key(key);
    assert.equal(presses.press(BY_KEYS), false);
    assert.equal(presses.press(BY_KEYS), false, "nor is a third");
  });

  test("a finger's press is never steered, whatever keys came before it, and a key after it steers the next", () => {
    const presses = new SteeredPresses();
    presses.key("Tab");
    assert.equal(presses.press(BY_FINGER), false);
    assert.equal(presses.press(BY_KEYS), false);
    presses.key("ArrowDown");
    assert.equal(presses.press(BY_KEYS), true);
  });

  test("the first in a sheet that a key opened is that key again, until Tab or an arrow goes somewhere in it", () => {
    const presses = new SteeredPresses();
    // Tab goes to the button that opens it.
    presses.key("Tab");
    presses.key("Enter");
    presses.cameUp();
    presses.key("Enter");
    assert.equal(presses.press(BY_KEYS), false);
    presses.key("Tab");
    assert.equal(presses.press(BY_KEYS), true);
  });
});

describe("whether a list's rows moved", () => {
  test("they did where one left, came before another, or holds another control", () => {
    assert.equal(rowsMoved(["a", "b"], ["b"]), true);
    assert.equal(rowsMoved(["a", "b"], ["c", "a", "b"]), true);
    assert.equal(rowsMoved(["a", "b"], ["a shown", "b"]), true);
    assert.equal(rowsMoved(["a", "b"], ["a"]), true, "what stood under the last row came up");
  });

  test("they did not where the list is the same, is drawn for the first time, or has a new row at its end", () => {
    assert.equal(rowsMoved(["a", "b"], ["a", "b"]), false);
    assert.equal(rowsMoved([], ["a", "b"]), false);
    assert.equal(rowsMoved(["a", "b"], ["a", "b", "c"]), false);
  });

  test("a row that comes in over the others moves them, as only the order they are drawn in shows", () => {
    // The newest first, as the invites are drawn, where the newest one's id sorts last.
    const was = [{ id: "a", made: 2 }, { id: "b", made: 1 }];
    const now = [...was, { id: "c", made: 3 }];
    const drawn = (rows: typeof was) => [...rows].sort((a, b) => b.made - a.made).map((row) => row.id);
    const stored = (rows: typeof was) => rows.map((row) => row.id);
    assert.equal(rowsMoved(drawn(was), drawn(now)), true);
    assert.equal(rowsMoved(stored(was), stored(now)), false);
  });
});

describe("whether the rows of a list that hangs from its top moved", () => {
  test("they did not where the last ones left, so the one above can be pressed at once", () => {
    assert.equal(rowsMoved(["a", "b", "c"], ["a", "b"], true), false);
    assert.equal(rowsMoved(["a"], [], true), false);
  });

  test("they did where one before them left or changed", () => {
    assert.equal(rowsMoved(["a", "b", "c"], ["b", "c"], true), true);
    assert.equal(rowsMoved(["a", "b", "c"], ["a", "c"], true), true);
    assert.equal(rowsMoved(["a", "b"], ["a shown"], true), true);
  });
});

describe("which boxes moved", () => {
  const at = (top: number, left = 0) => ({ top, left });
  test("those that stand elsewhere now, and not one left where it was or one that comes with none leaving", () => {
    const was = new Map([
      ["a", at(10)],
      ["b", at(70)],
    ]);
    const now = new Map([
      ["a", at(10.2)],
      ["b", at(130)],
      ["c", at(70)],
    ]);
    assert.deepEqual(movedPlaces(was, now), ["b"]);
  });

  test("one that waited takes the place of the one that left", () => {
    assert.deepEqual(movedPlaces(new Map([["a", at(10)]]), new Map([["b", at(10)]])), ["b"]);
  });

  test("a move to the side counts too", () => {
    assert.deepEqual(movedPlaces(new Map([["a", at(10, 0)]]), new Map([["a", at(10, 24)]])), ["a"]);
  });
});

describe("rows in their places", () => {
  test("a row that would lead the list now stays where it was", () => {
    assert.deepEqual(inPlace(["a", "b", "c"], ["b", "a", "c"]), ["a", "b", "c"]);
  });

  test("a row that has gone leaves, and a new one goes to the end", () => {
    assert.deepEqual(inPlace(["a", "b", "c"], ["d", "a", "c"]), ["a", "c", "d"]);
  });

  test("the first drawing takes the list as it is, each row once", () => {
    assert.deepEqual(inPlace([], ["b", "a", "b"]), ["b", "a"]);
  });
});
