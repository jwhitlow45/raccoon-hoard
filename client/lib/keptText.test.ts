import assert from "node:assert/strict";
import { test } from "node:test";
import type { Account } from "#shared/accounts.ts";
import { ApiError } from "./api.ts";
import { dropKept, keepText, keptKey, keptPages, onKept, peekKept, type Kept } from "./keptText.ts";
import { screenSession, signInTakenOver } from "./pageSession.ts";
import { loadSession, sessionGeneration, signedIn, signedOut } from "./session.ts";

/*
 * Text an editor could not save, kept in the tab for the page's next
 * editor (M3C-ASTRA-01): one entry a page, told at once to an editor open
 * on the page, and gone once dropped. Each is the sign-in's that wrote it,
 * and never kept, told, shown or dropped under another (M3C-ASTRA-08).
 */

const entry = (text: string): Kept => ({ doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }, baseRev: 3, halt: { kind: "refused", code: "campaign_archived", detail: {} } });

test("a kept entry is the page's, until dropped, and an editor open on the page hears of it at once", () => {
  const signIn = sessionGeneration();
  const key = keptKey("c1", "p1");
  assert.equal(peekKept(key, signIn), null);
  const heard: Kept[] = [];
  const stop = onKept(key, signIn, (e) => heard.push(e));
  keepText(key, entry("Mira"), signIn);
  assert.deepEqual(heard, [entry("Mira")]);
  assert.deepEqual(peekKept(key, signIn), entry("Mira"));
  assert.deepEqual(peekKept(keptKey("c1", "p2"), signIn), null, "another page's is its own");
  stop();
  keepText(key, entry("Ash"), signIn);
  assert.equal(heard.length, 1, "a listener that stopped hears nothing");
  dropKept(key, signIn);
  assert.equal(peekKept(key, signIn), null);
});

test("a new sign-in clears every entry at once, and text an editor of the sign-in before leaves after it is never kept, told or shown", () => {
  const before = sessionGeneration();
  keepText(keptKey("c1", "p3"), entry("Mira"), before);
  keepText(keptKey("c1", "p4"), entry("Ash"), before);
  assert.equal(keptPages(), 2);
  // An editor of the sign-in before, still listening as it closes.
  const staleHeard: Kept[] = [];
  const stale = onKept(keptKey("c1", "p3"), before, (e) => staleHeard.push(e));
  signedOut();
  assert.equal(keptPages(), 0, "cleared as the sign-in ended, not at the next read");
  const after = sessionGeneration();
  const heard: Kept[] = [];
  const stop = onKept(keptKey("c1", "p3"), after, (e) => heard.push(e));
  // The editor of the sign-in before closes, and its last save is answered now.
  keepText(keptKey("c1", "p3"), entry("Written before"), before);
  assert.equal(keptPages(), 0);
  assert.deepEqual(heard, [], "an editor of the sign-in now hears nothing of it");
  assert.equal(peekKept(keptKey("c1", "p3"), after), null);
  // Its late drop takes nothing the sign-in now kept.
  keepText(keptKey("c1", "p3"), entry("Written now"), after);
  dropKept(keptKey("c1", "p3"), before);
  assert.deepEqual(peekKept(keptKey("c1", "p3"), after), entry("Written now"));
  assert.equal(peekKept(keptKey("c1", "p3"), before), null, "nor does an editor of the sign-in before see it");
  assert.deepEqual(staleHeard, [], "nor hear of it");
  stop();
  stale();
});

test("another sign-in taking this one over clears every entry at once, from the takeover itself, with no page screen open (M3C-ASTRA-11)", async () => {
  const bree: Account = { id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", email: "bree@example.com", displayName: "Bree", emailConfirmed: null };
  const realFetch = globalThis.fetch;
  // The app loads signed out, then signs in in this tab, and the screen's first ask binds its session.
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    const [status, body] = url === "/api/config" ? [200, { signup: "invite", email: false, turnstileSiteKey: null }] : url === "/api/account" ? [200, { account: bree, sessionId: "s1" }] : [401, { error: "no_session" }];
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  try {
    await loadSession();
    signedIn(bree);
    const signIn = sessionGeneration();
    keepText(keptKey("c2", "p1"), entry("Mira"), signIn);
    keepText(keptKey("c2", "p2"), entry("Ash"), signIn);
    assert.equal(keptPages(), 2);
    // A list's request, say, names the session and the server refuses it: another sign-in took this one over.
    await assert.rejects(
      screenSession().run(() => Promise.reject(new ApiError(409, "session_changed", null))),
      (err) => err instanceof ApiError && err.code === "session_changed",
    );
    assert.ok(signInTakenOver());
    assert.equal(keptPages(), 0, "cleared as the takeover came, with no page screen to clear it");
    keepText(keptKey("c2", "p1"), entry("Written after"), signIn);
    assert.equal(keptPages(), 0, "and nothing is kept under the sign-in taken over");
  } finally {
    globalThis.fetch = realFetch;
  }
});
