import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Account } from "#shared/accounts.ts";
import { ApiError } from "./api.ts";
import { accountChanged, loadSession, sessionGeneration, sessionState as snapshot, signedIn, signedOut } from "./session.ts";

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
