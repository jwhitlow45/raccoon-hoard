import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Page } from "#shared/pages.ts";
import { ANSWER_MS, ApiError, changeAudience, changePageType, getConfig, getPage, savePageBody, setPageCover, setPageProperties } from "./api.ts";
import { PageStore } from "./pageStore.ts";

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

test("a body that fails after its headers is no answer, as a lost connection is, a refusal's too", async () => {
  for (const status of [200, 409]) {
    globalThis.fetch = (async () =>
      new Response(new ReadableStream({ start: (c) => c.error(new TypeError("the connection ended")) }), { status, headers: { "content-type": "application/json" } })) as typeof fetch;
    await assert.rejects(getConfig(), (err) => err instanceof ApiError && err.status === 0 && err.code === "network", `${status}`);
  }
  // One with no body says what its status does.
  globalThis.fetch = (async () => new Response(null, { status: 502 })) as typeof fetch;
  await assert.rejects(getConfig(), (err) => err instanceof ApiError && err.status === 502 && err.code === undefined);
});

test("a refusal whose body stalls until the deadline counts as no answer (NL-05)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.fetch = (async (_path: string, init?: RequestInit) =>
    new Response(new ReadableStream({ start: (c) => init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError"))) }), { status: 409, headers: { "content-type": "application/json" } })) as typeof fetch;
  const outcome = setPageProperties("s", "c", "p", { title: "Mira" }).then(String, (err: unknown) => (err instanceof ApiError ? [err.status, err.code] : err));
  for (let i = 0; i < 20; i++) await Promise.resolve();
  t.mock.timers.tick(ANSWER_MS);
  assert.deepEqual(await outcome, [0, "network"]);
});

test("a write of a page that gets no answer in 30 seconds counts as one that met none, and a page's first read waits on (WYS-SOL-13)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ended: string[] = [];
  globalThis.fetch = ((path: string, init?: RequestInit) =>
    new Promise((_, reject) => {
      const stop = () => {
        ended.push(path.split("/").at(-1)!);
        reject(new DOMException("aborted", "AbortError"));
      };
      if (init?.signal?.aborted) stop();
      else init?.signal?.addEventListener("abort", stop);
    })) as typeof fetch;
  const at = ["s", "c", "p"] as const;
  const outcomes: unknown[] = [];
  const hears = (sent: Promise<unknown>) => void sent.catch((err: unknown) => outcomes.push(err instanceof ApiError ? err.code : err));
  hears(getPage(...at));
  hears(setPageProperties(...at, { title: "Mira" }));
  hears(changePageType(...at, "lore"));
  hears(changeAudience(...at, { audience: "party" } as never));
  hears(setPageCover(...at, null, false));
  hears(savePageBody(...at, { baseRev: 0 } as never));
  const settled = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  t.mock.timers.tick(ANSWER_MS - 1);
  await settled();
  assert.deepEqual(ended, []);
  t.mock.timers.tick(1);
  await settled();
  assert.deepEqual([ended, outcomes], [["properties", "type", "audience", "cover", "body"], Array(5).fill("network")]);
  // One its caller gives up ends at once, whether before it goes or while it is out.
  for (const early of [true, false]) {
    const abort = new AbortController();
    if (early) abort.abort();
    hears(setPageProperties(...at, { title: "Mira" }, abort.signal));
    abort.abort();
  }
  await settled();
  assert.deepEqual([ended.length, outcomes.length], [7, 7]);
});

test("a read that never answers holds back the writes behind it for 30 seconds and no longer, on a page that shows already (NEVER-OPUS-5)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = { id: "p", type: "person", title: "Mira", audience: { kind: "party", readers: [] }, fields: {}, body: null, bodyRev: 0, links: {}, labels: {}, images: {}, secrets: [], cover: null, updatedAt: "", canEdit: true, trashed: false } as unknown as Page;
  const asked: string[] = [];
  let hangs = false;
  globalThis.fetch = ((path: string, init?: RequestInit) => {
    asked.push(`${init?.method} ${path.split("/").at(-1)}`);
    if (!hangs) return Promise.resolve(Response.json({ page }));
    return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
  }) as typeof fetch;
  const at = ["s", "c", "p"] as const;
  const transport = { read: (shown: boolean) => getPage(...at, null, shown), write: (body: object) => setPageProperties(...at, body), retype: () => Promise.reject(new Error("not asked")), saveBody: () => Promise.reject(new Error("not asked")) };
  const settled = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };
  const store = new PageStore({ role: "dm", archived: false }, { transport: transport as never, generation: () => 0, schedule: () => () => undefined, signedOut: () => undefined, retry: () => undefined });
  while (store.snapshot().view !== "ready") await new Promise((next) => setImmediate(next));
  hangs = true;
  store.dispatch({ type: "read" });
  store.dispatch({ type: "type", key: "title", value: "Mira Vell" });
  store.dispatch({ type: "submit", key: "title" });
  t.mock.timers.tick(ANSWER_MS - 1);
  await settled();
  assert.deepEqual(asked, ["GET p", "GET p"]);
  t.mock.timers.tick(1);
  await settled();
  assert.deepEqual([asked, store.snapshot().view, store.snapshot().drafts.title?.value], [["GET p", "GET p", "POST properties"], "ready", "Mira Vell"]);
  store.end();
});
