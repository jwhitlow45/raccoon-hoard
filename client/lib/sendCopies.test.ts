import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/*
 * The sender of kept copies runs only in a tab, on the device's store and
 * the document's events, so its wait after a temporary failure is held to
 * autosave's here by its text: the longer of the step and Retry-After, so
 * a busy server's short Retry-After never undoes the steps
 * (WAITING-OPUS-4). client/lib/autosave.prop.test.ts holds autosave's own.
 */

test("the sender of kept copies waits the longer of its step and the server's Retry-After, as autosave does", () => {
  const text = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
  const waits = text("./sendCopies.ts").match(/retry = setTimeout\(go, (.+?)\);/g) ?? [];
  assert.equal(waits.length, 1, "one wait after a failure");
  assert.ok(waits[0]!.includes("result.retryAfter !== null ? Math.max(step, result.retryAfter * 1_000) : step"), waits[0]);
  assert.ok(text("./autosave.ts").includes("outcome.retryAfter !== null ? Math.max(step, outcome.retryAfter * 1_000) : step"), "autosave's own");
});
