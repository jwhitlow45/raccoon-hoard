import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import type { ScreenSession } from "./pageSession.ts";
import { deletePage, forgetTrashing, showTrashing, trashingFor, undoDelete } from "./trashing.ts";
import { signedOut } from "./session.ts";

/**
 * **Delete page** and its **Undo** (docs/design/m3-pages.md, section
 * 5.10): the delete waits for the page's last writes, goes under the page
 * screen's session, and the list shows where it stands.
 */

const CAMPAIGN = "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";
const PAGE = "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b";

const session: ScreenSession = { since: 0, startedBound: true, bind: () => Promise.resolve("s1"), run: (call) => call("s1") };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  forgetTrashing();
});

type Sent = { method: string; path: string; session: string | null };

/** Answers every request with `status`, and keeps what was asked. */
function server(status: (sent: Sent) => number, body: (sent: Sent) => unknown = () => ({})): Sent[] {
  const sent: Sent[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const one = { method: init?.method ?? "GET", path: String(input), session: headers[PAGE_SESSION_HEADER] ?? null };
    sent.push(one);
    const code = status(one);
    return Promise.resolve(code === 204 ? new Response(null, { status: 204 }) : new Response(JSON.stringify(body(one)), { status: code, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  return sent;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("the delete waits for the page's last writes, then moves it under the screen's session, and the list says so", async () => {
  const sent = server(() => 204);
  const release = showTrashing();
  const drained = deferred();
  let moved = 0;
  const done = deletePage({ session, campaignId: CAMPAIGN, pageId: PAGE, title: "Saltmere", type: "place", drained: drained.promise, moved: () => moved++ });
  await tick();
  assert.equal(sent.length, 0, "nothing goes before the page's writes have");
  assert.equal(trashingFor(CAMPAIGN, "place")?.status, "sending");
  drained.resolve();
  await done;
  assert.deepEqual(sent, [{ method: "DELETE", path: `/api/campaigns/${CAMPAIGN}/pages/${PAGE}`, session: "s1" }]);
  assert.equal(trashingFor(CAMPAIGN, "place")?.status, "trashed");
  assert.equal(moved, 1);
  // Another type's or campaign's list says nothing of it.
  assert.equal(trashingFor(CAMPAIGN, "person"), null);
  assert.equal(trashingFor(PAGE, "place"), null);
  release();
});

test("a refused delete says why and counts nothing as moved", async () => {
  server(() => 409, () => ({ error: "campaign_archived" }));
  const release = showTrashing();
  let moved = 0;
  await deletePage({ session, campaignId: CAMPAIGN, pageId: PAGE, title: "Saltmere", type: "place", drained: Promise.resolve(), moved: () => moved++ });
  const shown = trashingFor(CAMPAIGN, "place");
  assert.equal(shown?.status, "failed");
  assert.ok(shown?.error instanceof ApiError && shown.error.code === "campaign_archived");
  assert.equal(moved, 0);
  release();
});

test("Undo restores the page once, and a tap before the delete answered does nothing", async () => {
  const sent = server((s) => (s.method === "DELETE" ? 204 : 200), () => ({ page: {} }));
  const release = showTrashing();
  const drained = deferred();
  let moved = 0;
  const done = deletePage({ session, campaignId: CAMPAIGN, pageId: PAGE, title: "Saltmere", type: "place", drained: drained.promise, moved: () => moved++ });
  await undoDelete(session, () => moved++);
  assert.equal(sent.length, 0, "Undo waits for the delete");
  drained.resolve();
  await done;
  await undoDelete(session, () => moved++);
  assert.deepEqual(
    sent.map((s) => `${s.method} ${s.path} ${s.session}`),
    [`DELETE /api/campaigns/${CAMPAIGN}/pages/${PAGE} s1`, `POST /api/campaigns/${CAMPAIGN}/pages/${PAGE}/restore s1`],
  );
  assert.equal(trashingFor(CAMPAIGN, "place")?.status, "back");
  assert.equal(moved, 2);
  // A second tap once it is back sends nothing.
  await undoDelete(session, () => moved++);
  assert.equal(sent.length, 2);
  release();
});

test("an older delete's answer never moves a newer one on, of the same page included", async () => {
  server(() => 204);
  const release = showTrashing();
  const first = deferred();
  const older = deletePage({ session, campaignId: CAMPAIGN, pageId: PAGE, title: "Saltmere", type: "place", drained: first.promise, moved: () => {} });
  const second = deferred();
  const newer = deletePage({ session, campaignId: CAMPAIGN, pageId: PAGE, title: "Saltmere", type: "place", drained: second.promise, moved: () => {} });
  first.resolve();
  await older;
  assert.equal(trashingFor(CAMPAIGN, "place")?.status, "sending");
  second.resolve();
  await newer;
  assert.equal(trashingFor(CAMPAIGN, "place")?.status, "trashed");
  release();
});

test("a delete no list shows goes once it answers, and one a list shows goes a moment after the last list closes", async () => {
  server(() => 204);
  await deletePage({ session, campaignId: CAMPAIGN, pageId: PAGE, title: "Saltmere", type: "place", drained: Promise.resolve(), moved: () => {} });
  assert.equal(trashingFor(CAMPAIGN, "place"), null, "a reader who moved on at once never sees it later");
  const release = showTrashing();
  await deletePage({ session, campaignId: CAMPAIGN, pageId: PAGE, title: "Saltmere", type: "place", drained: Promise.resolve(), moved: () => {} });
  release();
  // A list mounted again at once, as React's development checks do, keeps it.
  const again = showTrashing();
  await tick();
  assert.equal(trashingFor(CAMPAIGN, "place")?.status, "trashed");
  again();
  await tick();
  assert.equal(trashingFor(CAMPAIGN, "place"), null);
});

test("a sign-in that changes while the page's writes go sends no delete for the one that began it, and its list shows nothing", async () => {
  const sent = server(() => 204);
  const release = showTrashing();
  const drained = deferred();
  let moved = 0;
  const done = deletePage({ session, campaignId: CAMPAIGN, pageId: PAGE, title: "Saltmere", type: "place", drained: drained.promise, moved: () => moved++ });
  await tick();
  signedOut();
  assert.equal(trashingFor(CAMPAIGN, "place"), null, "a later sign-in never sees it");
  drained.resolve();
  await done;
  assert.deepEqual(sent, [], "no delete goes");
  assert.equal(moved, 0);
  release();
});

test("an Undo after the sign-in changed sends nothing, and an answer that lands after it moves nothing on", async () => {
  const sent = server(() => 204);
  const release = showTrashing();
  let moved = 0;
  await deletePage({ session, campaignId: CAMPAIGN, pageId: PAGE, title: "Saltmere", type: "place", drained: Promise.resolve(), moved: () => moved++ });
  assert.equal(moved, 1);
  signedOut();
  await undoDelete(session, () => moved++);
  assert.equal(sent.length, 1, "only the delete went");
  assert.equal(moved, 1);
  release();
});
