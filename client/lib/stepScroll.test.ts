import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type Box, stepScroll } from "./stepScroll.ts";

const box = (left: number, top: number, width: number, height = 44): Box => ({ left, top, right: left + width, bottom: top + height });
const view = { top: 0, bottom: 800 };

/** A step 160 px tall under a button at `top`, with its red button at the left of its last line. */
function under(top: number, finger: Box = box(16, top, 160)) {
  const step = box(16, top + 52, 358, 160);
  return { finger, step, controls: [box(33, step.bottom - 60, 120), box(170, step.bottom - 60, 70)], after: [box(33, step.bottom + 24, 120), box(33, step.bottom + 80, 326)], view, room: 1_000, back: 1_000 };
}

/** The controls that stay clear of the finger once the page has scrolled `by`. */
const apart = (at: ReturnType<typeof under>, by: number) => at.controls.filter((c) => c.bottom - by <= at.finger.top - 4 || c.top - by >= at.finger.bottom + 4 || c.left >= at.finger.right + 4 || c.right <= at.finger.left - 4);
const inView = (at: ReturnType<typeof under>, by: number) => at.controls.every((c) => c.bottom - by <= view.bottom && c.top - by >= view.top);

describe("how far the page scrolls for a step", () => {
  test("not at all while the step is in view", () => {
    assert.deepEqual(stepScroll(under(300)), { by: 0, under: 0, end: 0 });
    assert.deepEqual(stepScroll(under(800 - 16 - 52 - 160)), { by: 0, under: 0, end: 0 });
  });

  test("until all of the step is in view, where that leaves the finger on none of its controls", () => {
    const at = under(700, box(300, 700, 74));
    assert.deepEqual(stepScroll(at), { by: at.step.bottom + 16 - 800, under: 0, end: 0 });
  });

  test("the finger that opened it never finds a control of the step, and each control shows, where the page ends too", () => {
    for (let top = 560; top <= 756; top++) {
      for (const room of [0, 40, 90, 140, 1_000]) {
        const at = { ...under(top), room };
        const shown = stepScroll(at);
        const where = `opened at ${top} with ${room} px to scroll: ${JSON.stringify(shown)}`;
        assert.ok(shown.by >= 0 && shown.by <= room + shown.under + shown.end, where);
        assert.equal(apart(at, shown.by).length, 2, where);
        assert.ok(inView(at, shown.by), where);
        for (const c of at.after) assert.ok(c.top - shown.by + shown.under >= at.finger.bottom + 4 || c.bottom - shown.by + shown.under <= at.finger.top - 4, `nor what stands after the step, ${where}`);
      }
    }
  });

  test("a control never ends flush with the window's edge while the page can show the whole step (MEMBERS-FIRST-FABLE-6)", () => {
    // A question with a field, whose label is as wide as the column and so beside the finger, over the red button at its right end.
    for (let top = 460; top <= 756; top++) {
      const step = box(16, top + 52, 640, 240);
      const label = box(33, step.top + 90, 606, 20);
      const act = box(480, step.bottom - 60, 160);
      const { by } = stepScroll({ finger: box(520, top, 136), step, controls: [label, box(33, label.bottom + 4, 606), act], after: [], view, room: 1_000, back: 1_000 });
      assert.ok(act.bottom + 16 - by <= view.bottom, `opened at ${top}, scrolled by ${by}: the button ends ${view.bottom - act.bottom + by} px over the edge`);
      assert.ok(step.top - by >= view.top, `opened at ${top}: the question's first line`);
    }
  });

  test("it takes no room of its own where the finger stays on the step, and none at the page's end where the page has more to scroll", () => {
    for (let top = 300; top <= 640; top++) {
      assert.deepEqual([stepScroll(under(top)).under, stepScroll(under(top)).end], [0, 0], `opened at ${top}`);
      // What the page lacks to scroll stands after its last card, not in the step's own (MEMBERS-FIRST-FABLE-18).
      const last = stepScroll({ ...under(top), room: 0 });
      assert.deepEqual([last.under, last.end], [0, last.by], `opened last on its page at ${top}`);
    }
  });

  test("it takes no room under itself where nothing that follows comes under the finger, and no more than that needs (WORDS-FABLE-20)", () => {
    let held = 0;
    for (let top = 560; top <= 756; top++) {
      const at = under(top);
      assert.equal(stepScroll({ ...at, after: [] }).under, 0, `last in its card, opened at ${top}`);
      assert.equal(stepScroll({ ...at, after: [box(300, at.step.bottom + 24, 74)] }).under, 0, `with a control beside the finger's column, opened at ${top}`);
      const { by, under: room } = stepScroll(at);
      if (room === 0) continue;
      held++;
      assert.ok(at.after.some((c) => Math.abs(c.top - by + room - (at.finger.bottom + 4)) < 0.01), `opened at ${top}, ${room} px hold a control right under the finger`);
    }
    assert.ok(held > 0);
  });

  test("a step at the window's edge shows its question, though not all of it", () => {
    const small = { top: 0, bottom: 240 };
    const at = { ...under(190), view: small };
    const { by } = stepScroll(at);
    assert.ok(by > 0);
    assert.ok(at.step.top - by >= 0, "its first line stays in sight");
    assert.ok(at.step.top + 24 - by < small.bottom - 60, "and is well inside");
    assert.equal(apart(at, by).length, 2);
  });

  test("a step taller than the window starts at its top", () => {
    assert.deepEqual(stepScroll({ finger: box(16, 200, 100), step: box(16, 252, 358, 900), controls: [], after: [], view, room: 5_000, back: 0 }), { by: 252, under: 0, end: 0 });
  });

  test("where the finger is on a menu's line and not on what the step stands under, the step makes way for it too", () => {
    for (let line = 300; line <= 620; line += 5) {
      const at = under(300, box(40, line, 180));
      const { by } = stepScroll(at);
      assert.equal(apart(at, by).length, 2, `the line at ${line}, scrolled by ${by}`);
      assert.ok(inView(at, by), `the line at ${line}, scrolled by ${by}`);
    }
  });
});
