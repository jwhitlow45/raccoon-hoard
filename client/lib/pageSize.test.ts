import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "./api.ts";
import { kib, sizeNote } from "./pageSize.ts";
import { saveFailure } from "./saveOutcome.ts";

test("the size note shows from 75 percent of 256 KiB, rounding away from the limit (Appendix G)", () => {
  assert.equal(sizeNote(196_608), null);
  assert.deepEqual(sizeNote(204_800), { text: "This page is 200.0 KiB of the 256 KiB a page may hold.", over: false });
  assert.deepEqual(sizeNote(262_144), { text: "This page is 256.0 KiB of the 256 KiB a page may hold.", over: false });
  assert.deepEqual(sizeNote(266_640), { text: "This page is 260.4 KiB, over the 256 KiB a page may hold. Move some of it to a page of its own.", over: true });
  assert.equal(kib(262_145, "up"), "256.1");
  assert.equal(kib(262_143, "down"), "255.9");
});

test("a failed save is temporary for no answer, a 5xx, a 507, a 429 and an answer that is not JSON, a conflict for page_changed, and a refusal for any other 4xx (section 5.5)", () => {
  assert.deepEqual(saveFailure(new ApiError(0, "network", null)), { kind: "temporary", why: "network", retryAfter: null });
  assert.deepEqual(saveFailure(new SyntaxError("Unexpected token <")), { kind: "temporary", why: "server", retryAfter: null });
  assert.deepEqual(saveFailure(new ApiError(502, undefined, null)), { kind: "temporary", why: "server", retryAfter: null });
  assert.deepEqual(saveFailure(new ApiError(500, "internal", 5)), { kind: "temporary", why: "server", retryAfter: 5 });
  assert.deepEqual(saveFailure(new ApiError(507, "storage_full", null)), { kind: "temporary", why: "storage", retryAfter: null });
  assert.deepEqual(saveFailure(new ApiError(429, "rate_limited", 30)), { kind: "temporary", why: "busy", retryAfter: 30 });
  assert.deepEqual(saveFailure(new ApiError(429, "busy", 2)), { kind: "temporary", why: "busy", retryAfter: 2 });
  const X = "00000000-0000-4000-8000-00000000000a";
  assert.deepEqual(saveFailure(new ApiError(409, "page_changed", null, { error: "page_changed", bodyRev: 7, secrets: [X.toUpperCase()] })), { kind: "conflict", bodyRev: 7, secrets: [X] });
  // Without the stored secrets' IDs, or with more than a page holds, a conflict is no answer the editor can build on
  // (docs/design/m4-audiences.md, section 5.9).
  for (const detail of [{ bodyRev: 7 }, { bodyRev: 7, secrets: ["not an id"] }, { bodyRev: 7, secrets: Array.from({ length: 101 }, () => X) }, { bodyRev: -1, secrets: [] }]) {
    assert.equal(saveFailure(new ApiError(409, "page_changed", null, { error: "page_changed", ...detail })).kind, "refused", JSON.stringify(detail).slice(0, 40));
  }
  assert.deepEqual(saveFailure(new ApiError(401, "no_session", null)), { kind: "signed_out" });
  for (const [status, code] of [
    [409, "page_in_trash"],
    [409, "campaign_archived"],
    [403, "read_only"],
    [404, "not_found"],
    [409, "page_space"],
    [400, "page_too_big"],
    [400, "invalid_body"],
    [413, "bad_request"],
  ] as const) {
    assert.deepEqual(saveFailure(new ApiError(status, code, null, { error: code })), { kind: "refused", code, detail: { error: code } }, code);
  }
  assert.deepEqual(saveFailure(new ApiError(404, undefined, null)), { kind: "refused", code: "status_404", detail: {} });
});
