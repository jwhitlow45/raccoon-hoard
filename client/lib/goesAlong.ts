import type { AlongItem, AudienceIds, Page, RevealItem } from "#shared/pages.ts";
import { idsOf } from "./audienceIds.ts";
import { partName, type PageNews } from "./revealWords.ts";

/*
 * What goes out with a page (docs/design/m4-audiences.md, D-261225-17):
 * its secrets, its real name and its values that somebody but the DMs is
 * set to read reach them once they read the page. So a share of the page
 * says what its screen showed of them, who each is set for and which value
 * it is, and the server refuses it where more would go out than that. The
 * page's text and a secret's are left out: another DM may be typing one,
 * and everyone who reads the page reads it as it changes.
 */

/** One item of a page as a screen shows it: who it is set for, and which value a real name or a field has. */
export type Along = { item: Exclude<RevealItem, { kind: "page" }>; from: AudienceIds; valueAt: string | null };

/** What a page's screen did itself, which is no surprise to it (client/lib/pageStore.ts). */
export type Own = {
  /** Whether a part's value was written here, by which value it is. */
  wrote: (part: string, valueAt: string) => boolean;
  /** Whether the alias over this real name was taken away here. */
  unaliased: (valueAt: string) => boolean;
  /** Whether an item was last shown to these here, or hidden from all others. */
  gave: (item: RevealItem, audience: AudienceIds) => boolean;
};

/** An item of a page as a key: they differ by kind, secret and field. */
export function itemKey(item: RevealItem): string {
  return item.kind === "secret" ? `secret/${item.id}` : item.kind === "field" ? `field/${item.key}` : item.kind;
}

/** Every item of a page that a DM reads who sees. */
export function alongOf(page: Pick<Page, "secrets" | "values">): Along[] {
  return [
    ...(page.secrets ?? []).flatMap((s): Along[] => (s.audience === undefined ? [] : [{ item: { kind: "secret", id: s.id }, from: idsOf({ kind: s.audience, readers: s.readers ?? [] }), valueAt: null }])),
    ...(page.values?.parts ?? []).map((p): Along => ({ item: p.part === "title" ? { kind: "title" } : { kind: "field", key: p.part }, from: idsOf({ kind: p.audience, readers: p.readers }), valueAt: p.valueAt })),
  ];
}

/**
 * What a DM knows to go out with a page: what the picker showed them, and
 * what this screen did itself since, a value typed just before or a secret
 * just shown to somebody, which the share waited for. What another DM
 * changed meanwhile stays as it was shown, so the server refuses it.
 */
export function alongKnown(shown: readonly Along[], now: readonly Along[], own: Own): Along[] {
  const before = new Map(shown.map((a) => [itemKey(a.item), a]));
  const name = shown.find((a) => a.item.kind === "title");
  return [
    ...now.flatMap((a): Along[] => {
      // What only the DMs read goes to nobody, whoever wrote it.
      if (a.from.kind === "dms") return [a];
      const was = before.get(itemKey(a.item));
      const part = partName(a.item);
      const from = own.gave(a.item, a.from) ? a.from : was?.from;
      const valueAt = a.valueAt === null || (part !== null && own.wrote(part, a.valueAt)) ? a.valueAt : was?.valueAt;
      return from === undefined || valueAt === undefined ? [] : [{ item: a.item, from, valueAt }];
    }),
    // Without its alias the page shows its real name itself. Any other item that is gone goes to nobody.
    ...(name === undefined || name.valueAt === null || own.unaliased(name.valueAt) || now.some((a) => a.item.kind === "title") ? [] : [name]),
  ];
}

/**
 * What goes out with a page `now` in another way than the DM `knew`: set
 * for others alone (`sees`), with another value, there no more or new. A
 * share names the real name whoever reads it, so that one comes and goes
 * with its alias.
 */
export function alongNews(knew: readonly Along[], now: readonly Along[]): PageNews["items"] {
  const [was, is] = [knew, now].map((items) => new Map(alongBody(items).map((a) => [itemKey(a.item), a]))) as [Map<string, AlongItem>, Map<string, AlongItem>];
  return [...new Set([...is.keys(), ...was.keys()])].flatMap((key): PageNews["items"] => {
    const [a, b] = [was.get(key), is.get(key)];
    const item = (b ?? a)?.item;
    if (item === undefined || JSON.stringify(a) === JSON.stringify(b)) return [];
    if (item.kind === "title" && (a === undefined || b === undefined)) return [{ kind: "alias" }];
    const [before, by] = [knew, now].map((items) => items.find((it) => itemKey(it.item) === key));
    return [before !== undefined && by !== undefined && before.valueAt === by.valueAt ? { ...item, sees: true } : item];
  });
}

/**
 * What a share of the page says of them: each item somebody but the DMs is
 * set to read, and the real name whoever reads it, since the page's title
 * is the real name once the alias over it is gone.
 */
export function alongBody(items: readonly Along[]): AlongItem[] {
  return items.flatMap(({ item, from, valueAt }) => {
    const { kind } = from;
    // An only-me page's items are its owner's, and nothing shares one.
    if (kind === "author" || (kind === "dms" && item.kind !== "title")) return [];
    return [{ item, from: { kind, readers: [...from.readers] }, ...(valueAt === null ? {} : { valueAt }) }];
  });
}
