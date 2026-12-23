import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type Box, stepScroll } from "./stepScroll.ts";

const box = (left: number, top: number, width: number, height = 44): Box => ({ left, top, right: left + width, bottom: top + height });
const view = { top: 0, bottom: 800 };

/** A step 160 px tall under a button at `top`, with its red button at the left of its last line. */
function under(top: number, opener: Box = box(16, top, 160)) {
  const step = box(16, top + 52, 358, 160);
  return { opener, step, controls: [box(33, step.bottom - 60, 120), box(170, step.bottom - 60, 70)], view, room: 1_000 };
}

describe("how far the page scrolls for a step", () => {
  test("not at all while the step is in view", () => {
    assert.equal(stepScroll(under(300)), 0);
    assert.equal(stepScroll(under(800 - 16 - 52 - 160)), 0);
  });

  test("until all of the step is in view, where that leaves the finger on none of its controls", () => {
    const at = under(700, box(300, 700, 74));
    assert.equal(stepScroll(at), at.step.bottom + 16 - 800);
  });

  test("the finger that opened it never finds a control of the step", () => {
    for (let top = 560; top <= 756; top++) {
      for (const room of [0, 40, 90, 140, 1_000]) {
        const at = { ...under(top), room };
        const by = stepScroll(at);
        assert.ok(by >= 0 && by <= room, `${by} of ${room}`);
        for (const c of at.controls) {
          const apart = c.bottom - by <= at.opener.top - 4 || c.top - by >= at.opener.bottom + 4 || c.left >= at.opener.right + 4;
          assert.ok(apart, `opened at ${top} with ${room} px to scroll`);
        }
        assert.ok(at.step.bottom - by >= at.opener.bottom, "nor what stands after the step");
      }
    }
  });

  test("a step at the window's edge shows its question, though not all of it", () => {
    const at = under(740);
    const by = stepScroll(at);
    assert.ok(by > 0);
    assert.ok(at.step.top + 24 - by < view.bottom - 60, "its first line is well inside");
  });

  test("a step taller than the window starts at its top", () => {
    assert.equal(stepScroll({ opener: box(16, 200, 100), step: box(16, 252, 358, 900), controls: [], view, room: 5_000 }), 252);
  });
});
