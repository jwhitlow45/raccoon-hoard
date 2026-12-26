import assert from "node:assert/strict";
import { test } from "node:test";
import { barRows, leastIcon } from "./barRows.ts";

/*
 * The rows of the text bar (docs/design/m3-pages.md, D-261223-625): one
 * where the icons fit it, a mouse's a little closer together first, two that
 * look meant where they don't, and one that scrolls where they would take
 * three. The select's width is a finger's, 107 px, and a mouse's, 106.
 */

/** How many controls each row holds, as the browser lays them out by `barRows()`, or null where the row scrolls. */
function rows(room: number, icons: number, finger: boolean): number[] | null {
  const [least, style, first] = [leastIcon(finger), finger ? 107 : 106, 8];
  const way = barRows(room, { icons, first, style, least });
  if (way === "scroll") return null;
  const lines = [0];
  let left = room;
  for (let i = 0; i <= icons; i++) {
    const wide = i === 2 ? style : least;
    if (wide > left || (way === "parted" && i === first + 1)) {
      lines.push(0);
      left = room;
    }
    lines[lines.length - 1]!++;
    left -= wide;
  }
  return lines;
}

test("beside a mouse the icons stand closer before their row breaks, and a finger's keep their 44 px", () => {
  assert.deepEqual([rows(680, 13, false), rows(640, 13, false), rows(574, 13, false), rows(573, 13, false)], [[14], [14], [14], [9, 5]]);
  assert.deepEqual([rows(680, 13, true), rows(679, 13, true), rows(678, 13, true)], [[14], [14], [9, 5]]);
});

test("a row that breaks makes two that look meant, whatever the room, the icons and the pointer, and never a third", () => {
  for (const finger of [true, false])
    for (const icons of [11, 12, 13])
      for (let room = 230; room <= 700; room++) {
        const lines = rows(room, icons, finger);
        if (lines === null) continue;
        assert.ok(lines.length <= 2, `${lines.join("+")} in ${room} px`);
        assert.ok(lines.length === 1 || Math.min(...lines) >= 3, `${lines.join("+")} in ${room} px`);
        assert.equal(lines.reduce((a, b) => a + b), icons + 1);
      }
});

test("where they would take three rows they are one that scrolls, as on a 320 px phone, and a 360 px one has them all in view", () => {
  assert.deepEqual([rows(312, 13, true), rows(331, 13, true), rows(351, 13, true)], [null, null, null]);
  assert.deepEqual([rows(352, 13, true), rows(382, 13, true)], [[6, 8], [7, 7]]);
  assert.equal(rows(300, 12, true), null);
});
