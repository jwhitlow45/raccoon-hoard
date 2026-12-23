import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { PREVIEW_HEADER } from "#shared/preview.ts";
import { ApiError, askLive } from "../lib/api.ts";
import { endPreview, startPreview } from "../lib/preview.ts";

/**
 * The live socket's question (client/lib/api.ts, `askLive`): a plain GET
 * of the socket's route on the page's own origin, read by its code. The
 * browser test holds the preview's rule against the real server
 * (e2e/live.e2e.ts).
 */

const CAMPAIGN = "0b6c4f7e-2a1d-4c3b-9e8f-7a6b5c4d3e2f";
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  endPreview();
});

function answering(res: () => Promise<Response>): Array<{ url: string; init: RequestInit }> {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return res();
  }) as typeof fetch;
  return calls;
}

const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("the question", () => {
  test("is a plain same-origin GET of the socket's route, with no preview's header while the tab previews", async () => {
    startPreview(CAMPAIGN, { kind: "party" });
    const calls = answering(async () => new Response(null, { status: 204 }));
    assert.deepEqual(await askLive(CAMPAIGN), { status: 204, error: null, cap: null });
    assert.equal(calls.length, 1);
    const { url, init } = calls[0]!;
    assert.equal(url, `/api/campaigns/${CAMPAIGN}/live`);
    assert.equal(init.method, "GET");
    assert.equal(init.mode, "same-origin");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.body, undefined);
    const headers = new Headers(init.headers);
    assert.equal(headers.has(PREVIEW_HEADER), false);
    assert.deepEqual([...headers.keys()], ["accept"]);
  });

  test("answers the status, the code and the cap", async () => {
    for (const [status, body, want] of [
      [401, { error: "no_session" }, { status: 401, error: "no_session", cap: null }],
      [404, { error: "not_found" }, { status: 404, error: "not_found", cap: null }],
      [429, { error: "too_many_sockets", cap: "session" }, { status: 429, error: "too_many_sockets", cap: "session" }],
      [429, { error: "too_many_sockets", cap: "server" }, { status: 429, error: "too_many_sockets", cap: "server" }],
      [429, { error: "rate_limited" }, { status: 429, error: "rate_limited", cap: null }],
      [400, { error: "previewing" }, { status: 400, error: "previewing", cap: null }],
      [503, { error: "something new" }, { status: 503, error: null, cap: null }],
    ] as const) {
      answering(json(status, body));
      assert.deepEqual(await askLive(CAMPAIGN), want);
    }
    answering(async () => new Response("<html>bad gateway</html>", { status: 502 }));
    assert.deepEqual(await askLive(CAMPAIGN), { status: 502, error: null, cap: null });
  });

  test("throws when no answer came", async () => {
    answering(() => Promise.reject(new TypeError("Failed to fetch")));
    await assert.rejects(askLive(CAMPAIGN), (err: unknown) => err instanceof ApiError && err.code === "network");
  });
});
