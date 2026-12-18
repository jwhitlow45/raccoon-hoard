import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { PAGE_SESSION_HEADER, type Page } from "#shared/pages.ts";
import { addedFor, addedWords, copying, duplicate, forgetAdded, NOT_COPIED_YET, showAdded } from "./duplicating.ts";
import type { ScreenSession } from "./pageSession.ts";
import { PAGE_WORDS } from "./pageWords.ts";
import { endPreview, startPreview } from "./preview.ts";
import { signedOut } from "./session.ts";

/**
 * **Duplicate** from the page's menu (docs/design/m4-audiences.md,
 * section 5.6, Appendix C): the copy waits for the page's last writes,
 * goes only once they are stored, under the screen's session, opens saying
 * "Mira Vell (copy) is added." until the reader moves on, and a refusal
 * has New page's words.
 */

const CAMPAIGN = "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";
const PAGE = "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b";
const COPY = "9a7b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";

const session: ScreenSession = { since: 0, startedBound: true, bind: () => Promise.resolve("s1"), run: (call) => call("s1") };
const copy: Page = { id: COPY, type: "person", title: "Mira Vell (copy)", audience: { kind: "dms", readers: [] }, fields: {}, body: { type: "doc", content: [{ type: "paragraph" }] }, bodyRev: 0, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null, images: [], cover: null, secrets: [] };

const realFetch = globalThis.fetch;
let online = true;
beforeEach(() => {
  online = true;
  Object.defineProperty(globalThis.navigator, "onLine", { get: () => online, configurable: true });
});
afterEach(() => {
  endPreview();
  globalThis.fetch = realFetch;
  forgetAdded();
});

type Sent = { method: string; path: string; session: string | null };

/** Answers every request with `status` and `body`, and keeps what was asked. */
function server(status: number, body: unknown): Sent[] {
  const sent: Sent[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    sent.push({ method: init?.method ?? "GET", path: String(input), session: headers[PAGE_SESSION_HEADER] ?? null });
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  return sent;
}

function deferred(): { promise: Promise<boolean>; resolve: (stored?: boolean) => void } {
  let resolve = (_stored?: boolean) => {};
  const promise = new Promise<boolean>((r) => (resolve = (stored = true) => r(stored)));
  return { promise, resolve };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("the copy waits for the page's last writes, goes under the screen's session, and its page says it is added", async () => {
  const sent = server(201, { page: copy });
  const settled = deferred();
  let made = 0;
  const done = duplicate({ session, campaignId: CAMPAIGN, pageId: PAGE, settle: () => settled.promise, made: () => made++ });
  await tick();
  assert.equal(sent.length, 0, "nothing goes before the page's writes have");
  settled.resolve();
  assert.deepEqual(await done, { copy });
  assert.deepEqual(sent, [{ method: "POST", path: `/api/campaigns/${CAMPAIGN}/pages/${PAGE}/duplicate`, session: "s1" }]);
  assert.equal(made, 1, "the index counts the copy");
  assert.equal(addedWords("Mira Vell (copy)"), "Mira Vell (copy) is added.");
  assert.equal(addedFor(CAMPAIGN, COPY), "Mira Vell (copy) is added.");
  assert.equal(addedFor(CAMPAIGN, PAGE), null, "the page copied says nothing");
  assert.equal(addedFor(PAGE, COPY), null);
});

test("the line stays while the copy's screen shows, through a second mount, and goes once the reader moves on", async () => {
  server(201, { page: copy });
  // The page copied is open as the copy is made, then closes as the copy's screen opens.
  const source = showAdded(CAMPAIGN, PAGE);
  await duplicate({ session, campaignId: CAMPAIGN, pageId: PAGE, settle: () => Promise.resolve(true), made: () => undefined });
  source();
  let shown = showAdded(CAMPAIGN, COPY);
  await tick();
  assert.equal(addedFor(CAMPAIGN, COPY), "Mira Vell (copy) is added.");
  // React's development checks mount a screen twice in a row.
  shown();
  shown = showAdded(CAMPAIGN, COPY);
  await tick();
  assert.equal(addedFor(CAMPAIGN, COPY), "Mira Vell (copy) is added.");
  // Another page opens, the screens handing over with one always open: the reader moved on, and coming back says nothing.
  shown();
  const other = showAdded(CAMPAIGN, PAGE);
  await tick();
  other();
  const back = showAdded(CAMPAIGN, COPY);
  await tick();
  assert.equal(addedFor(CAMPAIGN, COPY), null);
  back();
});

test("the line goes with the sign-in that made the copy", async () => {
  server(201, { page: copy });
  const shown = showAdded(CAMPAIGN, COPY);
  await duplicate({ session, campaignId: CAMPAIGN, pageId: PAGE, settle: () => Promise.resolve(true), made: () => undefined });
  assert.equal(addedFor(CAMPAIGN, COPY), "Mira Vell (copy) is added.");
  signedOut();
  assert.equal(addedFor(CAMPAIGN, COPY), null);
  shown();
});

test("a refusal has New page's words, and one that says the page or the campaign moved on asks for both again", async () => {
  const cases: Array<[number, unknown, string, boolean]> = [
    [409, { error: "page_limit", max: 100, cap: "player" }, "You have 100 pages only you can read in this campaign, the most this server allows. Delete some you no longer need, and delete them for good from the trash.", false],
    [409, { error: "page_limit", max: 5_000, cap: "campaign" }, "This campaign has 5,000 DM pages, the most this server allows. Delete pages you no longer need, and delete them for good from the trash.", false],
    [429, { error: "rate_limited", limit: "pages:new", max: 500 }, "You've made 500 pages today, the most this server allows. Try again tomorrow.", false],
    [507, { error: "storage_full" }, PAGE_WORDS.shortOfSpace, false],
    [404, { error: "not_found" }, "", true],
    [403, { error: "read_only" }, "", true],
    [409, { error: "campaign_archived" }, "", true],
  ];
  for (const [status, body, words, again] of cases) {
    server(status, body);
    let made = 0;
    const done = await duplicate({ session, campaignId: CAMPAIGN, pageId: PAGE, settle: () => Promise.resolve(true), made: () => made++ });
    assert.ok(done !== null && "refused" in done, JSON.stringify(body));
    if (words !== "") assert.equal(done.refused, words);
    assert.ok(done.refused.length > 0);
    assert.equal(done.again, again, JSON.stringify(body));
    assert.equal(made, 0);
    assert.equal(addedFor(CAMPAIGN, COPY), null);
  }
});

test("offline says so and sends nothing, and a sign-in that changes while the page's writes go sends nothing for the one that began it", async () => {
  const sent = server(201, { page: copy });
  online = false;
  assert.deepEqual(await duplicate({ session, campaignId: CAMPAIGN, pageId: PAGE, settle: () => Promise.resolve(true), made: () => undefined }), { refused: "Connect to the internet to make a page.", again: false });
  online = true;
  const settled = deferred();
  let made = 0;
  const done = duplicate({ session, campaignId: CAMPAIGN, pageId: PAGE, settle: () => settled.promise, made: () => made++ });
  await tick();
  signedOut();
  settled.resolve();
  assert.equal(await done, null);
  assert.deepEqual(sent, []);
  assert.equal(made, 0);
});

test("a page whose last writes are not all stored is not copied: nothing is asked, and it says why", async () => {
  const sent = server(201, { page: copy });
  const settled = deferred();
  let made = 0;
  const done = duplicate({ session, campaignId: CAMPAIGN, pageId: PAGE, settle: () => settled.promise, made: () => made++ });
  settled.resolve(false);
  assert.deepEqual(await done, { refused: "Your last changes to this page aren't saved, so it isn't copied yet.", again: false });
  assert.equal(NOT_COPIED_YET, "Your last changes to this page aren't saved, so it isn't copied yet.");
  assert.deepEqual(sent, []);
  assert.equal(made, 0);
  assert.equal(addedFor(CAMPAIGN, COPY), null);
});

test("a second Duplicate of a page whose copy is on its way asks for nothing, and the page reads as copying until the first answers", async () => {
  const sent = server(201, { page: copy });
  const settled = deferred();
  let settles = 0;
  let made = 0;
  const ask = () =>
    duplicate({
      session,
      campaignId: CAMPAIGN,
      pageId: PAGE,
      settle: () => {
        settles += 1;
        return settled.promise;
      },
      made: () => made++,
    });
  const first = ask();
  assert.equal(copying(CAMPAIGN, PAGE), true);
  assert.equal(copying(CAMPAIGN, COPY), false, "another page's copy is its own");
  // Not awaited at once, since a second copy would wait on the same settle as the first.
  const second = ask();
  await tick();
  assert.equal(settles, 1, "the menu opened again offers no second copy");
  settled.resolve();
  assert.deepEqual(await first, { copy });
  assert.equal(await second, null);
  assert.equal(sent.length, 1, "one copy asked for");
  assert.equal(made, 1);
  assert.equal(copying(CAMPAIGN, PAGE), false);
  // Once it answered, the page may be copied again.
  assert.deepEqual(await ask(), { copy });
  assert.equal(sent.length, 2);
});

test("a preview that starts while the page's writes settle holds the copy until it ends", async () => {
  const sent = server(201, { page: copy });
  const settled = deferred();
  const done = duplicate({ session, campaignId: CAMPAIGN, pageId: PAGE, settle: () => settled.promise, made: () => undefined });
  await tick();
  startPreview(CAMPAIGN, { kind: "party" });
  settled.resolve();
  await tick();
  await tick();
  assert.equal(sent.length, 0, "nothing is posted while the tab previews");
  endPreview();
  assert.deepEqual(await done, { copy });
  assert.equal(sent.length, 1);
});
