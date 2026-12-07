import assert from "node:assert/strict";
import { test } from "node:test";
import { CLOSE_SHARE, FLICK_SPEED, LIFT_CLICK_MS, liftsClick, pullCloses, pullOffset, SWIPE_SLOP, swipeIntent } from "./sheetSwipe.ts";

test("a move inside the slop is still a tap, a move mostly to the left pulls the sheet, and any other move scrolls its list", () => {
  assert.equal(swipeIntent(-SWIPE_SLOP + 1, 3), null);
  assert.equal(swipeIntent(-SWIPE_SLOP, 3), "pull");
  assert.equal(swipeIntent(-30, 20), "pull");
  assert.equal(swipeIntent(-20, 30), "scroll", "mostly down is the list's");
  assert.equal(swipeIntent(30, 2), "scroll", "toward the right there is nothing to pull");
  assert.equal(swipeIntent(0, -SWIPE_SLOP), "scroll");
});

test("the sheet follows the finger to the left and never past where it opened", () => {
  assert.equal(pullOffset(-80), -80);
  assert.equal(pullOffset(40), 0);
});

test("let go past a third of its width or as a flick, the sheet closes, and otherwise it springs back", () => {
  const width = 320;
  assert.equal(pullCloses(-width * CLOSE_SHARE, 2000, width), true, "far enough, however slow");
  assert.equal(pullCloses(-width * CLOSE_SHARE + 1, 2000, width), false);
  assert.equal(pullCloses(-60, 60 / FLICK_SPEED, width), true, "a flick");
  assert.equal(pullCloses(-60, 60 / FLICK_SPEED + 10, width), false, "too slow for a flick");
  assert.equal(pullCloses(-20, 5, width), false, "a fast wobble is not a flick");
  assert.equal(pullCloses(200, 50, width), false, "a move to the right never closes it");
});

test("only the click a pull's own lift makes is held back: never a keyboard's, a mouse's or a screen reader's, and never once no pull has just let go", () => {
  const at = 5000;
  assert.equal(liftsClick({ detail: 1, pointerType: "touch", timeStamp: at + 30 }, at), true, "the lift's own click");
  assert.equal(liftsClick({ detail: 1, timeStamp: at + 30 }, at), true, "where the browser names no pointer");
  assert.equal(liftsClick({ detail: 1, pointerType: "pen", timeStamp: at + 30 }, at), true);
  assert.equal(liftsClick({ detail: 0, pointerType: "", timeStamp: at + 30 }, at), false, "Enter or Space");
  assert.equal(liftsClick({ detail: 0, timeStamp: at + 30 }, at), false, "Enter or Space where the browser names no pointer");
  assert.equal(liftsClick({ detail: 1, pointerType: "mouse", timeStamp: at + 30 }, at), false, "a mouse");
  assert.equal(liftsClick({ detail: 1, pointerType: "", timeStamp: at + 30 }, at), false, "a screen reader");
  assert.equal(liftsClick({ detail: 1, pointerType: "touch", timeStamp: at + LIFT_CLICK_MS + 1 }, at), false, "too late to be the lift's");
  assert.equal(liftsClick({ detail: 1, pointerType: "touch", timeStamp: at + 30 }, null), false, "no pull just let go");
});
