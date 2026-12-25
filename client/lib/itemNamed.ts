import { PAGE_TYPES } from "#shared/pageTypes.ts";
import type { Page, RevealItem } from "#shared/pages.ts";
import { pagesEntries } from "./pageState.ts";
import { fieldSaid } from "./pageWords.ts";
import { itemName } from "./revealWords.ts";

/**
 * What the picker's line under its heading names of an item: the secret's
 * first words, `secret`, "Status: Dead" with the value only some read, or
 * the real name, which a DM reads as the page's title. Null for a secret
 * without words.
 */
export function itemNamed(item: Exclude<RevealItem, { kind: "page" }>, page: Pick<Page, "type" | "title" | "fields" | "links" | "labels">, secret: string | null): string | null {
  if (item.kind === "title") return page.title;
  if (item.kind === "secret") return secret === null || secret.trim() === "" ? null : firstWords(secret);
  const field = PAGE_TYPES[page.type].fields.find((f) => f.key === item.key);
  const value = page.fields[item.key];
  if (field === undefined || value === undefined) return itemName(item, page);
  if (field.kind === "pages") return fieldSaid(field, pagesEntries(value, item.key, page.links, page.labels).map((entry) => entry.target?.title ?? entry.text));
  return fieldSaid(field, value as string | number | string[]);
}

/** As many letters as **Who knows what** gives of a secret. */
const FIRST_WORDS = 80;

/** The first words of a longer text, on one line. */
export function firstWords(text: string): string {
  const letters = Array.from(text.trim().replace(/\s+/g, " "));
  return letters.length <= FIRST_WORDS ? letters.join("") : `${letters.slice(0, FIRST_WORDS).join("").trimEnd()}…`;
}
