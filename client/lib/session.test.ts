import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Account } from "#shared/accounts.ts";
import { ApiError } from "./api.ts";
import { accountChanged, accountFieldsChanged, addressConfirmed, loadSession, reloadAccount, sessionGeneration, sessionState as snapshot, signedIn, signedOut, signOutFailed } from "./session.ts";

/**
 * The session store and late answers (docs/design/m1-accounts.md,
 * section 7): an answer to a request begun before a sign-out, a deletion
 * or another sign-in changes nothing.
 */

const BREE: Account = { id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", email: "bree@example.com", displayName: "Bree", emailConfirmed: null };
const CORIN: Account = { id: "0b5c2a91-3f6e-4d1a-8c7b-2f4e6a9d1b02", email: "corin@example.com", displayName: "Corin", emailConfirmed: null };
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
