import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";
import { DEFAULT_LOOK, type Account } from "#shared/accounts.ts";
import { ApiError } from "./api.ts";
import { bindForm, pageSession, pageSessionNow, screenSession, SESSION_LOOKUP_MS, signInTakenOver, type Binding } from "./pageSession.ts";
import { loadedSessionId, loadSession, sessionState, signedIn, signedOut } from "./session.ts";

/**
 * The session ID page requests carry (docs/design/m3-pages.md,
 * D-261202-34): read once per sign-in, asked again after another, and
 * refused when the cookie now names an account other than the one on screen.
 */

const BREE: Account = { id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", email: "bree@example.com", displayName: "Bree", emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK };
const CORIN: Account = { id: "0b5c2a91-3f6e-4d1a-8c7b-2f4e6a9d1b02", email: "corin@example.com", displayName: "Corin", emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK };

const CONFIG = { signup: "invite", email: false, turnstileSiteKey: null } as const;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// The session store starts loading, and a sign-in changes the account only once it is ready.
before(async () => {
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const body = String(input) === "/api/config" ? CONFIG : { error: "no_session" };
    return Promise.resolve(new Response(JSON.stringify(body), { status: String(input) === "/api/config" ? 200 : 401, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  await loadSession();
});

/** Answers `GET /api/account` with each of `answers` in turn and counts the asks. */
function accountAnswers(...answers: (() => Promise<Response>)[]): { asks: () => number } {
  let asks = 0;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    assert.equal(String(input), "/api/account");
    const answer = answers[asks++];
    assert.ok(answer, "asked more often than expected");
    return answer();
  }) as typeof fetch;
  return { asks: () => asks };
}

const binding = (account: Account, sessionId: string) => () => Promise.resolve(new Response(JSON.stringify({ account, sessionId }), { status: 200, headers: { "content-type": "application/json" } }));

function signInAs(account: Account): void {
  signedOut();
  signedIn(account);
}

test("the session ID is read once per sign-in and asked again after another", async () => {
  signInAs(BREE);
  const fetched = accountAnswers(binding(BREE, "s1"), binding(BREE, "s2"));
  assert.deepEqual(await Promise.all([pageSession(), pageSession()]), ["s1", "s1"]);
  assert.equal(await pageSession(), "s1");
  assert.equal(fetched.asks(), 1);
  signInAs(BREE);
  assert.equal(await pageSession(), "s2");
  assert.equal(fetched.asks(), 2);
});

test("a cookie that names another account than the one on screen is refused as session_changed, and asked again next time", async () => {
  signInAs(BREE);
  const fetched = accountAnswers(binding(CORIN, "c1"), binding(BREE, "s3"));
  await assert.rejects(pageSession(), (err) => err instanceof ApiError && err.status === 409 && err.code === "session_changed");
  assert.equal(await pageSession(), "s3");
  assert.equal(fetched.asks(), 2);
});

test("a lost connection is asked again next time", async () => {
  signInAs(BREE);
  const fetched = accountAnswers(() => Promise.reject(new TypeError("offline")), binding(BREE, "s4"));
  await assert.rejects(pageSession(), (err) => err instanceof ApiError && err.code === "network");
  assert.equal(await pageSession(), "s4");
  assert.equal(fetched.asks(), 2);
});

test("a lookup that never answers is shared until it is aborted after 20 seconds, and the next call asks afresh (M5A1-ASTRA-13)", async (t) => {
  signInAs(BREE);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let aborted = 0;
  let asks = 0;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), "/api/account");
    asks++;
    if (asks > 1) return binding(BREE, "s9")();
    const signal = init?.signal;
    assert.ok(signal, "the lookup carries a signal");
    // A request that never answers ends only by its signal, as a browser's does.
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        aborted++;
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }) as typeof fetch;
  const first = pageSession();
  assert.equal(pageSession(), first, "a second caller shares the lookup out");
  t.mock.timers.tick(SESSION_LOOKUP_MS - 1);
  await Promise.resolve();
  assert.equal(aborted, 0, "not yet");
  assert.equal(pageSession(), first, "still shared");
  t.mock.timers.tick(1);
  await assert.rejects(first, (err) => err instanceof ApiError && err.code === "network");
  assert.equal(aborted, 1, "the lookup was ended, not left out");
  assert.equal(await pageSession(), "s9", "the next call asks afresh");
  assert.equal(asks, 2);
});

test("a lookup whose body never ends after its headers is aborted the same way, and is no answer", async (t) => {
  signInAs(BREE);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let asks = 0;
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    asks++;
    if (asks > 1) return binding(BREE, "s10")();
    const signal = init!.signal!;
    // Headers, then a body that stops until the signal ends it, as a browser's fetch ends its stream.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"account":'));
        signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
      },
    });
    return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  const first = pageSession();
  t.mock.timers.tick(SESSION_LOOKUP_MS);
  await assert.rejects(first, (err) => err instanceof ApiError && err.status === 0 && err.code === "network");
  assert.equal(await pageSession(), "s10");
});

test("an answer that lands after this tab signed in again is refused, and not kept for the new sign-in", async () => {
  signInAs(BREE);
  let release: () => void = () => {};
  const held = () => new Promise<Response>((resolve) => (release = () => resolve(binding(BREE, "s5")())));
  const fetched = accountAnswers(held, binding(BREE, "s6"));
  const early = pageSession();
  signInAs(BREE);
  release();
  await assert.rejects(early, (err) => err instanceof ApiError && err.status === 409 && err.code === "session_changed");
  assert.equal(await pageSession(), "s6");
  assert.equal(fetched.asks(), 2);
});

const refusedAs = (code: string) => () => Promise.reject(new ApiError(409, code as never, null));

test("a screen takes its session as it starts, so another tab's sign-in as the same account before its first request still stops it", async () => {
  signInAs(BREE);
  // A screen opened directly, the first page screen of this sign-in, then a sign-in in another tab makes s8.
  const fetched = accountAnswers(binding(BREE, "s7"), binding(BREE, "s8"));
  const screen = screenSession();
  assert.equal(fetched.asks(), 1, "asked as the screen started");
  const named: string[] = [];
  await assert.rejects(
    screen.run((id) => {
      named.push(id);
      return refusedAs("session_changed")();
    }),
    (err) => err instanceof ApiError && err.code === "session_changed",
  );
  assert.deepEqual(named, ["s7"], "its first request named the session it started under");
  // The refusal takes this tab's sign-in over, so every later screen stops too, until a sign-in in this tab (M3B-SEC-12).
  assert.ok(signInTakenOver());
  await assert.rejects(screenSession().run(async (id) => id), (err) => err instanceof ApiError && err.code === "session_changed");
  assert.equal(fetched.asks(), 1, "a taken-over sign-in asks nothing more");
  signInAs(BREE);
  assert.ok(!signInTakenOver(), "a sign-in in this tab starts afresh");
  assert.equal(await screenSession().run(async (id) => id), "s8");
  assert.equal(fetched.asks(), 2);
});

test("a screen's session is kept for its life, and a later screen of the same sign-in takes the kept one", async () => {
  signInAs(BREE);
  const fetched = accountAnswers(binding(BREE, "s9"));
  const screen = screenSession();
  assert.equal(await screen.run(async (id) => id), "s9");
  assert.equal(await screen.run(async (id) => id), "s9");
  assert.equal(await screenSession().run(async (id) => id), "s9");
  assert.equal(fetched.asks(), 1);
});

test("a screen whose first ask failed asks again at its next request, and one refused as another account stays stopped", async () => {
  signInAs(BREE);
  const fetched = accountAnswers(() => Promise.reject(new TypeError("offline")), binding(BREE, "s10"));
  const screen = screenSession();
  await assert.rejects(
    screen.run(async (id) => id),
    (err) => err instanceof ApiError && err.code === "network",
  );
  assert.equal(await screen.run(async (id) => id), "s10");
  assert.equal(fetched.asks(), 2);

  signInAs(BREE);
  const other = accountAnswers(binding(CORIN, "c2"));
  const stopped = screenSession();
  for (let i = 0; i < 2; i++) await assert.rejects(stopped.run(async (id) => id), (err) => err instanceof ApiError && err.code === "session_changed");
  assert.equal(other.asks(), 1, "a refusal is not asked again");
});

test("the session this tab loaded under is the one page requests name, never one another tab's sign-in as the same account put in the cookie since (M3B-SEC-13)", async () => {
  // The tab loads under l1, after the sign-in an earlier test left taken over. Another tab signs out and in as the
  // same account, so the cookie now names l2.
  signInAs(BREE);
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const body = String(input) === "/api/config" ? CONFIG : { account: BREE, sessionId: "l1" };
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  await loadSession();
  assert.equal(loadedSessionId(), "l1");
  // The screen's first ask fails, then asks again after the other tab's sign-in, and binds the tab's own session.
  const fetched = accountAnswers(() => Promise.reject(new TypeError("offline")), binding(BREE, "l2"));
  const screen = screenSession();
  await assert.rejects(screen.bind(), (err) => err instanceof ApiError && err.code === "network");
  assert.equal(await screen.bind(), "l1");
  assert.equal(fetched.asks(), 2);
  // A sign-in in this tab has no loaded session, so its first screen takes the cookie's.
  signInAs(BREE);
  assert.equal(loadedSessionId(), null);
  accountAnswers(binding(BREE, "l3"));
  assert.equal(await screenSession().bind(), "l3");
});

test("a screen refused as another account at its start takes the sign-in over at once, before any request", async () => {
  signInAs(BREE);
  accountAnswers(binding(CORIN, "c3"));
  const screen = screenSession();
  await assert.rejects(screen.bind(), (err) => err instanceof ApiError && err.code === "session_changed");
  assert.ok(signInTakenOver());
  signInAs(BREE);
  assert.ok(!signInTakenOver());
});

/** An answer held until its `release` is called. */
function heldAnswer(answer: () => Promise<Response>): { answer: () => Promise<Response>; release: () => void } {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  return { answer: () => held.then(answer), release };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("an older sign-in's late binding refusal never lifts the stop of the sign-in after it, in either order (M3B-ASTRA-20, M3B-SEC-14)", async () => {
  for (const lateFirst of [false, true]) {
    signInAs(BREE);
    // A screen of sign-in G1 asks, and its answer is held. This tab signs out and in again, as G2.
    const g1 = heldAnswer(binding(BREE, "g1"));
    accountAnswers(g1.answer, binding(BREE, "g2"));
    const old = screenSession();
    signInAs(BREE);
    const now = screenSession();
    const refuseNow = () => assert.rejects(now.run(refusedAs("session_changed")), (err) => err instanceof ApiError && err.code === "session_changed");
    if (lateFirst) {
      g1.release();
      await assert.rejects(old.bind(), (err) => err instanceof ApiError && err.code === "session_changed");
      assert.ok(!signInTakenOver(), "G1's refusal says nothing of G2");
      await refuseNow();
    } else {
      await refuseNow();
      g1.release();
      await assert.rejects(old.bind(), (err) => err instanceof ApiError && err.code === "session_changed");
    }
    await flush();
    assert.ok(signInTakenOver(), "G2 stays stopped");
  }
});

test("an older sign-in's late request refusal never lifts the stop of the sign-in after it, in either order", async () => {
  for (const lateFirst of [false, true]) {
    signInAs(BREE);
    accountAnswers(binding(BREE, "h1"), binding(BREE, "h2"));
    const old = screenSession();
    assert.equal(await old.bind(), "h1");
    signInAs(BREE);
    const now = screenSession();
    const refuse = (screen: typeof now) => assert.rejects(screen.run(refusedAs("session_changed")), (err) => err instanceof ApiError && err.code === "session_changed");
    if (lateFirst) {
      await refuse(old);
      assert.ok(!signInTakenOver());
      await refuse(now);
    } else {
      await refuse(now);
      await refuse(old);
    }
    assert.ok(signInTakenOver(), "the newer sign-in stays stopped");
  }
});

test("a form whose binding is answered 401 signs out the sign-in it began under, and a late 401 never signs out a newer one (M3B-ASTRA-21)", async () => {
  signInAs(BREE);
  accountAnswers(() => Promise.resolve(new Response(JSON.stringify({ error: "no_session" }), { status: 401, headers: { "content-type": "application/json" } })));
  const shown: Binding[] = [];
  bindForm(screenSession(), (b) => shown.push(b));
  await flush();
  const after = sessionState();
  assert.ok(after.status === "ready" && after.account === null, "the 401 signed this device out");

  signInAs(BREE);
  const late = heldAnswer(() => Promise.resolve(new Response(JSON.stringify({ error: "no_session" }), { status: 401, headers: { "content-type": "application/json" } })));
  accountAnswers(late.answer);
  const old = screenSession();
  bindForm(old, () => {});
  signInAs(CORIN);
  late.release();
  await flush();
  const now = sessionState();
  assert.ok(now.status === "ready" && now.account?.id === CORIN.id, "the newer sign-in stays signed in");
});

test("a screen begun with this sign-in's ID kept starts bound, and one begun without it or taken over does not (OPUS-24)", async () => {
  signInAs(BREE);
  assert.equal(pageSessionNow(), null);
  const fetched = accountAnswers(binding(BREE, "k1"));
  const first = screenSession();
  assert.ok(!first.startedBound);
  assert.equal(await first.bind(), "k1");
  assert.equal(pageSessionNow(), "k1");
  assert.ok(screenSession().startedBound);
  assert.equal(fetched.asks(), 1);
  await assert.rejects(first.run(refusedAs("session_changed")));
  assert.equal(pageSessionNow(), null);
  assert.ok(!screenSession().startedBound);
});

test("a screen whose first ask failed never binds the session of a sign-in made in this tab since", async () => {
  signInAs(BREE);
  accountAnswers(() => Promise.reject(new TypeError("offline")), binding(BREE, "m2"));
  const old = screenSession();
  await assert.rejects(old.bind(), (err) => err instanceof ApiError && err.code === "network");
  signInAs(BREE);
  assert.equal(await screenSession().bind(), "m2", "the newer sign-in's own screen binds");
  await assert.rejects(old.bind(), (err) => err instanceof ApiError && err.code === "session_changed");
  assert.ok(!signInTakenOver(), "and the old screen's refusal takes nothing over");
});
