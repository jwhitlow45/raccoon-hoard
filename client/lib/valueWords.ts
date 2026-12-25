/*
 * The words of an alias and of a value only the DMs see
 * (docs/design/m4-audiences.md, section 5.10, Appendix C). A real name is
 * never called a true title, and a value only you see never a true value
 * or a DM-only field.
 */

/** What a field holds, for the fields whose label is no thing by itself: "Held by only you see" would say who holds it. */
const HOLDS: Readonly<Record<string, string>> = { held_by: "Holder", from: "Sender", found_in: "Place", part_of: "Place", based_in: "Place", shows: "Place", played_by: "Player's name" };

export const valueWords = {
  useAnAlias: "Use an alias",
  useAlias: "Use alias",
  aliasLabel: "Title players see",
  aliasPlaceholder: "The Harbormaster",
  /** Why **Use alias** is off while nothing is typed. */
  aliasMissing: "Type the name players see.",
  removeAlias: "Remove alias",
  changeAlias: "Change alias",
  /** The words **Change alias** wears beside the alias, which say the rest. */
  change: "Change",
  cancel: "Cancel",
  /** What a screen reader hears of the Add of a value only the DMs see, after "Add": what the field holds, as "Location only you see". */
  addValue: (field: { key: string; label: string }) => `${HOLDS[field.key] ?? field.label} only you see`,
  /** The words that Add shows after its lock. The field it stands in says the rest (D-261223-46). */
  onlyYouSee: "Only you see",
  onlyYou: "Only you",
  remove: "Remove",
  /** The step before a value that was ever shared is removed, as a secret's deletion says it (B4-FABLE-4). */
  removeValueStep: "Remove this value? Its reveal history goes with it.",
  /** What **Remove** of a value nobody else was shown says with its question (D-261223-27). */
  lost: "This can't be undone.",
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
  /** The step before an alias is set: who reads which name from now on, and who may remember the real one. */
  aliasStep: (title: string, alias: string) => `Players who read ${title} see ${alias} from now on. Anyone who already read that name may remember it.`,
  /** The step's second line, when other DM pages link to the page: their count, which the server reads (B3-FABLE-7). */
  linksStep: (title: string, alias: string, pages: number) => `Links to ${title} on ${pages.toLocaleString("en-US")} ${pages === 1 ? "page" : "pages"} will show ${alias} too.`,
  /** The step before an alias is removed. */
  removeStep: (title: string) => `Remove this alias? Players who read this page see ${title} from now on.`,
  /** The words under a DM's title while an alias stands. They say what is set, as the counts beside them do, since no player may read the page yet. */
  forPlayers: (alias: string) => `For players: ${alias}`,
  /** A field's two values for a DM: "Status: Alive · Only you: Dead". */
  bothValues: (label: string, pageWide: string | null, only: string) => (pageWide === null ? `${label}: Only you: ${only}` : `${label}: ${pageWide} · Only you: ${only}`),
} as const;
