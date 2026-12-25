import type { Page, PageAudience, RevealItem } from "#shared/pages.ts";
import { fieldOf } from "#shared/pageTypes.ts";
import { playersWords, readsNow } from "./audienceWords.ts";
import type { Asks } from "./pageState.ts";
import { shownValue } from "./pageWords.ts";
import { itemName, itemSubject } from "./revealWords.ts";

/** The longest a stored value stands in the question, which is about whether it goes and not what all of it says. */
const VALUE_MAX = 80;

/**
 * The question under a field whose text goes over something its DM has not
 * seen (docs/design/m4-audiences.md, D-261225-15, D-261225-21). It names
 * what the field is of and only whom the text was not typed for, says when
 * none of them can read its page yet, and shows the value another DM wrote.
 */
export function asksWords(item: Extract<RevealItem, { kind: "title" | "field" }>, { more, stored, other }: Pick<Asks, "more" | "stored" | "other">, page: Pick<Page, "type" | "audience">): string {
  const names = namesIn(more);
  const who = names.length === 0 ? "the party" : playersWords(names);
  const reads = names.length > 1 ? "read" : "reads";
  const when = more !== null && readsNow(more, page.audience).kind === "dms" ? " once they see the page" : null;
  const first = other ? `${itemSubject(item, page)} ${valueNow(item, stored, page.type)}${more === null ? "" : `, and ${who} ${reads} it${when ?? ""}`}` : `${who.charAt(0).toUpperCase()}${who.slice(1)} ${reads} ${itemName(item, page)}${when ?? " now"}`;
  return `${first}. What you typed isn't saved yet.`;
}

function valueNow(item: Extract<RevealItem, { kind: "title" | "field" }>, stored: string, type: Page["type"]): string {
  if (stored === "") return "has no value now";
  const field = item.kind === "field" ? fieldOf(type, item.key) : undefined;
  const letters = [...(field === undefined ? stored : shownValue(field, stored))];
  return `is now "${letters.length > VALUE_MAX ? `${letters.slice(0, VALUE_MAX - 1).join("").trimEnd()}…` : letters.join("")}"`;
}

/** The button that saves the text, which says for whom else than it was typed for: "Save for the party too", "Save for Odo too". */
export function saveWords(more: PageAudience | null): string {
  if (more === null) return "Save mine";
  const names = namesIn(more);
  return `Save for ${names.length === 0 ? "the party" : names.length === 1 ? names[0] : "them"} too`;
}

export const ASKS_WORDS = { hide: "Hide it and save", discard: "Discard" } as const;

/** The players a value was shown to meanwhile, none for the whole party. */
const namesIn = (more: PageAudience | null) => (more?.readers ?? []).map((r) => r.displayName);
