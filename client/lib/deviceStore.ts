import { z } from "zod";
import type { BodyJson } from "#shared/editor/check.ts";
import { DELETED_MAX } from "#shared/editor/save.ts";
import { BASE_MAX, matchKey, READERS_MAX, SHARED_AUDIENCES, type AudienceIds, type FieldInputValue, type PropertiesInput } from "#shared/pages.ts";
import type { SaveRequest } from "./autosave.ts";
import { keysOf, onlyOf, partOf, withoutKeys, withoutOlder, type Typed } from "./typedEdits.ts";

/*
 * What this device keeps in `localStorage` for its sign-in
 * (docs/design/m3-pages.md, section 5.6, D-261202-7): the sign-in epoch,
 * and a copy of each page's edits the server has not acknowledged, under
 * `hoard.draft.<account>.<page>`.
 *
 * Several tabs share the storage, and any of them may be frozen, late or
 * signed in as someone else by now. So every write here runs under one
 * short lock, `hoard.storage` (M3-ASTRA-16), together with the final check
 * that guards it: the epoch a writer started under is still the stored
 * one, a ticket still matches, or the tab that writes still holds the
 * page, by the holder token it wrote into the copy when it took the page's
 * lock (OPUS-29). Nothing inside the lock waits on the network: its work is
 * synchronous. A write the browser refuses leaves what was stored before.
 *
 * Pure over an injected storage and lock, so the model tests run several
 * tabs over one storage (deviceCopies.prop.test.ts).
 */

export const EPOCH_KEY = "hoard.epoch";
/**
 * The device's end mark: a random value written anew each time a sign-in's
 * epoch ends here, at a sign-out, refused or not, and at a sign-in that
 * ends another account's. A tab that holds no epoch learns from it that
 * the one it read ended, though a later sign-in's epoch already stands in
 * its place (M4-HELD-CROSS-TAB, SOL-02). It names no one. A sign-out
 * writes it again after `Clear-Site-Data`, so the one value outlives a
 * sign-out, and a mark rather than a count, since that clear starts any
 * count over.
 */
export const ENDED_KEY = "hoard.ended";

/** Begins the mark a sign-in writes where there is none, so whoever read none before it can tell it from the mark of a later sign-out. */
const FIRST = "first-";

/** Whether an end mark is a sign-in's own, written where there was none, so no sign-in ended as it was made. */
export function isFirstMark(ended: string | null): boolean {
  return ended?.startsWith(FIRST) === true;
}

/** Whether a sign-in on this device ended between two reads of its end mark, `before` and `now`. A first mark over none is a sign-in's own. */
export function endedBetween(before: string | null, now: string | null): boolean {
  return now !== before && !(before === null && isFirstMark(now));
}

/** Told the end mark a write left, read under `hoard.storage` with the epoch it saw, so the two are one state. */
export type Seen = (ended: string | null) => void;
export const COPY_PREFIX = "hoard.draft.";
/** At most this many pages keep copies on a device (section 7). */
export const MAX_COPIES = 20;

export type KeyValue = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key"> & { readonly length: number };

/** Runs `run` alone among this device's tabs, `hoard.storage`, which no tab steals. `run` never waits on anything. */
export type StorageLock = <T>(run: () => T) => Promise<T>;

/** The sign-in epoch: the account, the session (`auth_sessions.id`), and a random mark made at each write. */
export type Epoch = { account: string; session: string; mark: string };

/** What a request that can adopt session state saw as it started: the stored epoch, or none, and the tab's count of invalidations. */
export type Ticket = { readonly stored: string | null; readonly count: number };

/** A writer of one page's copy: the account and page, the stored epoch it started under, and its holder token. */
export type Guard = { readonly account: string; readonly page: string; readonly epoch: string; readonly token: string };

/**
 * A value kept apart until the person copies or discards it, as a field
 * the page's type no longer has (M3-ASTRA-10): the text or number as
 * written, or a pages field's titles as text (`keptValue()`), with the
 * refusal's words when a refusal moved it there (M3D-R2-OPUS-2). `null` is
 * a clear: a field emptied, or, with `removed`, an Other name that was to
 * be removed (M3D-R4-OPUS-4).
 */
/** A value kept apart. `removed` names an Other name to remove, and `respelled` the stored spelling of one `value` respells. */
export type KeptField = { key: string; label: string; value: string | number | null; why?: string; removed?: string; respelled?: string };

/**
 * The longest key of a value kept apart: a field's key is at most 32, and a
 * kept Other name's is `other_names+`, then its whole key or `=` and the
 * name as written, each at most `KEPT_TEXT_MAX` (pageCopy.ts, `keptNames()`).
 */
export const KEPT_KEY_MAX = 16 + 1_024;

/** The longest key of a text typed: a field's 32, and what stands before one whose value only some read (`onlyKey()`). */
const DRAFT_KEY_MAX = 40;

/** The most values a copy keeps apart: the title, a type's fields, and ten Other names to add and ten to remove. */
export const MAX_KEPT = 40;

/** The most lines a copy keeps for its page's next opening. */
export const MAX_LINES = 20;

/** The longest text a kept value holds, so a pages field's titles kept as text fit it too (B5-OPUS-16). */
export const KEPT_TEXT_MAX = 1_024;

/**
 * The title, Other names and fields not yet acknowledged, as the properties
 * route takes them, a pages field's list included (B5-OPUS-16). Other names
 * keep the list they were built on, `otherNamesBase`, so a replay after
 * another device's change merges rather than writes over it, and the lists
 * a write sent that may have been stored without an answer reaching this
 * device, `otherNamesSent`, so a replay after a reload knows its own list
 * from another writer's (docs/design/m4-audiences.md, section 5.8).
 * `typed` is the edit the title and each field were typed as, by key
 * (client/lib/typedEdits.ts). Neither it nor `otherNamesSent` ever goes to
 * the server (`propertiesInput()`). `fields` holds a field's value only some
 * read beside its own, under a key of its own (`onlyKey()`). `saw` is whom
 * such a value, or the real name while an alias stood, was set for on the
 * screen its text was typed on, by key (D-261225-15).
 */
export type CopyProps = { title?: string; sawAlias?: boolean; saw?: CopySaw; base?: CopyBase; otherNames?: string[]; otherNamesBase?: string[]; otherNamesSent?: string[][]; fields?: Record<string, FieldInputValue>; typed?: Typed };

/** Whom each text was typed for, by key. A text with none was typed for the DMs alone. */
export type CopySaw = Record<string, AudienceIds>;

/**
 * What the title and the values only some read were written over, by key
 * (docs/design/m3-pages.md, D-261223-47, docs/design/m4-audiences.md,
 * D-261225-21): the text its own was typed over, then each this device
 * sent since, whose answer may have been lost. A copy written before
 * copies kept one has none, so its title waits for the person unless the
 * page holds it already.
 */
export type CopyBase = Record<string, string[]>;

/** `titles` with `title` as the newest, once, within the route's bound, the title first typed over always among them. */
export function withTitle(titles: readonly string[], title: string): string[] {
  const all = [...titles.filter((t, i) => i === 0 || t !== title), ...(titles[0] === title ? [] : [title])];
  return all.length <= BASE_MAX ? all : [...all.slice(0, 1), ...all.slice(1 - BASE_MAX)];
}

/** The most lists `otherNamesSent` keeps, the newest, as a device offline for long sends its list again and again. */
export const SENT_MAX = 10;

/** `lists` with `list` as the newest, once, within `SENT_MAX`. */
export function withSent(lists: readonly (readonly string[])[], list: readonly string[]): string[][] {
  const same = (a: readonly string[]) => a.length === list.length && a.every((n, i) => n === list[i]);
  return [...lists.filter((l) => !same(l)).map((l) => [...l]), [...list]].slice(-SENT_MAX);
}

/** A copy's properties as the route takes them: each part by its own name, without the lists and the edits this device keeps for itself. */
export function propertiesInput(props: CopyProps): PropertiesInput {
  const { title, sawAlias, saw, base, fields, otherNamesSent: _sent, typed: _typed, ...names } = props;
  const parts = <T>(by: Record<string, T> | undefined, takes: (key: string, value: T) => boolean = () => true) => Object.fromEntries(Object.entries(by ?? {}).flatMap(([key, value]) => (takes(key, value) ? [[partOf(key), value]] : [])));
  const all = {
    title,
    sawAlias,
    saw: parts(saw, (_, { kind }) => kind !== "author"),
    base: parts(base),
    ...names,
    fields: parts(fields, (key) => onlyOf(key) === null),
    trueValues: parts(fields, (key) => onlyOf(key) !== null),
  };
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined && (typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 0)));
}

/** The Other names a `409 names_changed` answers, the list stored now (docs/design/m4-audiences.md, section 5.8). */
export function changedNames(detail: Readonly<Record<string, unknown>>): string[] {
  const names = detail.names;
  return Array.isArray(names) ? names.filter((n): n is string => typeof n === "string") : [];
}

/**
 * A field value from the copy's properties as a kept value: a pages
 * field's list becomes the titles its entries showed, as text, since a
 * type that dropped the field cannot take the list back, or null when no
 * title is known.
 */
export function keptValue(value: Exclude<FieldInputValue, null>, titles: string | undefined): string | number | null {
  if (!Array.isArray(value)) return value;
  return titles === undefined || titles === "" ? null : titles;
}

/** The most Other names a page holds, as the properties route takes them. */
export const NAMES_MAX = 10;

/** An add or a remove of one Other name. */
export type NamesEdit = { add: string } | { remove: string };

/** The adds and removes that take the names in `before` to those in `after`, one per name and per time it appears. */
export function namesEdits(before: readonly string[], after: readonly string[]): NamesEdit[] {
  const left = [...before];
  const added: NamesEdit[] = [];
  for (const name of after) {
    const at = left.indexOf(name);
    if (at >= 0) left.splice(at, 1);
    else added.push({ add: name });
  }
  return [...left.map((name): NamesEdit => ({ remove: name })), ...added];
}

/** Edits applied to the names in order. A remove of a name not there changes nothing. */
export function applyNames(names: readonly string[], edits: readonly NamesEdit[]): string[] {
  let list = [...names];
  for (const edit of edits) {
    if ("add" in edit) list = [...list, edit.add];
    else {
      const at = list.indexOf(edit.remove);
      if (at >= 0) list = list.filter((_, i) => i !== at);
    }
  }
  return list;
}

/**
 * Edits applied to the names a server answered with another writer's
 * change in them (`409 names_changed`, docs/design/m4-audiences.md, section
 * 5.8), in order and by `matchKey()`: an add of a name the list already
 * holds under another spelling changes nothing, and a remove takes the
 * first name of its key. So applying this device's edits once more to a
 * list that already took them, as after a write whose answer was lost,
 * adds nothing twice. Not cut to the bound: the caller says when it is.
 */
export function mergeNames(names: readonly string[], edits: readonly NamesEdit[]): string[] {
  let list = [...names];
  for (const edit of edits) {
    if ("add" in edit) {
      if (!list.some((name) => sameName(name, edit.add))) list = [...list, edit.add];
    } else {
      const at = list.findIndex((name) => sameName(name, edit.remove));
      if (at >= 0) list = list.filter((_, i) => i !== at);
    }
  }
  return list;
}

/**
 * This device's edits of Other names to make again on a stored list another
 * writer changed: those from the base the intended list was built on, then
 * one for each key a list this device sent, whose answer never came, may
 * have changed on the server, made to match the intended list. Without the
 * second part, a name a lost write added and the person then removed, or
 * the reverse, would be no edit from the base, and the stored list would
 * keep the lost write's change without a word (M4-NAMES-BASE). Applied by
 * `mergeNames()`, which takes each by key, so an edit the list holds
 * already changes nothing.
 */
export function ownEdits(base: readonly string[], sent: ReadonlyArray<readonly string[]>, intended: readonly string[]): NamesEdit[] {
  const edits = namesEdits(base, intended);
  const has = (list: readonly string[], name: string) => list.some((n) => sameName(n, name));
  for (const list of sent) {
    const changed = [...list.filter((n) => !has(base, n)), ...base.filter((n) => !has(list, n))];
    for (const name of changed) {
      const mine = intended.find((n) => sameName(n, name));
      edits.push(mine === undefined ? { remove: name } : { add: mine });
    }
  }
  return edits;
}

/** An Other names edit kept apart after a refusal: an add, a remove, or a name the stored list holds in another spelling. */
export type KeptNameEdit = NamesEdit | { respell: string; to: string };

/**
 * What `edits` would still change in `stored`, one for each name, in the
 * order the names were first edited: the edits' combined effect on each
 * name, by key, set against the stored list. A name they leave out that
 * `stored` holds is a remove of its stored spelling, a name they leave in
 * that `stored` lacks is an add, and one `stored` holds in another
 * spelling is a respelling, never a bare remove (round 3, ASTRA-06,
 * OPUS-9). A name `stored` already holds as they leave it changes nothing.
 * So what is kept apart after a refusal says only what the stored list
 * does not already have (round 2, OPUS-7).
 */
export function editsChanging(stored: readonly string[], edits: readonly NamesEdit[]): KeptNameEdit[] {
  const order: string[] = [];
  const left = new Map<string, string | null>();
  for (const edit of edits) {
    const key = nameKeyOf("add" in edit ? edit.add : edit.remove);
    if (!left.has(key)) order.push(key);
    left.set(key, "add" in edit ? edit.add : null);
  }
  return order.flatMap((key): KeptNameEdit[] => {
    const now = stored.find((n) => nameKeyOf(n) === key);
    const wanted = left.get(key) ?? null;
    if (wanted === null) return now === undefined ? [] : [{ remove: now }];
    if (now === undefined) return [{ add: wanted }];
    return now === wanted ? [] : [{ respell: now, to: wanted }];
  });
}

/** A name's identity among Other names: its key, or, for a name of no letters or digits, `=` and the name as written. */
function nameKeyOf(name: string): string {
  return matchKey(name) || `=${name}`;
}

/** Two Other names are one by their key, or, for a name of no letters or digits, whose key is empty, as written. */
function sameName(a: string, b: string): boolean {
  const key = matchKey(a);
  return key === "" ? a === b : key === matchKey(b);
}

/**
 * Text typed into the title, a field or a new Other name and not yet
 * submitted, kept apart from the values submitted, since it may not parse.
 * The page's next opening checks each before it goes (M3D-ASTRA-06).
 */
export type CopyDrafts = {
  fields?: Record<string, string>;
  name?: string;
  /** Whether the screen showed an alias when the title's draft was typed (M4C3-ASTRA-08). A copy with none saw no alias. */
  sawAlias?: boolean;
  /** Whom the real name and each value only some read were set for on that screen, as `CopyProps` keeps it. */
  saw?: CopySaw;
  /** Each text that was to be saved over something its DM had not seen, so it waits for the page to ask (D-261225-15, D-261225-21), by key. */
  asks?: Record<string, true>;
  /** What the texts were typed over, as `CopyProps` keeps it. */
  base?: CopyBase;
  /** The edit each text was typed as, by key, as `CopyProps` keeps it. A new Other name has none. */
  typed?: Typed;
};

/** The longest draft a copy keeps: the most any value the properties route takes may hold. */
export const DRAFT_MAX = 1_024;

/** Why a background send stopped and left the copy for its page to say. */
export type Stuck = "conflict" | "read_only" | "archived" | "trashed" | "refused";

/** A page's unacknowledged edits. */
export type Edits = {
  campaign: string;
  /** The page's title as the person last saw it, for the sign-out step and the header. */
  title: string;
  /** When the edits began, the order copies are sent in. */
  at: number;
  /** The last revision the server acknowledged, the base of `body` while nothing is pending. */
  ackRev: number;
  /** The body save sent and not yet answered, exactly as sent, which goes again unchanged. */
  pending: SaveRequest | null;
  /** The body since, apart from the pending save: the editor's whole document when it differs. */
  body: BodyJson | null;
  /** `body`'s new links' targets by handle. */
  newLinks: Record<string, string>;
  /**
   * The secrets **Delete secret** deleted that the page may still store,
   * beside `body` and the pending save (docs/design/m4-audiences.md,
   * section 5.9): those of the page's stored secrets and those of the
   * secrets only the pending save holds, at most 200
   * (client/lib/secretDeletes.ts). A save of `body` names those the page's
   * read then holds. While this holds any and the pending save is null,
   * `body` holds the document to send them with. Absent when none, and
   * from a copy written before secrets.
   */
  deleted?: string[];
  /**
   * The save ID of the pending save when the background sender built it
   * only to delete, from its own read of the page, so its document is the
   * page as the server stored it then and not the DM's text
   * (docs/design/m4-audiences.md, section 5.9, M4C2-SEC-09). A conflict or
   * a refusal of it leaves the deletions alone, never that document as the
   * body since. Absent otherwise, and it says nothing once the pending save
   * is another.
   */
  deletesOnly?: string;
  /**
   * Set on a copy written for a DM page, one with no owner, so an account
   * that stops being a DM loses it whatever it holds, while its own
   * only-me pages' copies stay (section 5.7, D-261206-42). Absent on an
   * only-me page's copy.
   */
  dm?: true;
  /**
   * A new ID with each write of an editor that changes the body, kept by a
   * write that leaves the body as it was, and by each step of the
   * background sender, whatever it makes of the body. By it a take-up tells
   * that the record still holds the body this tab last knew, though the
   * sender rewrote it (M5A1-ASTRA-22). Absent from a copy written before it.
   */
  stamp?: string;
  props: CopyProps | null;
  /** Each pages field in `props` as the titles its entries showed, by key, for the text it keeps should the page's type drop it. Absent from older copies. */
  titles?: Record<string, string>;
  /** Absent from a copy written before drafts were kept. */
  drafts?: CopyDrafts | null;
  kept: KeptField[];
  /** Lines the page shows at its next opening, such as a link that became plain text. */
  lines: string[];
  stuck: Stuck | null;
};

/** A page's record as a tab last knew it: its edits' stamp, and its body as one string (`recordKnown()`). */
export type KnownRecord = { stamp: string | null; body: string };

/** A page's record: the tab that holds the page, and its edits, or none while that tab has nothing unsaved. */
export type CopyRecord = { v: 1; holder: string; edits: Edits | null };

export type WriteResult =
  /** Stored. */
  | "ok"
  /** The stored epoch is no longer the one the writer started under: its sign-in has ended. */
  | "ended"
  /** Another tab holds the page now. */
  | "taken"
  /** The page's record is gone, as a `404` deletes it whatever tab holds it (M3D-SEC-09, M3D-R4-OPUS-3). */
  | "gone"
  /** The device keeps copies of 20 pages already. */
  | "full"
  /** The browser refused the write, or keeps no storage, and the copy stays as it was. */
  | "refused";

export type AdoptResult = { kind: "adopted"; epoch: string; changed: boolean } | { kind: "stale" } | { kind: "unavailable"; changed?: boolean };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const Short = z.string().min(1).max(128);

const EpochShape = z.object({ account: UUID, session: UUID, mark: Short });

/** A pages field's list as the properties route takes it: 1 to 5 entries, each a page newly named or a handle the field keeps (D-261202-38). */
const PagesShape = z
  .array(z.union([z.strictObject({ pageId: UUID }), z.strictObject({ link: UUID })]))
  .min(1)
  .max(5);

/** The secrets a save deletes, and the deletions a copy keeps beside its body and its pending save, as many as the route takes. */
const DeletedShape = z.array(UUID).max(DELETED_MAX);

const SaveShape = z.object({
  baseRev: z.number().int().min(0),
  saveId: UUID,
  doc: z.object({ type: z.literal("doc") }).loose(),
  newLinks: z.record(z.string(), z.string()),
  deleted: DeletedShape.optional(),
});

/** A copy written before copies kept edits has none, and each of its values counts as older than any edit. */
const TypedShape = z.record(z.string(), z.object({ id: Short, at: z.number() }));

const BaseShape = z.record(z.string().max(DRAFT_KEY_MAX), z.array(z.string().max(1_024)).max(BASE_MAX));

const SawShape = z.record(z.string().max(DRAFT_KEY_MAX), z.object({ kind: z.enum(SHARED_AUDIENCES), readers: z.array(UUID).max(READERS_MAX) }));

const EditsShape = z.object({
  campaign: UUID,
  title: z.string().max(1_024),
  at: z.number(),
  ackRev: z.number().int().min(0),
  pending: SaveShape.nullable(),
  body: z.object({ type: z.literal("doc") }).loose().nullable(),
  newLinks: z.record(z.string(), z.string()),
  deleted: DeletedShape.optional(),
  deletesOnly: UUID.optional(),
  dm: z.literal(true).optional(),
  stamp: UUID.optional(),
  props: z
    .object({
      title: z.string().max(1_024).optional(),
      // Whether the screen showed an alias when the title was typed. A copy made before it existed has none, read as no alias.
      sawAlias: z.boolean().optional(),
      saw: SawShape.optional(),
      base: BaseShape.optional(),
      otherNames: z.array(z.string().max(1_024)).max(NAMES_MAX).optional(),
      otherNamesBase: z.array(z.string().max(1_024)).max(NAMES_MAX).optional(),
      otherNamesSent: z.array(z.array(z.string().max(1_024)).max(NAMES_MAX)).max(SENT_MAX).optional(),
      fields: z.record(z.string(), z.union([z.string().max(1_024), z.number(), z.null(), PagesShape])).optional(),
      typed: TypedShape.optional(),
    })
    .nullable(),
  titles: z.record(z.string().max(32), z.string().max(KEPT_TEXT_MAX)).optional(),
  drafts: z
    .object({
      fields: z.record(z.string().max(DRAFT_KEY_MAX), z.string().max(DRAFT_MAX)).optional(),
      name: z.string().max(DRAFT_MAX).optional(),
      sawAlias: z.boolean().optional(),
      saw: SawShape.optional(),
      asks: z.record(z.string().max(DRAFT_KEY_MAX), z.literal(true)).optional(),
      base: BaseShape.optional(),
      typed: TypedShape.optional(),
    })
    .nullable()
    .optional(),
  kept: z.array(z.object({ key: z.string().max(KEPT_KEY_MAX), label: z.string().max(200), value: z.union([z.string().max(KEPT_TEXT_MAX), z.number(), z.null()]), why: z.string().max(400).optional(), removed: z.string().max(1_024).optional(), respelled: z.string().max(1_024).optional() })).max(MAX_KEPT),
  lines: z.array(z.string().max(400)).max(MAX_LINES),
  stuck: z.enum(["conflict", "read_only", "archived", "trashed", "refused"]).nullable(),
});

const RecordShape = z.object({ v: z.literal(1), holder: Short, edits: EditsShape.nullable() });

/** The stored epoch read as one, or null for none or anything else written there. */
export function parseEpoch(raw: string | null): Epoch | null {
  if (raw === null) return null;
  try {
    const parsed = EpochShape.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A stored record read as one, or null. Anything could have written there, so a record that fails the shape counts as none. */
export function parseRecord(raw: string | null): CopyRecord | null {
  if (raw === null) return null;
  try {
    const parsed = RecordShape.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    const record = parsed.data as CopyRecord;
    // Properties that hold nothing but the edit of a value gone since are none, so no empty request goes for them (TWS-06).
    const props = record.edits?.props;
    return record.edits && props?.typed !== undefined ? { ...record, edits: { ...record.edits, props: withoutKeys(props, []) } } : record;
  } catch {
    return null;
  }
}

export function copyKey(account: string, page: string): string {
  return `${COPY_PREFIX}${account}.${page}`;
}

/** The account and page a copy's key names, or null for another key. */
export function keyParts(key: string): { account: string; page: string } | null {
  if (!key.startsWith(COPY_PREFIX)) return null;
  const [account, page, ...rest] = key.slice(COPY_PREFIX.length).split(".");
  return account && page && rest.length === 0 ? { account, page } : null;
}

/** A copy stopped on a conflict or a refusal, which only its page can resolve, with the person (D-261202-37). */
export function waitsOnPerson(edits: Edits): boolean {
  return edits.stuck === "conflict" || edits.stuck === "refused";
}

/**
 * Whether a page's copy, held by another hold than this page screen's,
 * lost something between two looks, `before` and `now`: its text, its
 * deletions, a value or its names went, or a save of it was stored. The
 * server then may hold more than a read made before (PLAY-1). A value
 * typed on is still there, by a later edit: the copy shows it, and counting
 * it would keep another tab from taking the page offline (TYP-OPUS-12).
 */
export function sentBetween(before: Edits | null, now: Edits | null): boolean {
  if (before === null) return false;
  const text = (edits: Edits | null) => edits !== null && (edits.pending !== null || edits.body !== null || (edits.deleted ?? []).length > 0);
  const names = (edits: Edits | null) => edits?.props?.otherNames !== undefined;
  const values = (edits: Edits | null) => [...keysOf(edits?.props ?? null), ...Object.keys(edits?.drafts?.fields ?? {})];
  return (
    (text(before) && !text(now)) ||
    (names(before) && !names(now)) ||
    values(before).some((key) => !values(now).includes(key)) ||
    (now !== null && now.ackRev > before.ackRev)
  );
}

/** Which copies `forget()` deletes: a page's, a campaign's, or a campaign's DM pages' alone. */
export type Forgotten = { page: string } | { campaign: string; dm?: true };

/** Whether a copy of `page` is one `which` names. */
export function forgets(which: Forgotten, page: string, record: CopyRecord | null): boolean {
  if ("page" in which) return page === which.page;
  if (record?.edits?.campaign !== which.campaign) return false;
  return which.dm !== true || record.edits.dm === true;
}

/** Whether edits hold anything to send or to show: a save, a body, deletions a save still owes, properties, drafts, kept values or lines. */
export function holdsEdits(edits: Edits | null): boolean {
  return edits !== null && (edits.pending !== null || edits.body !== null || (edits.deleted?.length ?? 0) > 0 || edits.props !== null || (edits.drafts ?? null) !== null || edits.kept.length > 0 || edits.lines.length > 0);
}

export type DeviceStoreDeps = {
  /** The device's storage, or null when the browser keeps none (blocked site data). May throw on any call. */
  storage: () => KeyValue | null;
  lock: StorageLock;
  /** A new random mark for an epoch. */
  mark: () => string;
  /** Told after every change this tab makes to the copies, so the header and the sign-out step follow. */
  changed?: () => void;
};

export class DeviceStore {
  readonly #deps: DeviceStoreDeps;

  constructor(deps: DeviceStoreDeps) {
    this.#deps = deps;
  }

  #storage(): KeyValue | null {
    try {
      return this.#deps.storage();
    } catch {
      return null;
    }
  }

  #get(key: string): string | null {
    try {
      return this.#storage()?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  /** Every key the storage holds now. */
  #keys(): string[] {
    const storage = this.#storage();
    if (storage === null) return [];
    const keys: string[] = [];
    try {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key !== null) keys.push(key);
      }
    } catch {
      return [];
    }
    return keys;
  }

  /** Removes `key`, answering whether it is gone. */
  #remove(key: string): boolean {
    try {
      this.#storage()?.removeItem(key);
      return true;
    } catch {
      return false;
    }
  }

  /** Writes `key`, answering false when the browser refused, which leaves what was there. */
  #set(key: string, value: string): boolean {
    const storage = this.#storage();
    if (storage === null) return false;
    try {
      storage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }

  /** Whether this device keeps storage at all: without it, no epoch and no copy is kept, and nothing is asked to adopt one. */
  available(): boolean {
    return this.#storage() !== null;
  }

  /** The stored epoch as written, or null. A read, outside the lock: only a final check inside it guards a write. */
  epochRaw(): string | null {
    return this.#get(EPOCH_KEY);
  }

  /** A page's record, or null. */
  record(account: string, page: string): CopyRecord | null {
    return parseRecord(this.#get(copyKey(account, page)));
  }

  /**
   * The Other names list the copy of `page` holds, while it holds one and
   * the stored epoch is `account`'s, else null. A page screen that has not
   * taken that copy up keeps its names read only meanwhile (D-261202-42).
   * A read only: nothing is written on it.
   */
  waitingNames(account: string, page: string): string[] | null {
    if (parseEpoch(this.epochRaw())?.account !== account) return null;
    const names = this.record(account, page)?.edits?.props?.otherNames;
    return names === undefined ? null : [...names];
  }

  /** The pages of `account` whose copies hold edits, oldest edits first, the order they are sent in. */
  copies(account: string): Array<{ page: string; edits: Edits }> {
    const found: Array<{ page: string; edits: Edits }> = [];
    for (const key of this.#keys()) {
      const parts = keyParts(key);
      if (parts === null || parts.account !== account) continue;
      const edits = parseRecord(this.#get(key))?.edits ?? null;
      if (edits !== null && holdsEdits(edits)) found.push({ page: parts.page, edits });
    }
    return found.sort((a, b) => a.edits.at - b.edits.at);
  }

  /** How many pages keep copies holding edits, every account's: a read outside the lock, for words that say they went. */
  heldCopies(): number {
    return this.#count("");
  }

  /** How many pages keep copies with edits, every account's. */
  #count(except: string): number {
    let n = 0;
    for (const key of this.#keys()) {
      if (key === except || keyParts(key) === null) continue;
      if (holdsEdits(parseRecord(this.#get(key))?.edits ?? null)) n++;
    }
    return n;
  }

  /** Removes every record whose account `drop` names. */
  #removeRecords(drop: (account: string) => boolean): void {
    for (const key of this.#keys()) {
      const parts = keyParts(key);
      if (parts !== null && drop(parts.account)) this.#remove(key);
    }
  }

  #changed(): void {
    this.#deps.changed?.();
  }

  /**
   * Adopts the session an answer named, under the ticket its request took
   * as it started (section 5.6, SEC-08, SEC-12). A ticket that no longer
   * matches, the stored epoch or the tab's count, is stale: the answer is
   * dropped and the account read again. One that matches writes a new
   * epoch only into an empty slot or over another session's, the one the
   * ticket saw, and adopts this session's as stored, so starting up never
   * replaces a newer epoch, and a session published again after a
   * sign-out that failed on the server gets a new mark no older tab holds.
   * A new epoch deletes the copies of every other account.
   */
  async adopt(ticket: Ticket, account: string, session: string, current: () => boolean, seen?: Seen): Promise<AdoptResult> {
    const result = await this.#deps.lock((): AdoptResult => {
      const storage = this.#storage();
      if (storage === null) return { kind: "unavailable" };
      let stored: string | null;
      try {
        stored = storage.getItem(EPOCH_KEY);
      } catch {
        return { kind: "unavailable" };
      }
      if (stored !== ticket.stored || !current()) return { kind: "stale" };
      const was = parseEpoch(stored);
      if (stored !== null && was !== null && was.account === account && was.session === session) {
        seen?.(this.#get(ENDED_KEY));
        return { kind: "adopted", epoch: stored, changed: false };
      }
      // The epoch the ticket saw goes first, which fences its writers, then every other account's copies, even when
      // the device then refuses the new epoch, as a full one does.
      if (stored !== null) this.#remove(EPOCH_KEY);
      // A new end mark when another account's epoch ends here, but not the same account's other session, which may be
      // this sign-in's own, and when the slot is empty with no mark, as a sign-out whose mark the device refused leaves
      // it, so that end is not lost (SOL-04).
      if (stored !== null && was?.account !== account) this.#ended();
      else if (stored === null && this.#get(ENDED_KEY) === null) this.#ended(FIRST);
      this.#removeRecords((owner) => owner !== account);
      const next = JSON.stringify({ account, session, mark: this.#deps.mark() } satisfies Epoch);
      seen?.(this.#get(ENDED_KEY));
      if (!this.#set(EPOCH_KEY, next)) return { kind: "unavailable", changed: stored !== null };
      return { kind: "adopted", epoch: next, changed: true };
    });
    if (result.kind !== "stale" && result.changed) this.#changed();
    return result;
  }

  /**
   * A sign-in in this tab as `account` whose own epoch could not be
   * adopted, as when its binding request failed (M3D-SEC-01): an epoch of
   * another account goes, which fences its writers, and so does every
   * other account's copy, so nothing of the account before waits on this
   * device under the next one. Only under the ticket the sign-in took: a
   * ticket that no longer matches, as after another tab's adoption while
   * the binding waited, deletes nothing, and the account is read again
   * (M3D-SEC-07). Answers whether the epoch went, or `stale`.
   */
  async leave(ticket: Ticket, account: string, current: () => boolean, seen?: Seen): Promise<boolean | "stale"> {
    const result = await this.#deps.lock((): boolean | "stale" => {
      const stored = this.#get(EPOCH_KEY);
      if (stored !== ticket.stored || !current()) return "stale";
      const owner = parseEpoch(stored)?.account;
      if (stored !== null && owner !== account) {
        this.#remove(EPOCH_KEY);
        this.#ended();
      }
      this.#removeRecords((other) => other !== account);
      seen?.(this.#get(ENDED_KEY));
      return stored !== null && owner !== account;
    });
    if (result !== "stale") this.#changed();
    return result;
  }

  /**
   * Sign-out and account deletion (section 5.6): the epoch goes first, so
   * no tab's write checks true after it, then every copy of every account.
   * The server's `Clear-Site-Data` clears the same again.
   */
  async retire(seen?: Seen): Promise<void> {
    await this.#deps.lock(() => {
      this.#remove(EPOCH_KEY);
      this.#removeRecords(() => true);
      this.#ended();
      seen?.(this.#get(ENDED_KEY));
    });
    this.#changed();
  }

  /** The device's end mark, or null when none was written since storage was last cleared. */
  endedRaw(): string | null {
    return this.#get(ENDED_KEY);
  }

  /** Writes a new end mark. A device that refuses the write still loses the old mark, which moves it as well. */
  #ended(first = ""): void {
    if (!this.#set(ENDED_KEY, first + this.#deps.mark())) this.#remove(ENDED_KEY);
  }

  /**
   * Checks under the lock that `guard`'s epoch is still stored, and is its
   * account's, answering the page's record as stored. A guard of one
   * account never writes under another's epoch, as after a sign-in whose
   * own epoch is not yet adopted (M3D-SEC-01).
   */
  #check(guard: Guard): { ok: true; record: CopyRecord | null } | { ok: false; why: "ended" | "refused" } {
    const storage = this.#storage();
    if (storage === null) return { ok: false, why: "refused" };
    let epoch: string | null;
    let raw: string | null;
    try {
      epoch = storage.getItem(EPOCH_KEY);
      raw = storage.getItem(copyKey(guard.account, guard.page));
    } catch {
      return { ok: false, why: "refused" };
    }
    if (epoch !== guard.epoch || parseEpoch(epoch)?.account !== guard.account) return { ok: false, why: "ended" };
    return { ok: true, record: parseRecord(raw) };
  }

  /**
   * The tab that took the page's lock writes its holder token into the
   * page's record, so a frozen tab that resumes later writes nothing
   * (OPUS-29), and answers the edits there, to resend and to show.
   * `holds` is the take-up's own fence, asked again under the lock: a
   * take-up whose hold of the page went while it waited, to a handoff or a
   * steal, answers `lost` and writes nothing over the token of the tab that
   * took the page (M3D-ASTRA-17).
   */
  async claim(guard: Guard, holds: () => boolean = () => true): Promise<{ kind: "ok"; edits: Edits | null } | { kind: "ended" | "refused" | "lost" }> {
    const result = await this.#deps.lock((): { kind: "ok"; edits: Edits | null } | { kind: "ended" | "refused" | "lost" } => {
      const checked = this.#check(guard);
      if (!checked.ok) return { kind: checked.why };
      if (!holds()) return { kind: "lost" };
      const edits = checked.record?.edits ?? null;
      const record: CopyRecord = { v: 1, holder: guard.token, edits };
      return this.#set(copyKey(guard.account, guard.page), JSON.stringify(record)) ? { kind: "ok" as const, edits } : { kind: "refused" as const };
    });
    return result;
  }

  /**
   * Writes the page's edits, or none, while `guard`'s epoch is stored and
   * its token holds the page. Only `claim()` makes a record, so a record
   * that is gone, as after a release, a discard or a `404`, answers
   * `gone`, and a holder that wrote it long ago never makes it again
   * (M3D-ASTRA-01, M3D-R4-OPUS-3). A 21st page is refused, and so is a
   * write the browser refuses, which leaves the record as it was, and a
   * record that would not read back as one, which never replaces an older
   * copy (M3D-SEC-14). `next` may be a function, read under the lock with
   * the edits stored now.
   */
  async write(guard: Guard, next: Edits | null | ((stored: Edits | null) => Edits | null)): Promise<WriteResult> {
    const result = await this.#deps.lock((): WriteResult => {
      const checked = this.#check(guard);
      if (!checked.ok) return checked.why;
      if (checked.record === null) return "gone";
      if (checked.record.holder !== guard.token) return "taken";
      // Read as the write runs, so a write queued behind another stores the newest edits.
      const edits = typeof next === "function" ? next(checked.record.edits) : next;
      const key = copyKey(guard.account, guard.page);
      const kept = holdsEdits(edits);
      if (kept && !holdsEdits(checked.record.edits) && this.#count(key) >= MAX_COPIES) return "full";
      const record: CopyRecord = { v: 1, holder: guard.token, edits: kept ? edits : null };
      const raw = JSON.stringify(record);
      if (parseRecord(raw) === null) return "refused";
      return this.#set(key, raw) ? "ok" : "refused";
    });
    if (result === "ok") this.#changed();
    return result;
  }

  /**
   * The edits `guard`'s holder has stored, read under the lock, so a read
   * queued behind a page screen's `strip()` sees what it left, never what
   * it is about to take (M3D-SEC-16). Answers why not, as `write()` does,
   * unless `guard`'s epoch is stored and its token holds the page.
   */
  async read(guard: Guard): Promise<{ kind: "ok"; edits: Edits | null } | { kind: "ended" | "taken" | "gone" | "refused" }> {
    return this.#deps.lock((): { kind: "ok"; edits: Edits | null } | { kind: "ended" | "taken" | "gone" | "refused" } => {
      const checked = this.#check(guard);
      if (!checked.ok) return { kind: checked.why };
      if (checked.record === null) return { kind: "gone" };
      if (checked.record.holder !== guard.token) return { kind: "taken" };
      return { kind: "ok", edits: checked.record.edits };
    });
  }

  /**
   * The holder lets the page go. A record with no edits left goes, while
   * one with edits stays, for the next tab to take the page to send. Only
   * the holder's own token lets go, so a tab whose page another took
   * deletes nothing.
   */
  async release(guard: Guard): Promise<WriteResult> {
    const result = await this.#deps.lock((): WriteResult => {
      const checked = this.#check(guard);
      if (!checked.ok) return checked.why;
      if (checked.record === null) return "ok";
      if (checked.record.holder !== guard.token) return "taken";
      if (holdsEdits(checked.record.edits)) return "ok";
      return this.#remove(copyKey(guard.account, guard.page)) ? "ok" : "refused";
    });
    return result;
  }

  /** The holder deletes the page's copy: **Discard my changes**, or a send that left nothing. A record already gone answers `taken`, as for `write()`. */
  async discard(guard: Guard): Promise<WriteResult> {
    const result = await this.#deps.lock((): WriteResult => {
      const checked = this.#check(guard);
      if (!checked.ok) return checked.why;
      if (checked.record?.holder !== guard.token) return "taken";
      return this.#remove(copyKey(guard.account, guard.page)) ? "ok" : "refused";
    });
    if (result === "ok") this.#changed();
    return result;
  }

  /**
   * The person wrote the edits `by` on a page whose copy this tab does not
   * hold, as while a background send holds it: what the copy holds of those
   * keys that was typed before goes, submitted or as typed, while the epoch
   * `epoch` is stored, so the send, which reads the copy's properties again
   * under this lock just before they go, never sends them over the person's
   * (M3D-R4-OPUS-2, M3D-SEC-16, TYP-OPUS-8). One typed later stays. Other
   * names are not among them: while a copy holds a list, the page screen's
   * names wait for it (D-261202-42).
   */
  strip(account: string, epoch: string, page: string, by: Typed): Promise<void> {
    return this.amend(account, epoch, page, (edits) => withoutOlder(edits, by));
  }

  /**
   * Writes what `change` makes of the edits a page's copy holds, whichever
   * tab holds it, as a save answered after its editor let the copy go needs.
   * Only while the epoch `epoch` is stored, and nothing when `change`
   * answers the same object.
   */
  async amend(account: string, epoch: string, page: string, change: (edits: Edits) => Edits): Promise<void> {
    await this.#deps.lock((): void => {
      if (this.#get(EPOCH_KEY) !== epoch) return;
      const key = copyKey(account, page);
      const record = parseRecord(this.#get(key));
      if (record === null || record.edits === null) return;
      const edits = change(record.edits);
      if (edits !== record.edits) this.#set(key, JSON.stringify({ ...record, edits: holdsEdits(edits) ? edits : null }));
    });
  }

  /**
   * Deletes the copies of a page, or of every page of a campaign, that this
   * account can no longer read (a `404`), whatever tab holds them, while
   * the epoch `epoch`, its mark included, is stored: the one the request
   * that met the `404` began under. A holder's next write then finds no
   * record and answers `taken` (M3D-SEC-09). Answers whether it deleted a
   * copy that held edits.
   *
   * `{campaign, dm}` deletes only the campaign's copies written for a DM
   * page, once the account is no DM there, whatever they hold, and leaves
   * its own only-me pages' (docs/design/m4-audiences.md, section 5.7,
   * D-261206-42).
   */
  async forget(account: string, epoch: string, which: Forgotten): Promise<boolean> {
    const removed = await this.#deps.lock((): { any: boolean; held: boolean } => {
      const none = { any: false, held: false };
      if (this.#get(EPOCH_KEY) !== epoch) return none;
      let { any, held } = none;
      for (const key of this.#keys()) {
        const parts = keyParts(key);
        if (parts?.account !== account) continue;
        const record = parseRecord(this.#get(key));
        if (!forgets(which, parts.page, record)) continue;
        held ||= holdsEdits(record?.edits ?? null);
        any = this.#remove(key) || any;
      }
      return { any, held };
    });
    if (removed.any) this.#changed();
    return removed.held;
  }
}
