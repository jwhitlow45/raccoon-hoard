import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { DEFAULT_LOOK, type Account, type Look } from "#shared/accounts.ts";
import { applyLook, lookNow } from "./look.ts";
import { chooseLook, lookSaving, saveLookAgain } from "./lookSave.ts";
import { loadSession, sessionState, signedIn, signedOut } from "./session.ts";

/** Saving the look to the account (docs/design/m6-players.md, section 5.12). */

const BREE: Account = { id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", email: "bree@example.com", displayName: "Bree", emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK };
const LARGE: Look = { scale: 130, easyFont: false };
const LARGEST_EASY: Look = { scale: 130, easyFont: true };
const SMALL: Look = { scale: 85, easyFont: false };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Signs in as Bree at the usual look, and holds each save until the test answers it. */
async function heldSaves(): Promise<{ sent: Look[]; answer(res: Response | Error): Promise<void> }> {
  globalThis.fetch = (async (input: RequestInfo | URL) => (String(input) === "/api/config" ? json({ signup: "invite", email: false, turnstileSiteKey: null, imageFetch: false }) : json({ account: BREE }))) as typeof fetch;
  await loadSession();
  const sent: Look[] = [];
  const waiting: Array<{ resolve(res: Response): void; reject(err: Error): void }> = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== "/api/account/look") return Promise.resolve(json({ account: BREE }));
    sent.push(JSON.parse(String(init?.body)) as Look);
    return new Promise<Response>((resolve, reject) => void waiting.push({ resolve, reject }));
  }) as typeof fetch;
  return {
    sent,
    async answer(res) {
      const next = waiting.shift();
      assert.ok(next, "a save is on its way");
      if (res instanceof Error) next.reject(res);
      else next.resolve(res);
      // Past the fetch, the body's parse and the loop that follows them.
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

test("a choice draws at once and is sent after, one at a time with the newest last, and those between never", async () => {
  const { sent, answer } = await heldSaves();
  const first = chooseLook(LARGE);
  assert.deepEqual(lookNow(), LARGE, "drawn before the server answers");
  void chooseLook(SMALL);
  void chooseLook(LARGEST_EASY);
  assert.deepEqual(sent, [LARGE]);
  await answer(json({ look: LARGE }));
  assert.deepEqual(sent, [LARGE, LARGEST_EASY]);
  await answer(json({ look: LARGEST_EASY }));
  await first;
  assert.equal(lookSaving(), "idle");
  assert.deepEqual(lookNow(), LARGEST_EASY);
});

test("a choice that is not saved stays on the device and says so, until Try again saves it", async () => {
  const { sent, answer } = await heldSaves();
  void chooseLook(LARGE);
  await answer(new TypeError("no network"));
  assert.equal(lookSaving(), "failed");
  assert.deepEqual(lookNow(), LARGE);
  void saveLookAgain();
  assert.equal(lookSaving(), "failed", "the words stay while it tries");
  await answer(json({ error: "internal" }, 500));
  assert.equal(lookSaving(), "failed");
  void saveLookAgain();
  await answer(json({ look: LARGE }));
  assert.equal(lookSaving(), "saved");
  assert.deepEqual(sent, [LARGE, LARGE, LARGE]);
});

test("another look drawn, from here or another tab, takes the words with it", async () => {
  const { answer } = await heldSaves();
  void chooseLook(LARGE);
  await answer(new TypeError("no network"));
  assert.equal(lookSaving(), "failed");
  applyLook(SMALL);
  assert.equal(lookSaving(), "idle");
  void chooseLook(LARGE);
  await answer(new TypeError("no network"));
  void chooseLook(SMALL);
  assert.equal(lookSaving(), "idle", "a new choice is a new try");
  await answer(json({ look: SMALL }));
  assert.equal(lookSaving(), "idle");
});

test("a save that finds no session signs the device out", async () => {
  const { answer } = await heldSaves();
  void chooseLook(LARGE);
  await answer(json({ error: "no_session" }, 401));
  const now = sessionState();
  assert.equal(now.status === "ready" && now.account, null);
  assert.equal(lookSaving(), "idle");
});

test("an answer from before a new sign-in says nothing about it, and its own choice is sent once that answer is in", async () => {
  const { sent, answer } = await heldSaves();
  void chooseLook(LARGE);
  signedOut();
  signedIn(BREE);
  void chooseLook(SMALL);
  assert.deepEqual(sent, [LARGE]);
  await answer(json({ error: "no_session" }, 401));
  const now = sessionState();
  assert.equal(now.status === "ready" && now.account?.id, BREE.id, "the new sign-in stays");
  assert.deepEqual(sent, [LARGE, SMALL]);
  await answer(json({ look: SMALL }));
  assert.equal(lookSaving(), "idle");
});

test("a choice still on its way under one sign-in is never sent under the next, nor its failure told there", async () => {
  const { sent, answer } = await heldSaves();
  void chooseLook(LARGE);
  signedOut();
  signedIn({ ...BREE, id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c02", displayName: "Corin" });
  await answer(new TypeError("no network"));
  assert.deepEqual(sent, [LARGE]);
  assert.equal(lookSaving(), "idle");
});
