import { z } from "zod";
import { storable } from "#core/rules/text.ts";
import { campaignNameProblem, type CampaignNameProblem } from "./campaigns.ts";
import { fieldOf, OTHER_NAMES, PAGE_TYPE_KEYS, type Field, type PageType } from "./pageTypes.ts";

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
 * The header every page request carries: the ID of the session the page's
 * screen began under, from `GET /api/account`. The server refuses a request
 * whose session is not the one its cookie names with `409
 * session_changed`, so an edit queued under one sign-in never goes out
 * under another, a sign-in in another tab included (D-261202-34).
 */
export const PAGE_SESSION_HEADER = "x-hoard-session";

/** Who reads and writes a page before milestone 4: every DM (`dms`, **Only you**), or its owner alone (`author`, **Only me**) (section 5.1, D-261202-1). */
export type Audience = "dms" | "author";

/** A field's stored value, as its kind shapes it. */
export type FieldValue = string | number | string[] | Array<{ link: string; text: string }>;

/** An attached link's target as the reader may read it (section 4's link map). */
export type LinkTarget = { pageId: string; title: string; type: PageType; status: string | null; part: string };

/** `{handle: target}` for each attached handle of a page whose target the reader can read outside the trash. */
export type LinkMap = Record<string, LinkTarget>;

/** A page as its reader receives it, `GET .../pages/:pageId` and the answer that made it. */
export type Page = {
  id: string;
  type: PageType;
  title: string;
  audience: Audience;
  /** `{key: value}` for each field with a value, Other names as `other_names`. */
  fields: Record<string, FieldValue>;
  body: unknown;
  bodyRev: number;
  links: LinkMap;
  /** ISO 8601. */
  updatedAt: string;
  /** Whether the reader may write it: a DM's `dms` page or a member's own only-me page, in an open campaign, as a Viewer never does. */
  canEdit: boolean;
  trashed: boolean;
};

/** A page's properties, without its body, as the properties and type routes answer them. */
export type PageProperties = Pick<Page, "id" | "type" | "title" | "fields" | "updatedAt">;

/** A row of a type's list (section 5.9). `status` is the Status choice's key, which the list shows with its mark. */
export type PageListRow = { id: string; title: string; type: PageType; status: string | null; otherName: string | null; updatedAt: string };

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

/**
 * A field's value as a request sends it, or null to delete the field. Its
 * kind is checked against the page's type once the page is read
 * (`fieldValue()`). A pages field's `[{pageId}]` comes with links in a
 * later commit, so for now its value is refused here.
 */
const FieldInput = z.union([z.null(), z.string().max(1_024), z.number().int().min(-1_000_000).max(1_000_000)]);

/** `POST .../pages/:pageId/properties`: a new title, Other names (none deletes them), and fields by key, null deleting one. */
export const PropertiesBody = z.object({
  title: PageTitle.optional(),
  otherNames: z.array(z.string().max(1_024)).max(10).optional(),
  fields: z
    .record(z.string().regex(/^[a-z_]{1,32}$/), FieldInput)
    .refine((fields) => Object.keys(fields).length <= FIELDS_MAX, "at most 20 fields")
    .refine((fields) => !(OTHER_NAMES in fields), "Other names come in otherNames")
    .optional(),
});
export type PropertiesInput = z.input<typeof PropertiesBody>;

/** `POST .../pages/:pageId/type`. */
export const ChangeTypeBody = z.object({ type: z.enum(PAGE_TYPE_KEYS) });

/** `GET .../pages?type=&sort=&after=`: a type's list, by name or last change, after a page ID's place. */
export const PageListQuery = z.object({
  type: z.enum(PAGE_TYPE_KEYS),
  sort: z.enum(PAGE_SORTS).default("name"),
  after: z.string().max(64).optional(),
});

/**
 * The budgets a `429 rate_limited` from a page route names, so New page can
 * say which: the account's own new pages each day, counted apart for DM
 * pages and only-me pages (section 7, D-261202-25). The answer carries the
 * server's number as `max`.
 */
export const PAGE_LIMITS = ["pages:new"] as const;
export type PageLimit = (typeof PAGE_LIMITS)[number];

/** Which cap or budget a `409 page_limit` or `409 page_space` names: the campaign's DM pages, or the asker's own only-me pages. */
export type PageCap = "campaign" | "player";
