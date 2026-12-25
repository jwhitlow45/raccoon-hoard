import assert from "node:assert/strict";
import { test } from "node:test";
import type { AudienceIds, HistoryChange, PageAudience } from "#shared/pages.ts";
import {
  AUDIENCE_WORDS,
  audienceInWords,
  audienceLook,
  audienceBoxName,
  changeKind,
  changeLabel,
  changeLine,
  changesBoth,
  choiceRoom,
  doneWords,
  historyLine,
  historyWhen,
  itemInWords,
  nowWords,
  onceRestored,
  onlyDms,
  onlyDmsLabel,
  onlyYouLine,
  pickedGoneWords,
  pickerHeading,
  playersWords,
  readsNow,
  undoneWords,
  whoSeesWords,
} from "./audienceWords.ts";

/** The words of sharing a page and hiding it again (docs/design/m4-audiences.md, Appendix C). */

const bree = { id: "b", displayName: "Bree" };
const corin = { id: "c", displayName: "Corin" };
const ash = { id: "a", displayName: "Ash" };
const names = new Map([
  ["a", "Ash"],
  ["b", "Bree"],
  ["c", "Corin"],
]);
const dms: AudienceIds = { kind: "dms", readers: [] };
const party: AudienceIds = { kind: "party", readers: [] };
const chosen = (...readers: string[]): AudienceIds => ({ kind: "chosen", readers });

test("the box: a DM reads who it is shared with, a chosen Player only that it is shared with them, and anyone else the kind", () => {
  const forDm = (readers: Array<{ id: string; displayName: string }>): PageAudience => ({ kind: "chosen", readers });
  assert.equal(audienceInWords({ kind: "dms", readers: [] }, 1), "Only you");
  assert.equal(audienceInWords({ kind: "author" }, 1), "Only me");
  assert.equal(audienceInWords({ kind: "author", readers: [] }, 1), "Only me", "a promoted DM's own only-me page");
  assert.equal(audienceInWords({ kind: "party", readers: [] }, 1), "The party sees this page");
  assert.equal(audienceInWords({ kind: "party" }, 1), "The party sees this page");
  assert.equal(audienceInWords(forDm([bree]), 1), "Shared with Bree");
  assert.equal(audienceInWords(forDm([bree, corin]), 1), "Shared with Bree and Corin");
  assert.equal(audienceInWords(forDm([ash, bree, corin]), 1), "Shared with 3 players");
  assert.equal(audienceInWords({ kind: "chosen", you: true }, 1), "Shared with you");
  assert.equal(audienceBoxName(forDm([bree]), 1), "Who sees this page: Shared with Bree");
});

test("each audience's look: amber with a lock for only you and only me, plain for the party, blue for chosen Players", () => {
  assert.deepEqual((["author", "dms", "party", "chosen"] as const).map(audienceLook), ["only", "only", "party", "chosen"]);
});

test("who sees this: a DM's line names the other DMs and the chosen Players, and a Player's own page says the DM doesn't see it", () => {
  assert.equal(whoSeesWords({ kind: "dms", readers: [] }, 1), "Only you see this page.");
  assert.equal(whoSeesWords({ kind: "dms", readers: [] }, 2), "Only you and the other DMs see this page.");
  assert.equal(whoSeesWords({ kind: "author" }, 1), "Only you see this page. Not even the DM sees it.");
  assert.equal(whoSeesWords({ kind: "author" }, 3), "Only you see this page. Not even the DMs see it.");
  assert.equal(whoSeesWords({ kind: "party", readers: [] }, 1), "Everyone in the campaign sees this page.");
  assert.equal(whoSeesWords({ kind: "chosen", readers: [bree, corin] }, 2), "Bree, Corin and the DMs see this page.");
  assert.equal(whoSeesWords({ kind: "chosen", readers: [ash, bree, corin] }, 2), "Ash, Bree, Corin and the DMs see this page.");
  assert.equal(whoSeesWords({ kind: "chosen", readers: [bree] }, 1), "Bree and you see this page.");
});

test("Players by name: one, two, then a count", () => {
  assert.deepEqual([playersWords(["Bree"]), playersWords(["Bree", "Corin"]), playersWords(["A", "B", "C"]), playersWords(Array.from({ length: 1200 }, () => "x"))], ["Bree", "Bree and Corin", "3 players", "1,200 players"]);
});

test("the picker's heading and lines", () => {
  assert.deepEqual((["page", "secret", "title", "field"] as const).map(pickerHeading), ["Who sees this page", "Who sees this secret", "Who sees this name", "Who sees this value"]);
  assert.equal(onlyYouLine(1), "Only you see it.");
  assert.equal(onlyYouLine(2), "Only you and the other DMs see it.");
  assert.equal(AUDIENCE_WORDS.partySees, "Everyone in the campaign sees it.");
  assert.equal(AUDIENCE_WORDS.noPlayers, "No players yet. Invite them from Members.");
});

test("a change is a widening, a change both ways included, a narrowing, or nothing", () => {
  assert.equal(changeKind(dms, party), "share");
  assert.equal(changeKind(dms, chosen("b")), "share");
  assert.equal(changeKind(chosen("b"), chosen("c")), "share", "from Bree to Corin widens");
  assert.equal(changeKind(chosen("b"), party), "share");
  assert.equal(changeKind(party, dms), "hide");
  assert.equal(changeKind(party, chosen("b")), "hide");
  assert.equal(changeKind(chosen("b", "c"), chosen("b")), "hide");
  assert.equal(changeKind(chosen("b"), dms), "hide");
  assert.equal(changeKind(chosen("b"), chosen("b")), null);
  assert.equal(changeKind(party, party), null);
  assert.equal(changeKind(dms, dms), null);
});

test("a widening says when its readers see it, and that anyone who read it remembers", () => {
  const remember = "You can hide it again, but anyone who read it will remember.";
  assert.equal(changeLine(dms, chosen("b"), names, "Mira Vell"), `Bree sees it the next time Bree opens a page or comes back to the app. ${remember}`);
  assert.equal(changeLine(dms, party, names, "Mira Vell"), `The party sees it the next time each player opens a page or comes back to the app. ${remember}`);
  assert.equal(changeLine(dms, chosen("b", "c"), names, "Mira Vell"), `Bree and Corin see it the next time they open a page or come back to the app. ${remember}`);
  assert.equal(changeLine(dms, chosen("a", "b", "c"), names, "Mira Vell"), `3 players see it the next time they open a page or come back to the app. ${remember}`);
  assert.equal(changeLine(chosen("b"), chosen("b", "c"), names, "Mira Vell"), `Corin sees it the next time Corin opens a page or comes back to the app. ${remember}`, "only the Player added");
});

test("a change that shares with some and hides from others names both, in its line, on its button and in the line it leaves", () => {
  const sees = "Corin sees it the next time Corin opens a page or comes back to the app.";
  assert.equal(changesBoth(chosen("b"), chosen("c")), true);
  assert.equal(changeLine(chosen("b"), chosen("c"), names, "Mira Vell"), `${sees} Bree no longer sees it. Anyone who read it will remember.`);
  assert.equal(changeLine(chosen("a", "b"), chosen("c"), names, "Mira Vell"), `${sees} Ash and Bree no longer see it. Anyone who read it will remember.`);
  assert.equal(changeLine(chosen("z"), chosen("c"), names, "Mira Vell"), `${sees} A former member no longer sees it. Anyone who read it will remember.`);
  assert.equal(changeLabel(chosen("b"), chosen("c"), names), "Share and hide");
  assert.equal(doneWords(chosen("b"), chosen("c"), names), "Shared with Corin and hidden from Bree.");
  for (const [from, to] of [[dms, chosen("b")], [chosen("b"), party], [chosen("b"), chosen("b", "c")], [party, chosen("b")], [chosen("b", "c"), chosen("b")], [chosen("b"), dms], [party, party]] as const) assert.equal(changesBoth(from, to), false);
});

test("a narrowing asks first, naming who it hides from", () => {
  const may = "Anyone who already read it may remember it.";
  assert.equal(changeLine(chosen("b", "c"), chosen("b"), names, "Mira Vell"), `Hide Mira Vell from Corin? ${may}`);
  assert.equal(changeLine(party, dms, names, "Mira Vell"), `Hide Mira Vell from the party? ${may}`);
  assert.equal(changeLine(party, chosen("b"), names, "Mira Vell"), `Hide Mira Vell from everyone but Bree? ${may}`);
  assert.equal(changeLine(chosen("b", "c"), dms, names, "Mira Vell"), `Hide Mira Vell from Bree and Corin? ${may}`);
  assert.equal(changeLine(chosen("a", "b", "c"), dms, names, "Mira Vell"), `Hide Mira Vell from 3 players? ${may}`);
  assert.equal(changeLine(chosen("z"), dms, names, "Mira Vell"), `Hide Mira Vell from a former member? ${may}`);
  assert.equal(changeLine(party, party, names, "Mira Vell"), null);
});

test("the picker's room holds the line and the button of every choice from every audience, so none is longer than the room it was given", () => {
  const five = new Map([...names, ["d", "Dana of the Long Orchard and Old Mills"], ["e", "Eli"]]);
  const ids = [...five.keys()];
  const subsets = Array.from({ length: 2 ** ids.length }, (_, bits) => ids.filter((_, i) => bits & (1 << i)));
  const audiences = [dms, party, ...subsets.filter((s) => s.length > 0).map((s) => chosen(...s))];
  // Two counts of three or more read alike but for the number, and the room holds one of them.
  const uncounted = (words: string) => words.replace(/\d+ players/, "N players");
  for (const from of audiences) {
    for (const say of [(to: AudienceIds) => changeLine(from, to, five, "Ledger"), (to: AudienceIds) => changeLabel(from, to, five)]) {
      // The picker holds the button's words while nothing changes beside these.
      const held = new Set([...choiceRoom(from, ids, say), "Share"].map(uncounted));
      for (const to of audiences) {
        const words = say(to);
        assert.ok(words === null || held.has(uncounted(words)), `${from.kind} ${from.readers} to ${to.kind} ${to.readers}: ${words}`);
      }
    }
  }
  const many = new Map(Array.from({ length: 40 }, (_, i) => [`p${i}`, `Player ${"x".repeat(i % 7)}`]));
  assert.ok(choiceRoom(dms, [...many.keys()], (to) => changeLine(dms, to, many, "Ledger")).length < 50, "a large campaign holds the room of its longest names alone");
});

test("the picker's button says what it does and to whom, and counts those it changes rather than those who will have it", () => {
  assert.equal(changeLabel(dms, party, names), "Share with the party");
  assert.equal(changeLabel(dms, chosen("b"), names), "Share with Bree");
  assert.equal(changeLabel(chosen("c"), chosen("b", "c"), names), "Share with Bree", "Corin reads it already");
  assert.equal(changeLabel(dms, chosen("a", "b"), names), "Share with 2 players");
  assert.equal(changeLabel(chosen("b"), party, names), "Share with the party");
  assert.equal(changeLabel(chosen("b", "c"), chosen("b"), names), "Hide from Corin");
  assert.equal(changeLabel(chosen("a", "b", "c"), chosen("b"), names), "Hide from 2 players");
  assert.equal(changeLabel(chosen("b"), dms, names), "Hide from Bree");
  assert.equal(changeLabel(chosen("z"), dms, names), "Hide from a former member");
  assert.equal(changeLabel(party, dms, names), "Hide from the party");
  assert.equal(changeLabel(party, chosen("b"), names), "Hide from the others", "Bree keeps it");
  assert.equal(changeLabel(chosen("b"), chosen("b"), names), "Share");
});

test("who sees it now and when it was set so, by the change that led there, and what a history without one can't say", () => {
  const now = new Date(2026, 11, 24, 12, 0);
  const at = new Date(2026, 11, 23, 2, 15).toISOString();
  const none = { kind: "dms" as const, readers: [] };
  const change = (to: HistoryChange["to"], by: string | null = "Ash"): HistoryChange => ({ id: "h", item: "page", at, by, from: none, to });
  const readers = [bree, corin];
  /** The page's own line, or an item's whose page lets everyone read it. */
  const of = (set: PageAudience, dmCount = 1) => ({ set, reads: set, dmCount });
  assert.equal(nowWords(of({ kind: "chosen", readers }), change({ kind: "chosen", readers: [corin, bree] }), null, now), "Now: Bree, Corin and you. Shared Dec 23, 2:15 am ·\u00a0by Ash");
  assert.equal(nowWords(of({ kind: "chosen", readers: [bree] }), null, null, now), "Now: Bree and you");
  assert.equal(nowWords(of({ kind: "chosen", readers: [ash, bree, corin] }), null, null, now), "Now: Ash, Bree, Corin and you");
  assert.equal(nowWords(of({ kind: "chosen", readers: [ash, bree, corin, { id: "d", displayName: "Dana" }] }), null, null, now), "Now: 4 players and you");
  assert.equal(nowWords(of({ kind: "party", readers: [] }), change({ kind: "party", readers: [] }, null), null, now), "Now: everyone in the campaign. Shared Dec 23, 2:15 am ·\u00a0by a former member");
  assert.equal(nowWords(of(none), { ...change(none), from: { kind: "chosen", readers: [bree] } }, null, now), "Now: only you. Hidden Dec 23, 2:15 am ·\u00a0by Ash. Bree may remember.", "hidden again");
  assert.equal(nowWords(of(none), null, AUDIENCE_WORDS.notShared, now), "Now: only you. Not shared yet.");
  assert.equal(nowWords(of({ kind: "chosen", readers }), change({ kind: "party", readers: [] }), null, now), "Now: Bree, Corin and you", "a change that led elsewhere tells nothing of now");
  // Every DM reads it, so a campaign with more than one names them.
  assert.equal(nowWords(of(none, 2), null, AUDIENCE_WORDS.notShared, now), "Now: only you and the other DMs. Not shared yet.");
  assert.equal(nowWords(of({ kind: "chosen", readers: [bree] }, 2), null, null, now), "Now: Bree and the DMs");
});

test("who can read an item now: its own audience, cut to those who read its page", () => {
  const party = { kind: "party" as const, readers: [] };
  const only = { kind: "dms" as const, readers: [] };
  const to = (...readers: Array<typeof bree>) => ({ kind: "chosen" as const, readers });
  assert.deepEqual(readsNow(to(bree), party), to(bree));
  assert.deepEqual(readsNow(party, party), party);
  assert.deepEqual(readsNow(only, party), only);
  assert.deepEqual(readsNow(to(bree), only), only, "shared with Bree on a page only the DMs see");
  assert.deepEqual(readsNow(party, only), only);
  assert.deepEqual(readsNow(party, to(bree)), to(bree), "the party, on a page only Bree reads");
  assert.deepEqual(readsNow(to(bree, corin), to(corin, ash)), to(corin));
  assert.deepEqual(readsNow(to(bree), to(corin)), only);
});

test("an item whose page keeps it from somebody says so after who reads it now, and says nothing of now while the page is still being read", () => {
  const now = new Date(2026, 11, 24, 12, 0);
  const last: HistoryChange = { id: "h", item: "secret", at: new Date(2026, 11, 23, 2, 15).toISOString(), by: "Ash", from: { kind: "dms", readers: [] }, to: { kind: "chosen", readers: [bree] } };
  const set = { kind: "chosen" as const, readers: [bree] };
  const past = "Bree can't read this page yet, so Bree sees this once you share the page.";
  assert.equal(nowWords({ set, reads: readsNow(set, { kind: "dms", readers: [] }), dmCount: 1, past }, last, null, now), `Now: only you. ${past}`, "no date, which would be the item's");
  assert.equal(nowWords({ set, reads: null, dmCount: 1 }, last, null, now), "Shared with Bree");
  assert.equal(nowWords({ set: { kind: "party", readers: [] }, reads: null, dmCount: 1 }, null, AUDIENCE_WORDS.sharedBeforeHistory, now), "Shared with the party. Shared before the history kept.");
  assert.equal(nowWords({ set: { kind: "dms", readers: [] }, reads: null, dmCount: 2 }, null, null, now), "Now: only you and the other DMs", "which no page can change");
});

test("the line tells when the sharing changed, and never since when somebody reads it, which an item's page or the trash may have let them only later", () => {
  const now = new Date(2026, 11, 24, 12, 0);
  const only = { kind: "dms" as const, readers: [] };
  const set = { kind: "chosen" as const, readers: [bree] };
  // Shared on Dec 22, while only the DMs read its page, and the page two days later.
  const last: HistoryChange = { id: "h", item: "secret", at: new Date(2026, 11, 22, 21, 41).toISOString(), by: "Ash", from: only, to: set };
  assert.equal(nowWords({ set, reads: readsNow(set, set), dmCount: 1 }, last, null, now), "Now: Bree and you. Shared Dec 22, 9:41 pm ·\u00a0by Ash");
  assert.equal(nowWords({ set: only, reads: only, dmCount: 1 }, { ...last, from: set, to: only }, null, now), "Now: only you. Hidden Dec 22, 9:41 pm ·\u00a0by Ash. Bree may remember.");
  assert.equal(nowWords({ set, reads: set, dmCount: 1 }, { ...last, from: { kind: "chosen", readers: [corin] } }, null, now), "Now: Bree and you. Shared Dec 22, 9:41 pm ·\u00a0by Ash. Corin may remember.");
  assert.equal(nowWords({ set, reads: set, dmCount: 1 }, null, AUDIENCE_WORDS.sharedBeforeHistory, now), "Now: Bree and you. Shared before the history kept.");
});

test("the line says that they may remember an older value where the one the picker shows was written after the hide", () => {
  const now = new Date(2026, 11, 24, 12, 0);
  const only = { kind: "dms" as const, readers: [] };
  const hidden = new Date(2026, 11, 22, 21, 41);
  const last: HistoryChange = { id: "h", item: "field", at: hidden.toISOString(), by: "Ash", from: { kind: "chosen", readers: [bree] }, to: only };
  const words = (kind: "title" | "field", seconds: number) => nowWords({ set: only, reads: only, dmCount: 1, value: { kind, valueAt: `${hidden.getTime() / 1_000 + seconds}.000001` } }, last, null, now).split("by Ash. ").at(-1);
  assert.equal(words("field", -1), "Bree may remember.");
  assert.equal(words("field", 0), "Bree may remember.", "within the millisecond that the hide's time leaves out");
  assert.equal(words("field", 1), "Bree may remember an\u00a0older\u00a0value.");
  assert.equal(words("title", 1), "Bree may remember an\u00a0older\u00a0name or cover.");
});

test("a page in the trash is read by the DMs alone, and says who sees it once it is restored", () => {
  const party = { kind: "party" as const, readers: [] };
  const only = { kind: "dms" as const, readers: [] };
  const to = (...readers: Array<typeof bree>) => ({ kind: "chosen" as const, readers });
  assert.equal(whoSeesWords(party, 1, true), "Only you see this page. The party sees it once you restore it.");
  assert.equal(whoSeesWords(to(bree), 2, true), "Only you and the other DMs see this page. Bree sees it once you restore it.");
  assert.equal(whoSeesWords(to(bree, corin), 1, true), "Only you see this page. Bree and Corin see it once you restore it.");
  assert.equal(whoSeesWords(only, 1, true), "Only you see this page.");
  assert.equal(onceRestored(to(ash, bree, corin)), "3 players see it once you restore it.");
  assert.equal(onceRestored(party, "secret"), "The party sees it once you restore the page.");
  assert.equal(onceRestored(only), null);
  const last: HistoryChange = { id: "h", item: "page", at: new Date(2026, 11, 23, 2, 15).toISOString(), by: "Ash", from: only, to: party };
  assert.equal(nowWords({ set: party, reads: only, dmCount: 1, past: onceRestored(party) }, last, null), "Now: only you. The party sees it once you restore it.", "no date, which would be the share's");
  // A change made there reaches nobody before the page is restored.
  assert.equal(changeLine({ kind: "dms", readers: [] }, { kind: "party", readers: [] }, new Map(), "Mira Vell", "page"), "The party sees it once you restore it. You can hide it again, but anyone who read it will remember.");
  assert.equal(changeLine({ kind: "dms", readers: [] }, { kind: "chosen", readers: ["b"] }, new Map([["b", "Bree"]]), "this secret", "secret"), "Bree sees it once you restore the page. You can hide it again, but anyone who read it will remember.");
});

test("one function words the label of what only the DMs read, Only you or with more than one Only the DMs, and every sentence that says who can read it names the other DMs (D-261225-19)", () => {
  const only = { kind: "dms" as const, readers: [] };
  assert.deepEqual([onlyDmsLabel(1), onlyDmsLabel(2), onlyDmsLabel(3)], ["Only you", "Only the DMs", "Only the DMs"]);
  assert.deepEqual([audienceInWords(only, 1), audienceInWords(only, 2)], ["Only you", "Only the DMs"]);
  assert.deepEqual([audienceBoxName(only, 1), audienceBoxName(only, 2)], ["Who sees this page: Only you", "Who sees this page: Only the DMs"]);
  assert.equal(audienceBoxName({ kind: "author" }, 2), "Who sees this page: Only me", "a promoted DM's own only-me page, which no other DM reads");
  assert.deepEqual([onlyDms(1), onlyDms(2)], ["only you", "only you and the other DMs"]);
});

test("the label of a part of a page says the party sees this, as no part is a page, and is named with its part (D-261224-4)", () => {
  const only = { kind: "dms" as const, readers: [] };
  assert.deepEqual([itemInWords(only, 1), itemInWords(only, 2), itemInWords({ kind: "party" }, 2), itemInWords({ kind: "chosen", readers: [bree] }, 2)], ["Only you", "Only the DMs", "The party sees this", "Shared with Bree"]);
  assert.equal(audienceBoxName({ kind: "party" }, 1, "the real name"), "Who sees the real name: The party sees this");
  assert.equal(audienceBoxName({ kind: "party" }, 1), "Who sees this page: The party sees this page");
  assert.equal(audienceBoxName(only, 2, "this secret"), "Who sees this secret: Only the DMs");
});

test("the line a change leaves, and Undo's", () => {
  assert.equal(doneWords(dms, party, names), "Shared with the party.");
  assert.equal(doneWords(dms, chosen("b"), names), "Shared with Bree.");
  assert.equal(doneWords(chosen("b", "c"), chosen("b"), names), "Hidden from Corin.");
  assert.equal(doneWords(party, dms, names), "Hidden from the party.");
  assert.equal(doneWords(party, chosen("b"), names), "Hidden from everyone but Bree.");
  assert.equal(doneWords(party, party, names), "Nothing changed.");
  assert.equal(undoneWords("Mira Vell"), "Mira Vell is back as it was.");
});

test("a picked Player who left: by name when the picker named them, else without one", () => {
  assert.equal(pickedGoneWords(["b"], names), "Bree isn't a player here any more. Pick again.");
  assert.equal(pickedGoneWords(["b", "c"], names), "Bree and Corin aren't players here any more. Pick again.");
  assert.equal(pickedGoneWords(["z"], names), "A player you picked isn't a player here any more. Pick again.");
  assert.equal(pickedGoneWords([], names), "A player you picked isn't a player here any more. Pick again.");
  assert.equal(pickedGoneWords(["b", "z"], names), "Some players you picked aren't players here any more. Pick again.");
});

test("when a change happened: the day and the time, with the year when it is not this one", () => {
  const now = new Date(2026, 11, 7, 12, 0);
  assert.equal(historyWhen(new Date(2026, 11, 6, 21, 41).toISOString(), now), "Dec 6, 9:41 pm");
  assert.equal(historyWhen(new Date(2026, 0, 2, 8, 5).toISOString(), now), "Jan 2, 8:05 am");
  assert.equal(historyWhen(new Date(2025, 11, 6, 21, 41).toISOString(), now), "Dec 6, 2025, 9:41 pm");
});

test("a history row: what changed, when, who, and who may remember", () => {
  const now = new Date(2026, 11, 7, 12, 0);
  const at = new Date(2026, 11, 6, 21, 41).toISOString();
  const change = (from: HistoryChange["from"], to: HistoryChange["to"], by: string | null = "Corin"): HistoryChange => ({ id: "h", item: "page", at, by, from, to });
  const none = { kind: "dms" as const, readers: [] };
  const theParty = { kind: "party" as const, readers: [] };
  assert.equal(historyLine(change(none, theParty), now), "Shared with the party ·\u00a0Dec 6, 9:41 pm ·\u00a0by Corin");
  assert.equal(historyLine(change(none, { kind: "chosen", readers: [bree] }), now), "Shared with Bree ·\u00a0Dec 6, 9:41 pm ·\u00a0by Corin");
  assert.equal(historyLine(change({ kind: "chosen", readers: [bree] }, none, "Ash"), now), "Hidden from Bree ·\u00a0Dec 6, 9:41 pm ·\u00a0by Ash ·\u00a0Bree may remember");
  assert.equal(historyLine(change(theParty, none), now), "Hidden from the party ·\u00a0Dec 6, 9:41 pm ·\u00a0by Corin ·\u00a0the party may remember");
  assert.equal(historyLine(change({ kind: "chosen", readers: [bree] }, { kind: "chosen", readers: [corin] }), now), "Shared with Corin and hidden from Bree ·\u00a0Dec 6, 9:41 pm ·\u00a0by Corin ·\u00a0Bree may remember");
  assert.equal(historyLine(change(theParty, none, null), now), "Hidden from the party ·\u00a0Dec 6, 9:41 pm ·\u00a0by a former member ·\u00a0the party may remember");
  assert.equal(historyLine(change({ kind: "chosen", readers: [{ id: "z", displayName: null }] }, none), now), "Hidden from a former member ·\u00a0Dec 6, 9:41 pm ·\u00a0by Corin ·\u00a0a former member may remember");
});
