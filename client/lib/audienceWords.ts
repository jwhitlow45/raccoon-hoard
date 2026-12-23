import { narrows, widens, type Audience, type AudienceIds, type HistoryAudience, type HistoryChange, type PageAudience } from "#shared/pages.ts";
import type { Audience as Look } from "./theme.ts";

/**
 * The words of sharing a page and hiding it again
 * (docs/design/m4-audiences.md, sections 5.2, 5.3 and 5.5, Appendix C):
 * the chip under the title, **Who sees this**, the audience picker, its
 * done notices with **Undo**, and a page's history, in one place so each
 * screen says a state the same way. Every audience shows in words, with
 * its color and its icon (ux-pass.md, rule 1).
 */

export const AUDIENCE_WORDS = {
  onlyYou: "Only you",
  theParty: "The party",
  chosenPlayers: "Chosen players",
  partySees: "Every player and Viewer sees it.",
  noPlayers: "No players yet. Invite them from Members.",
  loadingPlayers: "Loading players…",
  /** In the room of the picker's line while the choice is the audience it opened with. */
  nothingChanged: "Nothing changed yet.",
  /** The same under **Chosen players** with no box ticked. */
  pickOne: "Pick at least one player.",
  share: "Share",
  hideAgain: "Hide again",
  /** The action of a change that shares with some Players and hides from others: a button that named one half would keep quiet about the other. */
  shareAndHide: "Share and hide",
  readOnly: "You can read this page but not change it.",
  /** Only the DMs read it now and none of its changes is kept, while the campaign's history never lost one to its trim (B4-FABLE-20). */
  notShared: "Not shared yet.",
  /** A page or an item shared now with none of its changes in the history kept, as **Who knows what** says of one (B4-FABLE-12). */
  sharedBeforeHistory: "Shared before the history kept.",
  /** Only the DMs read it now and none of its changes is kept, once the campaign's history lost a change to its trim, so it may have been shared before (B4-FABLE-12, M4C4-ASTRA-12, B4-FABLE-20). */
  notSharedInHistory: "Not shared in the history kept.",
  /** A widening of the page while its last changes are not all stored, which it waits for (B4-FABLE-2), as **Duplicate**'s line has it. */
  unsaved: "Your last changes to this page aren't saved, so it isn't shared yet.",
  formerMember: "a former member",
  pickedGone: "A player you picked isn't a player here any more. Pick again.",
  pickedGoneSome: "Some players you picked aren't players here any more. Pick again.",
} as const;

/** The theme's look for an audience: amber with a lock for only you and only me, no tint with an eye for the party, blue with an eye for chosen Players. */
export function audienceLook(kind: Audience): Look {
  return kind === "party" ? "party" : kind === "chosen" ? "chosen" : "only";
}

/** Players by name: "Bree", "Bree and Corin", then "3 players", so a chip or a line never grows past a phone's width with names. */
export function playersWords(names: readonly string[]): string {
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.length.toLocaleString("en-US")} players`;
}

/** Every name, "Bree", "Bree and Corin", "Bree, Corin and Ash", for a line that names them all. */
function allNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * The chip's words (Appendix C): for a DM **Only you**, **The party sees
 * this page** or **Shared with Bree**, and for a reader **The party sees
 * this page** or **Shared with you**, never the other readers
 * (D-261206-14). An only-me page is **Only me**, a promoted DM's own
 * included.
 */
export function audienceChipWords(audience: PageAudience): string {
  switch (audience.kind) {
    case "author":
      return "Only me";
    case "dms":
      return "Only you";
    case "party":
      return "The party sees this page";
    case "chosen":
      if (audience.you === true) return "Shared with you";
      return audience.readers !== undefined && audience.readers.length > 0 ? `Shared with ${playersWords(audience.readers.map((r) => r.displayName))}` : "Shared with chosen players";
  }
}

/**
 * Who sees the page, under **Who sees this** in the panel (Appendix C). A
 * DM's answer carries the chosen Players by name, which a reader's never
 * does, so the line names them for a DM alone. A campaign of one DM says
 * "you" where one of more says "the DMs".
 */
export function whoSeesWords(audience: PageAudience, dmCount: number): string {
  const dm = audience.readers !== undefined;
  switch (audience.kind) {
    case "author":
      return "Only you see this page. Not even the DM sees it.";
    case "dms":
      return dmCount > 1 ? "Only you and the other DMs see this page." : "Only you see this page.";
    case "party":
      return dm ? "Every player and Viewer sees this page." : "Every player in this campaign sees this page.";
    case "chosen":
      if (!dm) return "The DM shared this page with you.";
      return `${allNames([...audience.readers!.map((r) => r.displayName), dmCount > 1 ? "the DMs" : "you"])} see this page.`;
  }
}

/** The chip as a button's name, which a screen reader reads before the words it shows. */
export function chipButtonName(audience: PageAudience): string {
  return `Who sees this page: ${audienceChipWords(audience)}`;
}

/** The picker's heading: "Who sees Mira Vell". */
export function pickerHeading(title: string): string {
  return `Who sees ${title}`;
}

/** **Only you**'s line in the picker. */
export function onlyYouLine(dmCount: number): string {
  return dmCount > 1 ? "Only you and the other DMs see it." : "Only you see it.";
}

/** Each account's name for the picker's lines, from the Players and the page's own readers. */
export type Names = ReadonlyMap<string, string>;

const nameOf = (names: Names, id: string) => names.get(id) ?? AUDIENCE_WORDS.formerMember;

/** Who a change lets read the page who did not: the party, or the Players it adds, by name. Null when it widens for no one. */
function gainers(from: AudienceIds, to: AudienceIds, names: Names): { party: true } | { players: string[] } | null {
  if (!widens(from, to)) return null;
  if (to.kind === "party") return { party: true };
  const added = from.kind === "chosen" ? to.readers.filter((r) => !from.readers.includes(r)) : [...to.readers];
  return { players: added.map((id) => nameOf(names, id)) };
}

/**
 * Who a change takes the page from: the party, everyone but the Players it
 * keeps, or the Players it drops, in words. Null when it narrows for no
 * one.
 */
function losersWords(from: AudienceIds, to: AudienceIds, names: Names): string | null {
  if (!narrows(from, to)) return null;
  if (from.kind === "party") return to.kind === "chosen" ? `everyone but ${playersWords(to.readers.map((id) => nameOf(names, id)))}` : "the party";
  const dropped = to.kind === "chosen" ? from.readers.filter((r) => !to.readers.includes(r)) : [...from.readers];
  return playersWords(dropped.map((id) => nameOf(names, id)));
}

/** Whether a change shares with some Players and hides from others, as from Bree to Corin. */
export function changesBoth(from: AudienceIds, to: AudienceIds): boolean {
  return widens(from, to) && narrows(from, to);
}

/** What a change does, for the picker's primary action: **Share** for a widening, a change that also hides from someone included, **Hide again** for a narrowing, or nothing for the audience the page has. */
export function changeKind(from: AudienceIds, to: AudienceIds): "share" | "hide" | null {
  if (widens(from, to)) return "share";
  if (narrows(from, to)) return "hide";
  return null;
}

/**
 * The picker's line for the audience picked (section 5.2, D-261206-10): a
 * widening says when its readers see it, since nothing reaches a device
 * before its next read until milestone 5, and that anyone who read it will
 * remember, and a narrowing asks first. A change that does both names
 * those who get it and those who lose it. Null when nothing changes.
 */
export function changeLine(from: AudienceIds, to: AudienceIds, names: Names, title: string): string | null {
  const gain = gainers(from, to, names);
  const lose = losersWords(from, to, names);
  const one = from.readers.filter((id) => !to.readers.includes(id)).length === 1;
  const remember = lose === null ? "You can hide it again, but anyone who read it will remember." : `${capital(lose)} no longer ${one ? "sees" : "see"} it. Anyone who read it will remember.`;
  if (gain !== null) {
    if ("party" in gain) return `The party sees it the next time each player opens a page or comes back to the app. ${remember}`;
    const [first] = gain.players;
    if (gain.players.length === 1 && first !== undefined) return `${first} sees it the next time ${first} opens a page or comes back to the app. ${remember}`;
    return `${playersWords(gain.players)} see it the next time they open a page or come back to the app. ${remember}`;
  }
  return lose === null ? null : `Hide ${title} from ${lose}? Anyone who already read it may remember it.`;
}

/** The words with a capital first letter, as "A former member" starts a sentence. */
function capital(words: string): string {
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** How many names `eachFew()` pairs, and how many on each side of a change that shares and hides, whose words name both. */
const NAMES_PAIRED = 8;
const NAMES_PAIRED_BOTH = 4;

/**
 * The groups of Players whose words can be the longest a choice brings:
 * each alone, each two, and all of them as "5 players". Of more than eight
 * it takes the eight widest names, which come first in `ids`, since the
 * pairs of a large group would be hundreds and a narrower name needs no
 * more room.
 */
function eachFew(ids: readonly string[], most = NAMES_PAIRED): string[][] {
  // In the order a choice sends them, since two names the other way around may break into other lines.
  const widest = ids.slice(0, most).sort();
  const pairs = widest.flatMap((a, i) => widest.slice(i + 1).map((b) => [a, b]));
  return [...widest.map((id) => [id]), ...pairs, ...(ids.length > 2 ? [[...ids]] : [])];
}

/**
 * Everything a choice in the picker can make a part of it say, by `say`,
 * with the longest there is among it, so the picker holds that room from
 * the start (section 8) and a tick never moves the Players under the
 * finger that makes the next one. `listed` is every Player the picker
 * lists, the one with the widest name first.
 */
export function choiceRoom(from: AudienceIds, listed: readonly string[], say: (to: AudienceIds) => string | null): string[] {
  const chosen = (readers: string[]): AudienceIds => ({ kind: "chosen", readers: readers.sort() });
  const others = listed.filter((id) => !from.readers.includes(id));
  const readers = listed.filter((id) => from.readers.includes(id));
  const choices: AudienceIds[] = [
    { kind: "dms", readers: [] },
    { kind: "party", readers: [] },
    ...eachFew(others).map((ids) => chosen([...from.readers, ...ids])),
    ...eachFew(readers).map((ids) => chosen(from.readers.filter((id) => !ids.includes(id)))),
    ...eachFew(others, NAMES_PAIRED_BOTH).flatMap((get) => eachFew(readers, NAMES_PAIRED_BOTH).map((lose) => chosen([...from.readers.filter((id) => !lose.includes(id)), ...get]))),
  ];
  return choices.map((to) => (to.kind === "chosen" && to.readers.length === 0 ? null : say(to))).filter((words) => words !== null);
}

/** Every audience of one, of two and of all the Players listed, the one with the widest name first, for `notYetRoom()` in client/lib/revealWords.ts. */
export function fewChosen(listed: readonly string[]): AudienceIds[] {
  return eachFew(listed).map((readers) => ({ kind: "chosen", readers }));
}

/** The primary action where the button itself names who gets it (D-261223-41): "Share with the party", "Share with Tamsin". **Share and hide** for a change that does both, **Hide again** for a narrowing, and **Share** while nothing changes. */
export function shareWithWords(from: AudienceIds, to: AudienceIds, names: Names): string {
  if (changesBoth(from, to)) return AUDIENCE_WORDS.shareAndHide;
  const gain = gainers(from, to, names);
  if (gain === null) return changeKind(from, to) === "hide" ? AUDIENCE_WORDS.hideAgain : AUDIENCE_WORDS.share;
  return `${AUDIENCE_WORDS.share} with ${"party" in gain ? "the party" : playersWords(gain.players)}`;
}

/** The line a change leaves by the chip, with **Undo**: "Shared with the party.", "Shared with Bree.", "Hidden from Corin.", "Shared with Bree and hidden from Corin.". */
export function doneWords(from: AudienceIds, to: AudienceIds, names: Names): string {
  const gain = gainers(from, to, names);
  const lose = losersWords(from, to, names);
  if (gain !== null) return "party" in gain ? "Shared with the party." : `Shared with ${playersWords(gain.players)}${lose === null ? "" : ` and hidden from ${lose}`}.`;
  return lose === null ? "Nothing changed." : `Hidden from ${lose}.`;
}

/** After **Undo**: "Mira Vell is back as it was." */
export function undoneWords(title: string): string {
  return `${title} is back as it was.`;
}

/**
 * A picked Player who is no longer one (`409 readers_changed`, Appendix C):
 * "Bree isn't a player here any more. Pick again.", by the names the
 * picker showed, or without a name for an ID it never named.
 */
export function pickedGoneWords(ids: readonly string[], names: Names): string {
  const known = ids.flatMap((id) => {
    const name = names.get(id);
    return name === undefined ? [] : [name];
  });
  if (known.length === 0 || known.length < ids.length) return ids.length > 1 ? AUDIENCE_WORDS.pickedGoneSome : AUDIENCE_WORDS.pickedGone;
  return known.length === 1 ? `${known[0]} isn't a player here any more. Pick again.` : `${allNames(known)} aren't players here any more. Pick again.`;
}

/**
 * A change refused because the page's audience changed since its asker
 * read it (`409 audience_changed`, D-261207-7), which only **Who knows
 * what** can meet, as it alone sends the audience it read.
 */
export function audienceChangedWords(title: string): string {
  return `Who sees ${title} changed since this list was read. Check it, then share it again.`;
}

/** An audience as a history row recorded it, for the comparisons above, with its Players' names. */
function idsOf(side: HistoryAudience): AudienceIds {
  return { kind: side.kind, readers: side.readers.map((r) => r.id) };
}

/**
 * When a change happened, as Appendix C writes it: "Dec 6, 9:41 pm", with
 * the year when it is not this one.
 */
export function historyWhen(at: string, now: Date = new Date()): string {
  const when = new Date(at);
  const day = when.toLocaleDateString("en-US", when.getFullYear() === now.getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
  const time = when.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(/\s?([AP])M$/i, (_, m: string) => ` ${m.toLowerCase()}m`);
  return `${day}, ${time}`;
}

/**
 * A history row (Appendix C): "Shared with the party · Dec 6, 9:41 pm ·
 * Corin", "Hidden from Bree · Dec 7, 8:02 pm · Ash · Bree may remember",
 * or "by a former member" for a DM who left. A change from Bree to Corin
 * says both.
 */
export function historyLine(change: HistoryChange, now: Date = new Date()): string {
  const names = new Map<string, string>();
  for (const r of [...change.from.readers, ...change.to.readers]) names.set(r.id, r.displayName ?? AUDIENCE_WORDS.formerMember);
  const [from, to] = [idsOf(change.from), idsOf(change.to)];
  const gain = gainers(from, to, names);
  // A change from some chosen Players to others widens, and hides from those it drops too, so the history says who may remember.
  const lose = losersWords(from, to, names);
  const what = [gain === null ? null : "party" in gain ? "Shared with the party" : `Shared with ${playersWords(gain.players)}`, lose === null ? null : gain === null ? `Hidden from ${lose}` : `hidden from ${lose}`].filter((w) => w !== null).join(" and ");
  const parts = [what, historyWhen(change.at, now), change.by ?? `by ${AUDIENCE_WORDS.formerMember}`];
  if (lose !== null) parts.push(`${lose} may remember`);
  return parts.join(" · ");
}
