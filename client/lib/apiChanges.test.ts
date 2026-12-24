import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ApiError, changesLanded, changesOutNow, changesWaitsNow, getConfig, makeInvite, uploadImage } from "./api.ts";

/**
 * The requests out that may change something, which **Reload** waits for
 * and counts as unsaved (client/live/reload.ts): every one but a `GET`,
 * the image upload's own `fetch` included, counted until a task after its
 * answer, whatever the answer.
 */

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A fetch whose answers wait until the test gives them, in the order asked. */
function heldFetch(): { answer: (res: Response | Error) => void; methods: string[] } {
  const waiting: Array<(res: Response | Error) => void> = [];
  const methods: string[] = [];
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    return new Promise<Response>((resolve, reject) => waiting.push((res) => (res instanceof Error ? reject(res) : resolve(res))));
  }) as typeof fetch;
  return { answer: (res) => waiting.shift()!(res), methods };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a GET is never counted, and anything else is counted until a task after its answer", async () => {
  const held = heldFetch();
  const read = getConfig();
  assert.equal(changesOutNow(), 0, "a GET");
  const invite = makeInvite("s", "c", { role: "player", uses: 1, days: 1 });
  assert.equal(changesOutNow(), 1);
  let landed = false;
  void changesLanded().then(() => (landed = true));
  held.answer(json({ signup: "invite", email: false, turnstileSiteKey: null }));
  await read;
  held.answer(json({ invite: { id: "i" }, url: "u", code: null }));
  let seen: number | null = null;
  // The caller's own handling of the answer, in its microtasks, still finds the request counted.
  await invite.then(() => (seen = changesOutNow()));
  assert.equal(seen, 1);
  assert.equal(landed, false);
  await nextTask();
  assert.equal(changesOutNow(), 0);
  await Promise.resolve();
  assert.equal(landed, true);
  assert.deepEqual(held.methods, ["GET", "POST"]);
});

test("a request that fails, refused or with no answer, leaves the count too", async () => {
  const held = heldFetch();
  const refused = makeInvite("s", "c", { role: "player", uses: 1, days: 1 });
  const lost = makeInvite("s", "c", { role: "player", uses: 1, days: 1 });
  assert.equal(changesOutNow(), 2);
  held.answer(json({ error: "dm_only" }, 403));
  held.answer(new TypeError("offline"));
  await assert.rejects(refused, (err) => err instanceof ApiError && err.status === 403);
  await assert.rejects(lost, (err) => err instanceof ApiError && err.code === "network");
  await nextTask();
  assert.equal(changesOutNow(), 0);
  await changesLanded();
});

test("a wait whose signal aborts settles and goes, though the request it waited for never answers (H-M5A1-10)", async () => {
  const fetched = heldFetch();
  const held = makeInvite("s", "c", { role: "player", uses: 1, days: 1 });
  for (let i = 0; i < 3; i++) {
    const giveUp = new AbortController();
    let landed = false;
    void changesLanded(giveUp.signal).then(() => (landed = true));
    assert.equal(changesWaitsNow(), 1);
    giveUp.abort();
    await Promise.resolve();
    assert.equal(landed, true, `press ${i}: settled at its abort`);
    assert.equal(changesWaitsNow(), 0, `press ${i}: no wait left behind`);
  }
  const aborted = new AbortController();
  aborted.abort();
  await changesLanded(aborted.signal);
  assert.equal(changesWaitsNow(), 0, "an aborted signal waits for nothing");
  fetched.answer(json({ invite: { id: "i" }, url: "u", code: null }));
  await held;
  await nextTask();
  assert.equal(changesOutNow(), 0);
});

test("the image upload's own fetch is counted as well", async () => {
  const held = heldFetch();
  const upload = uploadImage("s", "c", "p", new Blob(["x"], { type: "image/png" }));
  assert.equal(changesOutNow(), 1);
  held.answer(json({ image: { id: "i" } }));
  await upload;
  await nextTask();
  assert.equal(changesOutNow(), 0);
});
