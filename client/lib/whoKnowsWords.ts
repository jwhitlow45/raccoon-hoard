import { PAGE_TYPES } from "#shared/pageTypes.ts";
import type { KnowsEntry, KnowsMember } from "#shared/whoKnows.ts";
import { shortDayWords } from "./trashWords.ts";

/**
 * The words of **Who knows what** (docs/design/m4-audiences.md, section 5.5,
 * Appendix C): its members, each member's list of what they read now and
 * what they no longer read, and its refusals, in one place so the screen
 * says each state the same way. Words Appendix C leaves out are marked. A
 * title or a display name is whatever its writer typed, so every sentence
 * here reads with any of them.
 */

export const KNOWS_WORDS = {
  title: "Who knows what",
  intro: "What each player can read, and what was hidden from them again.",
  readsNow: "Reads now",
  noLonger: "No longer reads",
  shareAgain: "Share again",
  showMore: "Show more",
  beforeHistory: "Shared before the history kept",
  mayRemember: "may remember",
  // Words Appendix C leaves out.
  loading: "Loading…",
  inTrash: "In the trash",
  allMembers: "Back to Who knows what",
  // The picker's words for a campaign with no Players.
  noPlayers: "No players yet. Invite them from Members.",
} as const;

/** Whose list is open: a Player's, by display name, or the party's, which counts what every Player and Viewer reads. */
export type KnowsWho = { kind: "party" } | { kind: "player"; id: string; displayName: string };

/** A member's row: "Bree · Player". */
export function memberRowWords(member: Pick<KnowsMember, "displayName">): string {
  return `${member.displayName} · Player`;
}

/** The party's row, after every Player's. */
export function partyRowWords(): string {
  return "The party · every player and Viewer";
}

/** The open list's heading: the Player's name, or "The party". */
export function whoWords(who: KnowsWho): string {
  return who.kind === "party" ? "The party" : who.displayName;
}

/** How a sentence names the open list's member: "Bree", or "the party". */
function named(who: KnowsWho): string {
  return who.kind === "party" ? "the party" : who.displayName;
}

/**
 * What one entry says after its title (Appendix C). A page read now says
 * how they read it now, "Shared with Bree" or "Shared with the party",
 * from its current audience, and the day of the change that gave it, or
 * "Shared before the history kept" once history no longer keeps that
 * change. A page no longer read says the newest change kept that gave or
 * took it, "Hidden from Bree · Dec 5", "In the trash" when it is there,
 * and that they may remember it.
 */
export function entryWords(entry: Pick<KnowsEntry, "reads" | "trashed" | "audience" | "change">, who: KnowsWho, now: Date = new Date()): string {
  if (entry.reads) {
    const how = who.kind === "player" && entry.audience.kind === "chosen" ? `Shared with ${who.displayName}` : "Shared with the party";
    return entry.change === null ? KNOWS_WORDS.beforeHistory : `${how} · ${shortDayWords(entry.change.at, now)}`;
  }
  const parts: string[] = [];
  if (entry.change !== null) {
    const what = entry.change.hidden ? `Hidden from ${named(who)}` : entry.change.via === "party" ? "Shared with the party" : `Shared with ${named(who)}`;
    parts.push(what, shortDayWords(entry.change.at, now));
  }
  if (entry.trashed) parts.push(KNOWS_WORDS.inTrash);
  parts.push(KNOWS_WORDS.mayRemember);
  return parts.join(" · ");
}

/** A whole entry as Appendix C writes it: "Mira Vell · Shared with Bree · Dec 4". */
export function entryLine(entry: Pick<KnowsEntry, "title" | "reads" | "trashed" | "audience" | "change">, who: KnowsWho, now: Date = new Date()): string {
  return `${entry.title} · ${entryWords(entry, who, now)}`;
}

/**
 * The empty list's words: "Nothing is shared with Bree yet." when nothing
 * was ever shared with them that history keeps, and "Nothing is shared
 * with Bree now." under Reads now when something was, then hidden again,
 * so the list never says "yet" over what they may remember.
 */
export function emptyWords(who: KnowsWho, someHidden: boolean): string {
  return `Nothing is shared with ${named(who)} ${someHidden ? "now" : "yet"}.`;
}

/** A Player whose list was asked for and who is no Player now (`409 not_a_player`): "Bree isn't a player here any more." */
export function notPlayerWords(who: KnowsWho): string {
  return who.kind === "party" ? "This list isn't available any more." : `${who.displayName} isn't a player here any more.`;
}

/** **Share again**'s accessible name, which starts with its words and names the entry, since a list holds one button for each. */
export function shareAgainName(title: string, item: string | null = null): string {
  return `${KNOWS_WORDS.shareAgain}: ${withItem(title, item)}`;
}

/** An entry named with its page, for the line under its picker's heading: "Ledger", or "Ledger, secret: The ledger is forged". */
export function entryName(entry: Pick<KnowsEntry, "title" | "item" | "excerpt" | "key" | "type">): string {
  return withItem(entry.title, itemWords(entry));
}

function withItem(title: string, item: string | null): string {
  return `${title}${item === null ? "" : `, ${item.charAt(0).toLowerCase()}${item.slice(1)}`}`;
}

/**
 * What an entry is of, past its page, for its row (section 5.12): "Secret:
 * The ledger is forged" with the secret's first words, "Real name", or the
 * field's label. Null for the page itself.
 */
export function itemWords(entry: Pick<KnowsEntry, "item" | "excerpt" | "key" | "type">): string | null {
  switch (entry.item) {
    case "page":
      return null;
    case "secret":
      return entry.excerpt === undefined || entry.excerpt === "" ? "Secret" : `Secret: ${entry.excerpt}`;
    case "title":
      return "Real name";
    case "field":
      return PAGE_TYPES[entry.type].fields.find((f) => f.key === entry.key)?.label ?? entry.key ?? "Field";
  }
}
