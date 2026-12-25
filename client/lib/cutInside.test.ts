import assert from "node:assert/strict";
import { test } from "node:test";
import { cutInside } from "./cutInside.ts";

/** Buttons of these widths side by side, 4 px in from the row's start, as the formatting bar has them (client/editor/FormattingBar.tsx). */
const side = (...wide: number[]) => wide.map((w, i) => ({ at: 4 + wide.slice(0, i).reduce((sum, one) => sum + one, 0), wide: w }));

/** How much of the button at the row's end shows, and how much doesn't. */
function atEnd(wide: number[], width: number): [number, number] | null {
  const apart = cutInside(side(...wide), width);
  const cut = side(...wide).map((b, i) => ({ from: b.at + i * apart, to: b.at + i * apart + b.wide })).find((b) => b.from < width && b.to > width);
  return cut === undefined ? null : [width - cut.from, cut.to - width];
}

test("a row that goes on ends in the middle of a button, whatever its width (MEMBERS-FIRST-FABLE-16)", () => {
  const bar = [44, 44, 107, ...Array.from({ length: 11 }, () => 44)];
  for (let width = 240; width <= 330; width++) {
    const [shows, hidden] = atEnd(bar, width) ?? [0, 0];
    // Whole px between the buttons leave the last a few px off its middle, or the select more of itself.
    assert.ok(shows >= 19 && hidden >= 19, `${width} px: ${shows} and ${hidden}`);
    assert.ok(cutInside(side(...bar), width) <= 15, `${width} px`);
  }
});

test("a row stands as close as it can where all of it fits, and where it ends well inside a wide button already", () => {
  assert.equal(cutInside(side(44, 44, 44), 140), 0);
  assert.equal(cutInside(side(44, 44, 44), 139), 13, "the 4 px at its end don't fit");
  assert.equal(cutInside(side(150, 150, 150), 246), 0);
  assert.equal(cutInside(side(80, 80, 80), 170), 28, "it would end 6 px into the third");
  assert.equal(cutInside(side(150, 150, 150), 160), 0, "no room after the first shows more of the second");
  assert.equal(cutInside([], 100), 0);
  // One that has no two halves, as the line between the table's buttons, never ends the row.
  assert.deepEqual(atEnd([100, 1, 100, 100], 105), null);
});
