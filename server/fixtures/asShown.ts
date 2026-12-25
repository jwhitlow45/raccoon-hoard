import type { AudienceIds, Page } from "#shared/pages.ts";

/**
 * A change of an item's audience as a DM's screen sends it
 * (docs/design/m4-audiences.md, D-261207-7): of a real name or a field,
 * with the audience and the value that `page` showed, which the server
 * asks for wherever a value goes to more people. An alias taken away names
 * the real name it shows the same way (D-261225-16). What `body` says itself
 * stands. A page's change and a secret's go as they are, and so does one
 * of a value the page doesn't hold.
 */
export function asShown<Body extends object>(page: Pick<Page, "values"> | null, body: Body): Body & { from?: AudienceIds; valueAt?: string } {
  const realName = page?.values?.parts.find((p) => p.part === "title");
  if ((body as { alias?: string | null }).alias === null) return realName === undefined ? body : { valueAt: realName.valueAt, ...body };
  const item = (body as { item?: { kind?: string; key?: string } }).item;
  const key = item?.kind === "title" ? "title" : item?.kind === "field" ? item.key : undefined;
  const part = key === undefined ? undefined : page?.values?.parts.find((p) => p.part === key);
  if (part === undefined) return body;
  return { from: { kind: part.audience, readers: part.readers.map((r) => r.id) }, valueAt: part.valueAt, ...body };
}
