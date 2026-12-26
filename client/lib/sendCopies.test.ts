import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ANSWER_MS, ApiError } from "./api.ts";
import { senderNet } from "./sendCopies.ts";

/*
 * The sender of kept copies runs only in a tab, on the device's store and
 * the document's events, so its wait after a temporary failure is held to
 * autosave's here by its text: the longer of the step and Retry-After, so
 * a busy server's short Retry-After never undoes the steps
 * (WAITING-OPUS-4). client/lib/autosave.prop.test.ts holds autosave's own.
 */

test("the sender's read of a page gives up after 30 seconds, as its writes do, so no copy behind it waits for good (NEVER-OPUS-5)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", (_path: string, init?: RequestInit) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
  const net = senderNet({ run: (call) => call("s") });
  const ends: unknown[] = [];
  for (const sent of [net.read("c", "p"), net.setProperties("c", "p", { title: "Mira" })]) sent.catch((err: unknown) => ends.push(err instanceof ApiError ? err.code : err));
  for (const [ms, ended] of [[ANSWER_MS - 1, []], [1, ["network", "network"]]] as const) {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.deepEqual(ends, ended);
  }
});

test("the sender of kept copies waits the longer of its step and the server's Retry-After, as autosave does", () => {
  const text = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
  const waits = text("./sendCopies.ts").match(/retry = setTimeout\(go, (.+?)\);/g) ?? [];
  assert.equal(waits.length, 1, "one wait after a failure");
  assert.ok(waits[0]!.includes("result.retryAfter !== null ? Math.max(step, result.retryAfter * 1_000) : step"), waits[0]);
  assert.ok(text("./autosave.ts").includes("outcome.retryAfter !== null ? Math.max(step, outcome.retryAfter * 1_000) : step"), "autosave's own");
});
