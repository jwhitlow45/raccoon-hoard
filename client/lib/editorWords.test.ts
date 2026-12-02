import assert from "node:assert/strict";
import { test } from "node:test";
import { EDITOR_WORDS, haltWords } from "./editorWords.ts";

test("a refusal an edit can fix says to undo the last change, and any other says to copy the text and reload (M3C-OPUS-5)", () => {
  for (const code of ["invalid_body", "bad_request"]) assert.equal(haltWords({ kind: "refused", code, detail: {} }), EDITOR_WORDS.invalid, code);
  for (const code of ["link_refused", "cross_origin", "status_418"]) assert.equal(haltWords({ kind: "refused", code, detail: {} }), EDITOR_WORDS.reload, code);
  assert.equal(haltWords({ kind: "invalid" }), EDITOR_WORDS.invalid);
});
