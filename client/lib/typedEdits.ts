import { OTHER_NAMES } from "#shared/pageTypes.ts";
import type { CopyDrafts, CopyProps } from "./deviceStore.ts";
import type { Seen } from "./pageState.ts";

/*
 * Which edit is which, and which is newer (docs/design/m3-pages.md, section
 * 5.6): the title and each field a person types carry their edit wherever
 * this device keeps them, in the page's store, in its copy, submitted or as
 * typed, and in each write. Two rules rest on it, and nothing else tells two
 * edits of one key apart, neither their words nor who holds the page's
 * copy, since several tabs write one page:
 *
 * - An answer settles its own edit (`withoutEdits()`).
 * - Of two edits of one key the later typed stands (`withoutOlder()`).
 *
 * The page's record on the device is where the tabs meet. A tab that does
 * not hold the page takes its own settled edit, and what its edit goes over,
 * out of the record, and the tab that does gives up what was taken out of
 * it (PageCopy), so neither sends it again.
 *
 * Other names are one list, merged by name, and carry no edit.
 */

/** The draft key of the title. No type has a field of that key. */
export const TITLE = "title";

/** What stands before a field's key in the draft key of its value only some read, which stands beside the field's own (docs/design/m4-audiences.md, section 5.10). */
const ONLY = "only:";

/** The draft key of the value only some read of the field `field`. */
export function onlyKey(field: string): string {
  return ONLY + field;
}

/** The field whose value only some read `key` is of, or null for the title and a field's own value. */
export function onlyOf(key: string): string | null {
  return key.startsWith(ONLY) ? key.slice(ONLY.length) : null;
}

/** The part of a page `key` writes, as the server names it: the title, or a field's key. */
export function partOf(key: string): string {
  return onlyOf(key) ?? key;
}

/** The draft key of what a refusal names as `part`: the real name's, or that of a value only some read. */
export function keyOfPart(part: string): string {
  return part === TITLE ? TITLE : onlyKey(part);
}

/** One edit of the title or a field, each keystroke its own: which it is, and when it was typed by this device's clock. */
export type Edit = { id: string; at: number };

/** The edit each value was typed as, by its key: the title's or a field's. */
export type Typed = Readonly<Record<string, Edit>>;

/** Whether `a` was typed after `b`. A value with no edit, from a copy written before they were kept, is older than any. */
export function later(a: Edit | undefined, b: Edit | undefined): boolean {
  if (a === undefined) return false;
  return b === undefined || a.at > b.at || (a.at === b.at && a.id > b.id);
}

/** This tab's edits: a mark of its own, how many it made, and the latest time it gave out or read in a copy. */
const tab = crypto.randomUUID();
let made = 0;
let latest = 0;

/** An edit typed now, later than every one this tab made or read, though the device's clock was set back since. */
export function newEdit(): Edit {
  latest = Math.max(Date.now(), latest + 1);
  return { id: `${tab}.${++made}`, at: latest };
}

/** This tab read `typed` in a copy: what is typed here next is later. */
export function editsRead(typed: Typed | undefined): void {
  for (const edit of Object.values(typed ?? {})) latest = Math.max(latest, edit.at);
}

/** `typed` with the edits of `more` that are later. */
export function latestOf(typed: Typed | undefined, more: Typed | undefined): Typed {
  const all: Record<string, Edit> = { ...typed };
  for (const [key, edit] of Object.entries(more ?? {})) if (!later(all[key], edit)) all[key] = edit;
  return all;
}

/** What a copy says of its texts by key: the edit each was typed as, whom its screen showed its part set for, what it went over, and whether it asks. */
type Said = Pick<CopyDrafts, "typed" | "saw" | "base" | "asks">;

/** The key of the value a `400 invalid_body` names in `field`, a page-wide one or one only some read, or null for none. */
export function refusedKey(field: unknown): string | null {
  const [part, key] = typeof field === "string" ? field.split(".", 2) : [];
  if (key === undefined) return null;
  return part === "fields" ? key : part === "trueValues" ? onlyKey(key) : null;
}

/** The text of `key` as `props` holds it, "" for a field emptied. */
export function textIn(props: CopyProps, key: string): string {
  const value = key === TITLE ? props.title : props.fields?.[key];
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

/** The texts of the title and the fields `props` holds, by key. */
export function textsIn(props: CopyProps): Record<string, string> {
  return Object.fromEntries(keysOf(props).map((key) => [key, textIn(props, key)]));
}

/** What `held` says the screen showed that its text of `key` was typed on. */
export function seenIn(held: Pick<CopyDrafts, "sawAlias" | "saw" | "base">, key: string): Seen {
  const [saw, base] = [held.saw?.[key], held.base?.[key]];
  return { ...(key === TITLE ? { sawAlias: held.sawAlias === true } : {}), ...(saw === undefined ? {} : { saw }), ...(base === undefined ? {} : { base }) };
}

/** What `held` says of the keys `keep` takes, as parts of a copy to spread: none of a part once it is empty. */
export function saidOf({ typed, saw, base, asks }: Said, keep: (key: string) => boolean): Said {
  const left = Object.entries({ typed, saw, base, asks }).map(([part, by]) => [part, Object.fromEntries(Object.entries(by ?? {}).filter(([key]) => keep(key)))] as const);
  return Object.fromEntries(left.filter(([, by]) => Object.keys(by).length > 0));
}

/** The keys of the title and the fields `input` writes. */
export function keysOf(input: Pick<CopyProps, "title" | "fields"> | null): string[] {
  return [...(input?.title === undefined ? [] : [TITLE]), ...Object.keys(input?.fields ?? {})];
}

/**
 * `input` without the properties `keys` name (the title, Other names or a
 * field's key), or null once nothing is left. An edit whose value is gone
 * goes too: alone it would count as something to send (TWS-06).
 */
export function withoutKeys(input: CopyProps, keys: readonly string[]): CopyProps | null {
  const { typed, saw, base, ...kept } = input;
  const left: CopyProps = { ...kept, ...saidOf({ typed, saw, base }, (key) => keysOf(input).includes(key) && !keys.includes(key)) };
  if (keys.includes(TITLE)) {
    delete left.title;
    delete left.sawAlias;
  }
  if (keys.includes(OTHER_NAMES)) {
    delete left.otherNames;
    delete left.otherNamesBase;
    delete left.otherNamesSent;
  }
  if (left.fields !== undefined) {
    const fields = { ...left.fields };
    for (const key of keys) delete fields[key];
    if (Object.keys(fields).length === 0) delete left.fields;
    else left.fields = fields;
  }
  return Object.keys(left).length === 0 ? null : left;
}

/** `drafts` without the title and the fields `keys` name, or null once nothing is left. */
export function draftsWithout(drafts: CopyDrafts, keys: readonly string[]): CopyDrafts | null {
  const { fields: texts, sawAlias, saw, asks, base, typed, ...rest } = drafts;
  const fields = Object.fromEntries(Object.entries(texts ?? {}).filter(([key]) => !keys.includes(key)));
  const left: CopyDrafts = { ...rest, ...(Object.keys(fields).length === 0 ? {} : { fields }), ...(fields[TITLE] === undefined || sawAlias === undefined ? {} : { sawAlias }), ...saidOf({ typed, saw, asks, base }, (key) => !keys.includes(key)) };
  return Object.keys(left).length === 0 ? null : left;
}

/** `drafts` with `text` as the draft of `key`, what its screen showed, and whether it asks. */
export function withDraft(drafts: CopyDrafts | null, key: string, text: string, said: Seen & { edit?: Edit | undefined; asks?: true }): CopyDrafts {
  const { fields, typed, saw, base, asks, ...rest } = (drafts === null ? null : draftsWithout(drafts, [key])) ?? {};
  const add = <T>(by: Record<string, T> | undefined, now: T | undefined) => (now === undefined ? by : { ...by, [key]: now });
  const all: Said = { typed: add(typed, said.edit), saw: add(saw, said.saw), base: add(base, said.base === undefined ? undefined : [...said.base]), asks: add(asks, said.asks) };
  return { ...rest, fields: { ...fields, [key]: text }, ...(said.sawAlias === true ? { sawAlias: true } : {}), ...saidOf(all, () => true) };
}

/** What a copy holds of the title and the fields: the values submitted, and the text as typed. */
export type Held = { props: CopyProps | null; drafts?: CopyDrafts | null };

/** `held` without the values and texts whose edit `goes` names, the same object when it names none. */
export function withoutTyped<H extends Held>(held: H, goes: (key: string, edit: Edit | undefined) => boolean): H {
  const { props, drafts = null } = held;
  const submitted = keysOf(props).filter((key) => goes(key, props?.typed?.[key]));
  const typing = Object.keys(drafts?.fields ?? {}).filter((key) => goes(key, drafts?.typed?.[key]));
  if (submitted.length === 0 && typing.length === 0) return held;
  return { ...held, props: props === null || submitted.length === 0 ? props : withoutKeys(props, submitted), ...(drafts === null || typing.length === 0 ? {} : { drafts: draftsWithout(drafts, typing) }) };
}

/** `held` without what the later edits `by` go over, the same object when that is nothing. */
export function withoutOlder<H extends Held>(held: H, by: Typed): H {
  return withoutTyped(held, (key, edit) => later(by[key], edit));
}

/** The edits a copy holds, submitted or as typed, each with its key. */
export type Edits = readonly (readonly [string, Edit])[];

export function editsIn(held: Held | null): Edits {
  return [held?.props?.typed, held?.drafts?.typed].flatMap((typed) => Object.entries(typed ?? {}));
}

/**
 * What went out of the page's record since a tab left the edits `left` in
 * it: the last of each key that is not `there` any more. Each was stored,
 * or a later one went over it.
 */
export function takenFrom(left: Edits, there: Held | null): Typed {
  const now = new Set(editsIn(there).map(([, { id }]) => id));
  return left.filter(([, { id }]) => !now.has(id)).reduce<Typed>((typed, [key, edit]) => latestOf(typed, { [key]: edit }), {});
}

/** Whether `edit` is `by`'s edit of its key or one from before it, for `withoutTyped()`: what another tab took out of a copy takes those with it. */
export function upTo(by: Typed): (key: string, edit: Edit | undefined) => boolean {
  return (key, edit) => by[key] !== undefined && !later(edit, by[key]);
}

/** `held` without the edits `settled`, submitted or as typed, since an answer said they are stored. Another edit stays, whatever its words. */
export function withoutEdits<H extends Held>(held: H, settled: Typed): H {
  return withoutTyped(held, (key, edit) => edit !== undefined && settled[key]?.id === edit.id);
}

/**
 * The properties of `a` and `b` together, the later edit of each key, and
 * `b`'s of two with none. A title and a list of names keep what their own
 * write said of them.
 */
export function mergeProps(a: CopyProps | null, b: CopyProps | null): CopyProps | null {
  if (a === null || b === null) return a ?? b;
  const over = keysOf(a).filter((key) => keysOf(b).includes(key) && later(a.typed?.[key], b.typed?.[key]));
  const under = withoutKeys(a, [...keysOf(b).filter((key) => !over.includes(key)), ...(b.otherNames === undefined ? [] : [OTHER_NAMES])]);
  const upper = withoutKeys(b, over);
  if (under === null || upper === null) return under ?? upper;
  const merged: CopyProps = { ...under, ...upper };
  if (under.fields !== undefined || upper.fields !== undefined) merged.fields = { ...under.fields, ...upper.fields };
  for (const part of ["typed", "saw", "base"] as const) if (under[part] !== undefined || upper[part] !== undefined) Object.assign(merged, { [part]: { ...under[part], ...upper[part] } });
  return merged;
}
