import type { AudienceIds, PageAudience, RevealItem } from "#shared/pages.ts";
import type { KnowsEntriesAnswer, KnowsEntry } from "#shared/whoKnows.ts";
import { idsOf } from "./sharing.ts";
import type { KnowsWho } from "./whoKnowsWords.ts";

/*
 * What **Who knows what** decides on the device (docs/design/m4-audiences.md,
 * section 5.5): which entries offer **Share again**, the choice its picker
 * opens with, and how a further 100 entries, or the same list read again,
 * join those shown. The server decides every change again through the
 * audience route.
 */

/** Whether an audience lets a list's member read what has it: the party's lets every Player and Viewer. */
export function letsRead(audience: PageAudience, who: KnowsWho): boolean {
  return audience.kind === "party" || (who.kind === "player" && audience.kind === "chosen" && (audience.readers ?? []).some((r) => r.id === who.id));
}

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
 * An answer that holds a list's first 100 entries, with those shown after
 * them, which **Show more** brought: a list that stands open gets no
 * shorter by itself.
 */
export function withFurther(shown: { entries: readonly KnowsEntry[]; after: string | null }, answer: KnowsEntriesAnswer): KnowsEntriesAnswer {
  const at = answer.after === null ? -1 : shown.entries.findIndex((e) => e.entry === answer.after);
  if (at < 0 || at === shown.entries.length - 1) return answer;
  return { ...answer, entries: appendEntries(answer.entries, shown.entries.slice(at + 1)), after: shown.after };
}

/**
 * A list read again, with the entries of `kept` as they were and where they
 * stood, each after the entry it followed among those no longer read. They
 * were shared again a moment ago, so the new answer has them elsewhere, and
 * an entry that moved then would take **Undo** from under a finger.
 */
export function keepEntries(shown: readonly KnowsEntry[], read: readonly KnowsEntry[], kept: ReadonlySet<string>): KnowsEntry[] {
  const out = read.filter((e) => !kept.has(e.entry));
  const place = (entry: string) => out.findIndex((e) => e.entry === entry && !e.reads);
  for (const [i, e] of shown.entries()) {
    if (!kept.has(e.entry)) continue;
    const before = shown.slice(0, i).findLast((b) => place(b.entry) >= 0);
    const first = out.findIndex((b) => !b.reads);
    out.splice(before !== undefined ? place(before.entry) + 1 : first < 0 ? out.length : first, 0, e);
  }
  return out;
}

/**
 * What a list read again holds, counted as its rows stand: an entry of
 * `kept` still stands under **Hidden again**, though the answer has it
 * among what they read now, or in the party's list alone.
 */
export function countsOver(answer: Pick<KnowsEntriesAnswer, "entries" | "counts">, kept: readonly KnowsEntry[]): KnowsEntriesAnswer["counts"] {
  let { reads, hidden } = answer.counts;
  for (const { entry } of kept) {
    // What was shared last comes first in an answer, so one it doesn't hold is in no part of this list.
    const now = answer.entries.find((e) => e.entry === entry);
    if (now?.reads === false) continue;
    if (now !== undefined) reads--;
    hidden++;
  }
  return { reads, hidden };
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
