import assert from "node:assert/strict";
import { test } from "node:test";
import { dayAndTimeWords, dayWords, timeWords } from "./when.ts";

test("days carry the year only when it is not this year's, and times the day only when it is not today", () => {
  const now = new Date(2026, 11, 1, 12);
  assert.equal(dayWords(new Date(2026, 11, 8, 9).toISOString(), now, "en-US"), "Dec 8");
  assert.equal(dayWords(new Date(2027, 0, 3, 9).toISOString(), now, "en-US"), "Jan 3, 2027");
  assert.equal(timeWords(new Date(2026, 11, 1, 22, 30).toISOString(), now, "en-US"), "10:30 PM");
  assert.equal(timeWords(new Date(2026, 11, 2, 9, 5).toISOString(), now, "en-US"), "Dec 2, 9:05 AM");
  assert.equal(dayAndTimeWords(new Date(2026, 11, 1, 1, 26).toISOString(), now, "en-US"), "Dec 1, 1:26 AM", "the day as well where a row of the history stands");
  assert.equal(dayAndTimeWords(new Date(2025, 11, 6, 21, 41).toISOString(), now, "en-US"), "Dec 6, 2025, 9:41 PM");
  assert.equal(dayAndTimeWords(new Date(2026, 11, 6, 21, 41).toISOString(), now, "de-DE"), "6. Dez., 21:41", "as the reader's own browser writes it");
});
