import assert from "node:assert/strict";
import { test } from "node:test";
import type { PageAudience } from "#shared/pages.ts";
import type { KnowsEntry } from "#shared/whoKnows.ts";
import { appendEntries, itemOf, keepEntries, letsRead, shareAgainTo, sharesAgain } from "./whoKnows.ts";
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

test("a list read again keeps the entries asked for as they were, each after the entry it followed among those no longer read", () => {
  const of = (ids: string, reads = false) => [...ids].map((pageId) => entry({ pageId, reads }));
  const ids = (list: readonly KnowsEntry[]) => list.map((e) => `${e.pageId}${e.reads ? "" : "-"}`).join(" ");
  const shown = [...of("ab", true), ...of("wxyz")];
  // Shared again, so what is read has it at the top.
  assert.equal(ids(keepEntries(shown, [...of("yab", true), ...of("wxz")], new Set(["y"]))), "a b w- x- y- z-");
  assert.equal(ids(keepEntries(shown, [...of("wab", true), ...of("xyz")], new Set(["w"]))), "a b w- x- y- z-", "the first of them");
  assert.equal(ids(keepEntries(shown, [...of("wxab", true), ...of("yz")], new Set(["w", "x"]))), "a b w- x- y- z-", "two in a row");
  assert.equal(ids(keepEntries(shown, [...of("xab", true), ...of("z")], new Set(["x", "z"]))), "a b x- z-", "after the last that is still there");
  assert.equal(ids(keepEntries(of("w"), of("w", true), new Set(["w"]))), "w-", "alone");
  assert.equal(ids(keepEntries(of("w"), [], new Set(["w"]))), "w-", "a Player's list, once the party reads it");
  assert.equal(ids(keepEntries(shown, of("ba", true), new Set())), "b a", "nothing kept");
});

test("an audience lets a list's member read by the party's or by their own name in it", () => {
  assert.deepEqual([letsRead(partyAudience, bree), letsRead(partyAudience, party)], [true, true]);
  assert.deepEqual([letsRead(chosen("b", "c"), bree), letsRead(chosen("c"), bree), letsRead(chosen("b"), party)], [true, false, false]);
  assert.deepEqual([letsRead(dms, bree), letsRead({ kind: "author" }, party)], [false, false]);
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
