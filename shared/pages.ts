import { z } from "zod";
import { storable } from "#core/rules/text.ts";
import { campaignNameProblem, type CampaignNameProblem } from "./campaigns.ts";
import type { PageImage } from "./images.ts";
import { fieldOf, OTHER_NAMES, PAGE_TYPE_KEYS, type Field, type PageType } from "./pageTypes.ts";
import { wellFormed } from "./wellFormed.ts";

/**
 * What the server and the client agree on about pages
 * (docs/design/m3-pages.md, sections 1, 4 and 5.2 to 5.3): the title and
 * name rules, the keys names match by, each field kind's value, the
 * request bodies and the answers' shapes. Importing shared/campaigns.ts
 * first also sets zod's `jitless` mode before the schemas here are made.
 */

/** Why a page title or Other name is refused, so New page and the panel can say which (Appendix G). Campaign names' rule (D-261202-21). */
export type PageTitleProblem = CampaignNameProblem;

/** Trimmed and composed, the form a title or name is checked and stored in. */
function composed(text: string): string {
  return text.normalize("NFC").trim();
}

/**
 * What is wrong with a page title or Other name once trimmed and composed,
 * or null: the campaign name's rule, 1 to 80 code points (core's
 * `MAX_NAME`), well formed, with no control or format character and at
 * least one visible character (section 1, D-261202-21).
 */
export function pageTitleProblem(text: string): PageTitleProblem | null {
  return campaignNameProblem(text);
}

/** A page title or Other name in the form it is stored in, or null when the rule refuses it. */
export function pageTitle(text: string): string | null {
  return pageTitleProblem(text) === null ? composed(text) : null;
}

/**
 * A title or name as typed or pasted, fit to check: a pasted line break or
 * tab becomes a space, and text direction marks go (section 1).
 *
 * `cleanTitle()` copied from raccoon-vtt's client/features/journal/draft.ts
 * at commit 282963d130ec, unchanged.
 */
export function cleanTitle(text: string): string {
  return text
    .replace(/[\p{Cc}\u2028\u2029]/gu, " ")
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** An image's description's most code points (docs/design/m4b-images.md, section 1, D-261208-123). */
export const IMAGE_ALT_MAX = 300;

/**
 * An image's description as typed, pasted or fetched, made one that a save
 * always takes (docs/design/m4b-images.md, section 5.6): cleaned as a
 * title is, half characters made whole, and cut to 300 code points, so a
 * pasted `alt` never refuses a save. A ZWJ, a ZWNJ and a stray U+200B stay,
 * since none is a control character or a line break.
 */
export function cleanDescription(text: string): string {
  return [...cleanTitle(wellFormed(text))].slice(0, IMAGE_ALT_MAX).join("").trimEnd();
}

/**
 * The key a name matches by (section 1, Appendix A): upper-cased, then
 * lower-cased, so `ß` reads as `ss` and `ﬁ` as `fi`, decomposed (NFKD) so
 * `Ⅻ` reads as `xii`, without marks, and only its letters and digits. So
 * "Ser Aldríc", "ser aldric" and "SER  ALDRIC" all give `seraldric`, and
 * "Mira’s Rest" gives `mirasrest`. It lower-cases once more after the
 * decomposition, since a letter with no case of its own, such as the
 * mathematical `𝐴`, decomposes to a capital, and the key of a key must be
 * itself, or a name typed plainly would never match it. A final sigma
 * reads as a sigma, since lower-casing writes `ς` only at a word's end, so
 * "ΟΔΟΣ ΤΕΣΤ" and "ΟΔΟΣΤΕΣΤ" give one key.
 */
export function matchKey(name: string): string {
  return name
    .toUpperCase()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\u03c2/gu, "\u03c3")
    .replace(/[^\p{L}\p{N}]/gu, "");
}

/** The most keys one name keeps (section 1), so `title_keys` holds at most 16 and Other names' `match_keys` 160. */
export const NAME_KEYS_MAX = 16;

/** A word, for where a name's later keys start: a run of letters, digits and apostrophes. */
const WORD = /[\p{L}\p{N}'\u2019]+/gu;

/**
 * A name's keys: the key of the whole name, then of each later word start,
 * at most 16, without repeats or empty keys (section 1). "Ser Aldríc of
 * Vel" keeps `seraldricofvel`, `aldricofvel`, `ofvel` and `vel`, so typing
 * the start of any word finds it.
 */
export function nameKeys(name: string): string[] {
  const keys = new Set<string>();
  const whole = matchKey(name);
  if (whole !== "") keys.add(whole);
  for (const word of name.matchAll(WORD)) {
    if (keys.size >= NAME_KEYS_MAX) break;
    const key = matchKey(name.slice(word.index));
    if (key !== "") keys.add(key);
  }
  return [...keys].slice(0, NAME_KEYS_MAX);
}

/** A text field's longest value, in code points (section 1, Fields). */
export const TEXT_FIELD_MAX = 200;

/** The most fields a page holds (section 7). Appendix B's types hold at most 6, so it bounds requests, not pages. */
export const FIELDS_MAX = 20;

/** Why a text field's value is refused, so the panel can say which. */
export type TextFieldProblem = "empty" | "long" | "characters";

/** What is wrong with a text field's value once trimmed and composed, or null: 1 to 200 code points on one line, well formed, with no control character. */
export function textFieldProblem(text: string): TextFieldProblem | null {
  const value = composed(text);
  const n = [...value].length;
  if (n === 0) return "empty";
  if (n > TEXT_FIELD_MAX) return "long";
  if (!value.isWellFormed() || !storable(value) || /[\p{Cc}\u2028\u2029]/u.test(value)) return "characters";
  return null;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether text is a real date as `YYYY-MM-DD`, from 0001-01-01 to 9999-12-31 (section 1, Fields). */
export function isRealDate(text: string): boolean {
  const parts = DATE.exec(text);
  if (!parts) return false;
  const [year, month, day] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  return day <= days;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID_V4_ANY_CASE = new RegExp(UUID_V4.source, "i");

/**
 * A field's value in the form its row stores, or undefined when the kind
 * refuses it (section 1, Fields): text trimmed and composed, a whole number
 * within the field's bounds, one of its choices' keys, a real date, Other
 * names each by the title's rule, or a pages field's `{link, text}` handles.
 * The server checks every value against its page's type with this before
 * it writes, and checks a kept value again when the type changes.
 */
export function fieldValue(field: Field, value: unknown): string | number | string[] | Array<{ link: string; text: string }> | undefined {
  switch (field.kind) {
    case "text":
      return typeof value === "string" && textFieldProblem(value) === null ? composed(value) : undefined;
    case "number":
      return typeof value === "number" && Number.isInteger(value) && value >= field.min && value <= field.max ? value : undefined;
    case "choice":
      return typeof value === "string" && field.choices.some((c) => c.key === value) ? value : undefined;
    case "date":
      return typeof value === "string" && isRealDate(value) ? value : undefined;
    case "names": {
      if (!Array.isArray(value) || value.length < 1 || value.length > field.max) return undefined;
      const names = value.map((n) => (typeof n === "string" ? pageTitle(n) : null));
      return names.every((n): n is string => n !== null) ? names : undefined;
    }
    case "pages": {
      if (!Array.isArray(value) || value.length < 1 || value.length > field.max) return undefined;
      const ok = value.every((v: unknown) => {
        if (typeof v !== "object" || v === null) return false;
        const { link, text } = v as { link?: unknown; text?: unknown };
        return typeof link === "string" && UUID_V4.test(link) && typeof text === "string" && pageTitle(text) === text;
      });
      return ok ? (value as Array<{ link: string; text: string }>) : undefined;
    }
  }
}

/**
 * The fields a page keeps when its type changes (section 5.3, D-261202-17):
 * each whose key the new type has, with the same kind, and a value that
 * fits it there, such as a Status the new type also lists. A pages field
 * stays only where it takes the same types, since its links were checked
 * against the old ones. The rest are dropped. Both lists by key.
 */
export function keptFields(from: PageType, to: PageType, fields: Readonly<Record<string, unknown>>): { kept: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    const before = fieldOf(from, key);
    const after = fieldOf(to, key);
    const keeps = before !== undefined && after !== undefined && before.kind === after.kind && sameTargets(before, after) && fieldValue(after, value) !== undefined;
    (keeps ? kept : dropped).push(key);
  }
  return { kept: kept.sort(), dropped: dropped.sort() };
}

function sameTargets(before: Field, after: Field): boolean {
  if (before.kind !== "pages" || after.kind !== "pages") return true;
  return before.types.length === after.types.length && before.types.every((t) => after.types.includes(t));
}

/** The empty body, one empty paragraph, which every new page starts with and the only one before the editor (section 5.2). */
export const EMPTY_BODY = { type: "doc", content: [{ type: "paragraph" }] } as const;

/**
 * The header that every request for a campaign's pages carries, and every
 * other one that acts for the signed-in account (docs/design/m6-players.md,
 * D-261223-615 and D-261223-619): the ID of the session its screen began
 * under, from `GET /api/account`. The server refuses a request
 * whose session is not the one its cookie names with `409
 * session_changed`, so an edit queued under one sign-in never goes out
 * under another, a sign-in in another tab included (D-261202-34).
 */
export const PAGE_SESSION_HEADER = "x-hoard-session";

/**
 * Who reads a page besides its writers (docs/design/m4-audiences.md,
 * section 1, D-261206-2): a DM's page is every DM's (`dms`, **Only you**),
 * the party's (`party`, **The party**) or chosen Players' (`chosen`,
 * **Shared with Bree**), and a Player's own page is theirs alone (`author`,
 * **Only me**).
 */
export const AUDIENCES = ["author", "dms", "party", "chosen"] as const;
export type Audience = (typeof AUDIENCES)[number];

/** The audience a new page starts with, its maker's narrowest: `dms` for a DM, `author` for a Player (section 5.1, D-261202-1). */
export type MadeAudience = Extract<Audience, "dms" | "author">;

/** A Player a DM's page is shared with, as a DM reads the list. */
export type AudienceReader = { id: string; displayName: string };

/**
 * A page's audience as its reader receives it (docs/design/m4-audiences.md,
 * section 5.3), shaped by who reads: a DM gets the chosen Players by name,
 * `readers`, empty for any other audience, a chosen Player `you` and never
 * the other readers (D-261206-14), and anyone else the kind alone.
 */
export type PageAudience = { kind: Audience; readers?: AudienceReader[]; you?: true };

/** The audiences a DM may give a page through the audience route: the narrowest, the party's, or chosen Players'. */
export const SHARED_AUDIENCES = ["dms", "party", "chosen"] as const;
export type SharedAudience = (typeof SHARED_AUDIENCES)[number];

/** The most Players a page is shared with, the largest `MEMBERS_PER_CAMPAIGN` allows (docs/design/m4-audiences.md, section 7). */
export const READERS_MAX = 500;

const ReaderIds = z
  .array(
    z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
      .transform((id) => id.toLowerCase()),
  )
  .max(READERS_MAX);

/**
 * What a change of audience is of (docs/design/m4-audiences.md, section
 * 5.12): the page itself, one of its secrets by ID, its real name, the
 * true value of `title`, or a field's value only some read, by the
 * field's key.
 */
export const REVEAL_ITEMS = ["page", "secret", "title", "field"] as const;
export type RevealItemKind = (typeof REVEAL_ITEMS)[number];
export type RevealItem = { kind: "page" } | { kind: "secret"; id: string } | { kind: "title" } | { kind: "field"; key: string };

const RevealItemBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("page") }),
  z.object({
    kind: z.literal("secret"),
    id: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
      .transform((id) => id.toLowerCase()),
  }),
  z.object({ kind: z.literal("title") }),
  // A field's key as m3-pages.md's Appendix B shapes it. The real name goes as `title`, never as a field.
  z.object({ kind: z.literal("field"), key: z.string().regex(/^[a-z_]{1,32}$/).refine((key) => key !== "title") }),
]);

/** The most items a page can hold: its secrets (`SECRETS_MAX`), its fields and its real name. */
const ALONG_MAX = 100 + FIELDS_MAX + 1;

/** Which value a screen showed, as `TrueValuePart` carries it. */
const ValueAt = z.string().regex(/^\d{1,12}\.\d{6}$/);

/** One item that goes out with a page: who it is set for, and which value a real name or a field has. */
export type AlongItem = { item: Exclude<RevealItem, { kind: "page" }>; from: { kind: SharedAudience; readers: string[] }; valueAt?: string | undefined };

/**
 * The items that go out with a page as a request carries them: every
 * player once, and each item's readers by their places in that list, or a
 * page at every cap, each item shared by name with everybody of a full
 * campaign, would be past any request's size. It stays in this form while
 * it waits for its hold, which is charged for its bytes (`HOLDS`), and
 * `alongItems()` reads it where it is compared.
 */
const AlongBody = z
  .object({
    players: ReaderIds,
    items: z
      .array(
        z.object({
          item: RevealItemBody.refine((item): item is AlongItem["item"] => item.kind !== "page"),
          from: z.object({ kind: z.enum(SHARED_AUDIENCES), readers: z.array(z.int().min(0)).max(READERS_MAX) }),
          valueAt: ValueAt.optional(),
        }),
      )
      .max(ALONG_MAX),
  })
  .refine(({ players, items }) => items.every(({ from }) => from.readers.every((at) => at < players.length)), { message: "a reader is a place in players", path: ["items"] });
export type AlongInput = z.infer<typeof AlongBody>;

/** The items that `along` names, each with its readers' IDs. */
export function alongItems({ players, items }: AlongInput): AlongItem[] {
  return items.map(({ from, ...of }) => ({ ...of, from: { kind: from.kind, readers: from.readers.flatMap((at) => players[at] ?? []) } }));
}

/** `items` as a request carries them. */
export function alongInput(items: readonly AlongItem[]): AlongInput {
  const players = [...new Set(items.flatMap(({ from }) => from.readers))].sort();
  const places = new Map(players.map((id, at) => [id, at]));
  return { players, items: items.map(({ from, ...of }) => ({ ...of, from: { kind: from.kind, readers: from.readers.flatMap((id) => places.get(id) ?? []) } })) };
}

/**
 * `POST .../pages/:pageId/audience` (docs/design/m4-audiences.md, sections
 * 5.2 and 5.12): the audience the item should have, with its Players for
 * `chosen`, as account IDs in any order and any case. Readers go with
 * `chosen` alone, at least one, and no other audience names any. `item`
 * says what changes, the page itself when absent. `from`, when sent, is
 * the audience the asker read, and the change is made only while the item
 * still has it, else `409 audience_changed` (D-261207-7). Every change the
 * app makes sends it, since a screen may show an audience older than the
 * one stored, and what **Undo** brings back must be what the change
 * replaced, not what another DM had already taken away. `valueAt` goes
 * with a real name or a field's value alone: which value the asker's
 * screen showed, as `TrueValuePart` carries it. A change that shows the
 * value to more people needs both, and is made only while that value is
 * stored, else `409 audience_changed` too, or a DM would show players a
 * value nobody on that screen had seen (D-261207-7). One that only hides
 * it needs neither, and is always made. `along` goes with the page alone:
 * what the asker's screen showed of the secrets, the real name and the
 * values that go out with it, each with who it is set for. A change that
 * shows the page to more people is made only while no more than that would
 * go out, else `409 audience_changed` too (D-261225-17), and one that
 * leaves it out says that nothing goes along.
 */
export const AudienceBody = z
  .object({
    audience: z.enum(SHARED_AUDIENCES),
    readers: ReaderIds.optional(),
    from: z.object({ kind: z.enum(AUDIENCES), readers: ReaderIds }).optional(),
    item: RevealItemBody.optional(),
    valueAt: ValueAt.optional(),
    along: AlongBody.optional(),
  })
  .refine((body) => body.along === undefined || body.item === undefined || body.item.kind === "page", { message: "what goes along goes with a page alone", path: ["along"] })
  .refine((body) => body.valueAt === undefined || body.item?.kind === "title" || body.item?.kind === "field", { message: "valueAt goes with a real name or a value alone", path: ["valueAt"] })
  .refine((body) => (body.audience === "chosen") === (body.readers !== undefined && body.readers.length > 0), { message: "chosen Players go with chosen alone", path: ["readers"] });
export type AudienceInput = z.input<typeof AudienceBody>;

/** The most bytes a change of audience takes: room for a page as full as it can be, with every item shared by name with every Player of the largest campaign (`READERS_MAX`). */
export const AUDIENCE_REQUEST_MAX_BYTES = 320 * 1024;

/** An audience as the audience route and history compare them: its kind and its Players' IDs, sorted, empty unless `chosen`. */
export type AudienceIds = { kind: Audience; readers: readonly string[] };

/**
 * Whether a change of audience lets anyone read the page who did not
 * (docs/design/m4-audiences.md, section 5.2): the party from anything
 * narrower, chosen Players from only you, or a Player not chosen before.
 * A change that also takes someone away, from Bree to Corin, still widens.
 * Chosen Players read the party's pages already, so the party to chosen
 * Players widens for no one.
 */
export function widens(from: AudienceIds, to: AudienceIds): boolean {
  if (to.kind === "party") return from.kind !== "party";
  if (to.kind !== "chosen") return false;
  if (from.kind === "chosen") return to.readers.some((r) => !from.readers.includes(r));
  return from.kind !== "party";
}

/** Whether a change of audience takes the page from anyone who read it: the reverse of `widens()`. */
export function narrows(from: AudienceIds, to: AudienceIds): boolean {
  return widens(to, from);
}

/** The audience route's answer: the audience of the item it changed, the page or one of its items, as its DM now reads it. */
export type AudienceAnswer = { audience: PageAudience };

/** An audience as a change of it recorded it, each Player by display name while still a member of the campaign, else null for "a former member". */
export type HistoryAudience = { kind: Audience; readers: Array<{ id: string; displayName: string | null }> };

/**
 * One change of an audience on a page, as its history lists it for a DM
 * (docs/design/m4-audiences.md, sections 5.5 and 5.12): what it was of,
 * the page, a secret by `secretId`, the real name, or a field's value by
 * `key`, when, who made it, by display name while still a member of the
 * campaign, else null, and the audience before and after.
 */
export type HistoryChange = { id: string; item: RevealItemKind; secretId?: string; key?: string; at: string; by: string | null; from: HistoryAudience; to: HistoryAudience };

/** Whether a change in a page's history is of an item. */
export function changeOf(change: Pick<HistoryChange, "item" | "secretId" | "key">, item: RevealItem): boolean {
  if (change.item !== item.kind) return false;
  if (item.kind === "secret") return change.secretId === item.id;
  if (item.kind === "field") return change.key === item.key;
  return true;
}

/**
 * `GET .../pages/:pageId/history`: the changes of a page's audience and
 * of its items', newest first, at most 500 in all, and whether the
 * campaign's history ever lost a change to the page's 500 or the
 * campaign's 32 MiB, read with them, so a page or an item only the DMs
 * read with none kept can say it was never shared while none was lost
 * (docs/design/m4-audiences.md, Appendix C, B4-FABLE-20).
 */
export type HistoryAnswer = { changes: HistoryChange[]; trimmed: boolean };

/** The most changes a page's history keeps and lists (docs/design/m4-audiences.md, section 7). */
export const HISTORY_MAX = 500;

/** A field's stored value, as its kind shapes it. */
export type FieldValue = string | number | string[] | Array<{ link: string; text: string }>;

/**
 * A page's cover as the page answer carries it (docs/design/m4b-covers.md,
 * section 4): its image's ID, the full file's size and whether a phone
 * file sits beside it, so the header knows its frame before the picture
 * loads, the focal point, `x` across and `y` down, each from 0 to 1, and
 * its description, `""` for a decorative cover.
 */
export type PageCover = { id: string; width: number; height: number; phone: boolean; x: number; y: number; description: string };

/**
 * A page's cover as every list carries it (docs/design/m4b-covers.md,
 * section 4): its image's ID, the full file's size and the focal point.
 * Lists draw the small file, which every image has, and say nothing of the
 * picture in words, since the page's name stands beside it.
 */
export type ListCover = { id: string; width: number; height: number; x: number; y: number };

/** An attached link's target as the reader may read it (section 4's link map), with its cover for a mention's or a chip's avatar. */
export type LinkTarget = { pageId: string; title: string; type: PageType; status: string | null; part: string; cover: ListCover | null };

/** `{handle: target}` for each attached handle of a page whose target the reader can read outside the trash. */
export type LinkMap = Record<string, LinkTarget>;

/** A page as its reader receives it, `GET .../pages/:pageId` and the answer that made it. */
export type Page = {
  id: string;
  type: PageType;
  title: string;
  audience: PageAudience;
  /** `{key: value}` for each field with a value, Other names as `other_names`. */
  fields: Record<string, FieldValue>;
  body: unknown;
  /**
   * The body's revision, for its writers alone: null unless `canEdit`, so a
   * reader never sees a revision move for a change they cannot see
   * (docs/design/m4-audiences.md, section 5.3, D-261206-15).
   */
  bodyRev: number | null;
  links: LinkMap;
  /** ISO 8601. */
  updatedAt: string;
  /** Whether the reader may write it now: a DM a page with no owner, whatever its audience, and a member their own only-me page, in an open campaign, as a Viewer never does. */
  canEdit: boolean;
  trashed: boolean;
  /**
   * While the page is in the trash: who moved it there, by display name
   * while they are still a member of the campaign, else null for "a former
   * member", and when the purge deletes it for good, 30 days after it went
   * (section 5.10). Null outside the trash, and for anyone but the page's
   * writers by role, who alone read it there (docs/design/m4-audiences.md,
   * D-261206-32).
   */
  trash: { by: string | null; purgeAt: string } | null;
  /**
   * The images its body uses, each one's ID, size and phone flag, read
   * through the page's uses under the policies, so the client sizes each
   * picture before its bytes come (docs/design/m4b-images.md, section 5.3).
   */
  images: PageImage[];
  /** Its cover, or null, read through its use under the policies (docs/design/m4b-covers.md, section 5.2). */
  cover: PageCover | null;
  /**
   * The secrets its reader reads, by `at`, then their order at one index
   * (docs/design/m4-audiences.md, sections 4 and 5.9), which a device
   * splices into `body` (shared/editor/secrets.ts). A reader receives no
   * other secret, nothing of where one sits and no count.
   */
  secrets: PageSecret[];
  /**
   * For a DM, what every reader of the page reads where a narrower value
   * stands (docs/design/m4-audiences.md, section 5.10): the alias, the
   * page-wide value of each field that has a value only some read, and
   * each such part with its audience. `title` and `fields` above are the
   * viewer's own, so a DM reads the real name and each such value there.
   * Absent for anyone else, who reads one value of each part.
   */
  values?: PageValues;
  /**
   * For a writer, as `bodyRev` goes: the stored label of each of the
   * page's link rows that has one, by handle, a mention's or a pages field
   * entry's, which the editor sets each mention's text to outside its
   * history, so text it turns a mention into is always a name every reader
   * may read, and the screen each mention's and entry's stored text to
   * (docs/design/m4-audiences.md, section 5.11).
   */
  labels?: Record<string, string>;
};

/**
 * A part's narrower value as a DM reads it (docs/design/m4-audiences.md,
 * sections 5.10 and 5.12): its part, `title` or a field's key, its
 * audience, with the chosen Players by name, and `valueAt`, which tells
 * this value from any other the part had or gets. That is the value's own
 * time in seconds, to the microsecond and as text, which every write of
 * the value moves and no change of its audience does. A real name's moves
 * with its own cover too, which goes to the same readers.
 */
export type TrueValuePart = { part: string; audience: SharedAudience; readers: AudienceReader[]; valueAt: string };

/**
 * What a DM reads beside a page's own values (section 5.10): `alias`, the
 * page's title as every other reader reads it while a real name stands
 * apart, else null, `fields`, the page-wide value of each field with a
 * narrower one, none for a field only some read, and `parts`, every
 * narrower value's part and audience and which value it is.
 */
export type PageValues = {
  alias: string | null;
  fields: Record<string, FieldValue>;
  parts: TrueValuePart[];
  /** How many other DM pages hold a label of a link to the page, each a source an alias would rewrite (B3-FABLE-7). */
  linkedFrom: number;
};

/**
 * A page's fields as every reader of it reads them, what a DM's screen
 * writes when it writes `fields` or Other names: the page's own fields,
 * each one with a narrower value read from `values` instead, and none for
 * a field only some read. Anyone but a DM reads one value of each field,
 * so theirs are the page's own.
 */
export function pageWideFields(page: Pick<Page, "fields" | "values">): Record<string, FieldValue> {
  if (page.values === undefined) return page.fields;
  const out: Record<string, FieldValue> = { ...page.fields };
  for (const { part } of page.values.parts) {
    if (part === "title") continue;
    const wide = page.values.fields[part];
    if (wide === undefined) delete out[part];
    else out[part] = wide;
  }
  return out;
}

/**
 * A secret as its reader receives it (docs/design/m4-audiences.md,
 * sections 4 and 5.9, D-261206-21): its ID, `at`, the number of the page's
 * public blocks before it, never its order among the secrets there, its
 * body and when its body or its place among the public blocks last
 * changed. A DM gets its audience with the chosen Players by name, as a
 * page's, a chosen Player `you`, and anyone else, who reads it as the
 * party does, neither, so it reads as ordinary text.
 */
export type PageSecret = { id: string; at: number; body: unknown; updatedAt: string; audience?: SharedAudience; readers?: AudienceReader[]; you?: true };

/**
 * A page's properties, without its body, as the properties and type routes
 * answer them. A DM's of a page with an alias hold the real name's cover
 * too, which goes to the name's readers with it and moves its `valueAt`,
 * so no screen says that it showed a face it never got.
 */
export type PageProperties = Pick<Page, "id" | "type" | "title" | "fields" | "updatedAt" | "values"> & Partial<Pick<Page, "cover">>;

/**
 * A row of a type's list (section 5.9). `status` is the Status choice's key,
 * which the list shows with its mark. Two facts are a DM's alone
 * (docs/design/m4-audiences.md, section 5.3): `audience`, who sees the page
 * where that is not the party, and `statusAudience`, who sees the Status in
 * the row where that is not everyone who sees the page. A Player or a Viewer never receives either,
 * and neither does a DM's preview as one.
 */
export type PageListRow = { id: string; title: string; type: PageType; status: string | null; otherName: string | null; updatedAt: string; cover: ListCover | null; audience?: PageAudience; statusAudience?: PageAudience };

/** How many readable pages outside the trash each type has, `pageCounts` in the campaign's answer. */
export type PageCounts = Record<PageType, number>;

/** Rows a list answers at a time (section 5.9). */
export const PAGE_LIST_SIZE = 100;

export const PAGE_SORTS = ["name", "changed"] as const;
export type PageSort = (typeof PAGE_SORTS)[number];

/**
 * A page title as a request sends it, composed and trimmed, or the field
 * fails, by the rule above. The cap on the text as sent keeps the work
 * before the rule small.
 */
const PageTitle = z
  .string()
  .max(1_024)
  .transform((text) => composed(text))
  .refine((title) => pageTitleProblem(title) === null, "1 to 80 characters, at least one of them visible");

/** `POST .../pages`. */
export const NewPageBody = z.object({ type: z.enum(PAGE_TYPE_KEYS), title: PageTitle });
export type NewPageInput = z.input<typeof NewPageBody>;

/** The most pages a pages field holds (Appendix B), which bounds a request before the field's own most is read. */
export const PAGES_FIELD_MAX = 5;

/**
 * A pages field's value as a request sends it, the whole list (section
 * 5.3, D-261202-38): `{pageId}` for a page newly named, read under the
 * policies before its link is written, and `{link}` for an entry the field
 * keeps, a handle this page's same field holds now, kept as stored with no
 * read of its target. The stored value holds handles, `[{link, text}]`.
 */
const PagesFieldInput = z
  .array(
    z.union([
      z.strictObject({ pageId: z.string().regex(UUID_V4_ANY_CASE).transform((id) => id.toLowerCase()) }),
      z.strictObject({ link: z.string().regex(UUID_V4_ANY_CASE).transform((handle) => handle.toLowerCase()) }),
    ]),
  )
  .min(1)
  .max(PAGES_FIELD_MAX);
export type PagesFieldValue = z.input<typeof PagesFieldInput>;
/** One entry of a pages field's request: a page newly named, or a handle the field keeps. */
export type PagesFieldEntry = PagesFieldValue[number];

/**
 * A field's value as a request sends it, or null to delete the field. Its
 * kind is checked against the page's type once the page is read
 * (`fieldValue()`, and for a pages field its targets under the policies).
 */
const FieldInput = z.union([z.null(), z.string().max(1_024), z.number().int().min(-1_000_000).max(1_000_000), PagesFieldInput]);
/** A field's value as the properties route takes it: text, a number, a pages field's list, or null to delete it. */
export type FieldInputValue = z.input<typeof FieldInput>;

/** The most texts a write's `base` names of one part. */
export const BASE_MAX = 10;

/**
 * `POST .../pages/:pageId/properties`: a new title, Other names (none
 * deletes them), and fields by key, null deleting one. Other names come
 * with `otherNamesBase`, the list the screen or device copy built them on,
 * which the route compares with the stored list (docs/design/m4-audiences.md,
 * section 5.8), so neither comes without the other.
 *
 * Since milestone 4c, for a DM (docs/design/m4-audiences.md, section
 * 5.10): `alias`, the title players see, which keeps the page's title as
 * its real name only the DMs read, changes an alias already set, and for
 * null gives the page its real name back. That shows the name to everyone
 * who reads the page, so it goes with `valueAt`, which real name the
 * asker's screen showed, and one with none, or with another than the one
 * stored, answers `409 audience_changed` (D-261225-16). While an alias stands, `title`
 * changes the real name. `trueValues` writes a field's value only the DMs
 * see, by key, null deleting it, a true Other names list under
 * `other_names` with `trueNamesBase` as Other names take their base.
 * `sawAlias` says whether the screen or device copy that wrote `title`
 * showed an alias, absent read as none, and a title whose screen saw
 * otherwise than the page holds now answers `409 alias_changed`, so it
 * never lands on the other name (B3-FABLE-17).
 *
 * `saw` says whom the real name or a true value was set for on the screen
 * its text was typed on, by part, `title` for the real name, absent read
 * as the DMs alone. A write that changes one more people read by now
 * answers `409 audience_changed` with the `part`, its `audience` and its
 * `value`, and stores nothing, or a text typed for the DMs alone would go
 * to players (D-261225-15). One that fewer read by now, that nobody has
 * yet, or that is deleted, always goes.
 *
 * `base` comes with a real name and a true value
 * (docs/design/m4-audiences.md, D-261225-21), and with any title in a
 * device's copy (docs/design/m3-pages.md, D-261223-47), by part as `saw`
 * does: what the text was typed over, "" for no value, and what its device
 * sent since whose answers may have been lost. A title whose page holds none of them,
 * nor the title sent, answers `409 title_changed`, and a real name or a
 * true value `409 audience_changed` with the `value` stored now, so it
 * never goes over another DM's newer one unasked. A write with no `base`,
 * as an open page's own title or a pages field's list, is the last one and
 * wins.
 */
export const PropertiesBody = z
  .object({
    title: PageTitle.optional(),
    sawAlias: z.boolean().optional(),
    base: z
      .record(z.string().regex(/^[a-z_]{1,32}$/), z.array(z.string().max(1_024)).min(1).max(BASE_MAX))
      .refine((parts) => Object.keys(parts).length <= FIELDS_MAX + 1, "at most the fields and the title")
      .optional(),
    otherNames: z.array(z.string().max(1_024)).max(10).optional(),
    otherNamesBase: z.array(z.string().max(1_024)).max(10).optional(),
    fields: z
      .record(z.string().regex(/^[a-z_]{1,32}$/), FieldInput)
      .refine((fields) => Object.keys(fields).length <= FIELDS_MAX, "at most 20 fields")
      .refine((fields) => !(OTHER_NAMES in fields), "Other names come in otherNames")
      .optional(),
    alias: PageTitle.nullable().optional(),
    valueAt: ValueAt.optional(),
    trueValues: z
      // A true Other names list comes as a list of names, as `otherNames` does, and the type's check takes one under `other_names` alone.
      .record(z.string().regex(/^[a-z_]{1,32}$/), z.union([FieldInput, z.array(z.string().max(1_024)).max(10)]))
      .refine((fields) => Object.keys(fields).length <= FIELDS_MAX, "at most 20 fields")
      .optional(),
    trueNamesBase: z.array(z.string().max(1_024)).max(10).optional(),
    saw: z
      .record(z.string().regex(/^[a-z_]{1,32}$/), z.object({ kind: z.enum(SHARED_AUDIENCES), readers: ReaderIds }))
      .refine((parts) => Object.keys(parts).length <= FIELDS_MAX + 1, "at most the fields and the real name")
      .optional(),
  })
  .refine((body) => body.valueAt === undefined || body.alias === null, { message: "valueAt goes with an alias taken away alone", path: ["valueAt"] })
  .refine((body) => (body.otherNames === undefined) === (body.otherNamesBase === undefined), { message: "Other names come with their base", path: ["otherNamesBase"] })
  .refine((body) => (body.trueValues?.[OTHER_NAMES] === undefined) === (body.trueNamesBase === undefined), { message: "Other names come with their base", path: ["trueNamesBase"] });
export type PropertiesInput = z.input<typeof PropertiesBody>;

/** The most bytes a properties write takes: room for one of every field and the real name, as a device's copy sends them, each typed while every Player of the largest campaign (`READERS_MAX`) was chosen for it by name and over as many texts as its `base` names. */
export const PROPERTIES_REQUEST_MAX_BYTES = 640 * 1024;

/** `POST .../pages/:pageId/type`. */
export const ChangeTypeBody = z.object({ type: z.enum(PAGE_TYPE_KEYS) });

/**
 * `GET .../pages?type=&sort=&after=&limit=`: a type's list, by name or
 * last change, after a page ID's place. Without a type it lists the pages
 * of every type together, as a DM's Home does (D-261225-23).
 */
export const PageListQuery = z.object({
  type: z.enum(PAGE_TYPE_KEYS).optional(),
  sort: z.enum(PAGE_SORTS).default("name"),
  after: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(PAGE_LIST_SIZE).default(PAGE_LIST_SIZE),
});

/**
 * The budgets a `429 rate_limited` from a page route names, so New page can
 * say which: the account's own new pages each day, counted apart for DM
 * pages and only-me pages (section 7, D-261202-25), and since milestone 4c
 * the writes that hide a name each hour (`names:hide`). The answer carries
 * the server's number as `max`.
 */
export const PAGE_LIMITS = ["pages:new", "names:hide"] as const;

/**
 * Writes that hide a name an account may make in an hour, `names:hide`
 * (docs/design/m4-audiences.md, section 7): each holds the campaign's
 * writes while it rewrites the labels that link to the page, so this
 * bounds how often one DM can hold them.
 */
export const NAMES_HIDE_PER_HOUR = 20;
export type PageLimit = (typeof PAGE_LIMITS)[number];

/** Which cap or budget a `409 page_limit` or `409 page_space` names: the campaign's DM pages, or the asker's own only-me pages. */
export type PageCap = "campaign" | "player";

/** The most pages the match route answers (section 5.7). */
export const MATCH_MAX = 8;

/** The longest text the match route reads, before its key is made. A title is 80 code points, so this only bounds the work. */
export const MATCH_TEXT_MAX = 256;

/**
 * `POST .../pages/match`: the text typed after `@` or `[[`, or into a pages
 * field, in the body so it never reaches a proxy's log, and the types a
 * pages field takes. Empty text lists the pages changed last.
 */
export const MatchBody = z.object({
  q: z.string().max(MATCH_TEXT_MAX),
  types: z.array(z.enum(PAGE_TYPE_KEYS)).min(1).max(PAGE_TYPE_KEYS.length).optional(),
});
export type MatchInput = z.input<typeof MatchBody>;

/**
 * A page the match route answers (section 5.7): its title, type and
 * Status, and `name`, the Other name that matched when only one did, as
 * in "Mira Vell · also Harbormaster", else null, each as the asker reads
 * it. `text` is what a mention picked from the row stores: the page's
 * page-wide Other name it was picked by, else its page-wide title, the
 * only names the save keeps as a label (docs/design/m4-audiences.md,
 * section 5.11, D-261206-49).
 */
export type MatchRow = { id: string; title: string; type: PageType; status: string | null; name: string | null; text: string; cover: ListCover | null };

/**
 * The match route's answer: the pages, and `exact`, whether any page it
 * matched has a key equal to the text's, from its title, a later word of
 * it or any Other name, which alone hides the create row (section 5.7).
 */
export type MatchAnswer = { pages: MatchRow[]; exact: boolean };

/** How many pages Linked from lists, and how many sentences of each (section 5.8). */
export const LINKED_FROM_PAGES = 500;
export const LINKED_FROM_SENTENCES = 3;

/**
 * One link to a page, as Linked from lists it (section 5.8): the page it
 * comes from, as its reader may read it, and the sentence around it, with
 * the link's own words at `at` for `length` UTF-16 units. An empty
 * sentence, one stored before milestone 4c or a link with no words of its
 * own, is shown by its page alone.
 */
export type LinkedFromRow = { pageId: string; title: string; type: PageType; status: string | null; sentence: string; at: number; length: number; cover: ListCover | null };

/** `GET .../pages/:pageId/linked-from`: up to 3 links from each of up to 500 pages, by title, and how many more pages link here. */
export type LinkedFromAnswer = { links: LinkedFromRow[]; more: number };

/** The most characters of a body a preview shows (section 5.8). */
export const PREVIEW_EXCERPT_MAX = 280;

/** `GET .../pages/:pageId/preview`: a page as a hover card shows it, from the page as its reader may read it, never from an outside site (D-261202-23). */
export type PagePreview = { title: string; type: PageType; status: string | null; otherNames: string[]; excerpt: string; cover: ListCover | null };

/** The longest sentence a link keeps for Linked from, in code points (section 5.7). */
export const SENTENCE_MAX = 300;

/**
 * The longest sentence a link keeps, in UTF-8 bytes, beside its 300 code
 * points, so a page's rows, about 512 at most, hold at most 128 KiB of
 * sentences by construction and no row is cut for another's text
 * (section 5.7, docs/design/m4-audiences.md, As built of milestone 4c's
 * commit 4's review fixes).
 */
export const SENTENCE_MAX_BYTES = 256;

/** The most detached link rows a page keeps, the oldest going first, beside the 30 days each is kept (section 5.7). */
export const DETACHED_MAX = 500;

/** How long a page stays in the trash, and a detached link row or a departed member's only-me pages are kept, before the purge (sections 5.7, 5.10 and 5.11). */
export const PURGE_DAYS = 30;

/**
 * A row of the trash (section 5.10), `GET .../trash`: a trashed page the
 * actor can read, newest first, with who moved it there, by display name
 * while they are still a member of the campaign, else null for "a former
 * member", and when the purge deletes it for good. ISO 8601 times.
 */
export type TrashRow = { id: string; title: string; type: PageType; trashedAt: string; trashedBy: string | null; purgeAt: string; cover: ListCover | null };

/** The focal point's precision: each number is stored in ten-thousandths, RaccoonVTT's crop precision (docs/design/m4b-covers.md, D-261211-102). */
export const COVER_POINT_STEPS = 10_000;

/** A new cover's focal point, the middle, as RaccoonVTT's `DEFAULT_CROP` starts a token's. */
export const COVER_POINT_START = 0.5;

/** One of the focal point's numbers as a request sends it, from 0 to 1, rounded to 4 places. */
const CoverPoint = z
  .number()
  .min(0)
  .max(1)
  .transform((n) => Math.round(n * COVER_POINT_STEPS) / COVER_POINT_STEPS);

/**
 * A cover's description as a request sends it (docs/design/m4b-covers.md,
 * section 1, D-261211-103): refused as an image node's `alt` is, so 0 to
 * 300 code points on one line, with no control character, U+2028 or
 * U+2029, and well formed, since the column stores what it is given. The
 * sheet cleans what is typed or pasted with `cleanDescription()` first, so
 * only a forged request meets the refusal. A ZWJ, a ZWNJ and a stray
 * U+200B pass.
 */
const CoverDescription = z
  .string()
  .max(2 * IMAGE_ALT_MAX)
  .regex(/^[^\p{Cc}\u2028\u2029]*$/u)
  .refine((text) => storable(text) && [...text].length <= IMAGE_ALT_MAX, "at most 300 code points, well formed");

/**
 * `POST .../pages/:pageId/cover` (docs/design/m4b-covers.md, section 4):
 * the cover to set, move or describe, an image of the page's own budget by
 * its ID, a version 4 UUID in lower case as the server makes them, or null
 * to remove it.
 */
export const CoverBody = z.object({
  cover: z.union([z.null(), z.object({ image: z.string().regex(UUID_V4), x: CoverPoint, y: CoverPoint, description: CoverDescription })]),
  // Whether the screen showed an alias, so a write for one face never lands on the other (B3-FABLE-17). Absent reads as none.
  sawAlias: z.boolean().optional(),
});
export type CoverInput = z.input<typeof CoverBody>;

/** The cover route's answer: the cover as the page answer carries it, or null, and the page's `updatedAt`, which a write that changed nothing keeps. */
export type CoverAnswer = { cover: PageCover | null; updatedAt: string };
