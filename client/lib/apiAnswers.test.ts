import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ApiError, getConfig } from "./api.ts";

/**
 * What a request makes of an answer's body (client/lib/api.ts): one that
 * is not JSON throws as it is, as savePageBody() says, and one cut off or
 * aborted after its headers is no answer.
 */

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("an answer that is not JSON throws its SyntaxError as it is, not as a lost connection (M5A1-OPUS-30)", async () => {
  globalThis.fetch = (async () => new Response("<html>a front end's page</html>", { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
  await assert.rejects(getConfig(), (err) => err instanceof SyntaxError && !(err instanceof ApiError));
});

test("a body that fails after its headers is no answer, as a lost connection is", async () => {
  globalThis.fetch = (async () =>
    new Response(new ReadableStream({ start: (c) => c.error(new TypeError("the connection ended")) }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  await assert.rejects(getConfig(), (err) => err instanceof ApiError && err.status === 0 && err.code === "network");
});
