import type { Page, PageAudience, RevealItem } from "#shared/pages.ts";
import { fieldOf } from "#shared/pageTypes.ts";
import { idsOf } from "./audienceIds.ts";
import { playersWords, readsNow } from "./audienceWords.ts";
import type { Asks } from "./pageState.ts";
import { shownValue } from "./pageWords.ts";
import { itemName, itemSubject } from "./revealWords.ts";

/**
 * The question under a field whose text goes over something its DM has not
 * seen (docs/design/m4-audiences.md, D-261225-15, D-261225-21). It names
 * what the field is of and only whom the text was not typed for, says when
 * none of them can read its page yet, and shows the value another DM wrote,
 * all of it, since the DM says whether it goes.
 */
export function asksWords(item: Extract<RevealItem, { kind: "title" | "field" }>, { more, stored, other }: Pick<Asks, "more" | "stored" | "other">, page: Pick<Page, "type" | "audience">): string {
  const names = namesIn(more);
  const who = names.length === 0 ? "the party" : playersWords(names);
  const sees = names.length > 1 ? "see" : "sees";
  const when = more !== null && readsNow(more, page.audience).kind === "dms" ? " once they see the page" : null;
  const what = () => {
    if (!other) return `${who.charAt(0).toUpperCase()}${who.slice(1)} ${sees} ${itemName(item, page)}${when ?? " now"}`;
    // The page-wide value can stand right above. One that is gone is nobody's, so nobody more reads it.
    if (stored === "") return `This value of ${itemName(item, page)} was removed`;
    const field = item.kind === "field" ? fieldOf(page.type, item.key) : undefined;
    return `${itemSubject(item, page)} is now "${field === undefined ? stored : shownValue(field, stored)}"${more === null ? "" : `, and ${who} ${sees} it${when ?? ""}`}`;
  };
  return `${what()}. Your change isn't saved yet.`;
}

/** What a yes to the question is given to, the value stored and whom it is set for by their IDs, which its words alone can leave out: two players may have one name. */
export function askedOf({ stored, now }: Pick<Asks, "stored" | "now">): string {
  return JSON.stringify([stored, idsOf(now)]);
}

/** The button that saves the text, which says for whom else than it was typed for: "Save for the party too", "Save for Odo too". */
export function saveWords(more: PageAudience | null): string {
  if (more === null) return "Save my change";
  const names = namesIn(more);
  return `Save for ${names.length === 0 ? "the party" : names.length === 1 ? names[0] : "them"} too`;
}

export const ASKS_WORDS = { hide: "Hide it and save", discard: "Discard" } as const;

/** The players a value was shown to meanwhile, none for the whole party. */
const namesIn = (more: PageAudience | null) => (more?.readers ?? []).map((r) => r.displayName);
