import assert from "node:assert/strict";
import { test } from "node:test";
import { backWords, deletedForGoodWords, deleteNowWords, inTrashWords, movingWords, notInTrashWords, restoredWords, shortDayWords, trashedMeanwhileWords, trashedPageWords, trashRowWords, TRASH_WORDS } from "./trashWords.ts";

/** The trash's words (docs/design/m3-pages.md, section 5.10, Appendix G). */

const NOW = new Date(2026, 11, 2, 12);

test("a trash row says when and by whom it was deleted, and when it goes for good", () => {
  const row = { trashedAt: new Date(2026, 11, 2, 9).toISOString(), trashedBy: "Bree", purgeAt: new Date(2027, 0, 1, 9).toISOString() };
  assert.deepEqual(trashRowWords(row, NOW), ["Deleted Dec 2 by Bree", "Deleted for good Jan 1, 2027"]);
  assert.deepEqual(trashRowWords({ ...row, purgeAt: new Date(2026, 11, 31, 9).toISOString() }, NOW), ["Deleted Dec 2 by Bree", "Deleted for good Dec 31"]);
  // A deleter who left reads as a former member, never by an account the reader no longer shares a campaign with.
  assert.deepEqual(trashRowWords({ ...row, trashedBy: null, purgeAt: new Date(2026, 11, 31, 9).toISOString() }, NOW), ["Deleted Dec 2 by a former member", "Deleted for good Dec 31"]);
  assert.equal(shortDayWords(new Date(2025, 5, 3).toISOString(), NOW), "Jun 3, 2025");
});

test("the trash's steps and outcomes name the page", () => {
  assert.equal(TRASH_WORDS.intro, "Deleted pages stay here for 30 days, then they're deleted for good.");
  assert.equal(TRASH_WORDS.empty, "The trash is empty.");
  assert.equal(deleteNowWords("Saltmere"), "Delete Saltmere for good? Links to it become plain text. This can't be undone.");
  assert.equal(restoredWords("Saltmere"), "Saltmere is restored.");
  assert.equal(deletedForGoodWords("Saltmere"), "Saltmere is deleted for good.");
  assert.equal(notInTrashWords("Saltmere"), "Saltmere is no longer in the trash.");
  // Said at once after Delete page, while the page's writes and the move go, then the outcome in its place.
  assert.equal(movingWords("Saltmere"), "Moving Saltmere to the trash…");
  assert.equal(inTrashWords("Saltmere"), "Saltmere is in the trash.");
  assert.equal(backWords("Saltmere"), "Saltmere is back.");
});

test("a page in the trash says when it goes for good, and one moved there while written says who moved it", () => {
  assert.equal(trashedPageWords(new Date(2026, 11, 31, 9).toISOString(), NOW), "This page is in the trash. It's deleted for good on Dec 31.");
  assert.equal(trashedMeanwhileWords("Bree"), "Bree moved this page to the trash while you were writing. Restore it to keep your changes.");
  assert.equal(trashedMeanwhileWords(null), "A former member moved this page to the trash while you were writing. Restore it to keep your changes.");
});
