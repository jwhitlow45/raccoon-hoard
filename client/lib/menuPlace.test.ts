import assert from "node:assert/strict";
import { test } from "node:test";
import { menuPlace } from "./menuPlace.ts";

/** The menus at the cursor (docs/design/m3-pages.md, section 5.4). */

const SIZE = { width: 260, tallest: 280, gap: 4, margin: 16 };
const line = (top: number, left = 100) => ({ top, left, bottom: top + 24 });

test("a menu stands under the cursor's line with room for its tallest, else over it", () => {
  assert.deepEqual(menuPlace(line(100), { width: 1280, height: 800 }, SIZE), { left: 100, width: 260, maxHeight: 280, top: 128 });
  assert.deepEqual(menuPlace(line(600), { width: 1280, height: 800 }, SIZE), { left: 100, width: 260, maxHeight: 280, bottom: 204 });
});

test("it keeps its margin from both sides of the window, and narrows on a phone", () => {
  assert.equal(menuPlace(line(100, 2), { width: 1280, height: 800 }, SIZE).left, 16);
  assert.equal(menuPlace(line(100, 1270), { width: 1280, height: 800 }, SIZE).left, 1004);
  assert.deepEqual(menuPlace(line(100, 200), { width: 246, height: 800 }, SIZE), { left: 16, width: 214, maxHeight: 280, top: 128 });
});

test("a window with room for neither gives it the side with more, and never more than that room", () => {
  const low = { width: 649, height: 300 };
  assert.deepEqual(menuPlace(line(60), low, SIZE), { left: 100, width: 260, maxHeight: 212, top: 88 });
  assert.deepEqual(menuPlace(line(200), low, SIZE), { left: 100, width: 260, maxHeight: 196, bottom: 104 });
});
