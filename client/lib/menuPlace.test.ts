import assert from "node:assert/strict";
import { test } from "node:test";
import { menuPlace } from "./menuPlace.ts";

/** The menus at the cursor (docs/design/m3-pages.md, section 5.4). */

const SIZE = { width: 260, tallest: 280, gap: 4, margin: 16 };
/** A window with all of its height in view. */
const whole = (width: number, height: number) => ({ width, height, top: 0, bottom: height });
const line = (top: number, left = 100) => ({ top, left, bottom: top + 24 });

test("a menu stands under the cursor's line with room for its tallest, else over it", () => {
  assert.deepEqual(menuPlace(line(100), whole(1280, 800), SIZE), { left: 100, width: 260, maxHeight: 280, top: 128 });
  assert.deepEqual(menuPlace(line(600), whole(1280, 800), SIZE), { left: 100, width: 260, maxHeight: 280, bottom: 204 });
});

test("it keeps its margin from both sides of the window, and narrows on a phone", () => {
  assert.equal(menuPlace(line(100, 2), whole(1280, 800), SIZE).left, 16);
  assert.equal(menuPlace(line(100, 1270), whole(1280, 800), SIZE).left, 1004);
  assert.deepEqual(menuPlace(line(100, 200), whole(246, 800), SIZE), { left: 16, width: 214, maxHeight: 280, top: 128 });
});

test("a window with room for neither gives it the side with more, and never more than that room", () => {
  const low = whole(649, 300);
  assert.deepEqual(menuPlace(line(60), low, SIZE), { left: 100, width: 260, maxHeight: 212, top: 88 });
  assert.deepEqual(menuPlace(line(200), low, SIZE), { left: 100, width: 260, maxHeight: 180, bottom: 104 }, "16 px off the window's top");
});

test("a phone's keyboard counts as the end of the window, and so does what scrolled off above", () => {
  const phone = { width: 390, height: 844, top: 0, bottom: 508 };
  assert.deepEqual(menuPlace(line(320), phone, SIZE), { left: 100, width: 260, maxHeight: 280, bottom: 528 }, "over a line that the keyboard stands close under");
  assert.deepEqual(menuPlace(line(120), phone, SIZE), { left: 100, width: 260, maxHeight: 280, top: 148 });
  assert.deepEqual(menuPlace(line(320), { ...phone, top: 100, bottom: 608 }, SIZE), { left: 100, width: 260, maxHeight: 260, top: 348 }, "200 px of the page are in view over the line but for the margin, and 260 under it");
});

test("a line out of view, under a keyboard that just came or scrolled off, leaves the menu at that end of the view", () => {
  assert.deepEqual(menuPlace(line(700), { width: 390, height: 844, top: 0, bottom: 508 }, SIZE), { left: 100, width: 260, maxHeight: 280, bottom: 340 });
  assert.deepEqual(menuPlace(line(-90), whole(1280, 800), SIZE), { left: 100, width: 260, maxHeight: 280, top: 16 }, "off the window's top by its margin there too (WORDS-09)");
  assert.deepEqual(menuPlace(line(-20), { width: 390, height: 844, top: 100, bottom: 608 }, SIZE), { left: 100, width: 260, maxHeight: 280, top: 116 });
});
