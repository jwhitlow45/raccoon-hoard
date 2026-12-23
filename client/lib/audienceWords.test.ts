import assert from "node:assert/strict";
import { test } from "node:test";
import type { AudienceIds, HistoryChange, PageAudience } from "#shared/pages.ts";
import {
  AUDIENCE_WORDS,
  audienceChipWords,
  audienceLook,
  changeKind,
  changeLine,
  changesBoth,
  chipButtonName,
  choiceRoom,
  doneWords,
  historyLine,
  historyWhen,
  onlyYouLine,
  pickedGoneWords,
  pickerHeading,
  playersWords,
  shareWithWords,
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

test("the chip: a DM reads who it is shared with, a chosen Player only that it is shared with them, and anyone else the kind", () => {
  const forDm = (readers: Array<{ id: string; displayName: string }>): PageAudience => ({ kind: "chosen", readers });
  assert.equal(audienceChipWords({ kind: "dms", readers: [] }), "Only you");
  assert.equal(audienceChipWords({ kind: "author" }), "Only me");
  assert.equal(audienceChipWords({ kind: "author", readers: [] }), "Only me", "a promoted DM's own only-me page");
  assert.equal(audienceChipWords({ kind: "party", readers: [] }), "The party sees this page");
  assert.equal(audienceChipWords({ kind: "party" }), "The party sees this page");
  assert.equal(audienceChipWords(forDm([bree])), "Shared with Bree");
  assert.equal(audienceChipWords(forDm([bree, corin])), "Shared with Bree and Corin");
  assert.equal(audienceChipWords(forDm([ash, bree, corin])), "Shared with 3 players");
  assert.equal(audienceChipWords({ kind: "chosen", you: true }), "Shared with you");
  assert.equal(chipButtonName(forDm([bree])), "Who sees this page: Shared with Bree");
});

test("each audience's look: amber with a lock for only you and only me, plain for the party, blue for chosen Players", () => {
  assert.deepEqual((["author", "dms", "party", "chosen"] as const).map(audienceLook), ["only", "only", "party", "chosen"]);
});

test("who sees this: a DM's line names the other DMs and the chosen Players, a reader's names no one", () => {
  assert.equal(whoSeesWords({ kind: "dms", readers: [] }, 1), "Only you see this page.");
  assert.equal(whoSeesWords({ kind: "dms", readers: [] }, 2), "Only you and the other DMs see this page.");
  assert.equal(whoSeesWords({ kind: "author" }, 3), "Only you see this page. Not even the DM sees it.");
  assert.equal(whoSeesWords({ kind: "party", readers: [] }, 1), "Every player and Viewer sees this page.");
  assert.equal(whoSeesWords({ kind: "party" }, 1), "Every player in this campaign sees this page.");
  assert.equal(whoSeesWords({ kind: "chosen", readers: [bree, corin] }, 2), "Bree, Corin and the DMs see this page.");
  assert.equal(whoSeesWords({ kind: "chosen", readers: [ash, bree, corin] }, 2), "Ash, Bree, Corin and the DMs see this page.");
  assert.equal(whoSeesWords({ kind: "chosen", readers: [bree] }, 1), "Bree and you see this page.");
  assert.equal(whoSeesWords({ kind: "chosen", you: true }, 2), "The DM shared this page with you.");
});

test("Players by name: one, two, then a count", () => {
  assert.deepEqual([playersWords(["Bree"]), playersWords(["Bree", "Corin"]), playersWords(["A", "B", "C"]), playersWords(Array.from({ length: 1200 }, () => "x"))], ["Bree", "Bree and Corin", "3 players", "1,200 players"]);
});

test("the picker's heading and lines", () => {
  assert.equal(pickerHeading("Mira Vell"), "Who sees Mira Vell");
  assert.equal(onlyYouLine(1), "Only you see it.");
  assert.equal(onlyYouLine(2), "Only you and the other DMs see it.");
  assert.equal(AUDIENCE_WORDS.partySees, "Every player and Viewer sees it.");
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
  assert.equal(shareWithWords(chosen("b"), chosen("c"), names), "Share and hide");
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
    for (const say of [(to: AudienceIds) => changeLine(from, to, five, "Ledger"), (to: AudienceIds) => shareWithWords(from, to, five)]) {
      // The picker holds the button's words while nothing changes beside these.
      const held = new Set([...choiceRoom(from, ids, five, say), "Share"].map(uncounted));
      for (const to of audiences) {
        const words = say(to);
        assert.ok(words === null || held.has(uncounted(words)), `${from.kind} ${from.readers} to ${to.kind} ${to.readers}: ${words}`);
      }
    }
  }
  const many = new Map(Array.from({ length: 40 }, (_, i) => [`p${i}`, `Player ${"x".repeat(i % 7)}`]));
  assert.ok(choiceRoom(dms, [...many.keys()], many, (to) => changeLine(dms, to, many, "Ledger")).length < 50, "a large campaign holds the room of its longest names alone");
});

test("a button that names who gets it: the party, the Players a change adds, and Hide again for a narrowing", () => {
  assert.equal(shareWithWords(dms, party, names), "Share with the party");
  assert.equal(shareWithWords(dms, chosen("b"), names), "Share with Bree");
  assert.equal(shareWithWords(chosen("c"), chosen("b", "c"), names), "Share with Bree", "Corin reads it already");
  assert.equal(shareWithWords(dms, chosen("a", "b"), names), "Share with Ash and Bree");
  assert.equal(shareWithWords(dms, chosen("a", "b", "c"), names), "Share with 3 players");
  assert.equal(shareWithWords(party, chosen("b"), names), "Hide again");
  assert.equal(shareWithWords(chosen("b"), chosen("b"), names), "Share");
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
  assert.equal(historyLine(change(none, theParty), now), "Shared with the party · Dec 6, 9:41 pm · Corin");
  assert.equal(historyLine(change(none, { kind: "chosen", readers: [bree] }), now), "Shared with Bree · Dec 6, 9:41 pm · Corin");
  assert.equal(historyLine(change({ kind: "chosen", readers: [bree] }, none, "Ash"), now), "Hidden from Bree · Dec 6, 9:41 pm · Ash · Bree may remember");
  assert.equal(historyLine(change(theParty, none), now), "Hidden from the party · Dec 6, 9:41 pm · Corin · the party may remember");
  assert.equal(historyLine(change({ kind: "chosen", readers: [bree] }, { kind: "chosen", readers: [corin] }), now), "Shared with Corin and hidden from Bree · Dec 6, 9:41 pm · Corin · Bree may remember");
  assert.equal(historyLine(change(theParty, none, null), now), "Hidden from the party · Dec 6, 9:41 pm · by a former member · the party may remember");
  assert.equal(historyLine(change({ kind: "chosen", readers: [{ id: "z", displayName: null }] }, none), now), "Hidden from a former member · Dec 6, 9:41 pm · Corin · a former member may remember");
});
