import { OTHER_NAMES } from "#shared/pageTypes.ts";
import type { CopyDrafts, CopyProps } from "./deviceStore.ts";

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

/** `typed` with only the keys `keep` takes, as a part of a copy to spread: none at all once it is empty. */
function typedOnly(typed: Typed | undefined, keep: (key: string) => boolean): { typed?: Typed } {
  const left = Object.fromEntries(Object.entries(typed ?? {}).filter(([key]) => keep(key)));
  return Object.keys(left).length === 0 ? {} : { typed: left };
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
  const { typed, ...kept } = input;
  const left: CopyProps = { ...kept, ...typedOnly(typed, (key) => keysOf(input).includes(key) && !keys.includes(key)) };
  if (keys.includes(TITLE)) {
    delete left.title;
    delete left.sawAlias;
    delete left.saw;
    delete left.base;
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
  const title = fields[TITLE] === undefined ? {} : { ...(sawAlias === undefined ? {} : { sawAlias }), ...(saw === undefined ? {} : { saw }), ...(asks === undefined ? {} : { asks }), ...(base === undefined ? {} : { base }) };
  const left: CopyDrafts = { ...rest, ...(Object.keys(fields).length === 0 ? {} : { fields }), ...title, ...typedOnly(typed, (key) => !keys.includes(key)) };
  return Object.keys(left).length === 0 ? null : left;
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
  if (under.typed !== undefined || upper.typed !== undefined) merged.typed = { ...under.typed, ...upper.typed };
  return merged;
}
