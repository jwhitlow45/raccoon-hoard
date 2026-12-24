import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { DEFAULT_LOOK, type Account, type Look } from "#shared/accounts.ts";
import { applyLook, canScale, EASY_FONT_ATTRIBUTE, keepLook, LOOK_KEY, lookFrom, lookKept, lookMoment, lookNow, lookSaved, onLook, scaleNow, startLook, zoomsTruly } from "./look.ts";
import { lookHeard } from "./lookSave.ts";
import { loadSession, sessionState, signedIn, signedOut } from "./session.ts";
import { accountDeleted, signOutDevice, signOutRotated } from "./signOut.ts";
import { SCALE_PROPERTY } from "./theme.ts";

/** The look this device draws in (docs/design/m6-players.md, section 5.12). */

const LARGE: Look = { scale: 130, easyFont: true };

/** A screen that keeps what is drawn on it, and a storage, which refuses everything when `full`. */
function fakeScreen(opts: { kept?: string; scales?: boolean; full?: boolean; blocked?: boolean; signIn?: string } = {}) {
  const styles = new Map<string, string>();
  const attributes = new Set<string>();
  const stored = new Map<string, string>(opts.kept === undefined ? [] : [[LOOK_KEY, opts.kept]]);
  const refuse = () => {
    if (opts.full) throw new DOMException("refused", "QuotaExceededError");
  };
  startLook({
    root: { style: { setProperty: (name: string, value: string | null) => void styles.set(name, String(value)), removeProperty: (name: string) => (styles.delete(name), "") } },
    page: {
      toggleAttribute: (name: string, on?: boolean) => {
        if (on) attributes.add(name);
        else attributes.delete(name);
        return on === true;
      },
    },
    storage: opts.blocked ? null : {
      getItem: (key: string) => (refuse(), stored.get(key) ?? null),
      setItem: (key: string, value: string) => (refuse(), void stored.set(key, value)),
      removeItem: (key: string) => (refuse(), void stored.delete(key)),
    },
    scales: opts.scales ?? true,
    signIn: () => opts.signIn ?? null,
  });
  return { styles, attributes, stored };
}

const drawn = (screen: ReturnType<typeof fakeScreen>) => ({ zoom: screen.styles.get("zoom") ?? null, scale: screen.styles.get(SCALE_PROPERTY) ?? null, easyFont: screen.attributes.has(EASY_FONT_ATTRIBUTE) });
const PLAIN = { zoom: null, scale: null, easyFont: false };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("a kept text is a look only when it is exactly one, and else the one every account starts with", () => {
  assert.deepEqual(lookFrom('{"scale":130,"easyFont":true}'), LARGE);
  for (const text of [null, "", "130", "null", "{", "[]", "{}", '{"scale":130}', '{"scale":200,"easyFont":true}', '{"scale":"130","easyFont":true}', '{"scale":130,"easyFont":1}', '"</style>"']) {
    assert.deepEqual(lookFrom(text), DEFAULT_LOOK, String(text));
  }
});

test("the kept look draws before anything else, as the root's zoom, its scale and the document's mark", () => {
  assert.deepEqual(drawn(fakeScreen({ kept: JSON.stringify(LARGE) })), { zoom: "1.3", scale: "1.3", easyFont: true });
  assert.deepEqual(drawn(fakeScreen()), PLAIN, "a device that keeps none draws as it is");
  assert.deepEqual(drawn(fakeScreen({ kept: JSON.stringify(LARGE), full: true })), PLAIN, "and so does one that refuses to say");
});

test("a new look draws at once, tells what reads it, and is kept, but for the usual one of nobody, which leaves nothing behind", () => {
  const screen = fakeScreen();
  const seen: number[] = [];
  const stop = onLook(() => seen.push(scaleNow()));
  applyLook({ scale: 85, easyFont: false });
  assert.deepEqual(drawn(screen), { zoom: "0.85", scale: "0.85", easyFont: false });
  assert.deepEqual(lookFrom(screen.stored.get(LOOK_KEY) ?? null), { scale: 85, easyFont: false });
  applyLook({ scale: 85, easyFont: true });
  assert.deepEqual(drawn(screen), { zoom: "0.85", scale: "0.85", easyFont: true });
  applyLook(DEFAULT_LOOK);
  assert.deepEqual(drawn(screen), PLAIN);
  assert.equal(screen.stored.size, 0);
  assert.deepEqual(seen, [0.85, 0.85, 1]);
  stop();
});

test("a device that refuses to keep a look, or has nowhere to, draws it all the same", () => {
  for (const refusal of [{ full: true }, { blocked: true }]) {
    const screen = fakeScreen(refusal);
    assert.deepEqual(drawn(screen), PLAIN);
    applyLook(LARGE);
    assert.deepEqual(drawn(screen), { zoom: "1.3", scale: "1.3", easyFont: true });
  }
});

test("another tab's look draws here too, and nothing else it keeps, or a clear, changes this one", () => {
  const screen = fakeScreen();
  lookHeard({ key: LOOK_KEY, newValue: JSON.stringify(LARGE) });
  assert.deepEqual(drawn(screen), { zoom: "1.3", scale: "1.3", easyFont: true });
  lookHeard({ key: null, newValue: null });
  lookHeard({ key: "hoard.epoch", newValue: null });
  assert.deepEqual(lookNow(), LARGE);
  lookHeard({ key: LOOK_KEY, newValue: null });
  assert.deepEqual(drawn(screen), PLAIN);
});

test("a look kept under a sign-in names it and says when it was chosen and when the account had it, the usual one too", () => {
  const screen = fakeScreen({ signIn: "mark-1" });
  const kept = () => lookKept(screen.stored.get(LOOK_KEY) ?? null);
  applyLook(LARGE, { chosenAt: 5 });
  assert.deepEqual(kept(), { look: LARGE, signIn: "mark-1", times: { chosenAt: 5 } });
  applyLook(DEFAULT_LOOK, { chosenAt: 6 });
  lookSaved();
  const { look, times } = kept();
  assert.deepEqual(look, DEFAULT_LOOK);
  assert.equal(times.chosenAt, 6);
  assert.ok(times.knownAt !== undefined && times.knownAt > 6);
  for (const text of [null, "", "null", "{", '{"chosenAt":5}', '{"scale":130,"easyFont":true,"chosenAt":"5"}']) assert.deepEqual(lookKept(text), { look: DEFAULT_LOOK, signIn: null, times: {} }, String(text));
  assert.deepEqual(drawn(fakeScreen({ kept: JSON.stringify({ ...LARGE, signIn: "mark-0", chosenAt: 5 }) })), { zoom: "1.3", scale: "1.3", easyFont: true }, "it draws at the next visit, whoever chose it");
});

test("a look kept once nobody is signed in says neither, so the device tells no one when its last person was here", () => {
  const screen = fakeScreen();
  applyLook(LARGE, { chosenAt: 5 });
  assert.equal(screen.stored.get(LOOK_KEY), JSON.stringify(LARGE));
});

test("the moment of a choice is after all this tab has heard of, though the device's clock was set back", () => {
  fakeScreen({ signIn: "mark-1" });
  const ahead = Date.now() + 60_000;
  applyLook(LARGE, { knownAt: ahead });
  assert.equal(lookMoment(), ahead + 1);
  fakeScreen({ kept: JSON.stringify({ ...LARGE, signIn: "mark-1", chosenAt: ahead + 5 }) });
  assert.equal(lookMoment(), ahead + 6, "at a page's start too");
});

test("a browser that cannot scale truly draws at 100% with the chosen font, and keeps the size that was chosen", () => {
  const screen = fakeScreen({ scales: false });
  applyLook(LARGE);
  assert.deepEqual(drawn(screen), { zoom: null, scale: null, easyFont: true });
  assert.equal(canScale(), false);
  assert.equal(scaleNow(), 1);
  assert.deepEqual(lookNow(), LARGE);
  assert.deepEqual(lookFrom(screen.stored.get(LOOK_KEY) ?? null), LARGE);
});

/** A document whose one element, once zoomed, measures `width`. */
function pageMeasuring(width: (zoom: number) => number) {
  const left: unknown[] = [];
  const probe = {
    zoom: 1,
    style: { cssText: "", setProperty: (_name: string, value: string) => void (probe.zoom = Number(value)) },
    getBoundingClientRect: () => ({ width: width(probe.zoom) }),
    remove: () => void left.splice(0),
  };
  return { page: { createElement: () => probe, body: { append: (el: unknown) => void left.push(el) } } as unknown as Document, left };
}

test("the probe believes a browser whose rectangle is as large as it draws, and no other, and leaves nothing in the page", () => {
  const standard = pageMeasuring((zoom) => 100 * zoom);
  assert.equal(zoomsTruly(standard.page), true);
  assert.deepEqual(standard.left, []);
  assert.equal(zoomsTruly(pageMeasuring(() => 100).page), false, "an older Safari gives the size before the zoom");
  assert.equal(zoomsTruly(pageMeasuring((zoom) => 100 / zoom).page), false);
});

const BREE: Account = { id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", email: "bree@example.com", displayName: "Bree", emailConfirmed: null, hasPassword: true, look: LARGE };

/** Answers what a page load and a sign-out ask for, and clears the storage as a sign-out's `Clear-Site-Data` does. */
function answering(account: Account | null, screen: ReturnType<typeof fakeScreen>): void {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) === "/api/config") return json({ signup: "invite", email: false, turnstileSiteKey: null, imageFetch: false });
    if (String(input) === "/api/account") return account ? json({ account, sessionId: "0b5c2a91-3f6e-4d1a-8c7b-2f4e6a9d1b02" }) : json({ error: "no_session" }, 401);
    screen.stored.clear();
    return new Response(null, { status: 204 });
  }) as typeof fetch;
}

test("the account's answer brings its look, at a page's load and at a sign-in, and no one signed in leaves the device's own", async () => {
  const screen = fakeScreen({ kept: '{"scale":85,"easyFont":false}' });
  answering(null, screen);
  await loadSession();
  assert.deepEqual(lookNow(), { scale: 85, easyFont: false }, "the screens before sign-in draw in the look this device kept");
  signedIn({ ...BREE, look: { scale: 115, easyFont: false } });
  assert.deepEqual(lookNow(), { scale: 115, easyFont: false });
  answering(BREE, screen);
  await loadSession();
  assert.deepEqual(lookNow(), LARGE);
  assert.deepEqual(lookFrom(screen.stored.get(LOOK_KEY) ?? null), LARGE);
});

test("a page's load that another tab's choice overtakes reads the account again, so a look from before it is neither drawn nor kept", async (t) => {
  // One millisecond throughout, so a save lands in the very one the read began in.
  const at = Date.now();
  t.mock.method(Date, "now", () => at);
  const SMALL: Look = { scale: 85, easyFont: false };
  for (const [name, reads, drawnLast] of [
    ["saved meanwhile", [SMALL, LARGE], LARGE],
    ["the same look, as when many tabs open together", [LARGE], LARGE],
    ["never the one the account answers", [SMALL], LARGE],
  ] as const) {
    const screen = fakeScreen({ signIn: "mark-1" });
    signedOut();
    let read = 0;
    answering(BREE, screen);
    const answer = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== "/api/account") return answer(input, init);
      const look = reads[Math.min(read++, reads.length - 1)]!;
      // Heard once the server has read the account's row and before this tab has the answer. A choice each time, in the last case.
      if (read === 1 || reads.length === 1) lookHeard({ key: LOOK_KEY, newValue: JSON.stringify({ ...LARGE, signIn: "mark-1", chosenAt: lookMoment() - 50, knownAt: lookMoment() }) });
      return Response.json({ account: { ...BREE, look }, sessionId: "0b5c2a91-3f6e-4d1a-8c7b-2f4e6a9d1b02" });
    }) as typeof fetch;
    await loadSession();
    const now = sessionState();
    assert.equal(now.status === "ready" && now.account?.id, BREE.id, name);
    assert.deepEqual(lookNow(), drawnLast, name);
    assert.equal(read, name === "saved meanwhile" ? 2 : name.startsWith("never") ? 5 : 1, name);
  }
});

test("the look stays on the device after each way out, though the answer clears the storage", async () => {
  for (const [name, leave] of Object.entries({ signOutDevice, signOutRotated })) {
    const screen = fakeScreen();
    signedIn(BREE);
    answering(null, screen);
    await leave();
    assert.deepEqual(lookFrom(screen.stored.get(LOOK_KEY) ?? null), LARGE, name);
    assert.deepEqual(lookNow(), LARGE, name);
  }
  const screen = fakeScreen();
  signedIn(BREE);
  screen.stored.clear();
  await accountDeleted();
  assert.deepEqual(lookFrom(screen.stored.get(LOOK_KEY) ?? null), LARGE, "accountDeleted");
  signedOut();
  keepLook();
  assert.deepEqual(lookNow(), LARGE);
});
