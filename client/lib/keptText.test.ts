import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_LOOK, type Account } from "#shared/accounts.ts";
import { ApiError } from "./api.ts";
import type { BodyJson } from "#shared/editor/check.ts";
import type { SaveRequest } from "./autosave.ts";
import { forgetDmCopies } from "./fence.ts";
import { clearKept, deletesInCopy, dropKept, keepText, keptKey, keptPages, keptUnsaved, onKept, peekKept, tabDeletes, type Kept } from "./keptText.ts";
import type { SecretDeletes } from "./secretDeletes.ts";
import { screenSession, signInTakenOver } from "./pageSession.ts";
import { loadSession, sessionGeneration, signedIn, signedOut } from "./session.ts";

/*
 * Text an editor could not save, kept in the tab for the page's next
 * editor (M3C-ASTRA-01): one entry a page, told at once to an editor open
 * on the page, and gone once dropped. Each is the sign-in's that wrote it,
 * and never kept, told, shown or dropped under another (M3C-ASTRA-08).
 */

const entry = (text: string): Kept => ({ doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }, baseRev: 3, newLinks: {}, halt: { kind: "refused", code: "campaign_archived", detail: {} }, inCopy: true, older: false });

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

test("an answer that shows the account is no DM here any more drops the tab's deletions and saves of unknown outcome of the campaign's DM pages, though nothing else was kept and the device keeps no copy, so a promotion back sends nothing of them (M4C2-SEC-11)", () => {
  const signIn = sessionGeneration();
  const X = "00000000-0000-4000-8000-000000000001";
  const doc = (...ids: string[]): BodyJson => ({ type: "doc", content: [...ids.map((id) => ({ type: "secret", attrs: { id }, content: [{ type: "paragraph" }] })), { type: "paragraph" }] });
  /** A page's deletions with a save of unknown outcome that carried X and a deletion of X, as a DM's editor leaves them. */
  const possible = (key: string, dm: boolean): SecretDeletes => {
    const deletes = tabDeletes(key, signIn, dm);
    deletes.start({ rev: 4, ids: [] }, doc());
    const req: SaveRequest = { baseRev: 4, saveId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", doc: doc(X), newLinks: {} };
    deletes.sent(req);
    deletes.going(req);
    deletes.answered(req.saveId, { kind: "temporary", why: "network", retryAfter: null });
    deletes.add(X);
    assert.equal(deletes.waiting()?.saveId, req.saveId);
    assert.equal(deletes.owes(), true);
    return deletes;
  };
  const dmPage = possible(keptKey("c5", "p1"), true);
  const ownPage = possible(keptKey("c5", "p2"), false);
  const elsewhere = possible(keptKey("c6", "p1"), true);
  // No text was kept and this device keeps no copy, so the answer's fence has no epoch.
  forgetDmCopies("c5", { since: signIn, epoch: null, account: null, hold: null });
  assert.deepEqual([dmPage.waiting(), dmPage.owes()], [null, false], "the editor still open on the page holds nothing to send");
  const next = tabDeletes(keptKey("c5", "p1"), signIn, true);
  assert.notEqual(next, dmPage);
  assert.deepEqual([next.waiting(), next.owes(), next.kept()], [null, false, []], "the page's next editor, after a promotion back, sends nothing of the old save");
  assert.equal(tabDeletes(keptKey("c5", "p2"), signIn, false), ownPage, "an only-me page of its own keeps its own");
  assert.equal(ownPage.owes(), true);
  assert.equal(tabDeletes(keptKey("c6", "p1"), signIn, true), elsewhere, "another campaign's DM page keeps its own");
  assert.equal(elsewhere.owes(), true);
});

test("the tab's kept text, a deletion owed and a save of unknown outcome count for Reload's question while the device's copy doesn't hold them (M5A1-OPUS-22, M5A1-FABLE-25)", () => {
  clearKept();
  const signIn = sessionGeneration();
  const X = "00000000-0000-4000-8000-000000000002";
  const doc = (...ids: string[]): BodyJson => ({ type: "doc", content: [...ids.map((id) => ({ type: "secret", attrs: { id }, content: [{ type: "paragraph" }] })), { type: "paragraph" }] });
  assert.equal(keptUnsaved(), false);
  keepText(keptKey("c7", "p1"), { ...entry("Mira"), inCopy: false }, signIn);
  assert.equal(keptUnsaved(), true, "text an editor could not save as it closed, which the device refused to keep");
  keepText(keptKey("c7", "p1"), entry("Mira"), signIn);
  assert.equal(keptUnsaved(), false, "the same text the page's copy on the device holds, which a reload never takes");
  dropKept(keptKey("c7", "p1"), signIn);
  assert.equal(keptUnsaved(), false);
  const deletes = tabDeletes(keptKey("c7", "p2"), signIn, true);
  deletes.start({ rev: 4, ids: [X] }, doc(X));
  assert.equal(keptUnsaved(), false, "a page's deletions with nothing owed");
  deletes.add(X);
  assert.equal(keptUnsaved(), true, "a deletion no stored save has named");
  deletesInCopy(keptKey("c7", "p2"), signIn, true);
  assert.equal(keptUnsaved(), false, "one the copy closed over");
  deletesInCopy(keptKey("c7", "p2"), signIn + 1, false);
  assert.equal(keptUnsaved(), false, "another sign-in's word changes nothing");
  deletesInCopy(keptKey("c7", "p2"), signIn, false);
  assert.equal(keptUnsaved(), true, "one an editor's copy writes anew, or the device refused");
  deletes.read({ rev: 5, ids: [] });
  assert.equal(keptUnsaved(), false, "the page no longer stores the secret");
  const req: SaveRequest = { baseRev: 5, saveId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", doc: doc(), newLinks: {} };
  deletes.sent(req);
  deletes.going(req);
  deletes.answered(req.saveId, { kind: "temporary", why: "network", retryAfter: null });
  assert.equal(keptUnsaved(), true, "a save whose answer was lost");
  deletesInCopy(keptKey("c7", "p2"), signIn, true);
  assert.equal(keptUnsaved(), false, "one the copy closed over, which its sender sends again with the same ID");
  deletesInCopy(keptKey("c7", "p2"), signIn, false);
  clearKept();
  assert.equal(keptUnsaved(), false, "a new sign-in clears them");
});

test("another sign-in taking this one over clears every entry at once, from the takeover itself, with no page screen open (M3C-ASTRA-11)", async () => {
  const bree: Account = { id: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", email: "bree@example.com", displayName: "Bree", emailConfirmed: null, hasPassword: true, look: DEFAULT_LOOK };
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
