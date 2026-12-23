import assert from "node:assert/strict";
import { test } from "node:test";
import { EDIT_FIXES } from "./autosave.ts";
import { NOT_STORED, provesNothing } from "./saveOutcome.ts";

test("every refusal an edit can fix proves its save was not stored, so a new code cannot leave a save of unknown outcome behind it (CSL-OPUS-1)", () => {
  for (const code of EDIT_FIXES) {
    assert.ok(NOT_STORED.has(code), code);
    assert.equal(provesNothing({ kind: "refused", code, detail: {} }), false, code);
  }
});
