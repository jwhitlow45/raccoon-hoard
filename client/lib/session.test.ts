import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { DEFAULT_LOOK, type Account } from "#shared/accounts.ts";
import { ApiError } from "./api.ts";
import { device } from "./device.ts";
import { accountChanged, accountFieldsChanged, addressConfirmed, loadSession, onSignInMoved, reloadAccount, sessionGeneration, sessionState as snapshot, signedIn, signedOut, signOutFailed } from "./session.ts";
import { accountDeleted, signOutDevice, signOutRotated } from "./signOut.ts";

/**
 * The session store and late answers (docs/design/m1-accounts.md,
 * section 7): an answer to a request begun before a sign-out, a deletion
 * or another sign-in changes nothing.
 */

const BREE: Account = { id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", email: "bree@example.com", displayName: "Bree", emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK };
const CORIN: Account = { id: "0b5c2a91-3f6e-4d1a-8c7b-2f4e6a9d1b02", email: "corin@example.com", displayName: "Corin", emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK };
const CONFIG = { signup: "invite", email: false, turnstileSiteKey: null } as const;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answers /api/config and /api/account from `answers`, each held until its release is called. */
function heldFetch(answers: Record<string, () => Response>): Map<string, () => void> {
  const releases = new Map<string, () => void>();
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = String(input);
    const answer = answers[path];
    if (!answer) return Promise.reject(new TypeError(`no answer for ${path}`));
    return new Promise<Response>((resolve) => releases.set(path, () => resolve(answer())));
  }) as typeof fetch;
  return releases;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

async function ready(account: Account | null): Promise<void> {
  const releases = heldFetch({ "/api/config": json(CONFIG), "/api/account": account ? json({ account }) : json({ error: "no_session" }, 401) });
  const loading = loadSession();
  await Promise.resolve();
  for (const release of releases.values()) release();
  await loading;
}

test("an account change that answers after a sign-out, a deletion or another sign-in changes nothing", async () => {
  for (const after of ["sign-out", "deletion", "another sign-in"] as const) {
    await ready(BREE);
    const since = sessionGeneration();
    // The name change is in flight. Then the device signs out, is deleted, or signs in as someone else.
    if (after === "another sign-in") {
      signedOut();
      signedIn(CORIN);
    } else {
      signedOut();
    }
    accountChanged({ ...BREE, displayName: "Bree of the Vale" }, since);
    const now = snapshot();
    assert.equal(now.status, "ready");
    assert.deepEqual(now.status === "ready" && now.account, after === "another sign-in" ? CORIN : null, after);
  }
});

test("a load that nobody pressed for keeps the last one's failure on the screen until its answer, and one that ends after a newer one changes nothing (WORDS-OPUS-4)", async () => {
  heldFetch({});
  await loadSession();
  assert.equal(snapshot().status, "failed");

  const byItself = heldFetch({ "/api/config": json(CONFIG), "/api/account": json({ error: "internal" }, 500) });
  const hangs = loadSession(true);
  await Promise.resolve();
  assert.equal(snapshot().status, "failed", "not loading");

  await ready(BREE);
  assert.equal(snapshot().status, "ready");
  for (const release of byItself.values()) release();
  await hangs;
  assert.equal(snapshot().status, "ready", "its late failure takes nothing away");
});

test("a change that answers while the same sign-in holds applies", async () => {
  await ready(BREE);
  const since = sessionGeneration();
  accountChanged({ ...BREE, displayName: "Bree of the Vale" }, since);
  const now = snapshot();
  assert.equal(now.status === "ready" && now.account?.displayName, "Bree of the Vale");
});

test("an answer about some of the account sets only those fields, on the account still on screen", async () => {
  const accountNow = () => {
    const now = snapshot();
    return now.status === "ready" ? now.account : undefined;
  };
  const unconfirmed = { ...BREE, emailConfirmed: false };
  await ready(unconfirmed);
  const since = sessionGeneration();
  addressConfirmed(unconfirmed.email, since);
  assert.deepEqual(accountNow(), { ...unconfirmed, emailConfirmed: true }, "a confirmation marks the address on screen");

  const moved = { ...BREE, email: "bree@new.example.com", emailConfirmed: false };
  accountChanged(moved, since);
  addressConfirmed(BREE.email, since);
  assert.deepEqual(accountNow(), moved, "a confirmation of the address the account has left changes nothing");

  accountFieldsChanged(BREE.id, { displayName: "Bree of the Vale" }, since);
  assert.deepEqual(accountNow(), { ...moved, displayName: "Bree of the Vale" }, "a name change keeps the newer address");
  accountFieldsChanged(CORIN.id, { displayName: "Corin" }, since);
  assert.equal(accountNow()?.displayName, "Bree of the Vale", "an answer about another account changes nothing");

  signedOut();
  signedIn(unconfirmed);
  addressConfirmed(unconfirmed.email, since);
  accountFieldsChanged(BREE.id, { displayName: "Bree of the Vale" }, since);
  assert.deepEqual(accountNow(), unconfirmed, "nor one begun before a sign-in since");
});

test("a late answer that its session ended signs out only the sign-in it began under", async () => {
  await ready(BREE);
  const since = sessionGeneration();
  signedOut();
  signedIn(CORIN);
  signedOut(since);
  const now = snapshot();
  assert.deepEqual(now.status === "ready" && now.account, CORIN, "the later sign-in stays");
  signedOut(sessionGeneration());
  const after = snapshot();
  assert.equal(after.status === "ready" && after.account, null);
});

test("a boot answer about a sign-in that has ended since is dropped, and the store asks again", async () => {
  await ready(null);
  let releases = heldFetch({ "/api/config": json(CONFIG), "/api/account": json({ account: BREE }) });
  const loading = loadSession();
  await Promise.resolve();
  // The page signs in only once it is ready, so this stands for any
  // sign-in or sign-out that came between the load's start and its answer.
  signedIn(CORIN);
  const stale = releases;
  releases = heldFetch({ "/api/config": json(CONFIG), "/api/account": json({ account: CORIN }) });
  for (const release of stale.values()) release();
  // Let the stale answer land and the second load start.
  for (let i = 0; i < 20 && releases.size < 2; i++) await new Promise((r) => setTimeout(r, 1));
  assert.equal(snapshot().status, "loading", "the stale answer did not land");
  for (const release of releases.values()) release();
  await loading;
  const now = snapshot();
  assert.deepEqual(now.status === "ready" && now.account, CORIN);
});

test("a failed boot keeps the error, so the page can say whether the server answered", async () => {
  const releases = heldFetch({ "/api/config": json({ error: "rate_limited" }, 429, { "retry-after": "120" }), "/api/account": json({ error: "no_session" }, 401) });
  const loading = loadSession();
  await Promise.resolve();
  for (const release of releases.values()) release();
  await loading;
  const now = snapshot();
  assert.equal(now.status, "failed");
  assert.ok(now.status === "failed" && now.error instanceof ApiError && now.error.status === 429);
});

test("asking again after a change made from a link follows the server: the new address, a sign-out, or nothing once the device moved on or the ask failed", async () => {
  const accountNow = () => {
    const now = snapshot();
    return now.status === "ready" ? now.account : undefined;
  };
  const moved = { ...BREE, email: "bree@new.example.com", emailConfirmed: true };
  await ready(BREE);
  let releases = heldFetch({ "/api/account": json({ account: moved }) });
  let asking = reloadAccount(sessionGeneration());
  await Promise.resolve();
  releases.get("/api/account")!();
  await asking;
  assert.deepEqual(accountNow(), moved, "the device that asked, at its new address");

  releases = heldFetch({ "/api/account": json({ error: "no_session" }, 401) });
  asking = reloadAccount(sessionGeneration());
  await Promise.resolve();
  releases.get("/api/account")!();
  await asking;
  assert.equal(accountNow(), null, "another device of the account, signed out");

  signedIn(CORIN);
  const since = sessionGeneration();
  releases = heldFetch({ "/api/account": json({ error: "no_session" }, 401) });
  asking = reloadAccount(since);
  await Promise.resolve();
  signedOut();
  signedIn(BREE);
  releases.get("/api/account")!();
  await asking;
  assert.deepEqual(accountNow(), BREE, "an answer about a sign-in that has ended changes nothing");

  globalThis.fetch = (() => Promise.reject(new TypeError("offline"))) as typeof fetch;
  await reloadAccount(sessionGeneration());
  assert.deepEqual(accountNow(), BREE, "a failed ask leaves the store as it is");
});

test("a sign-out that fails with a live session in the browser shows that account signed in, with the words, until a sign-in or sign-out", async () => {
  await ready(CORIN);
  const since = sessionGeneration();
  signOutFailed(BREE, "Can't reach the server.", since);
  let now = snapshot();
  assert.deepEqual(now.status === "ready" && { account: now.account, failed: now.signOutFailed }, { account: BREE, failed: "Can't reach the server." });
  assert.notEqual(sessionGeneration(), since, "a new sign-in, so answers begun before it change nothing");
  accountChanged({ ...BREE, displayName: "Bree of the Vale" }, sessionGeneration());
  now = snapshot();
  assert.equal(now.status === "ready" && now.signOutFailed, "Can't reach the server.", "an account change keeps the words");
  signedOut();
  now = snapshot();
  assert.deepEqual(now.status === "ready" && { account: now.account, failed: now.signOutFailed }, { account: null, failed: undefined });
  signOutFailed(BREE, "late", sessionGeneration() - 1);
  now = snapshot();
  assert.equal(now.status === "ready" && now.account, null, "a failure begun before a sign-out since changes nothing");
  signOutFailed(BREE, "again", sessionGeneration());
  signedIn(CORIN);
  now = snapshot();
  assert.deepEqual(now.status === "ready" && { account: now.account, failed: now.signOutFailed }, { account: CORIN, failed: undefined });
});

test("a startup answer that names no one, delayed across another tab's sign-in, is dropped and the account read again, and one that never settles shows Try again (M3D-SEC-06)", async () => {
  // The first account read answers 401, after another tab signed in, which the channel says. The next answers Bree.
  let reads = 0;
  const hold: { release: () => void } = { release: () => undefined };
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/config") return Promise.resolve(json(CONFIG)());
    if (path !== "/api/account") return Promise.reject(new TypeError(`no answer for ${path}`));
    reads++;
    if (reads > 1) return Promise.resolve(json({ account: BREE })());
    return new Promise<Response>((resolve) => (hold.release = () => resolve(json({ error: "no_session" }, 401)())));
  }) as typeof fetch;
  const loading = loadSession();
  await Promise.resolve();
  device().epochs.heard();
  hold.release();
  await loading;
  const now = snapshot();
  assert.equal(reads, 2, "the stale answer was dropped and the account read again");
  assert.deepEqual(now.status === "ready" && now.account, BREE);
  // Another tab's change between every read: the page never shows a stale answer, and offers Try again.
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/config") return Promise.resolve(json(CONFIG)());
    device().epochs.heard();
    return Promise.resolve(json({ error: "no_session" }, 401)());
  }) as typeof fetch;
  await loadSession();
  assert.equal(snapshot().status, "failed");
});

test("account deletion and the sign-out after a password change's late answer, answered after a newer sign-in here, still show the device signed out (M3D-SEC-11)", async () => {
  for (const how of ["deletion", "rotated sign-out"] as const) {
    await ready(BREE);
    // The request waits. Meanwhile this tab signs in again, as another account.
    signedIn(CORIN);
    if (how === "deletion") await accountDeleted();
    else {
      globalThis.fetch = (() => Promise.resolve(new Response(null, { status: 204 }))) as typeof fetch;
      await signOutRotated();
    }
    const now = snapshot();
    assert.equal(now.status, "ready", how);
    assert.equal(now.status === "ready" && now.account, null, how);
  }
});

test("a sign-out whose success is answered after a newer sign-in here still shows the device signed out, and one the server refused keeps the newer sign-in (M3D-SEC-15)", async () => {
  for (const answer of [204, 500] as const) {
    await ready(BREE);
    let release = () => {};
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input) !== "/api/session") return Promise.reject(new TypeError(`no answer for ${String(input)}`));
      return new Promise<Response>((resolve) => (release = () => resolve(answer === 204 ? new Response(null, { status: 204 }) : json({ error: "internal" }, 500)())));
    }) as typeof fetch;
    const signingOut = signOutDevice().catch(() => "refused");
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The request waits. Meanwhile this tab signs in again, as another account.
    signedIn(CORIN);
    release();
    const result = await signingOut;
    const now = snapshot();
    assert.equal(now.status === "ready" && now.account, answer === 204 ? null : CORIN, String(answer));
    assert.equal(result, answer === 204 ? undefined : "refused");
  }
});

let pages = 0;
/** The sign-outs of a page that has just loaded, so nothing earlier has marked it. */
const fresh = async () => (await import(`./signOut.ts?load=${++pages}`)) as { maybeAtProvider: () => boolean; signOutDevice: (beforeShown?: () => void) => Promise<void> };

test("a sign-out sends one request, whose own answer says whether the provider may still have the person signed in", async () => {
  const { maybeAtProvider, signOutDevice } = await fresh();
  for (const [answer, says] of [[() => new Response(null, { status: 204 }), false], [json({ error: "internal" }, 500), false], [json({ linked: true }), true]] as const) {
    await ready(BREE);
    const asked: string[] = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      asked.push(`${init?.method ?? "GET"} ${String(input)}`);
      return Promise.resolve(answer());
    }) as typeof fetch;
    // The screen that follows draws the words at once, so they are there before it shows.
    let shown: boolean | null = null;
    await signOutDevice(() => (shown = maybeAtProvider())).catch(() => undefined);
    assert.equal(asked.filter((request) => request === "DELETE /api/session").length, 1);
    assert.equal(asked[0], "DELETE /api/session", "and nothing is asked before it");
    assert.deepEqual([shown ?? false, maybeAtProvider()], [says, says]);
  }
  // The provider's own session outlasts whoever signs in and out here meanwhile.
  await ready(CORIN);
  globalThis.fetch = (() => Promise.resolve(new Response(null, { status: 204 }))) as typeof fetch;
  await signOutDevice();
  assert.equal(maybeAtProvider(), true);
});

test("a sign-out in another tab, whether or not this one shows an account, and one whose answer was lost may leave the person at the provider", async () => {
  const { store, epochs } = device();
  let stored: string | null = null;
  let ended = "end 0";
  store.epochRaw = () => stored;
  store.endedRaw = () => ended;
  try {
    for (const account of [BREE, null]) {
      epochs.heard();
      await ready(account);
      const page = await fresh();
      stored = JSON.stringify({ account: BREE.id, session: "11111111-1111-4111-8111-111111111111", mark: "m1" });
      epochs.heard();
      const since = sessionGeneration();
      assert.equal(page.maybeAtProvider(), false, "a sign-in there says nothing");
      [stored, ended] = [null, `end ${pages}`];
      epochs.heard();
      const now = snapshot();
      // With no account there is no sign-in to end, so what the page asked goes on, such as Join's check of an invite.
      const moved = since + Number(account !== null);
      assert.deepEqual([page.maybeAtProvider(), now.status === "ready" && now.account, sessionGeneration()], [true, null, moved]);
      // Said twice, by the channel and by storage, it is one sign-out.
      epochs.heard();
      assert.equal(sessionGeneration(), moved);
    }
  } finally {
    delete (store as { epochRaw?: unknown }).epochRaw;
    delete (store as { endedRaw?: unknown }).endedRaw;
    epochs.heard();
  }

  await ready(BREE);
  const page = await fresh();
  globalThis.fetch = (() => Promise.reject(new TypeError("the answer was lost"))) as typeof fetch;
  await assert.rejects(page.signOutDevice(), { code: "network" });
  // The next finds no session, and has nothing to tell of.
  globalThis.fetch = (() => Promise.resolve(new Response(null, { status: 204 }))) as typeof fetch;
  await page.signOutDevice();
  assert.equal(page.maybeAtProvider(), true);
});

test("a tab signed in with no epoch of its own follows the stored one it last read: the same account's new session is no takeover, another account's is, and none stored signs it out (M4-HELD-CROSS-TAB, OPUS-1, OPUS-3)", async () => {
  // Outside a browser the tab adopts no epoch, as one whose binding failed. The epoch other tabs store is read through a stand-in.
  await ready(BREE);
  const { store, epochs } = device();
  const epoch = (account: Account, session: string, mark: string) => JSON.stringify({ account: account.id, session, mark });
  let stored: string | null = null;
  let ended: string | null = null;
  store.epochRaw = () => stored;
  store.endedRaw = () => ended;
  let moved = 0;
  const stop = onSignInMoved(() => moved++);
  try {
    const since = sessionGeneration();
    stored = epoch(BREE, "11111111-1111-4111-8111-111111111111", "m1");
    epochs.heard();
    // Another tab reads the account again and adopts the cookie's newer session, which may be this tab's own.
    stored = epoch(BREE, "22222222-2222-4222-8222-222222222222", "m2");
    epochs.heard();
    assert.equal(sessionGeneration(), since, "no takeover");
    assert.equal(moved, 0);
    // Another account signs in in another tab, which ends Bree's epoch.
    stored = epoch(CORIN, "33333333-3333-4333-8333-333333333333", "m3");
    ended = "end 1";
    epochs.heard();
    assert.equal(moved, 1, "taken over");
    assert.equal(sessionGeneration(), since + 1);
    const now = snapshot();
    assert.equal(now.status === "ready" && now.account?.id, BREE.id, "still shown until the page stops");
    // That sign-in signs out: this tab shows the device signed out.
    stored = null;
    ended = "end 2";
    epochs.heard();
    const after = snapshot();
    assert.equal(after.status === "ready" && after.account, null);
  } finally {
    stop();
    delete (store as { epochRaw?: unknown }).epochRaw;
    delete (store as { endedRaw?: unknown }).endedRaw;
    // The tab reads the device as it is again, so no later test meets the stand-ins' values.
    epochs.heard();
  }
});
