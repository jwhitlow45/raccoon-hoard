import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "./api.ts";
import { pageRefusal } from "./pageWords.ts";
import { valueRefusal } from "./valueRefusal.ts";
import { valueWords } from "./valueWords.ts";

/* A refused write of a value only some read, in words (docs/design/m4-audiences.md, section 5.10, Appendix C). */

test("a removal the free-disk floor stops says the value isn't removed, as the floor's other refusals word it, and a value it stops from being written says the change isn't saved", () => {
  const full = new ApiError(507, "storage_full", null);
  assert.equal(valueRefusal(full, null), valueWords.notRemovedShortOfSpace);
  assert.equal(valueRefusal(full, "dead"), "The server is short of space, so this change isn't saved. Try again later.");
});

test("a value the server refuses as too long says so with the field's limit, as the page-wide field's check does, and one it cannot hold says which characters to use", () => {
  const refused = (key: string) => new ApiError(400, "invalid_body", null, { field: `trueValues.${key}` });
  assert.equal(valueRefusal(refused("class"), "x".repeat(201)), "Use at most 200 characters.");
  assert.equal(valueRefusal(refused("class"), "Two\nlines"), "Use letters, numbers, spaces, punctuation and symbols only, on one line.");
  // A value refused for anything its text does not explain keeps the page's own words.
  assert.equal(valueRefusal(refused("status"), "unknown"), pageRefusal(refused("status"), { change: true }));
});

test("another hide running in the campaign, or a server with no database connection free, names neither cause (M4C3-ASTRA-03, WAITING-OPUS-3)", () => {
  assert.equal(valueRefusal(new ApiError(429, "busy", 2), "dead"), "This can't be saved right now. Try again in a moment.");
});
