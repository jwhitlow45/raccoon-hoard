import type { AudienceIds, RevealItem } from "#shared/pages.ts";
import type { KnowsEntry } from "#shared/whoKnows.ts";
import { idsOf } from "./sharing.ts";
import type { KnowsWho } from "./whoKnowsWords.ts";

/*
 * What **Who knows what** decides on the device (docs/design/m4-audiences.md,
 * section 5.5): which entries offer **Share again**, the choice its picker
 * opens with, and how a further 100 entries join those shown. The server decides
 * every change again through the audience route.
 */

/**
 * The choice **Share again**'s picker opens with for an entry the open list's
 * member no longer reads, a page or one of its items: the party for the party's
 * list, and for a Player the entry's chosen Players with them added, or
 * them alone when only the DMs read it. Null when no change of the entry
 * can let them read it: one the party reads already, which they no longer
 * read only from the trash, an item whose own audience names them but
 * whose page does not, or an only-me page.
 */
export function shareAgainTo(entry: Pick<KnowsEntry, "audience">, who: KnowsWho): AudienceIds | null {
  const now = idsOf(entry.audience);
  if (now.kind === "author" || now.kind === "party") return null;
  if (who.kind === "party") return { kind: "party", readers: [] };
  if (now.kind === "chosen" && now.readers.includes(who.id)) return null;
  return { kind: "chosen", readers: [...new Set([...(now.kind === "chosen" ? now.readers : []), who.id])].sort() };
}

/**
 * Whether an entry offers **Share again**: a page the member no longer
 * reads, out of the trash, in an open campaign, where a change can let
 * them read it again, or one of its items that says which it is. A page
 * in the trash reads to no Player or Viewer whatever its audience, so it
 * waits for **Restore**.
 */
export function sharesAgain(entry: Pick<KnowsEntry, "reads" | "trashed" | "audience" | "item" | "secretId" | "key">, who: KnowsWho, archived: boolean): boolean {
  return !entry.reads && !entry.trashed && !archived && itemOf(entry) !== null && shareAgainTo(entry, who) !== null;
}

/** The next 100 entries after those shown, each entry once: one whose place moved between the two reads keeps the place it was shown at. */
export function appendEntries(shown: readonly KnowsEntry[], more: readonly KnowsEntry[]): KnowsEntry[] {
  const seen = new Set(shown.map((e) => e.entry));
  return [...shown, ...more.filter((e) => !seen.has(e.entry))];
}

/**
 * The item an entry is of, as the audience route takes it
 * (docs/design/m4-audiences.md, section 5.12), or null for an item's entry
 * that does not say which, a secret without its ID or a value without its
 * key, which **Share again** then leaves alone rather than change the page
 * (M4C4-OPUS-7).
 */
export function itemOf(entry: Pick<KnowsEntry, "item" | "secretId" | "key">): RevealItem | null {
  switch (entry.item) {
    case "page":
      return { kind: "page" };
    case "title":
      return { kind: "title" };
    case "secret":
      return entry.secretId === undefined ? null : { kind: "secret", id: entry.secretId };
    case "field":
      return entry.key === undefined ? null : { kind: "field", key: entry.key };
    default:
      return null;
  }
}
