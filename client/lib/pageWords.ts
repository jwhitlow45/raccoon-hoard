import type { Role } from "#shared/campaigns.ts";
import type { Audience, FieldValue, PageTitleProblem, TextFieldProblem } from "#shared/pages.ts";
import { type Field, fieldOf, PAGE_TYPES, statusMark, type PageType, type StatusMark } from "#shared/pageTypes.ts";
import { commonWords } from "./accountWords.ts";
import { ApiError } from "./api.ts";
import { notEvenDms, onlyDmsLabel } from "./audienceWords.ts";

/**
 * The words of the page screens, from docs/design/m3-pages.md, Appendix G,
 * in one place so each screen says a state the same way.
 */

export const PAGE_WORDS = {
  notAvailable: "This page isn't available. It may have been deleted.",
  /** The same, when this tab deleted the page's unsaved edits from the device with it (Appendix G, section 5.6). */
  notAvailableCopyDeleted: "This page isn't available to you any more, so your unsaved changes were deleted from this device.",
  /** A page that couldn't be read, while its unsaved edits wait on this device (section 5.6). */
  copyKept: "Your changes to this page are saved on this device.",
  /** The signed-out screen, after the sign-out a password change's late answer needs (D-261202-36). */
  copiesDeletedAtSignOut: "This device is signed out, so the unsaved changes kept on it were deleted.",
  offline: "Connect to the internet to make a page.",
  shortOfSpace: "The server is short of space, so pages can't be made right now. Try again later.",
  /** An empty list, for somebody who writes none. Other lists may hold what is shared. */
  nothingShared: "Nothing in this section is shared with you yet.",
  /** The same in an archived campaign, where nothing will be (WORDS-FABLE-18). */
  nothingSharedArchived: "Nothing in this section is shared with you.",
  yoursAlone: "A page you add here is yours alone.",
  noPages: "This section has no pages.",
  upToTen: "Up to 10 names.",
  // Words Appendix G leaves out.
  loading: "Loading the page…",
  loadingList: "Loading…",
  newPage: "New page",
  // New page and Day one's Add page while their session is asked for, before they take typing (M3B-SEC-13).
  loadingForm: "Loading…",
  noFields: "No details yet.",
  details: "Details",
  /** Under the first facts of a page somebody reads on a phone. */
  allDetails: "Show all details",
  // D-261202-32.
  listChanged: "This list changed, so it starts again.",
  // D-261202-34, for `409 session_changed`.
  sessionChanged: "Another sign-in took over this device, so this page stopped. Reload to carry on.",
  // D-261202-42, while this device holds a copy of the page's Other names that this screen has not taken up.
  namesWait: "This device has earlier changes to these names waiting to save. You can change them once they're saved.",
  // docs/design/m4-audiences.md, section 5.8: a names write refused a second time for another device's change.
  namesChanged: "Other names changed on another device. Check them, then add yours again.",
  /** A title or cover write made while the screen showed an alias that no longer stands, or none where one now does (B3-FABLE-17). */
  titleChanged: "This page's title changed on another device.",
  aliasChanged: "This page's alias changed on another device. Check it, then make your change again.",
  /** In **Change type**'s step, for a type that keeps every field. */
  typeKeepsAll: "Every field stays.",
  /**
   * **Change type** refused for the free-disk floor, which it meets only when a value it drops was revealed and its
   * readers' deletion stamps grow the page (docs/design/m4-audiences.md, As built of milestone 4c's commit 4's review
   * fixes), worded as the other changes the floor stops.
   */
  typeShortOfSpace: "The server is short of space, so the type isn't changed. Try again later.",
} as const;

/** A stored value as a reader sees it: a choice's label, a date as the browser writes one, the rest as stored. */
export function shownValue(field: Field, value: FieldValue): string {
  if (field.kind === "choice") return field.choices.find((c) => c.key === value)?.label ?? String(value);
  if (field.kind === "date" && typeof value === "string") {
    const [y, m, d] = value.split("-").map(Number);
    const date = new Date(Date.UTC(2000, (m ?? 1) - 1, d ?? 1));
    date.setUTCFullYear(y ?? 1);
    return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
  }
  return String(value);
}

/** A field with its value, "Status: Dead", a field of pages by the names its reader has for them. */
export function fieldSaid(field: Field, value: string | number | string[]): string {
  return `${field.label}: ${Array.isArray(value) ? value.join(", ") : shownValue(field, value)}`;
}

/** What a name typed as the Other names locked says while they wait (D-261202-43). */
export function heldNameWords(name: string): string {
  return `${name} isn't saved yet. It's added once these names can be changed.`;
}

/** What New page and the title say of a name they refuse before sending it (Appendix G). */
export function titleProblemWords(problem: PageTitleProblem): string {
  switch (problem) {
    case "empty":
      return "Give the page a name.";
    case "long":
      return "Use at most 80 characters.";
    case "blank":
      return "Use at least one letter, number or symbol.";
    case "characters":
      return "Use letters, numbers, spaces, punctuation and symbols only.";
  }
}

/** What the panel says of a text field's value it refuses before sending it. Appendix G leaves these out, so they follow the title's. */
export function textProblemWords(problem: TextFieldProblem): string {
  switch (problem) {
    case "empty":
      return "Write something, or remove the field.";
    case "long":
      return "Use at most 200 characters.";
    case "characters":
      return "Use letters, numbers, spaces, punctuation and symbols only, on one line.";
  }
}

/**
 * Who sees a page made here, as the menu's create row says it: **Only
 * you** for a DM page, or **Only the DMs** in a campaign of more than one,
 * and **Only me** for an only-me page (section 5.1, D-261225-19), the two
 * audiences a page starts with. A page's own box,
 * shared or not, comes from client/lib/audienceWords.ts.
 */
export function onlyWords(audience: Audience, dmCount: number): string {
  return audience === "dms" ? onlyDmsLabel(dmCount) : "Only me";
}

/** Who sees a new page, on New page, by the maker's role. */
export function newPageAudienceWords(role: "dm" | "player", dmCount: number): string {
  if (role === "player") return `Only you see a new page. ${notEvenDms(dmCount)}`;
  return dmCount > 1 ? "Only you and the other DMs see a new page." : "Only you see a new page.";
}

/** What a type's empty list says: to a DM what goes there, by the section's own words, and to anyone else that nothing is shared with them. Whoever can't add a page (`adds`) isn't told to, nor what one of theirs would be (WORDS-OPUS-7). */
export function emptyListWords(goesHere: string, role: Role, { archived, adds }: { archived: boolean; adds: boolean }): string {
  if (role === "dm") return adds ? goesHere : PAGE_WORDS.noPages;
  if (archived) return PAGE_WORDS.nothingSharedArchived;
  return adds ? `${PAGE_WORDS.nothingShared} ${PAGE_WORDS.yoursAlone}` : PAGE_WORDS.nothingShared;
}

/** Day one's hint under step 2, which says where a new page is shared from (docs/design/m4-audiences.md, Appendix C). */
export function dayOneHint(dmCount: number): string {
  const who = dmCount > 1 ? "Only you and the other DMs see a new page." : "Only you see a new page.";
  return `${who} Share it from the box under its title when the party should read it.`;
}

/** A type's own word in lower case after "New", as a list's primary action: "New person". */
export function newOfTypeWords(type: PageType): string {
  return `New ${PAGE_TYPES[type].label.toLowerCase()}`;
}

/** "12 pages" under a list's heading. */
export function pageCountWords(n: number): string {
  return n === 1 ? "1 page" : `${n.toLocaleString("en-US")} pages`;
}

/** The Status word a list row shows, or null for none, as the type labels the stored key. */
export function statusWords(type: PageType, status: string | null): string | null {
  if (status === null) return null;
  const field = fieldOf(type, "status");
  return field?.kind === "choice" ? (field.choices.find((c) => c.key === status)?.label ?? null) : null;
}

/** The mark a page's name carries, read from its type and stored Status. */
export function markOf(type: PageType, status: string | null): StatusMark | null {
  return status === null ? null : statusMark(type, status);
}

/** A marked name as a screen reader reads it: "Mira Vell, dead" (section 5.8). */
export function markedNameWords(title: string, mark: StatusMark | null): string {
  return mark === null ? title : `${title}, ${mark}`;
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "Changed 3 days ago" on a list's row, in whole units, rounded down: just now, minutes, hours, yesterday, days, then the day. */
export function changedWords(updatedAt: string, now: Date = new Date()): string {
  const at = new Date(updatedAt);
  const ago = now.getTime() - at.getTime();
  if (Number.isNaN(ago)) return "Changed";
  if (ago < MINUTE) return "Changed just now";
  if (ago < HOUR) return plural("Changed", Math.floor(ago / MINUTE), "minute");
  if (ago < DAY) return plural("Changed", Math.floor(ago / HOUR), "hour");
  if (ago < 2 * DAY) return "Changed yesterday";
  if (ago < 30 * DAY) return plural("Changed", Math.floor(ago / DAY), "day");
  const sameYear = at.getFullYear() === now.getFullYear();
  return `Changed ${at.toLocaleDateString("en-US", sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" })}`;
}

function plural(lead: string, n: number, unit: string): string {
  return `${lead} ${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

/** A byte budget as Appendix G writes it: "256 MiB", "2 MiB", "1.5 GiB". */
export function bytesWords(bytes: number): string {
  const gib = bytes / 1_073_741_824;
  if (gib >= 1) return `${round(gib)} GiB`;
  return `${round(bytes / 1_048_576)} MiB`;
}

function round(n: number): string {
  return Number.isInteger(n) ? n.toLocaleString("en-US") : n.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

/** The server's number from a refusal's `max`, or `fallback`, the setting's default, when an answer carries none. */
function maxOf(err: ApiError, fallback: number): number {
  const max = err.detail.max;
  return typeof max === "number" && Number.isSafeInteger(max) && max > 0 ? max : fallback;
}

/**
 * An audience's bytes spent (`409 page_space`), as a page says it, and as
 * New page says it without "so this change isn't saved" (Appendix G).
 */
export function pageSpaceWords(err: ApiError, change: boolean): string {
  const saved = change ? ", so this change isn't saved" : "";
  if (err.detail.cap === "player") {
    return `Your pages only you can read here hold ${bytesWords(maxOf(err, 2_097_152))}, the most this server allows${saved}. Delete some for good to make room.`;
  }
  return `This campaign's DM pages hold ${bytesWords(maxOf(err, 268_435_456))}, the most this server allows${saved}. Delete pages for good from the trash to make room.`;
}

/**
 * The campaign's secrets at their cap (`409 secret_limit`,
 * docs/design/m4-audiences.md, section 7), as a save says it and as
 * Duplicate says it. Only a DM adds a secret and every DM reads them all,
 * so the cap tells them nothing new. Neither says the campaign holds that
 * many: a change can reach the cap from below with several secrets, and a
 * campaign from before the cap can be past it (D-261223-43).
 */
export function secretLimitWords(err: ApiError, change: boolean): string {
  const max = maxOf(err, 50_000).toLocaleString("en-US");
  const what = change ? `This change would take the campaign past ${max} secrets, the most this server allows, so it isn't saved.` : `A copy of this page would take the campaign past ${max} secrets, the most this server allows.`;
  return `${what} Delete secrets you no longer need. Secrets on pages in the trash count until you delete those pages for good.`;
}

/** What a page or a list says of a read that failed: another sign-in's words for `409 session_changed`, else the shared words. */
export function pageReadWords(err: unknown): string {
  return err instanceof ApiError && err.code === "session_changed" ? PAGE_WORDS.sessionChanged : commonWords(err);
}

/** What New page, Day one and the panel say of a refusal from a page route, with the shared words for anything else. */
export function pageRefusal(err: unknown, opts: { change: boolean }): string {
  if (!(err instanceof ApiError)) return commonWords(err);
  if (err.code === "session_changed") return PAGE_WORDS.sessionChanged;
  // "Connect to the internet to make a page." fits only a page being made while the browser is offline. With the server away, or a change to a page, the shared words do.
  if (err.code === "network") return opts.change || navigator.onLine ? commonWords(err) : PAGE_WORDS.offline;
  if (err.code === "page_limit") {
    if (err.detail.cap === "player") return `You have ${maxOf(err, 100).toLocaleString("en-US")} pages only you can read in this campaign, the most this server allows. Delete some you no longer need, and delete them for good from the trash.`;
    return `This campaign has ${maxOf(err, 5_000).toLocaleString("en-US")} DM pages, the most this server allows. Delete pages you no longer need, and delete them for good from the trash.`;
  }
  if (err.code === "rate_limited" && err.detail.limit === "pages:new") return `You've made ${maxOf(err, 500).toLocaleString("en-US")} pages today, the most this server allows. Try again tomorrow.`;
  if (err.code === "page_space") return pageSpaceWords(err, opts.change);
  if (err.code === "secret_limit") return secretLimitWords(err, opts.change);
  if (err.code === "storage_full") return opts.change ? "The server is short of space, so this change isn't saved. Try again later." : PAGE_WORDS.shortOfSpace;
  if (err.code === "invalid_body" && err.detail.field === "title") return titleProblemWords("characters");
  if (err.code === "names_changed") return PAGE_WORDS.namesChanged;
  if (err.code === "alias_changed") return PAGE_WORDS.aliasChanged;
  if (err.code === "title_changed") return PAGE_WORDS.titleChanged;
  return commonWords(err);
}

/**
 * "Make Saltmere a Place? Status and Factions don't belong to a Place, so
 * they're removed." (section 5.3). `shared` names the dropped fields whose
 * value only some read was ever shared, whose reveal history goes with it,
 * as a secret's deletion says (docs/design/m4-audiences.md, B4-FABLE-4):
 * "Its reveal history goes with it." when it is every one dropped, else
 * "The reveal history of Status goes with it."
 */
export function changeTypeWords(title: string, to: PageType, dropped: readonly string[], from: PageType, shared: readonly string[] = []): string {
  const noun = typeNoun(to);
  const order = PAGE_TYPES[from].fields.map((f) => f.key);
  const labels = (keys: readonly string[]) => [...keys].sort((a, b) => order.indexOf(a) - order.indexOf(b)).map((key) => fieldOf(from, key)?.label ?? key);
  const names = labels(dropped);
  const verb = names.length === 1 ? "doesn't" : "don't";
  const pronoun = names.length === 1 ? "it's" : "they're";
  const step = `Make ${title} ${noun}? ${listWords(names)} ${verb} belong to ${noun}, so ${pronoun} removed.`;
  const kept = labels(shared.filter((key) => dropped.includes(key)));
  if (kept.length === 0) return step;
  const goes = kept.length === 1 ? "goes with it." : "goes with them.";
  if (kept.length === names.length) return `${step} ${kept.length === 1 ? "Its" : "Their"} reveal history ${goes}`;
  return `${step} The reveal history of ${listWords(kept)} ${goes}`;
}

/** "Status", "Status and Location", "Status, Location and Factions". */
function listWords(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** "a Place", "an Item", and "a Lore page", since Lore names no one thing a page could be. */
function typeNoun(type: PageType): string {
  const label = PAGE_TYPES[type].label;
  if (type === "lore") return `a ${label} page`;
  return `${/^[AEIOU]/.test(label) ? "an" : "a"} ${label}`;
}

/** "Status isn't part of a Place any more, so your change to it wasn't saved." for a field the type no longer has (Appendix G). */
export function fieldGoneWords(label: string, type: PageType): string {
  return `${label} isn't part of ${typeNoun(type)} any more, so your change to it wasn't saved.`;
}

/** The line that keeps a page's fields out of sight, while one of them asks before it saves (D-261225-15). */
export function fieldNotSaved(label: string): string {
  return `${label} isn't saved yet`;
}

/** The header's line for pages whose copies wait on the person (Appendix G): "1 page not saved", "2 pages not saved". */
export function notSavedWords(n: number): string {
  return n === 1 ? "1 page not saved" : `${n.toLocaleString("en-US")} pages not saved`;
}

/**
 * The sign-out step's words when copies of unsaved edits would go with it
 * (Appendix G): "Changes to Mira Vell aren't saved yet. Signing out deletes
 * them from this device." for one page, and "Changes to 2 pages ..." for more.
 */
export function signOutStepWords(titles: readonly string[]): string {
  const what = titles.length === 1 ? titles[0] : `${titles.length.toLocaleString("en-US")} pages`;
  return `Changes to ${what} aren't saved yet. Signing out deletes them from this device.`;
}
