import assert from "node:assert/strict";
import { test } from "node:test";
import { DOUBLE_TAP_PX, DoubleTap } from "./doubleTap.ts";

const tap = { x: 100, y: 300 };

test("the second tap of a double tap is refused where the first one landed, for half a second after the page changed", () => {
  const taps = new DoubleTap();
  taps.pressed(tap);
  assert.equal(taps.refuses(tap, 1_000), false, "nothing has changed yet");
  taps.answered(1_000);
  assert.equal(taps.refuses(tap, 1_499), true);
  assert.equal(taps.refuses({ x: tap.x + 30, y: tap.y - 30 }, 1_100), true, "a finger lands a little off");
  assert.equal(taps.refuses(tap, 1_500), false);
  assert.equal(taps.refuses(tap, 990), true, "one made just before the answer was drawn, as in PressGuard");
});

test("a quick press elsewhere is meant, and so is one with no place, by a key, a switch or a screen reader", () => {
  const taps = new DoubleTap();
  taps.pressed(tap);
  taps.answered(1_000);
  assert.equal(taps.refuses({ x: tap.x, y: tap.y + DOUBLE_TAP_PX }, 1_100), true);
  assert.equal(taps.refuses({ x: tap.x, y: tap.y + DOUBLE_TAP_PX + 1 }, 1_100), false);
  assert.equal(taps.refuses(null, 1_100), false);
});

test("what a key brought in holds back no tap, though a finger pressed before", () => {
  const taps = new DoubleTap();
  taps.pressed(tap);
  taps.answered(1_000);
  taps.pressed(null);
  taps.answered(1_200);
  assert.equal(taps.refuses(tap, 1_250), false);
});
