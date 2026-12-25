import { onlyDmsLabel } from "./audienceWords.ts";

/*
 * The words of an alias and of a value only the DMs see
 * (docs/design/m4-audiences.md, section 5.10, Appendix C). A real name is
 * never called a true title, and a value only you see never a true value
 * or a DM-only field. Its label is **Only you**, or **Only the DMs** with
 * more than one (`onlyDmsLabel()`).
 */

/** What a field holds, for the fields whose label is no thing by itself: "Held by only you see" would say who holds it. */
const HOLDS: Readonly<Record<string, string>> = { held_by: "Holder", from: "Sender", found_in: "Place", part_of: "Place", based_in: "Place", shows: "Place", played_by: "Player's name" };

export const valueWords = {
  useAnAlias: "Use an alias",
  /** What a screen reader hears of the card with the alias's field. */
  alias: "Alias",
  aliasLabel: "The name players see",
  aliasPlaceholder: "The Harbormaster",
  /** Why an emptied field isn't saved. Its bin is what removes the alias. */
  aliasMissing: "Type the name players see.",
  removeAlias: "Remove alias",
  cancel: "Cancel",
  /** What a screen reader hears of the Add of a value only the DMs see, after "Add": what the field holds, as "Location only you see". */
  addValue: (field: { key: string; label: string }, dmCount: number) => `${HOLDS[field.key] ?? field.label} ${onlyDmsLabel(dmCount).replace("Only", "only")} see`,
  /** The words that Add shows after its lock. The field it stands in says the rest (D-261223-46). */
  onlyDmsSee: (dmCount: number) => `${onlyDmsLabel(dmCount)} see`,
  remove: "Remove",
  /** The step before a value that was ever shared is removed, as a secret's deletion says it (B4-FABLE-4). */
  removeValueStep: "Remove this value? Its reveal history goes with it.",
  aliasTooLong: "This name is too long for a page that mentions it. Try a shorter name.",
  noRoomForLinks: (title: string) => `There isn't room to change the links to ${title}. Free some space, then try again.`,
  /**
   * **Remove** of a value refused for the free-disk floor, which a removal meets only when the value was revealed and
   * its readers' deletion stamps grow the page, worded as the other changes the floor stops.
   */
  notRemovedShortOfSpace: "The server is short of space, so this value isn't removed. Try again later.",
  /**
   * A change of a name or a value answered `busy`: a hide while another runs in the campaign, which answers at once
   * rather than wait (M4C3-ASTRA-03), or no database connection free (POOL-BUSY), so the words name neither cause
   * (WAITING-OPUS-3).
   */
  hideBusy: "This can't be saved right now. Try again in a moment.",
  /**
   * Under the field of a first alias, which saves by itself: what it changes, the title and the links, with the count of
   * other DM pages that link to this one (B3-FABLE-7), and who may remember the real name. Text that says it stays
   * (D-261225-20).
   */
  aliasLine: (title: string, pages: number) =>
    `Players see this name in place of ${title} in this page's title and in the links to it${pages === 0 ? "" : ` on ${pages === 1 ? "1 page" : `${pages.toLocaleString("en-US")} pages`}`}. Anyone who already read ${title} may remember it.`,
  /**
   * What an alias leaves as it is: the text says the real name, or in some places a part of it, which `says` is then null
   * for. True before an alias is stored too, and no "still says", which reads as if the app had yet to get to it
   * (WORDS-FABLE-6).
   */
  textSays: (says: string | null, title: string, places: number) => `The alias doesn't change the text, which says ${says ?? `${title}, or a part of it,`} in ${places === 1 ? "1 place" : `${places.toLocaleString("en-US")} places`}.`,
  /** **Show** rings every place and goes to the first, and **Show next** to the one after. Beside each, what a screen reader hears it called. */
  show: "Show",
  showNext: "Show next",
  showInText: (title: string) => `Show ${title} in the text`,
  showNextInText: (title: string) => `Show next ${title} in the text`,
  /** Which place it went to, on one line of its own words, and what a screen reader hears of it. */
  shownPlace: (place: number, places: number) => `Place\u00a0${place.toLocaleString("en-US")}\u00a0of\u00a0${places.toLocaleString("en-US")}.`,
  heardPlace: (place: number, places: number, around: string) => `Place ${place.toLocaleString("en-US")} of ${places.toLocaleString("en-US")}: ${around}`,
  /** **Remove alias** refused because the page's own writes, the real name's among them, aren't stored. */
  notRemovedUnsaved: "Your last changes to this page aren't saved, so the alias isn't removed yet.",
  /** The step before an alias is removed. The name stands last, since the words after one that holds a comma would read as part of it. */
  removeStep: (title: string) => `Remove this alias? From now on, players who read this page see ${title}.`,
  /** The words under a DM's title while an alias stands, and once the party reads the real name as well. They say what is set, as the counts beside them do, since no player may read the page yet. */
  forPlayers: (alias: string) => `For players: ${alias}`,
  forPlayersReal: "For players: the real name",
} as const;
