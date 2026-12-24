import { PAGE_TYPES } from "#shared/pageTypes.ts";
import { changeOf, type AudienceIds, type HistoryChange, type Page, type PageAudience, type RevealItem, type SharedAudience, type TrueValuePart } from "#shared/pages.ts";
import { fewChosen, playersWords, type Names } from "./audienceWords.ts";
import type { Audience as Look } from "./theme.ts";

/*
 * The words of revealing a secret, a real name or a field's value and
 * hiding it again (docs/design/m4-audiences.md, sections 5.12 and 8,
 * Appendix C): the picker's heading and primary action, the line for a
 * Player who cannot read the page yet, a true value's row, and the chips
 * under a DM's title that count each kind by audience. Every audience
 * shows in words, with its color and its icon (ux-pass.md, rule 1).
 */

export const REVEAL_WORDS = {
  reveal: "Reveal…",
  revealNow: "Reveal now",
  hideAgain: "Hide again",
  cancel: "Cancel",
  /** A change refused because the item changed since the screen read it (`409 audience_changed`). */
  stale: "Who sees this changed since this page was read. Check it, then try again.",
  /** A reveal while the page's last changes are not all stored, which it waits for (B4-FABLE-2), as **Duplicate**'s line has it. */
  unsaved: "Your last changes to this page aren't saved, so it isn't revealed yet.",
} as const;

/** The picker's heading for an item (Appendix C): "Reveal this secret", "Reveal the real name", "Reveal Status". */
export function revealHeading(item: RevealItem, page: Pick<Page, "type">): string {
  return `Reveal ${itemName(item, page)}`;
}

/** An item as the picker's and the row's lines name it: "this secret", "the real name", or the field's label. */
export function itemName(item: RevealItem, page: Pick<Page, "type">): string {
  switch (item.kind) {
    case "page":
      return "this page";
    case "secret":
      return "this secret";
    case "title":
      return "the real name";
    case "field":
      return PAGE_TYPES[page.type].fields.find((f) => f.key === item.key)?.label ?? item.key;
  }
}

/** The same with a capital, to start a line: "This secret is back as it was." */
export function itemSubject(item: RevealItem, page: Pick<Page, "type">): string {
  const name = itemName(item, page);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * A secret's or a true value's audience as the DM's answer names it, or
 * null when the page carries no such item: a secret not stored yet, or a
 * value removed since.
 */
export function itemAudience(page: Pick<Page, "secrets" | "values">, item: RevealItem): PageAudience | null {
  if (item.kind === "secret") {
    const secret = page.secrets.find((s) => s.id === item.id);
    return secret?.audience === undefined ? null : { kind: secret.audience, readers: secret.readers ?? [] };
  }
  if (item.kind === "page") return null;
  const part = page.values?.parts.find((p) => p.part === (item.kind === "title" ? "title" : item.key));
  return part === undefined ? null : { kind: part.audience, readers: part.readers };
}

/** The chosen Players who read a page, by ID. */
function readersOf(page: PageAudience): ReadonlySet<string> {
  return new Set(page.kind === "chosen" ? (page.readers ?? []).map((r) => r.id) : []);
}

/**
 * The line under the picker's audiences for an item that reaches past its
 * page (Appendix C): "Bree can't read this page yet, so Bree sees this
 * once you share the page." for chosen Players the page leaves out, and
 * for the party past a page only some of it reads, words for each player.
 * Null when every reader the change names reads the page.
 */
export function notYetWords(page: PageAudience, to: AudienceIds, names: Names): string | null {
  if (to.kind === "party") return page.kind === "party" ? null : "Not every player can read this page yet, so each sees this once you share the page with them.";
  if (to.kind !== "chosen" || page.kind === "party") return null;
  const reads = readersOf(page);
  const past = to.readers.filter((id) => !reads.has(id)).map((id) => names.get(id) ?? "A player you picked");
  if (past.length === 0) return null;
  const who = playersWords(past);
  return past.length === 1 ? `${who} can't read this page yet, so ${who} sees this once you share the page.` : `${who} can't read this page yet, so they see this once you share the page.`;
}

/**
 * Every line `notYetWords()` can bring as the picker's choice changes, for
 * the room the picker holds for it. None while the party reads the page. No
 * line names a Player who reads it already, so they go before
 * `fewChosen()` takes the widest names.
 */
export function notYetRoom(page: PageAudience, listed: readonly string[], names: Names): string[] {
  const reads = readersOf(page);
  return [{ kind: "party" as const, readers: [] }, ...fewChosen(listed.filter((id) => !reads.has(id)))].map((to) => notYetWords(page, to, names)).filter((words) => words !== null);
}

/** A value's audience in a row's label: "only you", "shared with Bree", "the party sees it". */
export function partWords(part: Pick<TrueValuePart, "audience" | "readers">): string {
  if (part.audience === "dms") return "only you";
  if (part.audience === "party") return "the party sees it";
  return `shared with ${playersWords(part.readers.map((r) => r.displayName))}`;
}

/** The same to start a line, as a DM who cannot write the page reads a value: "Only you", "Shared with Bree", "The party sees it". */
export function partLead(part: Pick<TrueValuePart, "audience" | "readers">): string {
  const words = partWords(part);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Whether a field's value only some read may have a reveal history that
 * goes with it when it is removed, or dropped by **Change type**, so the
 * step says so (B4-FABLE-4): shared now, whatever history is kept, or
 * with a change in the page's history the DM read. A history that cannot
 * tell, null while it loads or after its read failed
 * (`removalHistory()`), counts as shared, so the step never goes unsaid
 * for a value that was (M4C4-ASTRA-13).
 */
export function everShared(part: Pick<TrueValuePart, "part" | "audience">, history: readonly HistoryChange[] | null): boolean {
  if (part.audience !== "dms" || history === null) return true;
  return history.some((change) => changeOf(change, { kind: "field", key: part.part }));
}

/**
 * A chip under a DM's title: its look, its words, and its key, by its
 * audience, its Players' IDs and the kind it counts, since two chips can
 * read alike, as two lists of three players or two Players of one name
 * (B4-FABLE-9).
 */
export type ItemChip = { look: Look; words: string; key: string };

const lookOf = (audience: SharedAudience): Look => (audience === "dms" ? "only" : audience === "party" ? "party" : "chosen");

/**
 * The chips under a DM's title that count a page's items by audience
 * (section 5.12, Appendix C): "1 secret only you see", "2 secrets only you
 * see", "1 shared with Bree", "Real name only you see", "1 value only you
 * see", and their party's and chosen Players' forms, each audience its
 * own chip, in the order only you, chosen Players, the party. Empty for a
 * reader, whose answer names no audience of an item, and for a page with
 * none.
 */
export function itemChips(page: Pick<Page, "secrets" | "values">): ItemChip[] {
  const groups = new Map<string, { key: string; audience: SharedAudience; names: string[]; secrets: number; title: boolean; values: number }>();
  const group = (audience: SharedAudience, readers: ReadonlyArray<{ id: string; displayName: string }>) => {
    const key = `${audience} ${readers.map((r) => r.id).sort().join()}`;
    let g = groups.get(key);
    if (g === undefined) {
      g = { key, audience, names: readers.map((r) => r.displayName), secrets: 0, title: false, values: 0 };
      groups.set(key, g);
    }
    return g;
  };
  for (const secret of page.secrets) if (secret.audience !== undefined) group(secret.audience, secret.readers ?? []).secrets++;
  for (const part of page.values?.parts ?? []) {
    const g = group(part.audience, part.readers);
    if (part.part === "title") g.title = true;
    else g.values++;
  }
  const order = (a: SharedAudience) => (a === "dms" ? 0 : a === "chosen" ? 1 : 2);
  const chips: ItemChip[] = [];
  for (const g of [...groups.values()].sort((a, b) => order(a.audience) - order(b.audience) || a.names.join().localeCompare(b.names.join()))) {
    const look = lookOf(g.audience);
    const whom = g.audience === "dms" ? "only you see" : g.audience === "party" ? "the party sees" : `shared with ${playersWords(g.names)}`;
    if (g.secrets > 0) chips.push({ look, key: `${g.key} secrets`, words: g.audience === "chosen" ? `${count(g.secrets)} ${whom}` : `${count(g.secrets)} ${g.secrets === 1 ? "secret" : "secrets"} ${whom}` });
    if (g.title) chips.push({ look, key: `${g.key} title`, words: `Real name ${whom}` });
    if (g.values > 0) chips.push({ look, key: `${g.key} values`, words: `${count(g.values)} ${g.values === 1 ? "value" : "values"} ${whom}` });
  }
  return chips;
}

const count = (n: number) => n.toLocaleString("en-US");
