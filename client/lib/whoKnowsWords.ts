import { PAGE_TYPES } from "#shared/pageTypes.ts";
import type { PageAudience } from "#shared/pages.ts";
import type { KnowsEntriesAnswer, KnowsEntry } from "#shared/whoKnows.ts";
import { playersWords } from "./audienceWords.ts";
import { DOT } from "./dot.ts";
import { firstWords } from "./itemNamed.ts";
import { fieldSaid } from "./pageWords.ts";
import { shortDayWords } from "./trashWords.ts";
import { letsRead } from "./whoKnows.ts";

/**
 * The words of **Who knows what** (docs/design/m4-audiences.md, section 5.5,
 * Appendix C): the line of the party and of each Player, the list it opens
 * of what they read now and what was hidden from them again, and its
 * refusals, in one place so the screen says each state the same way. Words Appendix C leaves out are marked. A
 * title or a display name is whatever its writer typed, so every sentence
 * here reads with any of them.
 */

export const KNOWS_WORDS = {
  title: "Who knows what",
  intro: "What each player can read, and what was hidden from them again.",
  readsNow: "Reads now",
  hiddenAgain: "Hidden again",
  shareAgain: "Share again",
  /** On the button, where the dots say that it asks who first. */
  shareAgainLine: "Share again…",
  showMore: "Show more",
  beforeHistory: "Shared before the history kept",
  mayRemember: "may remember",
  // Of a hidden value or real name, once another than they read is stored. A name's time moves with its cover too, so its words name both.
  olderValue: "may remember an older value",
  olderName: "may remember an older name or cover",
  // Words Appendix C leaves out.
  loading: "Loading…",
  notRead: "Couldn't be read",
  inTrash: "In the trash",
  everyone: "Every player and Viewer reads this",
  nothingMore: "Reads what the party reads, and nothing more.",
  // The picker's words for a campaign with no Players.
  noPlayers: "No players yet. Invite them from Members.",
} as const;

/** Whose list is open: a Player's, by display name, or the party's, which counts what every Player and Viewer reads. */
export type KnowsWho = { kind: "party" } | { kind: "player"; id: string; displayName: string };

/**
 * How much a list holds, at the end of its line: "17 shared, 2 hidden
 * again" for the party, and for a Player "2 of their own", since theirs says
 * only what goes beyond what the party reads.
 */
export function countWords(who: KnowsWho, counts: KnowsEntriesAnswer["counts"]): string {
  const { reads, hidden } = counts;
  const now = who.kind === "player" ? `${reads === 0 ? "nothing" : reads} of their own` : reads > 0 ? `${reads} shared` : hidden > 0 ? "nothing now" : "nothing yet";
  return hidden === 0 ? now : `${now}, ${hidden} hidden again`;
}

/** What opens the rest of a list past its newest: "Show 13 more and 2 hidden again". */
export function showRestWords(more: number, hidden: number): string {
  return `Show ${more} more${hidden === 0 ? "" : ` and ${hidden} hidden again`}`;
}

/** The line that opens a list, and what a sentence calls it: the Player's name, or "The party". */
export function whoWords(who: KnowsWho): string {
  return who.kind === "party" ? "The party" : who.displayName;
}

/**
 * What one entry says after its title (Appendix C), without what its list
 * says already. A page read now says the day of the change that gave it,
 * "Shared Dec 4", with who reads it only where that is more than the list's
 * member, "Shared with Bree and Corin · Dec 4", or "Shared before the
 * history kept" once history no longer keeps that change. A page no longer
 * read says the newest change kept that gave or took it, "Hidden Dec 5",
 * "In the trash" when it is there, and that they may remember it, or "an
 * older value" where the one its row shows was written after the hide.
 */
export function entryWords(entry: Pick<KnowsEntry, "reads" | "trashed" | "audience" | "change" | "item" | "valueAt">, who: KnowsWho, now: Date = new Date()): string {
  const { change } = entry;
  const day = change === null ? null : shortDayWords(change.at, now);
  if (entry.reads) return day === null ? KNOWS_WORDS.beforeHistory : sharedWords(entry.audience, who, day);
  const parts: string[] = [];
  if (change !== null && day !== null) parts.push(change.hidden ? `Hidden ${day}` : change.via === "party" ? sharedWords({ kind: "party" }, who, day) : `Shared ${day}`);
  if (entry.trashed) parts.push(KNOWS_WORDS.inTrash);
  parts.push(!writtenSinceHidden(entry) ? KNOWS_WORDS.mayRemember : entry.item === "title" ? KNOWS_WORDS.olderName : KNOWS_WORDS.olderValue);
  return parts.join(DOT);
}

/** Whether an entry's value was written after the hide that dates it. The two times are compared in whole milliseconds, the most the hide's own says. */
function writtenSinceHidden({ change, valueAt }: Pick<KnowsEntry, "change" | "valueAt">): boolean {
  return change?.hidden === true && valueAt !== undefined && Math.floor(Number(valueAt) * 1_000) > Date.parse(change.at);
}

/** That an entry was shared at `when`, and with whom where that is more than the list's own member: "Shared Dec 4" in Bree's list when Bree alone has it. */
function sharedWords(audience: PageAudience, who: KnowsWho, when: string): string {
  const names = audience.kind === "chosen" ? (audience.readers ?? []).map((r) => r.displayName) : [];
  if (who.kind === "party" || (audience.kind !== "party" && names.length < 2)) return `Shared ${when}`;
  return `Shared with ${audience.kind === "party" ? "the party" : playersWords(names)}${DOT}${when}`;
}

/**
 * What an entry says once a change made on this page let its member read
 * it or took it from them, "Shared just now", and whether it let them, or
 * null where the change left that as it was. The entry stands where it
 * stood, so its words say it under a heading that no longer fits. A Player
 * who got it with the whole party has a line that says so. Others that the
 * change named have none, or the line would grow by their names.
 */
export function justNowWords(entry: Pick<KnowsEntry, "reads">, who: KnowsWho, given: PageAudience): { words: string; shared: boolean } | null {
  const shared = letsRead(given, who);
  if (shared === entry.reads) return null;
  return { shared, words: shared ? sharedWords({ kind: given.kind }, who, JUST_NOW) : `Hidden ${JUST_NOW}${DOT}${KNOWS_WORDS.mayRemember}` };
}

const JUST_NOW = "just now";

/** What `justNowWords()` can say of an entry that was hidden, whose room its line holds. */
export function sharedRoom(who: KnowsWho): string[] {
  return (["party", "chosen"] as const).map((kind) => sharedWords({ kind }, who, JUST_NOW));
}

/** A whole entry as Appendix C writes it: "Mira Vell · Shared Dec 4". */
export function entryLine(entry: Pick<KnowsEntry, "title" | "reads" | "trashed" | "audience" | "change" | "item" | "valueAt">, who: KnowsWho, now: Date = new Date()): string {
  return `${entry.title}${DOT}${entryWords(entry, who, now)}`;
}

/**
 * What a list says where its member reads nothing in it. The party's says
 * "Nothing is shared with the party yet.", or "now" over what was hidden
 * again, so it never says "yet" over what they may remember. A Player reads
 * what the party does all the same.
 */
export function emptyWords(who: KnowsWho, someHidden: boolean): string {
  return who.kind === "player" ? KNOWS_WORDS.nothingMore : `Nothing is shared with the party ${someHidden ? "now" : "yet"}.`;
}

/** A Player whose list was asked for and who is no Player now (`409 not_a_player`): "Bree isn't a player here any more." */
export function notPlayerWords(who: KnowsWho): string {
  return who.kind === "party" ? "This list isn't available any more." : `${who.displayName} isn't a player here any more.`;
}

/** **Share again**'s accessible name, which starts with its words, without their dots, and names the entry, since a list holds one button for each. */
export function shareAgainName(title: string, item: string | null = null): string {
  return `${KNOWS_WORDS.shareAgain}: ${withItem(title, item)}`;
}

/** An entry named with its page, for its **Undo**: "Ledger", or "Ledger, secret: The ledger is forged". */
export function entryName(entry: Entry): string {
  return withItem(entry.title, itemWords(entry));
}

/**
 * What the line under its picker's heading names of an entry, as the
 * page's own picker does (`itemNamed()`): the page, the real name, the
 * secret's first words or "Status: Dead", and `on`, the page that a
 * secret or a value stands on, since the list holds more than one page's.
 */
export function entryNamed(entry: Entry): { named: string | null; on: string | null } {
  switch (entry.item) {
    case "page":
    case "title":
      return { named: entry.title, on: null };
    case "secret":
      return { named: entry.excerpt === undefined || entry.excerpt === "" ? null : entry.excerpt, on: entry.title };
    case "field":
      return { named: fieldWords(entry), on: entry.title };
  }
}

type Entry = Pick<KnowsEntry, "title" | "item" | "excerpt" | "key" | "value" | "type">;

function withItem(title: string, item: string | null): string {
  return `${title}${item === null ? "" : `, ${item.charAt(0).toLowerCase()}${item.slice(1)}`}`;
}

/**
 * What an entry is of, past its page, for its row (section 5.12): "Secret:
 * The ledger is forged" with the secret's first words, "Real name", which
 * is the row's title, or "Status: Dead", a long value cut as a secret is.
 * Null for the page itself.
 */
export function itemWords(entry: Omit<Entry, "title">): string | null {
  switch (entry.item) {
    case "page":
      return null;
    case "secret":
      return entry.excerpt === undefined || entry.excerpt === "" ? "Secret" : `Secret: ${entry.excerpt}`;
    case "title":
      return "Real name";
    case "field":
      return firstWords(fieldWords(entry));
  }
}

/** A value with its field's label, "Status: Dead", or the field alone where its type lost it. */
function fieldWords(entry: Pick<Entry, "key" | "value" | "type">): string {
  const field = PAGE_TYPES[entry.type].fields.find((f) => f.key === entry.key);
  if (field === undefined) return entry.key ?? "Field";
  return entry.value === undefined ? field.label : fieldSaid(field, entry.value);
}
