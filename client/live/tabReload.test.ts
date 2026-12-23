import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { indexAnswers } from "./tabReload.ts";

/**
 * **Reload**'s look at the index in the browser (client/live/tabReload.ts):
 * the reload goes only on a `200`.
 */

describe("the index's answer", () => {
  test("only a 200 counts, asked with no-store and the press's signal", async () => {
    const asked: Array<{ url: string; init: RequestInit | undefined }> = [];
    const answering = (status: number) =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        asked.push({ url: String(url), init });
        return new Response(status === 204 || status === 304 ? null : "<!doctype html>", { status });
      }) as typeof fetch;
    const signal = new AbortController().signal;
    assert.equal(await indexAnswers(signal, answering(200)), true);
    for (const status of [204, 304, 404, 500, 502, 503]) assert.equal(await indexAnswers(signal, answering(status)), false, `${status}`);
    assert.deepEqual(asked[0], { url: "/", init: { cache: "no-store", signal } });
  });
});
