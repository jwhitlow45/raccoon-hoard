import assert from "node:assert/strict";
import { test } from "node:test";
import { linkedFromEmptyWords, linkedFromHeading, morePagesWords, unlinkedWords } from "./linkWords.ts";

/*
 * The words of links that change with what they name (docs/design/m3-pages.md,
 * sections 5.7 and 5.8, Appendix G).
 */

test("a refused link's line names its words, cut to a title's 80 characters", () => {
  assert.equal(unlinkedWords("Mira Vell"), "Mira Vell isn't available, so its link became plain text.");
  const long = "🦝".repeat(81);
  assert.equal(unlinkedWords(long), `${"🦝".repeat(79)}… isn't available, so its link became plain text.`, "cut by code points, never inside a character");
  assert.equal(unlinkedWords("🦝".repeat(80)), `${"🦝".repeat(80)} isn't available, so its link became plain text.`);
});

test("Linked from's heading counts its pages, and the line past 500 counts the rest", () => {
  assert.equal(linkedFromHeading(null), "Linked from");
  assert.equal(linkedFromHeading(0), "Linked from");
  assert.equal(linkedFromHeading(1), "Linked from 1 page");
  assert.equal(linkedFromHeading(2040), "Linked from 2,040 pages");
  assert.equal(morePagesWords(1), "and 1 more page");
  assert.equal(morePagesWords(1540), "and 1,540 more pages");
});

test("an empty Linked from says how to link the page only to a viewer who writes pages", () => {
  assert.equal(linkedFromEmptyWords(true), "No page links here yet. Type @ on another page to link this one.");
  assert.equal(linkedFromEmptyWords(false), "No page links here yet.");
});
