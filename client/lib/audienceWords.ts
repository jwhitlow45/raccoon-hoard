import { narrows, widens, type Audience, type AudienceIds, type HistoryAudience, type HistoryChange, type PageAudience, type RevealItem } from "#shared/pages.ts";
import { DOT } from "./dot.ts";
import type { Audience as Look } from "./theme.ts";

/**
 * The words of sharing a page and hiding it again
 * (docs/design/m4-audiences.md, sections 5.2, 5.3 and 5.5, Appendix C):
 * the box under the title, **Who sees this**, the audience picker, its
 * done notices with **Undo**, and a page's history, in one place so each
 * screen says a state the same way. Every audience shows in words, with
 * its color and its icon (ux-pass.md, rule 1).
 */

/** Whom the party's audience lets read, since **The party** alone leaves out the Viewers and the DMs, who read it as well. */
const EVERYONE = "everyone in the campaign";

export const AUDIENCE_WORDS = {
  theParty: "The party",
  chosenPlayers: "Chosen players",
  partySees: `${capital(EVERYONE)} sees it.`,
  noPlayers: "No players yet. Invite them from Members.",
  loadingPlayers: "Loading players…",
  /** In the room of the picker's line while the choice is the audience it opened with. */
  nothingChanged: "Nothing changed yet.",
  /** The same under **Chosen players** with no box ticked. */
  pickOne: "Pick at least one player.",
  /** Opens the history behind the picker's line of who sees it now. */
  earlier: "Earlier changes",
  /** The picker's button while nothing is picked that it could do. */
  share: "Share",
  /** A change that shares with some Players and hides from others: a button that named one half would keep quiet about the other. */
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

/** Players by name: "Bree", "Bree and Corin", then "3 players", so a box or a line never grows past a phone's width with names. */
export function playersWords(names: readonly string[]): string {
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return playersCount(names.length);
}

const playersCount = (n: number) => `${n.toLocaleString("en-US")} players`;

/**
 * The label of what only the DMs read: **Only you**, or **Only the DMs**
 * in a campaign of more than one (D-261225-19). Every place that labels it
 * takes it from here: the page's box, secrets, values, lists, the picker's
 * first choice, and what a screen reader hears of each.
 */
export function onlyDmsLabel(dmCount: number): string {
  return dmCount > 1 ? "Only the DMs" : "Only you";
}

/** The same in a sentence, which has the room to name whoever reads it: "only you", or "only you and the other DMs". */
export function onlyDms(dmCount: number): string {
  return dmCount > 1 ? "only you and the other DMs" : "only you";
}

/** The chosen Players by name, and the DMs, who read it too: "Bree", "Corin", "you". */
function withDms(names: readonly string[], dmCount: number): string {
  return allNames([...names, dmCount > 1 ? "the DMs" : "you"]);
}

/** Every name, "Bree", "Bree and Corin", "Bree, Corin and Ash", for a line that names them all. */
function allNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * The words of the box and of whoever only reads (Appendix C): for a DM
 * **Only you** or **Only the DMs** (`onlyDmsLabel()`), **The party sees
 * this page** or **Shared with Bree**, and for a reader **The party sees
 * this page** or **Shared with you**, never the other readers
 * (D-261206-14). An only-me page is **Only me**, a promoted DM's own
 * included.
 */
export function audienceInWords(audience: PageAudience, dmCount: number): string {
  switch (audience.kind) {
    case "author":
      return "Only me";
    case "dms":
      return onlyDmsLabel(dmCount);
    case "party":
      return "The party sees this page";
    case "chosen":
      if (audience.you === true) return "Shared with you";
      return audience.readers !== undefined && audience.readers.length > 0 ? `Shared with ${playersWords(audience.readers.map((r) => r.displayName))}` : "Shared with chosen players";
  }
}

/** What a Player's own page adds to **Only me**: that no DM reads it either. */
export function notEvenDms(dmCount: number): string {
  return dmCount > 1 ? "Not even the DMs see it." : "Not even the DM sees it.";
}

/**
 * Who sees the page, under **Who sees this** in the panel (Appendix C),
 * which stands there for a DM and for whoever writes the page. A DM's
 * answer carries the chosen Players by name. A campaign of one DM says
 * "you" where one of more says "the DMs". A page in the trash is read by
 * the DMs alone, and says who else sees it once it is restored.
 */
export function whoSeesWords(audience: PageAudience, dmCount: number, trashed = false): string {
  const restored = trashed ? onceRestored(audience) : null;
  if (restored !== null) return `${capital(onlyDms(dmCount))} see this page. ${restored}`;
  switch (audience.kind) {
    case "author":
      return `Only you see this page. ${notEvenDms(dmCount)}`;
    case "dms":
      return `${capital(onlyDms(dmCount))} see this page.`;
    case "party":
      return `${capital(EVERYONE)} sees this page.`;
    case "chosen":
      return `${withDms(namesOf(audience), dmCount)} see this page.`;
  }
}

const namesOf = (audience: PageAudience) => (audience.readers ?? []).map((r) => r.displayName);

/** Who sees a page in the trash, or an item of one, once the page is restored, or null where nobody but the DMs would. */
export function onceRestored(reads: PageAudience, item: RevealItem["kind"] = "page"): string | null {
  if (reads.kind !== "party" && reads.kind !== "chosen") return null;
  const names = namesOf(reads);
  const who = reads.kind === "party" ? "The party" : names.length === 0 ? "Chosen players" : playersWords(names);
  return `${who} ${reads.kind === "party" || names.length === 1 ? "sees" : "see"} it ${restoring(item)}.`;
}

const restoring = (item: RevealItem["kind"]) => `once you restore ${item === "page" ? "it" : "the page"}`;

/** The same on a part of a page, a secret, its real name or a value, which is no page. */
export function itemInWords(audience: PageAudience, dmCount: number): string {
  return audience.kind === "party" ? "The party sees this" : audienceInWords(audience, dmCount);
}

/** The box, or the label of the part of a page called `item`, as a button's name, which a screen reader reads in place of the words it shows and which ends in them. */
export function audienceBoxName(audience: PageAudience, dmCount: number, item?: string): string {
  return `Who sees ${item ?? "this page"}: ${item === undefined ? audienceInWords(audience, dmCount) : itemInWords(audience, dmCount)}`;
}

/** The picker's heading, the same however it was opened. The line under it names which (`named`). */
export function pickerHeading(item: RevealItem["kind"]): string {
  return `Who sees this ${item === "title" ? "name" : item === "field" ? "value" : item}`;
}

/** The most readers the picker's line of who sees it now names. */
const NAMED_NOW = 3;

/** Whether a change led to the audience a page or an item has, so that it tells who gave it that and when. */
export function ledTo(audience: PageAudience, change: HistoryChange | null): change is HistoryChange {
  const ids = (readers: ReadonlyArray<{ id: string }>) => readers.map((r) => r.id).sort().join();
  return change !== null && change.to.kind === audience.kind && ids(change.to.readers) === ids(audience.readers ?? []);
}

/** Who can read an item at this moment: its own audience, cut to those who read its page. */
export function readsNow(item: PageAudience, page: PageAudience): PageAudience {
  if (page.kind === "party" || (item.kind !== "party" && item.kind !== "chosen")) return item;
  const onPage = page.kind === "chosen" ? (page.readers ?? []) : [];
  const readers = item.kind === "party" ? onPage : onPage.filter((r) => (item.readers ?? []).some((i) => i.id === r.id));
  return readers.length === 0 ? { kind: "dms", readers: [] } : { kind: "chosen", readers };
}

/**
 * The picker's line as it opens: who can read it at this moment, then when
 * it was set so, "Now: Bree, Corin and you. Shared Dec 6, 9:41 pm · by Ash",
 * and who may remember it when that change hid it from somebody, or an
 * older value where `value`, which the picker shows, was written since. It never
 * says that they have read it since then: an item's page may have been
 * shared after it, and a page may have been in the trash meanwhile, which no
 * history tells. `set` is the audience
 * the page or the item has, and `reads` who can read it by that, which for
 * an item its page may cut (`readsNow()`). While the page is still being
 * read `reads` is null, and the line says how the item is shared and
 * nothing of now. `past` says who its page keeps from it, as the warning at
 * a wider choice does, and who the trash does (`onceRestored()`), and the
 * change of its own audience is then left out.
 * `last` is the newest change the history keeps of it, and `none` says what
 * a history without one can't.
 */
export function nowWords({ set, reads, dmCount, past = null, value = null }: { set: PageAudience; reads: PageAudience | null; dmCount: number; past?: string | null; value?: StoredValue | null }, last: HistoryChange | null, none: string | null, now: Date = new Date()): string {
  const own = past === null && reads !== null && ledTo(set, last) ? `${wentTo(last).gain === null ? "Hidden" : "Shared"} ${[historyWhen(last.at, now), madeBy(last)].join(DOT)}${mayRemember(last, value).map((words) => `. ${capital(words)}.`).join("")}` : null;
  const more = [none, own, past].filter((words) => words !== null);
  return `${whoNow(set, reads, dmCount)}${more.length === 0 ? "" : `. ${more.join(" ")}`}`;
}

function whoNow(set: PageAudience, reads: PageAudience | null, dmCount: number): string {
  const see = reads ?? set;
  const names = namesOf(see);
  const players = names.length === 0 ? ["chosen players"] : names.length > NAMED_NOW ? [playersWords(names)] : names;
  switch (see.kind) {
    case "party":
      return reads === null ? "Shared with the party" : `Now: ${EVERYONE}`;
    case "chosen":
      return reads === null ? `Shared with ${allNames(players)}` : `Now: ${withDms(players, dmCount)}`;
    default:
      // No page can let more people read it than these.
      return `Now: ${onlyDms(dmCount)}`;
  }
}

/** The line of the picker's first choice, **Only you** or **Only the DMs**. */
export function onlyYouLine(dmCount: number): string {
  return `${capital(onlyDms(dmCount))} see it.`;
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

/** What a change does, for the picker's button: it shares, a change that also hides from someone included, or it only hides, or nothing for the audience the page has. */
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
 * those who get it and those who lose it. Null when nothing changes. In the
 * trash (`trashed`, the kind of what it is) nobody sees it before the page
 * is restored.
 */
export function changeLine(from: AudienceIds, to: AudienceIds, names: Names, title: string, trashed: RevealItem["kind"] | null = null): string | null {
  const gain = gainers(from, to, names);
  const lose = losersWords(from, to, names);
  const one = from.readers.filter((id) => !to.readers.includes(id)).length === 1;
  const remember = lose === null ? "You can hide it again, but anyone who read it will remember." : `${capital(lose)} no longer ${one ? "sees" : "see"} it. Anyone who read it will remember.`;
  if (gain !== null) {
    if ("party" in gain) return `The party sees it ${trashed === null ? "the next time each player opens a page or comes back to the app" : restoring(trashed)}. ${remember}`;
    const [first] = gain.players;
    if (gain.players.length === 1 && first !== undefined) return `${first} sees it ${trashed === null ? `the next time ${first} opens a page or comes back to the app` : restoring(trashed)}. ${remember}`;
    return `${playersWords(gain.players)} see it ${trashed === null ? "the next time they open a page or come back to the app" : restoring(trashed)}. ${remember}`;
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

/** The same as `playersWords()`, but for a button, which has no room for two names: "Bree", then "2 players". */
const onButton = (ids: readonly string[], names: Names) => (ids.length === 1 ? nameOf(names, ids[0]!) : playersCount(ids.length));

/**
 * What the picker's button does and to whom: "Share with Tamsin", "Share
 * with 2 players", "Hide from the party", or "Hide from the others" where
 * some Players of the party keep it. It counts who changes and not who will
 * have it, since the picker shows that. **Share and hide** for a change that
 * does both, and **Share** while nothing changes.
 */
export function changeLabel(from: AudienceIds, to: AudienceIds, names: Names): string {
  if (changesBoth(from, to)) return AUDIENCE_WORDS.shareAndHide;
  if (widens(from, to)) return `${AUDIENCE_WORDS.share} with ${to.kind === "party" ? "the party" : onButton(to.readers.filter((id) => from.kind !== "chosen" || !from.readers.includes(id)), names)}`;
  if (!narrows(from, to)) return AUDIENCE_WORDS.share;
  if (from.kind === "party") return to.kind === "chosen" ? "Hide from the others" : "Hide from the party";
  return `Hide from ${onButton(from.readers.filter((id) => to.kind !== "chosen" || !to.readers.includes(id)), names)}`;
}

/** The line a change leaves under the box, with **Undo**: "Shared with the party.", "Shared with Bree.", "Hidden from Corin.", "Shared with Bree and hidden from Corin.". */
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
 * read it (`409 audience_changed`, D-261207-7), as **Who knows what** says
 * it. Of a real name or a field's value it can be the value that changed,
 * and of a page what goes out with it.
 * A page's own screen has words of its own for it (`REVEAL_WORDS`).
 */
export function audienceChangedWords(title: string, item: RevealItem = { kind: "page" }): string {
  const what = item.kind === "title" || item.kind === "field" ? `${title}, or who sees it,` : item.kind === "page" ? `Who sees ${title}, or what it holds for them,` : `Who sees ${title}`;
  return `${what} changed since this list was read. Check it, then share it again.`;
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
 * Corin", "Hidden from Bree · Dec 7, 8:02 pm · by Ash · Bree may remember",
 * or "by a former member" for a DM who left. A change from Bree to Corin
 * says both.
 */
export function historyLine(change: HistoryChange, now: Date = new Date()): string {
  const { gain, lose } = wentTo(change);
  const what = [gain === null ? null : "party" in gain ? "Shared with the party" : `Shared with ${playersWords(gain.players)}`, lose === null ? null : gain === null ? `Hidden from ${lose}` : `hidden from ${lose}`].filter((w) => w !== null).join(" and ");
  return [what, historyWhen(change.at, now), madeBy(change), ...mayRemember(change)].join(DOT);
}

const madeBy = (change: HistoryChange) => `by ${change.by ?? AUDIENCE_WORDS.formerMember}`;

/** Who may remember what a change hid from them, if anybody, which is an older one than `now`, the value stored, where that was written since. */
function mayRemember(change: HistoryChange, now: StoredValue | null = null): string[] {
  const { lose } = wentTo(change);
  return lose === null ? [] : [`${lose} ${rememberWords(now, change.at)}`];
}

/** Which value a screen shows, by the time it was written: of a field, or a real name's, whose time moves with its cover too. */
export type StoredValue = { kind: "title" | "field"; valueAt: string };

/**
 * What those that a hide at `hiddenAt` took something from may remember:
 * an older value than `now` where that was written after the hide, since
 * they never read it. The two times are compared in whole milliseconds,
 * the most the hide's own says. "an older value" stays on one line.
 */
export function rememberWords(now: StoredValue | null, hiddenAt: string): string {
  if (now === null || Math.floor(Number(now.valueAt) * 1_000) <= Date.parse(hiddenAt)) return MAY_REMEMBER;
  return `${MAY_REMEMBER} an\u00a0older\u00a0${now.kind === "title" ? "name or cover" : "value"}`;
}

export const MAY_REMEMBER = "may remember";

/** Who a change showed it to and who it hid it from. One from some chosen Players to others does both. */
function wentTo(change: HistoryChange): { gain: ReturnType<typeof gainers>; lose: string | null } {
  const names = new Map<string, string>();
  for (const r of [...change.from.readers, ...change.to.readers]) names.set(r.id, r.displayName ?? AUDIENCE_WORDS.formerMember);
  const [from, to] = [idsOf(change.from), idsOf(change.to)];
  return { gain: gainers(from, to, names), lose: losersWords(from, to, names) };
}
