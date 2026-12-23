import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { indexAnswers } from "./tabReload.ts";

/**
 * **Reload**'s look at the index in the browser (client/live/tabReload.ts):
 * the reload goes only on Hoard's `200` or a sign-in in front of it.
 */

describe("the index's answer", () => {
  test("a 200, a 401, a 403 or a redirect counts, asked with no-store, no redirect followed and the press's signal", async () => {
    const asked: Array<{ url: string; init: RequestInit | undefined }> = [];
    const answering = (status: number) =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        asked.push({ url: String(url), init });
        return new Response(status === 204 || status === 304 ? null : "<!doctype html>", { status });
      }) as typeof fetch;
    const signal = new AbortController().signal;
    for (const status of [200, 401, 403]) assert.equal(await indexAnswers(signal, answering(status)), true, `${status}`);
    for (const status of [204, 304, 404, 429, 500, 502, 503]) assert.equal(await indexAnswers(signal, answering(status)), false, `${status}`);
    assert.deepEqual(asked[0], { url: "/", init: { cache: "no-store", redirect: "manual", signal } });
  });

  test("a redirect, which a browser answers as an opaque redirect with status 0, counts, as a sign-in in front of Hoard (M5A1-OPUS-27)", async () => {
    // A Response can't be made with type "opaqueredirect" here, so this one says it is, with status 0, as a browser's does.
    const opaque = (async () => {
      const res = new Response(null, { status: 204 });
      Object.defineProperty(res, "type", { value: "opaqueredirect" });
      Object.defineProperty(res, "status", { value: 0 });
      return res;
    }) as typeof fetch;
    assert.equal(await indexAnswers(new AbortController().signal, opaque), true);
    const error = (async () => {
      const res = new Response(null, { status: 204 });
      Object.defineProperty(res, "type", { value: "error" });
      Object.defineProperty(res, "status", { value: 0 });
      return res;
    }) as typeof fetch;
    assert.equal(await indexAnswers(new AbortController().signal, error), false, "a network error's status 0 is no answer");
  });
});
