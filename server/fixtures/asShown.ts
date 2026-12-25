import { alongInput, type AlongInput, type AlongItem, type AudienceIds, type Page, type PropertiesInput } from "#shared/pages.ts";

type Shown = Partial<Pick<Page, "values">> & { secrets?: ReadonlyArray<Pick<Page["secrets"][number], "id" | "audience" | "readers">> };

/**
 * A change of an audience as a DM's screen sends it
 * (docs/design/m4-audiences.md, D-261207-7): of a real name or a field,
 * with the audience and the value that `page` showed, which the server
 * asks for wherever a value goes to more people. An alias taken away names
 * the real name it shows the same way (D-261225-16), and a page's share
 * what goes out with it (D-261225-17). What `body` says itself stands. A
 * secret's change goes as it is, and so does one of a value the page
 * doesn't hold.
 */
export function asShown<Body extends object>(page: Shown | null, body: Body): Body & { from?: AudienceIds; valueAt?: string; along?: AlongInput } {
  const realName = page?.values?.parts.find((p) => p.part === "title");
  if ((body as { alias?: string | null }).alias === null) return realName === undefined ? body : { valueAt: realName.valueAt, ...body };
  const { item, audience } = body as { item?: { kind?: string; key?: string }; audience?: string };
  if ((item === undefined || item.kind === "page") && audience !== undefined && audience !== "dms") {
    const along = goesAlong(page);
    return along.length === 0 ? body : { along: alongInput(along), ...body };
  }
  const key = item?.kind === "title" ? "title" : item?.kind === "field" ? item.key : undefined;
  const part = key === undefined ? undefined : page?.values?.parts.find((p) => p.part === key);
  if (part === undefined) return body;
  return { from: { kind: part.audience, readers: part.readers.map((r) => r.id) }, valueAt: part.valueAt, ...body };
}

/** Whom `page` shows its real name and each value set for, as a DM's screen says it with a text typed there (D-261225-15). */
export function sawOn(page: Shown | null): NonNullable<PropertiesInput["saw"]> {
  return Object.fromEntries((page?.values?.parts ?? []).map((p) => [p.part, { kind: p.audience, readers: p.readers.map((r) => r.id) }]));
}

/** Every item of a page with who it is set for, more of them than a screen says, which leaves out what only the DMs read. */
function goesAlong(page: Shown | null): AlongItem[] {
  const ids = (readers: ReadonlyArray<{ id: string }> = []) => readers.map((r) => r.id);
  return [
    ...(page?.secrets ?? []).flatMap((s) => (s.audience === undefined ? [] : [{ item: { kind: "secret" as const, id: s.id }, from: { kind: s.audience, readers: ids(s.readers) } }])),
    ...(page?.values?.parts ?? []).map((p) => ({ item: p.part === "title" ? { kind: "title" as const } : { kind: "field" as const, key: p.part }, from: { kind: p.audience, readers: ids(p.readers) }, valueAt: p.valueAt })),
  ];
}
