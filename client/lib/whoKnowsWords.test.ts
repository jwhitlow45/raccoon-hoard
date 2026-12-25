import assert from "node:assert/strict";
import { test } from "node:test";
import type { KnowsEntry } from "#shared/whoKnows.ts";
import { itemWords, countWords, emptyWords, entryLine, entryName, entryNamed, entryWords, justNowWords, KNOWS_WORDS, notPlayerWords, shareAgainName, sharedRoom, showRestWords, whoWords, type KnowsWho } from "./whoKnowsWords.ts";

/** The words of Who knows what (docs/design/m4-audiences.md, section 5.5, Appendix C). */

const bree: KnowsWho = { kind: "player", id: "b", displayName: "Bree" };
const party: KnowsWho = { kind: "party" };
const now = new Date("2026-12-07T12:00:00");
const dec = (day: number) => new Date(2026, 11, day, 9, 41).toISOString();

function entry(over: Partial<KnowsEntry>): KnowsEntry {
  return { entry: "p", item: "page", pageId: "p", title: "Mira Vell", type: "person", reads: true, trashed: false, audience: { kind: "chosen", readers: [{ id: "b", displayName: "Bree" }] }, change: { at: dec(4), hidden: false, via: "chosen" }, cover: null, ...over };
}

test("the screen's own words, as Appendix C writes them", () => {
  assert.equal(KNOWS_WORDS.title, "Who knows what");
  assert.equal(KNOWS_WORDS.intro, "What each player can read, and what was hidden from them again.");
  assert.equal(KNOWS_WORDS.readsNow, "Reads now");
  assert.equal(KNOWS_WORDS.hiddenAgain, "Hidden again");
  assert.equal(KNOWS_WORDS.shareAgain, "Share again");
  assert.equal(KNOWS_WORDS.showMore, "Show more");
  assert.equal(whoWords(bree), "Bree");
  assert.equal(whoWords(party), "The party");
});

test("a line says how much is in it, the party's of what is shared, a Player's of what is theirs beyond it", () => {
  assert.equal(countWords(party, { reads: 17, hidden: 2 }), "17 shared, 2 hidden again");
  assert.equal(countWords(party, { reads: 1, hidden: 0 }), "1 shared");
  assert.equal(countWords(party, { reads: 0, hidden: 0 }), "nothing yet");
  assert.equal(countWords(party, { reads: 0, hidden: 1 }), "nothing now, 1 hidden again", "never yet over what they may remember");
  assert.equal(countWords(bree, { reads: 2, hidden: 1 }), "2 of their own, 1 hidden again");
  assert.equal(countWords(bree, { reads: 0, hidden: 0 }), "nothing of their own");
  assert.equal(showRestWords(13, 2), "Show 13 more and 2 hidden again");
  assert.equal(showRestWords(2, 0), "Show 2 more");
});

/** A line with each dot's own space as any other. */
const plain = (words: string | undefined) => words?.replaceAll("\u00a0", " ");

test("an entry changed on this page says so only where the change gave it to the list's member or took it", () => {
  const chosen = (...ids: string[]) => ({ kind: "chosen" as const, readers: ids.map((id) => ({ id, displayName: id })) });
  const theParty = { kind: "party" as const, readers: [] };
  const dms = { kind: "dms" as const, readers: [] };
  const says = (...of: Parameters<typeof justNowWords>) => {
    const said = justNowWords(...of);
    return said === null ? null : [said.shared, plain(said.words)];
  };
  assert.deepEqual(says({ reads: false }, bree, chosen("b", "c")), [true, "Shared just now"]);
  assert.deepEqual(says({ reads: false }, bree, theParty), [true, "Shared with the party · just now"]);
  assert.deepEqual(says({ reads: false }, party, theParty), [true, "Shared just now"]);
  assert.equal(says({ reads: false }, bree, chosen("c")), null, "Corin's alone");
  assert.equal(says({ reads: false }, party, chosen("b")), null, "one Player is not the party");
  assert.equal(says({ reads: false }, bree, dms), null, "after Undo it says what it said before");
  assert.equal(says({ reads: true }, bree, chosen("b", "c")), null);
  assert.deepEqual(says({ reads: true }, bree, dms), [false, "Hidden just now · may remember"]);
  // Everything it can say of a share has its room.
  assert.deepEqual(sharedRoom(bree).map(plain), ["Shared with the party · just now", "Shared just now"]);
  assert.deepEqual(new Set(sharedRoom(party)), new Set(["Shared just now"]));
});

test("a page read now says the day of the change that gave it, and who reads it where that is more than its list says", () => {
  const line = (of: KnowsEntry, who: KnowsWho) => plain(entryLine(of, who, now));
  const theParty = { kind: "party" as const, readers: [] };
  const readers = ["Bree", "Corin", "Dana"].map((displayName) => ({ id: displayName, displayName }));
  assert.equal(line(entry({}), bree), "Mira Vell · Shared Dec 4");
  assert.equal(line(entry({ audience: { kind: "chosen", readers: readers.slice(0, 2) } }), bree), "Mira Vell · Shared with Bree and Corin · Dec 4");
  assert.equal(line(entry({ audience: { kind: "chosen", readers } }), bree), "Mira Vell · Shared with 3 players · Dec 4");
  assert.equal(line(entry({ title: "The Docks", audience: theParty, change: { at: dec(2), hidden: false, via: "party" } }), bree), "The Docks · Shared with the party · Dec 2");
  // Shared with the party, then narrowed to chosen Players with Bree among them: she reads it as chosen since the change that gave it.
  assert.equal(line(entry({ change: { at: dec(2), hidden: false, via: "party" } }), bree), "Mira Vell · Shared Dec 2");
  assert.equal(line(entry({ title: "The Docks", audience: theParty }), party), "The Docks · Shared Dec 4");
  assert.equal(line(entry({ title: "The Old Mill", change: null }), bree), "The Old Mill · Shared before the history kept");
  assert.equal(line(entry({ change: { at: new Date(2025, 2, 9).toISOString(), hidden: false, via: "chosen" } }), bree), "Mira Vell · Shared Mar 9, 2025", "a change of another year names it");
});

test("a page no longer read says the change that took it or gave it, the trash, and that they may remember it", () => {
  const hidden = entry({ title: "Ledger", reads: false, audience: { kind: "dms", readers: [] }, change: { at: dec(5), hidden: true, via: "chosen" } });
  const words = (over: Partial<KnowsEntry>, who: KnowsWho) => plain(entryWords({ ...hidden, ...over }, who, now));
  assert.equal(plain(entryLine(hidden, bree, now)), "Ledger · Hidden Dec 5 · may remember");
  assert.equal(words({ change: { at: dec(5), hidden: true, via: "party" } }, party), "Hidden Dec 5 · may remember");
  // A Player who left and came back: the change that gave it is the newest kept, and the departure wrote none.
  assert.equal(words({ change: { at: dec(2), hidden: false, via: "chosen" } }, bree), "Shared Dec 2 · may remember");
  assert.equal(words({ change: { at: dec(2), hidden: false, via: "party" } }, bree), "Shared with the party · Dec 2 · may remember");
  assert.equal(words({ trashed: true, audience: { kind: "party", readers: [] }, change: { at: dec(2), hidden: false, via: "party" } }, party), "Shared Dec 2 · In the trash · may remember");
  assert.equal(words({ change: null }, bree), "may remember");
});

test("a hidden value or real name written after its hide says that they may remember an older one, since its row shows the new one", () => {
  const hiddenAt = new Date(2026, 11, 5, 9, 41, 7, 123);
  const seconds = (ms: number, micros = 0) => `${Math.floor(ms / 1_000)}.${String((ms % 1_000) * 1_000 + micros).padStart(6, "0")}`;
  const words = (item: "field" | "title" | "secret", valueAt: string | undefined, over: Partial<KnowsEntry> = {}) =>
    plain(entryWords(entry({ item, reads: false, audience: { kind: "dms", readers: [] }, change: { at: hiddenAt.toISOString(), hidden: true, via: "chosen" }, ...(valueAt === undefined ? {} : { valueAt }), ...over }), bree, now));
  const [before, after] = [seconds(hiddenAt.getTime() - 1), seconds(hiddenAt.getTime() + 1)];
  assert.equal(words("field", before), "Hidden Dec 5 · may remember");
  assert.equal(words("field", after), "Hidden Dec 5 · may remember an older value");
  assert.equal(words("title", before), "Hidden Dec 5 · may remember");
  assert.equal(words("title", after), "Hidden Dec 5 · may remember an older name or cover");
  assert.equal(words("field", after, { trashed: true }), "Hidden Dec 5 · In the trash · may remember an older value");
  assert.equal(words("field", seconds(hiddenAt.getTime(), 999)), "Hidden Dec 5 · may remember", "within the millisecond that the hide's time leaves out");
  // A share dates the row of a member who left and came back, and nothing says when they stopped reading.
  assert.equal(words("field", after, { change: { at: hiddenAt.toISOString(), hidden: false, via: "chosen" } }), "Shared Dec 5 · may remember");
  assert.equal(words("secret", undefined), "Hidden Dec 5 · may remember");
});

test("no line of an entry ends on a dot, which goes with the words after it (MEMBERS-FIRST-FABLE-10)", () => {
  const all = [entryLine(entry({ reads: false, trashed: true, change: { at: dec(5), hidden: true, via: "party" } }), party, now), ...sharedRoom(bree), justNowWords({ reads: true }, bree, { kind: "dms", readers: [] })!.words];
  for (const words of all) assert.ok(!/·[ ]/.test(words) && !/\u00a0·/.test(words), words);
  assert.match(all[0]!, /^Mira Vell ·\u00a0Hidden Dec 5 ·\u00a0In the trash ·\u00a0may remember$/);
});

test("an empty list says yet only when nothing was shared, and now when something was hidden again, and a Player's that they read what the party does", () => {
  assert.equal(emptyWords(party, false), "Nothing is shared with the party yet.");
  assert.equal(emptyWords(party, true), "Nothing is shared with the party now.");
  assert.equal(emptyWords(bree, false), "Reads what the party reads, and nothing more.");
  assert.equal(emptyWords(bree, true), "Reads what the party reads, and nothing more.");
});

test("a Player who is no Player now, and Share again's name", () => {
  assert.equal(notPlayerWords(bree), "Bree isn't a player here any more.");
  assert.equal(shareAgainName("Ledger"), "Share again: Ledger");
  assert.ok(shareAgainName("Ledger").startsWith(KNOWS_WORDS.shareAgain), "the accessible name starts with the words the button shows");
});

test("an item's row says what it is under its page's title, and its Share again names it", () => {
  assert.equal(itemWords(entry({})), null);
  assert.equal(itemWords(entry({ item: "secret", secretId: "s", excerpt: "The ledger is forged" })), "Secret: The ledger is forged");
  assert.equal(itemWords(entry({ item: "secret", secretId: "s", excerpt: "" })), "Secret");
  assert.equal(itemWords(entry({ item: "title" })), "Real name");
  assert.equal(itemWords(entry({ item: "field", key: "status", value: "dead" })), "Status: Dead");
  assert.equal(shareAgainName("Mira Vell", "Real name"), "Share again: Mira Vell, real name");
  assert.equal(shareAgainName("Mira Vell"), "Share again: Mira Vell");
  assert.equal(entryName(entry({ item: "secret", secretId: "s", excerpt: "The ledger is forged" })), "Mira Vell, secret: The ledger is forged");
  assert.equal(entryName(entry({})), "Mira Vell");
});

test("a value says which one it is, in its row, its Share again and its picker, as the page's own picker does (D-261225-14)", () => {
  const status = entry({ item: "field", key: "status", value: "dead", type: "person" });
  assert.equal(shareAgainName(status.title, itemWords(status)), "Share again: Mira Vell, status: Dead");
  assert.equal(entryName(status), "Mira Vell, status: Dead");
  assert.deepEqual(entryNamed(status), { named: "Status: Dead", on: "Mira Vell" });
  assert.equal(itemWords(entry({ item: "field", key: "factions", value: ["The Tide", "The Reeds"], type: "person" })), "Factions: The Tide, The Reeds");
  assert.equal(itemWords(entry({ item: "field", key: "date", value: "0912-03-04", type: "session" })), `Date: ${new Date(Date.UTC(912, 2, 4)).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" })}`);
  const many = Array.from({ length: 10 }, (_, i) => `The Quiet One ${i}`);
  const names = entry({ item: "field", key: "other_names", value: many, type: "person" });
  assert.equal(itemWords(names), "Other names: The Quiet One 0, The Quiet One 1, The Quiet One 2, The Quiet One 3,…");
  assert.equal(entryNamed(names).named, `Other names: ${many.join(", ")}`, "the picker's own line cuts it where its screen ends");
  assert.equal(itemWords(entry({ item: "field", key: "ship", value: "The Gull", type: "person" })), "ship", "a field its type lost has its key alone, as in the page's picker");
  // The others, in the picker's line.
  assert.deepEqual(entryNamed(entry({})), { named: "Mira Vell", on: null });
  assert.deepEqual(entryNamed(entry({ item: "title" })), { named: "Mira Vell", on: null });
  assert.deepEqual(entryNamed(entry({ item: "secret", secretId: "s", excerpt: "The ledger is forged" })), { named: "The ledger is forged", on: "Mira Vell" });
  assert.deepEqual(entryNamed(entry({ item: "secret", secretId: "s", excerpt: "" })), { named: null, on: "Mira Vell" });
});
