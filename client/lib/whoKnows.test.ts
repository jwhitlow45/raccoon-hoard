import assert from "node:assert/strict";
import { test } from "node:test";
import type { PageAudience } from "#shared/pages.ts";
import type { KnowsEntry } from "#shared/whoKnows.ts";
import { appendEntries, itemOf, shareAgainTo, sharesAgain } from "./whoKnows.ts";
import type { KnowsWho } from "./whoKnowsWords.ts";

/** What Who knows what decides on the device: Share again's audience, where it is offered, and the next 100 entries (docs/design/m4-audiences.md, section 5.5). */

const bree: KnowsWho = { kind: "player", id: "b", displayName: "Bree" };
const party: KnowsWho = { kind: "party" };
const chosen = (...ids: string[]): PageAudience => ({ kind: "chosen", readers: ids.map((id) => ({ id, displayName: id.toUpperCase() })) });
const dms: PageAudience = { kind: "dms", readers: [] };
const partyAudience: PageAudience = { kind: "party", readers: [] };

function entry(over: Partial<KnowsEntry>): KnowsEntry {
  return { entry: over.pageId ?? "p", item: "page", pageId: "p", title: "Ledger", type: "lore", reads: false, trashed: false, audience: dms, change: null, cover: null, ...over };
}

test("Share again asks for the party on the party's list, and adds the Player to the page's chosen Players", () => {
  assert.deepEqual(shareAgainTo({ audience: dms }, party), { kind: "party", readers: [] });
  assert.deepEqual(shareAgainTo({ audience: chosen("c") }, party), { kind: "party", readers: [] });
  assert.deepEqual(shareAgainTo({ audience: dms }, bree), { kind: "chosen", readers: ["b"] });
  assert.deepEqual(shareAgainTo({ audience: chosen("e", "c") }, bree), { kind: "chosen", readers: ["b", "c", "e"] }, "every Player it is shared with stays, sorted");
});

test("Share again asks for nothing that would not let the member read the page", () => {
  assert.equal(shareAgainTo({ audience: partyAudience }, bree), null, "the party reads it already, so only the trash keeps it from Bree");
  assert.equal(shareAgainTo({ audience: partyAudience }, party), null);
  assert.equal(shareAgainTo({ audience: chosen("b", "c") }, bree), null, "Bree is chosen already");
  assert.equal(shareAgainTo({ audience: { kind: "author" } }, bree), null);
  assert.equal(shareAgainTo({ audience: { kind: "author" } }, party), null);
});

test("Share again is offered only on a page no longer read, out of the trash, in an open campaign", () => {
  assert.equal(sharesAgain(entry({}), bree, false), true);
  assert.equal(sharesAgain(entry({}), party, false), true);
  assert.equal(sharesAgain(entry({ reads: true }), bree, false), false);
  assert.equal(sharesAgain(entry({ trashed: true }), bree, false), false, "a page in the trash waits for Restore");
  assert.equal(sharesAgain(entry({}), bree, true), false, "an archived campaign changes nothing");
  assert.equal(sharesAgain(entry({ trashed: true, audience: partyAudience }), party, false), false);
});

test("the next 100 entries join those shown, each page once, a moved one keeping the place it was shown at", () => {
  const [a, b, c] = ["a", "b", "c"].map((pageId) => entry({ pageId }));
  assert.deepEqual(
    appendEntries([a!, b!], [b!, c!]).map((e) => e.pageId),
    ["a", "b", "c"],
  );
  assert.deepEqual(appendEntries([], [c!]).map((e) => e.pageId), ["c"]);
});

test("an item's entry is its own: Share again sends its item, an item whose audience names the member waits for its page, and a page's items each join the list once", () => {
  assert.deepEqual(itemOf(entry({ item: "secret", secretId: "s1" })), { kind: "secret", id: "s1" });
  assert.deepEqual(itemOf(entry({ item: "title" })), { kind: "title" });
  assert.deepEqual(itemOf(entry({ item: "field", key: "status" })), { kind: "field", key: "status" });
  assert.deepEqual(itemOf(entry({})), { kind: "page" });
  // An item's entry that does not say which item is none, never the page in its place, and offers no Share again (M4C4-OPUS-7).
  assert.equal(itemOf(entry({ item: "secret" })), null);
  assert.equal(itemOf(entry({ item: "field" })), null);
  assert.equal(sharesAgain(entry({ item: "secret", audience: dms }), bree, false), false);
  assert.equal(sharesAgain(entry({ item: "field", audience: dms }), party, false), false);
  // Shared with Bree already, so only sharing the page lets her read it, which its own entry offers.
  assert.equal(sharesAgain(entry({ item: "secret", secretId: "s1", audience: chosen("b") }), bree, false), false);
  assert.equal(sharesAgain(entry({ item: "secret", secretId: "s1", audience: dms }), bree, false), true);
  const page = entry({ pageId: "a", entry: "a" });
  const secret = entry({ pageId: "a", entry: "a/secret/s1", item: "secret", secretId: "s1" });
  const title = entry({ pageId: "a", entry: "a/title/", item: "title" });
  assert.deepEqual(
    appendEntries([page, secret], [secret, title]).map((e) => e.entry),
    ["a", "a/secret/s1", "a/title/"],
  );
});
