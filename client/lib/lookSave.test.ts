import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { DEFAULT_LOOK, type Account, type Look } from "#shared/accounts.ts";
import { applyLook, LOOK_KEY, lookKept, lookNow, startLook, type KeptLook, type LookTimes } from "./look.ts";
import { chooseLook, lookHeard, lookSaving, saveLookAgain, watchLookSaving, type LookSaving } from "./lookSave.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { screenSession, signInTakenOver, type ScreenSession } from "./pageSession.ts";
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

/** Past the ask for the page's session, a fetch, its body's parse and the loop that follows them. */
const settled = () => new Promise<void>((resolve) => void setTimeout(resolve, 0));

type Sent = { look: Look; session: string | null };

/** Signs in as Bree at the usual look, opens her Account page's session, and holds each save until the test answers it. */
async function heldSaves(): Promise<{ page: ScreenSession; sent: Sent[]; looks(): Look[]; answer(res: Response | Error): Promise<void>; cookie(account: Account, sessionId: string): void }> {
  let now = { account: BREE, sessionId: "bree-1" };
  const sent: Sent[] = [];
  const waiting: Array<{ resolve(res: Response): void; reject(err: Error): void }> = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/config") return Promise.resolve(json({ signup: "invite", email: false, turnstileSiteKey: null, imageFetch: false }));
    if (String(input) !== "/api/account/look") return Promise.resolve(json(now));
    sent.push({ look: JSON.parse(String(init?.body)) as Look, session: new Headers(init?.headers).get(PAGE_SESSION_HEADER) });
    return new Promise<Response>((resolve, reject) => void waiting.push({ resolve, reject }));
  }) as typeof fetch;
  signedOut();
  await loadSession();
  const page = screenSession();
  await page.bind();
  return {
    page,
    sent,
    looks: () => sent.map((s) => s.look),
    async answer(res) {
      const next = waiting.shift();
      assert.ok(next, "a save is on its way");
      if (res instanceof Error) next.reject(res);
      else next.resolve(res);
      await settled();
    },
    cookie(account, sessionId) {
      now = { account, sessionId };
    },
  };
}

test("a choice draws at once and is sent after, one at a time with the newest last, and those between never", async () => {
  const { page, sent, looks, answer } = await heldSaves();
  const first = chooseLook(LARGE, page);
  assert.deepEqual(lookNow(), LARGE, "drawn before the server answers");
  void chooseLook(SMALL, page);
  void chooseLook(LARGEST_EASY, page);
  await settled();
  assert.deepEqual(looks(), [LARGE]);
  await answer(json({ look: LARGE }));
  assert.deepEqual(looks(), [LARGE, LARGEST_EASY]);
  await answer(json({ look: LARGEST_EASY }));
  await first;
  assert.equal(lookSaving(page), "idle");
  assert.deepEqual(lookNow(), LARGEST_EASY);
  assert.deepEqual(
    sent.map((s) => s.session),
    ["bree-1", "bree-1"],
    "each names the session of its page",
  );
});

test("a choice made on a page that another account's sign-in has overtaken goes nowhere, and stops the page", async () => {
  const { page, sent, answer, cookie } = await heldSaves();
  cookie({ ...BREE, id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c02", displayName: "Corin" }, "corin-1");
  void chooseLook(LARGE, page);
  await settled();
  assert.deepEqual(sent, [{ look: LARGE, session: "bree-1" }], "still under the session the page began under");
  await answer(json({ error: "session_changed" }, 409));
  assert.equal(signInTakenOver(), true);
  assert.equal(lookSaving(page), "idle", "the page that stopped says why, not the card");
});

test("a choice that is not saved stays on the device and says so, until Try again saves it, and each try says that it tries", async () => {
  const { page, looks, answer } = await heldSaves();
  const said: LookSaving[] = [];
  const leave = watchLookSaving(() => said.push(lookSaving(page)));
  void chooseLook(LARGE, page);
  await settled();
  await answer(new TypeError("no network"));
  assert.deepEqual(lookNow(), LARGE);
  void saveLookAgain(page);
  await settled();
  await answer(json({ error: "internal" }, 500));
  void saveLookAgain(page);
  await settled();
  await answer(json({ look: LARGE }));
  assert.deepEqual(said, ["failed", "saving", "failed", "saving", "saved"]);
  assert.deepEqual(looks(), [LARGE, LARGE, LARGE]);
  leave();
  assert.equal(lookSaving(screenSession()), "idle", "the words go with the page");
});

test("only the look that Try again sent is said to be saved, and only to the visit that pressed it", async () => {
  const { page, looks, answer } = await heldSaves();
  const fail = async (look: Look, visit = page) => {
    void chooseLook(look, visit);
    await settled();
    await answer(new TypeError("no network"));
    void saveLookAgain(visit);
    await settled();
  };
  await fail(LARGE);
  void chooseLook(SMALL, page);
  assert.equal(lookSaving(page), "idle", "a new choice is no try");
  await answer(json({ look: LARGE }));
  assert.equal(lookSaving(page), "idle", "the look before it is news to nobody");
  await answer(json({ look: SMALL }));
  assert.equal(lookSaving(page), "idle", "and a choice that is saved at once says nothing");
  assert.deepEqual(looks(), [LARGE, LARGE, SMALL]);

  await fail(LARGE);
  // The page is left and opened again while the try is on its way.
  const next = screenSession();
  const heard: LookSaving[] = [];
  const leave = watchLookSaving(() => heard.push(lookSaving(next)));
  assert.equal(lookSaving(next), "saving", "a visit that finds it under way sees that");
  await answer(json({ look: LARGE }));
  assert.deepEqual(heard, ["idle"], "but asked for nothing, so nothing greets it and takes the focus");
  await fail(SMALL, next);
  leave();
  await answer(new TypeError("no network"));
  assert.equal(lookSaving(screenSession()), "failed", "one that failed again says so on the next visit too");
});

test("a save that fails while a newer choice waits sends the newer one, and says nothing of the older", async () => {
  const { page, looks, answer } = await heldSaves();
  void chooseLook(LARGE, page);
  await settled();
  void chooseLook(SMALL, page);
  await answer(new TypeError("no network"));
  assert.deepEqual(looks(), [LARGE, SMALL]);
  assert.equal(lookSaving(page), "idle", "the older one's failure is no news");
  await answer(json({ error: "internal" }, 500));
  assert.equal(lookSaving(page), "failed", "its own is");
  assert.deepEqual(lookNow(), SMALL);
  assert.deepEqual(looks(), [LARGE, SMALL]);
});

test("another look drawn, from here or another tab, takes the words with it", async () => {
  const { page, answer } = await heldSaves();
  void chooseLook(LARGE, page);
  await settled();
  await answer(new TypeError("no network"));
  assert.equal(lookSaving(page), "failed");
  applyLook(SMALL);
  assert.equal(lookSaving(page), "idle");
  void chooseLook(LARGE, page);
  await settled();
  await answer(new TypeError("no network"));
  void chooseLook(SMALL, page);
  await settled();
  assert.equal(lookSaving(page), "idle", "a new choice is a new try");
  await answer(json({ look: SMALL }));
  assert.equal(lookSaving(page), "idle");
});

/** The mark of the sign-in this tab is on, and of one that came after it on the same device. */
const HERE = "mark-here";
const SINCE = "mark-since";

/** What this device keeps now, what another tab keeps there, and what this one hears of it, of this tab's own sign-in unless told. */
function device(): { kept(): KeptLook; keeps(look: Look, times: LookTimes, signIn?: string): void; hears(look: Look, times: LookTimes, signIn?: string): void } {
  const stored = new Map<string, string>();
  startLook({
    root: { style: { setProperty: () => undefined, removeProperty: () => "" } },
    page: { toggleAttribute: (_name: string, on?: boolean) => on === true },
    storage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => void stored.set(key, value), removeItem: (key) => void stored.delete(key) },
    scales: true,
    signIn: () => HERE,
  });
  return {
    kept: () => lookKept(stored.get(LOOK_KEY) ?? null),
    keeps: (look, times, signIn = HERE) => void stored.set(LOOK_KEY, JSON.stringify({ ...look, ...times, signIn })),
    hears: (look, times, signIn = HERE) => lookHeard({ key: LOOK_KEY, newValue: JSON.stringify({ ...look, ...times, signIn }) }),
  };
}

test("another tab's read of the account takes back no choice that is on its way or failed, and the save that lands tells that tab", async () => {
  const { hears, kept } = device();
  const { page, answer } = await heldSaves();
  void chooseLook(LARGE, page);
  const { times: { chosenAt } } = kept();
  assert.ok(chosenAt !== undefined);
  assert.deepEqual(kept(), { look: LARGE, signIn: HERE, times: { chosenAt } }, "the account hasn't got it yet");
  await settled();
  hears(DEFAULT_LOOK, { knownAt: chosenAt + 1 });
  lookHeard({ key: LOOK_KEY, newValue: null });
  assert.deepEqual(lookNow(), LARGE, "on its way");
  await answer(new TypeError("no network"));
  hears(DEFAULT_LOOK, { knownAt: chosenAt + 2 });
  assert.deepEqual(lookNow(), LARGE, "failed");
  assert.equal(lookSaving(page), "failed", "and it still says so");
  assert.deepEqual(kept(), { look: LARGE, signIn: HERE, times: { chosenAt } });
  void saveLookAgain(page);
  await settled();
  await answer(json({ look: LARGE }));
  const { times: saved } = kept();
  assert.equal(saved.chosenAt, chosenAt);
  assert.ok(saved.knownAt !== undefined && saved.knownAt > chosenAt, "kept once more, now that the account has it");
  hears(DEFAULT_LOOK, { knownAt: saved.knownAt - 1 });
  assert.deepEqual(lookNow(), LARGE, "a read that began before the save landed may have missed it");
  hears(SMALL, { knownAt: saved.knownAt + 1 });
  assert.deepEqual(lookNow(), SMALL, "and one from after it has not");
});

test("another tab's newer choice takes a failed choice's words, and goes out after one on its way", async () => {
  const { hears, kept } = device();
  const { page, looks, answer } = await heldSaves();
  const chosenAt = () => kept().times.chosenAt ?? 0;
  void chooseLook(LARGE, page);
  await settled();
  await answer(new TypeError("no network"));
  hears(LARGE, { chosenAt: chosenAt() + 1 });
  assert.equal(lookSaving(page), "idle", "even the same look, which that tab now saves");
  void chooseLook(LARGE, page);
  await settled();
  hears(SMALL, { chosenAt: chosenAt() + 1 });
  assert.deepEqual(lookNow(), SMALL);
  await answer(json({ look: LARGE }));
  assert.deepEqual(looks(), [LARGE, LARGE, SMALL], "so the account ends at the newest whichever arrived first");
  await answer(json({ look: SMALL }));
  assert.equal(lookSaving(page), "idle");
});

test("an older choice heard late, or saved late, replaces no newer one: not drawn, not kept and not sent", async () => {
  const { hears, kept } = device();
  const { page, looks, answer } = await heldSaves();
  void chooseLook(LARGE, page);
  const chosenAt = kept().times.chosenAt ?? 0;
  const older = { chosenAt: chosenAt - 5 };
  await settled();
  hears(SMALL, older);
  assert.deepEqual(lookNow(), LARGE, "while the newer one is on its way");
  await answer(json({ look: LARGE }));
  const saved = kept();
  hears(SMALL, older);
  hears(SMALL, { ...older, knownAt: (saved.times.knownAt ?? 0) + 5 });
  assert.deepEqual(lookNow(), LARGE, "and once it is saved, though the older one's save landed after it");
  assert.deepEqual(kept(), saved);
  assert.deepEqual(looks(), [LARGE]);

  void chooseLook(LARGEST_EASY, page);
  await settled();
  await answer(new TypeError("no network"));
  hears(SMALL, { chosenAt: saved.times.chosenAt });
  assert.equal(lookSaving(page), "failed", "nor does it take the words of one that failed");
  assert.deepEqual(lookNow(), LARGEST_EASY);
});

test("a save that lands before this tab heard of a newer choice sends that one, so the account ends at the newest", async () => {
  const { hears, keeps, kept } = device();
  const { page, looks, answer } = await heldSaves();
  void chooseLook(SMALL, page);
  await settled();
  // Another tab chose since and its save has landed, while this tab's request was slower and its `storage` event is still to come.
  const newer = { chosenAt: (kept().times.chosenAt ?? 0) + 1 };
  keeps(LARGE, { ...newer, knownAt: newer.chosenAt + 1 });
  await answer(json({ look: SMALL }));
  assert.deepEqual(lookNow(), LARGE);
  assert.deepEqual(looks(), [SMALL, LARGE]);
  await answer(json({ look: LARGE }));
  assert.equal(lookSaving(page), "idle");
  assert.deepEqual([kept().look, kept().times.chosenAt], [LARGE, newer.chosenAt], "and the device keeps it as chosen when it was");
  hears(LARGE, { ...newer, knownAt: newer.chosenAt + 1 });
  assert.deepEqual(looks(), [SMALL, LARGE], "the event that comes at last sends nothing more");

  void chooseLook(SMALL, page);
  await settled();
  keeps(LARGEST_EASY, { chosenAt: (kept().times.chosenAt ?? 0) + 1 }, SINCE);
  await answer(json({ look: SMALL }));
  assert.deepEqual([lookNow(), looks().length], [SMALL, 3], "one of another sign-in is not this account's to save");
});

test("a late event that tells of the choice on its way sends it no second time, whose failure would say it was not saved", async () => {
  const { hears, keeps, kept } = device();
  const { page, looks, answer } = await heldSaves();
  const said: LookSaving[] = [];
  const leave = watchLookSaving(() => said.push(lookSaving(page)));
  void chooseLook(SMALL, page);
  await settled();
  const chosenAt = (kept().times.chosenAt ?? 0) + 1;
  keeps(LARGE, { chosenAt, knownAt: chosenAt + 1 });
  await answer(json({ look: SMALL }));
  hears(LARGE, { chosenAt });
  hears(LARGE, { chosenAt, knownAt: chosenAt + 1 });
  await answer(json({ look: LARGE }));
  assert.deepEqual(looks(), [SMALL, LARGE]);

  void chooseLook(SMALL, page);
  await settled();
  await answer(new TypeError("no network"));
  void saveLookAgain(page);
  await settled();
  hears(SMALL, { chosenAt: kept().times.chosenAt });
  await answer(json({ look: SMALL }));
  assert.deepEqual(looks(), [SMALL, LARGE, SMALL, SMALL]);
  assert.deepEqual(said, ["failed", "saving", "saved"], "and Try again still says what became of it");
  leave();
});

test("a tab whose choice was saved before it heard of a newer one draws the newer one", async () => {
  const { hears, kept } = device();
  const { page, looks, answer } = await heldSaves();
  void chooseLook(SMALL, page);
  await settled();
  await answer(json({ look: SMALL }));
  hears(LARGE, { chosenAt: (kept().times.chosenAt ?? 0) + 1 });
  assert.deepEqual(lookNow(), LARGE);
  assert.deepEqual(looks(), [SMALL], "and leaves its save to the tab it was made in");
});

test("a look kept under another sign-in on this device is neither drawn nor sent, whichever of the two came first", async () => {
  const { hears } = device();
  const { page, looks, answer } = await heldSaves();
  const later = () => ({ chosenAt: Date.now() + 1000 });
  hears(LARGE, later(), SINCE);
  lookHeard({ key: LOOK_KEY, newValue: JSON.stringify({ ...LARGE, ...later() }) });
  assert.deepEqual(lookNow(), DEFAULT_LOOK, "drawn, it would be saved with the next change of the font");
  void chooseLook(SMALL, page);
  await settled();
  hears(LARGE, later(), SINCE);
  assert.deepEqual(lookNow(), SMALL);
  await answer(json({ look: SMALL }));
  assert.deepEqual(looks(), [SMALL]);
  signedOut();
  hears(LARGE, later(), SINCE);
  assert.deepEqual(lookNow(), LARGE, "a tab that shows no account has none to save it to, and draws in the device's look");
});

test("a look of another sign-in heard while the account is read is not carried into its screens", async () => {
  const { hears, kept } = device();
  let reads = 0;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    if (String(input) === "/api/config") return Promise.resolve(json({ signup: "invite", email: false, turnstileSiteKey: null, imageFetch: false }));
    reads++;
    // While each read is on its way, however many there are.
    hears(LARGE, { chosenAt: Date.now() + reads * 1000 }, SINCE);
    return Promise.resolve(json({ account: { ...BREE, look: SMALL }, sessionId: "bree-1" }));
  }) as typeof fetch;
  signedOut();
  await loadSession();
  assert.deepEqual(lookNow(), SMALL);
  assert.deepEqual([kept().look, kept().signIn], [SMALL, HERE]);
  assert.equal(reads, 1, "it says nothing of this account's look, so there is no reason to read that again");
});

test("a save that finds no session signs the device out", async () => {
  const { page, answer } = await heldSaves();
  void chooseLook(LARGE, page);
  await settled();
  await answer(json({ error: "no_session" }, 401));
  const now = sessionState();
  assert.equal(now.status === "ready" && now.account, null);
  assert.equal(lookSaving(page), "idle");
});

test("an answer from before a new sign-in says nothing about it, and its own choice is sent once that answer is in", async () => {
  const { page, looks, answer } = await heldSaves();
  void chooseLook(LARGE, page);
  await settled();
  signedOut();
  signedIn(BREE);
  void chooseLook(SMALL, screenSession());
  await settled();
  assert.deepEqual(looks(), [LARGE]);
  await answer(json({ error: "no_session" }, 401));
  const now = sessionState();
  assert.equal(now.status === "ready" && now.account?.id, BREE.id, "the new sign-in stays");
  assert.deepEqual(looks(), [LARGE, SMALL]);
  await answer(json({ look: SMALL }));
  assert.equal(lookSaving(page), "idle");
});

test("a choice still on its way under one sign-in is never sent under the next, nor its failure told there", async () => {
  const { page, looks, answer } = await heldSaves();
  void chooseLook(LARGE, page);
  await settled();
  signedOut();
  signedIn({ ...BREE, id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c02", displayName: "Corin" });
  await answer(new TypeError("no network"));
  assert.deepEqual(looks(), [LARGE]);
  assert.equal(lookSaving(page), "idle");
});
