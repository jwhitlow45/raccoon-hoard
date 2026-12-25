import { PAGE_TYPES } from "#shared/pageTypes.ts";
import { changeOf, type AudienceIds, type HistoryChange, type Page, type PageAudience, type RevealItem, type SharedAudience, type TrueValuePart } from "#shared/pages.ts";
import { AUDIENCE_WORDS, fewChosen, onlyDmsLabel, playersWords, readsNow, type Names } from "./audienceWords.ts";
import type { Audience as Look } from "./theme.ts";

/*
 * The words of revealing a secret, a real name or a field's value and
 * hiding it again (docs/design/m4-audiences.md, sections 5.12 and 8,
 * Appendix C): the line for a Player who cannot read the page yet, a true
 * value's row, and the words under a DM's title that count each kind by
 * audience. Every audience shows in words, with its color and its icon
 * (ux-pass.md, rule 1).
 */

export const REVEAL_WORDS = {
  /** A change refused because the item changed since the screen read it (`409 audience_changed`). */
  stale: "Who sees this changed since this page was read. Check it, then try again.",
  /** Of the page itself, whose secrets, real name and values go out with it, until the page is read again and `pageNewsWords()` can name what changed. */
  stalePage: "Who sees this page, or what it holds for them, changed while this was open. Check it, then try again.",
  /** The same of a real name or a field's value, which another DM may have written anew instead. */
  staleValue: "This, or who sees it, changed since this page was read. Check it, then try again.",
  /** A reveal while the page's last changes are not all stored, which it waits for (B4-FABLE-2), as **Duplicate**'s line has it. */
  unsaved: "Your last changes to this page aren't saved, so it isn't revealed yet.",
} as const;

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

/** What changed of a page while a share of it was open: who sees it, and which of its items go out with it in another way (`alongNews()`). `sees`: only who sees the item changed, and not what it holds. */
export type PageNews = { audience: boolean; items: ReadonlyArray<(Exclude<RevealItem, { kind: "page" }> & { sees?: true }) | { kind: "alias" }> };

/**
 * Why a change of who sees the page was refused, once the page is read
 * again (D-261225-17): it names up to two things that changed, since the
 * picker shows only how many go along, and counts more. One whose value
 * still stands is named by who sees it, or the DM looks for a new value.
 * `shares` says whether the change showed the page to somebody.
 */
export function pageNewsWords({ audience, items }: PageNews, shares: boolean, page: Pick<Page, "type">): string {
  const secrets = items.filter((item) => item.kind === "secret");
  const named = [
    ...(secrets.length === 0 ? [] : [{ name: secrets.length === 1 ? "a secret" : `${secrets.length} secrets`, sees: secrets.every((secret) => secret.sees) }]),
    ...items.flatMap((item) => (item.kind === "secret" ? [] : [item.kind === "alias" ? { name: "the alias", sees: false } : { name: itemName(item, page), sees: item.sees === true }])),
  ];
  const list = (sees: boolean) => {
    const names = named.filter((it) => it.sees === sees).map((it) => it.name);
    // A label may hold an "and" itself, as "Class and level" does.
    return names.join(names.some((name) => name.includes(" and ")) ? ", and " : " and ");
  };
  const [values, seen] = [list(false), list(true)];
  const what = audience
    ? `who sees this page${items.length === 0 ? "" : ", and what it holds for them,"}`
    : items.length > 2
      ? `${items.length} things on this page`
      : seen === ""
        ? values
        : values === ""
          ? `who sees ${seen}`
          : `${values}, and who sees ${seen},`;
  const check = items.length + (audience ? 1 : 0) > 1 ? "them" : "it";
  return `${what.charAt(0).toUpperCase()}${what.slice(1)} changed while this was open. Check ${check}, then ${shares ? "share" : "try"} again.`;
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
  const part = partOf(page, item);
  return part === null ? null : { kind: part.audience, readers: part.readers };
}

/** Which value a real name or a field has on this page, as a reveal says it back to the server (`TrueValuePart.valueAt`), or null for an item without one, or one the page no longer holds. */
export function itemValueAt(page: Pick<Page, "values">, item: RevealItem): string | null {
  return partOf(page, item)?.valueAt ?? null;
}

/** The part a real name or a field is among a page's true values, or null for another item. */
export function partName(item: RevealItem): string | null {
  return item.kind === "title" ? "title" : item.kind === "field" ? item.key : null;
}

function partOf(page: Pick<Page, "values">, item: RevealItem): TrueValuePart | null {
  const name = partName(item);
  return page.values?.parts.find((p) => p.part === name) ?? null;
}

/**
 * `page` with an item's audience as a change of it answered. The route
 * answers that alone, and the read behind it brings the rest.
 */
export function withItemAudience(page: Page, item: RevealItem, answered: PageAudience): Page {
  if (answered.kind === "author") return page;
  const now = { audience: answered.kind, readers: answered.readers ?? [] };
  if (item.kind === "page") return { ...page, audience: answered };
  if (item.kind === "secret") return { ...page, secrets: page.secrets.map((s) => (s.id === item.id ? { ...s, ...now } : s)) };
  const part = partOf(page, item);
  return part === null || page.values === undefined ? page : { ...page, values: { ...page.values, parts: page.values.parts.map((p) => (p === part ? { ...p, ...now } : p)) } };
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

/** A value's audience in a row's label: "only you" or "only the DMs", which a value has from its start, "shared with Bree", "shared with the party". It names the value's own setting, whoever can read its page. */
export function partWords(part: Pick<TrueValuePart, "audience" | "readers"> | undefined, dmCount: number): string {
  if (part === undefined || part.audience === "dms") return onlyDmsLabel(dmCount).replace("Only", "only");
  if (part.audience === "party") return "shared with the party";
  return `shared with ${playersWords(part.readers.map((r) => r.displayName))}`;
}

/** The same to start a line, as a DM who cannot write the page reads a value: "Only you", "Shared with Bree", "Shared with the party". */
export function partLead(part: Pick<TrueValuePart, "audience" | "readers">, dmCount: number): string {
  const words = partWords(part, dmCount);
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
 * What a DM's page holds for some alone, by who reads it: the look of the
 * audience, its words, and its key, by the audience and its Players' IDs,
 * since two of them can read alike, as two lists of three players or two
 * Players of one name (B4-FABLE-9).
 */
export type ItemCount = { look: Look; words: string; key: string };

const lookOf = (audience: SharedAudience): Look => (audience === "dms" ? "only" : audience === "party" ? "party" : "chosen");

/**
 * The words under a DM's title that count a page's items by who reads them
 * (section 5.12, Appendix C): "Only you: 2 secrets, 1 value", "Bree: 1
 * secret, real name", "The party: 1 secret". They tell an item's own
 * setting, and end in "once they see the page" where its page still keeps
 * it from all of those it is set for (D-261225-9). The order is only you,
 * which more DMs read as "Only the DMs", chosen Players, the party. A real
 * name that chosen Players read counts, while the alias's own words over
 * these say the rest: "For players: The Harbormaster" leaves it to the
 * DMs, and "For players: the real name" gives it to the party. Empty for a
 * reader, whose answer names no audience of an item, and for a page with
 * none.
 */
export function itemCounts(page: Pick<Page, "audience" | "secrets" | "values">, dmCount: number): ItemCount[] {
  return countsOf(page, dmCount, (part) => part.audience === "chosen");
}

/** What goes out with a page as its picker counts it (D-261225-17): as `itemCounts()`, without what only the DMs read, and with a real name the party reads, since no alias's words stand over these. */
export function goesAlongCounts(page: Pick<Page, "audience" | "secrets" | "values">, dmCount: number): ItemCount[] {
  return countsOf(page, dmCount, () => true).filter((count) => count.look !== "only");
}

/**
 * What a page's picker says of what doesn't go out with it, whoever is
 * picked: "2 secrets and 1 value stay with the DMs.", or with a lone DM
 * "stay with you", or null for nothing.
 */
export function staysWords(page: Pick<Page, "secrets" | "values">, dmCount: number): string | null {
  const values = (page.values?.parts ?? []).filter((part) => part.audience === "dms");
  const realName = values.some((part) => part.part === "title");
  const [secrets, others] = [page.secrets.filter((secret) => secret.audience === "dms").length, values.length - (realName ? 1 : 0)];
  const what = [many(secrets, "secret"), realName ? "the real name" : null, many(others, "value")].filter((part) => part !== null);
  if (what.length === 0) return null;
  const words = `${[what.slice(0, -1).join(", "), what.at(-1)].filter((part) => part !== "").join(" and ")} ${secrets + values.length === 1 ? "stays" : "stay"} with ${dmCount > 1 ? "the DMs" : "you"}.`;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function countsOf(page: Pick<Page, "audience" | "secrets" | "values">, dmCount: number, named: (realName: TrueValuePart) => boolean): ItemCount[] {
  const groups = new Map<string, { key: string; audience: SharedAudience; names: string[]; waits: boolean; secrets: number; title: boolean; values: number }>();
  const group = (audience: SharedAudience, readers: ReadonlyArray<{ id: string; displayName: string }>) => {
    const key = `${audience} ${readers.map((r) => r.id).sort().join()}`;
    let g = groups.get(key);
    if (g === undefined) {
      g = { key, audience, names: readers.map((r) => r.displayName), waits: audience !== "dms" && readsNow({ kind: audience, readers: [...readers] }, page.audience).kind === "dms", secrets: 0, title: false, values: 0 };
      groups.set(key, g);
    }
    return g;
  };
  for (const secret of page.secrets) if (secret.audience !== undefined) group(secret.audience, secret.readers ?? []).secrets++;
  for (const part of page.values?.parts ?? []) {
    if (part.part !== "title") group(part.audience, part.readers).values++;
    else if (named(part)) group(part.audience, part.readers).title = true;
  }
  const order = (a: SharedAudience) => (a === "dms" ? 0 : a === "chosen" ? 1 : 2);
  const who = (g: { audience: SharedAudience; names: string[] }) => (g.audience === "dms" ? onlyDmsLabel(dmCount) : g.audience === "party" ? AUDIENCE_WORDS.theParty : playersWords(g.names));
  return [...groups.values()]
    .sort((a, b) => order(a.audience) - order(b.audience) || a.names.join().localeCompare(b.names.join()))
    .map((g) => ({ look: lookOf(g.audience), key: g.key, words: `${who(g)}: ${[many(g.secrets, "secret"), g.title ? "real name" : null, many(g.values, "value"), g.waits ? ONCE_SEEN : null].filter((part) => part !== null).join(", ")}` }));
}

/** That none of a count's readers can read its page yet. It stays whole, so a count too long for its line breaks before it and leaves no word of it alone. */
const ONCE_SEEN = "once they see the page".replaceAll(" ", "\u00a0");

/** "1 secret", "2 secrets", or null for none. */
const many = (n: number, what: string): string | null => (n === 0 ? null : `${n.toLocaleString("en-US")} ${n === 1 ? what : `${what}s`}`);
