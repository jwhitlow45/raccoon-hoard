import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "./api.ts";
import { passes, waitBefore } from "./readsAgain.ts";

/** When a screen that couldn't be read reads again by itself (client/components/TryAgain.tsx, WORDS-OPUS-4). */

const network = new ApiError(0, "network", null);

test("a lost connection passes, and so do a server that is away behind its proxy and one that is busy, and no other answer does", () => {
  for (const error of [network, new ApiError(502, undefined, null), new ApiError(503, "busy", 2), new ApiError(504, undefined, null)]) assert.equal(passes(error), true, error.message);
  for (const error of [new ApiError(404, "not_found", null), new ApiError(429, undefined, 60), new ApiError(500, undefined, null), new Error("other"), null]) assert.equal(passes(error), false, String(error));
});

test("the waits are 5, 15 and 45 seconds and then a minute each, and never shorter than the server asked for", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 50].map((tries) => waitBefore(tries, network)), [5_000, 15_000, 45_000, 60_000, 60_000, 60_000]);
  assert.deepEqual([0, 1].map((tries) => waitBefore(tries, new ApiError(503, "busy", 10))), [10_000, 15_000]);
});
