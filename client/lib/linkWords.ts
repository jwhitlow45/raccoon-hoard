import { PAGE_TYPES, type PageType } from "#shared/pageTypes.ts";

/*
 * The words of links, the page menu, previews and Linked from
 * (docs/design/m3-pages.md, sections 5.7 and 5.8, Appendix G), apart from
 * the editor's own so the properties panel can say them without loading
 * the editor's chunk.
 */

export const LINK_WORDS = {
  recent: "Recent",
  offline: "Connect to the internet to find or make a page.",
  failed: "Pages couldn't load. Keep typing to try again.",
  // Appendix G leaves this out: the menu with nothing found and no row to make one.
  none: "No page matches.",
  createType: "Type of the new page",
  // For a screen reader, on a page that the field holds already, whose row ends in a check.
  held: "in this field now",
  previewFailed: "The preview couldn't load.",
  nothingWritten: "Nothing written yet.",
  linkedFromEmpty: "No page links here yet.",
  linkedFromHint: "Type @ on another page to link this one.",
  // Appendix G leaves these out: Linked from while it loads, and when it could not.
  linkedFromLoading: "Loading…",
  linkedFromFailed: "Linked from couldn't load.",
  addressOrPage: "Address or page",
  addressOrPageHint: "An https:// or mailto: address, or a page's name.",
} as const;

/**
 * An empty **Linked from**: how to link the page only for a viewer who can
 * write some page of the campaign, a DM or a Player while it is not
 * archived, since a Viewer types no `@` anywhere (OPUS-4).
 */
export function linkedFromEmptyWords(writesPages: boolean): string {
  return writesPages ? `${LINK_WORDS.linkedFromEmpty} ${LINK_WORDS.linkedFromHint}` : LINK_WORDS.linkedFromEmpty;
}

/** Words Appendix G leaves out, for a page a pages field cannot take: gone, unreadable, or of another type. */
export const PAGE_REFUSED = "That page can't go in this field.";

/** The create row (Appendix G): **Create Person "Mira"**. */
export function createWords(type: PageType, title: string): string {
  return `Create ${PAGE_TYPES[type].label} "${title}"`;
}

/** A match found by one of its Other names: "Mira Vell · also Harbormaster". */
export function alsoWords(name: string): string {
  return `also ${name}`;
}

/** Other names on a preview: "Also Harbormaster, Old Mira". */
export function previewNamesWords(names: readonly string[]): string {
  return `Also ${names.join(", ")}`;
}

/** Linked from's heading: "Linked from 3 pages", or "Linked from" while it is empty or loading. */
export function linkedFromHeading(pages: number | null): string {
  if (pages === null || pages === 0) return "Linked from";
  return `Linked from ${pages.toLocaleString("en-US")} ${pages === 1 ? "page" : "pages"}`;
}

/** Linked from past its 500 pages: "and 40 more pages". */
export function morePagesWords(more: number): string {
  return `and ${more.toLocaleString("en-US")} more ${more === 1 ? "page" : "pages"}`;
}

/**
 * The line a link the server refused leaves (section 5.7): "Mira Vell isn't
 * available, so its link became plain text." A page link's words can be
 * long, so they are cut to a title's 80 characters.
 */
export function unlinkedWords(name: string): string {
  const points = [...name];
  const shown = points.length > 80 ? `${points.slice(0, 79).join("")}…` : name;
  return `${shown} isn't available, so its link became plain text.`;
}
