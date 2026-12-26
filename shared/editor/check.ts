import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { z } from "zod";
import { storable } from "#core/rules/text.ts";
// Sets zod's jitless mode before the schemas below are made (shared/accounts.ts says why).
import "../accounts.ts";
import { IMAGE_ALT_MAX } from "../pages.ts";
import { COLUMN_WIDTH_MAX, COLUMN_WIDTH_MIN, LIST_START_MAX, MENTION_TEXT_MAX, TABLE_MAX_COLUMNS, TABLE_MAX_ROWS } from "./extensions.ts";
import { isStoredHref, LINK_MAX } from "./links.ts";
import { firstPageLinks } from "./handles.ts";
import { editorSchema } from "./schema.ts";
import { splitDocument } from "./secrets.ts";

/*
 * The body's check (docs/design/m3-pages.md, section 5.4, Appendix C),
 * which the server runs on every save and the client before it sends.
 * The order matters, since ProseMirror drops an unknown attribute without
 * a word, checks no attribute's value, accepts U+0000, and overflows the
 * stack somewhere between 1,600 and 3,000 levels deep (Appendix A):
 *
 * 1. An iterative walk, so no recursion meets a deep document, bounds its
 *    depth, its nodes, its link handles and its images, and passes every
 *    string, keys included, through core's `storable()`. It runs before the size,
 *    since measuring the size recurses.
 * 2. The document's JSON is at most 256 KiB, counted by `jsonBytes()`
 *    without writing it out. A document can hold one object in many
 *    places, as ProseMirror's JSON holds a mark's attributes for every
 *    text under it, so its JSON can be far longer than the object, and
 *    writing out 475 MB of it ran out of heap or threw (EDIT-OPUS-27).
 * 3. Each node and mark passes a strict zod schema of its own: a closed
 *    list of types, each attribute bounded, and nothing Appendix C does
 *    not list.
 * 4. `Node.fromJSON()` and `check()` apply the schema's content rules.
 * 5. Every check above runs again on the canonical `toJSON()`, which fills
 *    in every default attribute and joins adjacent text with the same
 *    marks, and which the server stores.
 */

/** A body's most bytes of JSON (D-261202-15), the public body's of a page with secrets included. */
export const BODY_MAX_BYTES = 256 * 1024;
/** The most secrets a page holds (docs/design/m4-audiences.md, section 7). */
export const SECRETS_MAX = 100;
/**
 * The most secrets a campaign holds, those of its pages in the trash
 * included (section 7, D-261223-22), as `hoard_secrets_within_cap()` in
 * db/schema.sql counts them once a write's deletions are done, so a
 * member's leave stays well inside the pool's 30 seconds. Past it a write
 * that adds more than it deletes answers `409 secret_limit`. The insert's
 * trigger holds this and one page's `SECRETS_MAX` against any writer
 * (D-261223-43).
 */
export const SECRETS_PER_CAMPAIGN_MAX = 50_000;
/** A secret's own body's most bytes of JSON (section 7). */
export const SECRET_MAX_BYTES = 64 * 1024;
/** The most bytes of JSON a DM's whole document holds, its public body and every secret together (section 7). */
export const DOCUMENT_MAX_BYTES = 512 * 1024;
/** How deep nodes nest, the document at 0 (Appendix C). */
export const BODY_MAX_DEPTH = 20;
/** The most nodes a body holds, text nodes included. */
export const BODY_MAX_NODES = 20_000;
/** The most distinct link handles a body holds (section 5.7). */
export const BODY_MAX_HANDLES = 500;
/** The most images a body holds (docs/design/m4b-images.md, section 1, D-261208-124). */
export const BODY_MAX_IMAGES = 100;

/**
 * How deep any JSON value may sit. A node at the deepest allowed depth is
 * at JSON depth 40, and its marks, their attributes and a cell's widths
 * add 4 more, so a deeper value is never part of a body. A secret's
 * wrapper adds 2 in a DM's document.
 */
const JSON_MAX_DEPTH = 2 * BODY_MAX_DEPTH + 8;
const DOCUMENT_JSON_MAX_DEPTH = JSON_MAX_DEPTH + 2;

/** A body as JSON. */
export type BodyJson = { type: "doc"; content?: unknown[] };

/** A check's outcome. `why` names the rule that refused a body, for tests, and never quotes it. */
export type BodyCheck = { ok: true; doc: BodyJson; bytes: number } | { ok: false; problem: "too_big"; bytes: number } | { ok: false; problem: "invalid"; why: string };

type Plain = Record<string, unknown>;

function isPlain(value: unknown): value is Plain {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What the walk found: each node and each mark, for their schemas, and each secret's ID, for their count and the check that none shows twice, or why the body fails. */
type Walked = { ok: true; nodes: Plain[]; marks: Plain[]; secrets: unknown[] } | { ok: false; why: string };

/** Why a DM's document past its 100 secrets fails, so the check can say it apart. */
const TOO_MANY_SECRETS = "too many secrets";

/**
 * Why a document fails whose handle names a mention and a page link both.
 * No editor step makes one: a link made or pasted takes a new handle, and a
 * copy dragged copies each node and mark as it is. A row's label says its
 * handle is a mention's, which **Linked from** reads to set the name in
 * its sentence, so a page link's typed words sharing that row would be
 * replaced (docs/design/m4-audiences.md, section 5.11, M4C3-ASTRA-11).
 */
export const MIXED_HANDLE = "a handle names a mention and a page link";

/**
 * Why a DM's document fails whose two secrets hold one handle
 * (docs/design/m4-audiences.md, As built of milestone 4c's commit 4's
 * review fixes and their round 2, M4C4-ASTRA-01, B4-FABLE-14). A handle is
 * one row, which one source owns, so two secrets whose audiences differ
 * cannot both read it as theirs. Ordinary editor steps can make one: Enter
 * inside a page link's words leaves its handle in both halves, and
 * **Link** over a selection across blocks sets one handle in each, so
 * **Make secret** on each block, or a drag of one into another secret,
 * leaves two secrets holding it. The editor gives the later one a new
 * handle before it sends the document, and this check stays as the
 * server's guard. The server renews a kept secret's handle that another
 * secret holds. The public body may share a handle with a secret, since
 * the public body owns its row and every reader of a secret reads the
 * public body.
 */
export const SHARED_SECRET_HANDLE = "two secrets hold one handle";

/**
 * Step 1, without recursion. A node is the document or an object in a
 * node's `content`, a mark an object in a node's `marks`. Only these two
 * arrays nest nodes and marks, so an object anywhere else is checked for
 * its strings and its depth alone, and step 3 refuses it.
 *
 * In a DM's document (`secrets`), a secret at the top level counts as its
 * own body's document: its blocks stand at depth 1 as a body's do, and its
 * nodes count apart from the public body's and every other secret's, so
 * each part meets milestone 3's depth and node bounds as it will alone
 * (docs/design/m4-audiences.md, section 5.9). Handles and images count
 * across the whole document (docs/design/m4b-images.md, section 11).
 */
function walk(doc: unknown, secrets: boolean, look: (() => void) | undefined): Walked {
  if (!isPlain(doc)) return { ok: false, why: "the body is no object" };
  const nodes: Plain[] = [];
  const marks: Plain[] = [];
  const handles = new Set<string>();
  // Each handle's kind, a mention's node or a page link's mark, since one handle is never both (M4C3-ASTRA-11).
  const kinds = new Map<string, "mention" | "pageLink">();
  // The secret, by its number, that holds each handle a secret holds, since no two secrets hold one.
  const holders = new Map<string, number>();
  const ids: unknown[] = [];
  const partNodes: number[] = [0];
  let images = 0;
  const jsonMax = secrets ? DOCUMENT_JSON_MAX_DEPTH : JSON_MAX_DEPTH;
  // Each entry: a value, its JSON depth, its node depth when it is a node, else -1, or -2 for a mark, and its part:
  // 0 for the public body, or a number of each secret's own, the count of secrets met when the walk met it.
  const stack: Array<[unknown, number, number, number]> = [[doc, 0, 0, 0]];
  while (stack.length > 0) {
    look?.();
    const [value, jsonDepth, nodeDepth, part] = stack.pop()!;
    if (jsonDepth > jsonMax) return { ok: false, why: "the body nests too deep" };
    if (typeof value === "string") {
      if (!storable(value)) return { ok: false, why: "a string jsonb cannot store" };
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) stack.push([item, jsonDepth + 1, -1, part]);
      continue;
    }
    if (!isPlain(value)) continue;
    let inner = part;
    let childDepth = nodeDepth + 1;
    if (nodeDepth >= 0) {
      if (nodeDepth > BODY_MAX_DEPTH) return { ok: false, why: "nodes nest too deep" };
      nodes.push(value);
      if (secrets && part === 0 && nodeDepth === 1 && value.type === "secret") {
        ids.push(isPlain(value.attrs) ? value.attrs.id : undefined);
        if (ids.length > SECRETS_MAX) return { ok: false, why: TOO_MANY_SECRETS };
        inner = ids.length;
        childDepth = nodeDepth;
      }
      partNodes[inner] = (partNodes[inner] ?? 0) + 1;
      if (partNodes[inner]! > BODY_MAX_NODES) return { ok: false, why: "too many nodes" };
      if (value.type === "image" && ++images > BODY_MAX_IMAGES) return { ok: false, why: "too many images" };
    } else if (nodeDepth === -2) {
      marks.push(value);
    }
    if ((nodeDepth >= 0 || nodeDepth === -2) && isPlain(value.attrs) && typeof value.attrs.link === "string") {
      handles.add(value.attrs.link);
      if (handles.size > BODY_MAX_HANDLES) return { ok: false, why: "too many links" };
      if (part > 0) {
        if ((holders.get(value.attrs.link) ?? part) !== part) return { ok: false, why: SHARED_SECRET_HANDLE };
        holders.set(value.attrs.link, part);
      }
      if (value.type === "pageMention" || value.type === "pageLink") {
        const kind = value.type === "pageMention" ? "mention" : "pageLink";
        if ((kinds.get(value.attrs.link) ?? kind) !== kind) return { ok: false, why: MIXED_HANDLE };
        kinds.set(value.attrs.link, kind);
      }
    }
    for (const [key, item] of Object.entries(value)) {
      if (!storable(key)) return { ok: false, why: "a key jsonb cannot store" };
      if (nodeDepth >= 0 && (key === "content" || key === "marks") && Array.isArray(item)) {
        for (const child of item) stack.push([child, jsonDepth + 2, key === "content" ? childDepth : -2, key === "content" ? inner : part]);
      } else {
        stack.push([item, jsonDepth + 1, -1, part]);
      }
    }
  }
  return { ok: true, nodes, marks, secrets: ids };
}

/** Text a body may hold: no control character but tab. `storable()` in the walk has already refused half a character and U+0000. */
const TEXT_CHARACTERS = /^[^\x00-\x08\x0A-\x1F\x7F-\x9F]*$/;

const Children = z.array(z.unknown());
/** Bold, italic and a link or a page link at most, with room to spare. */
const MarkList = z.array(z.unknown()).max(8);

/** A link handle: a UUID version 4, as `crypto.randomUUID()` makes, in lower case as the editor writes it (Appendix C). */
const Handle = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

/** A mention's text: 1 to 200 code points, with no control character at all, a tab included (Appendix C). */
const MentionText = z
  .string()
  .min(1)
  .regex(/^[^\p{Cc}]*$/u)
  .refine((text) => [...text].length <= MENTION_TEXT_MAX, "at most 200 code points");

/**
 * An image's description (docs/design/m4b-images.md, section 1,
 * D-261208-123): 0 to 300 code points on one line, refusing what a
 * mention's text refuses and the two Unicode line breaks, so a ZWJ emoji,
 * a ZWNJ and a stray U+200B pass.
 */
const ImageAlt = z
  .string()
  .regex(/^[^\p{Cc}\u2028\u2029]*$/u)
  .refine((text) => [...text].length <= IMAGE_ALT_MAX, "at most 300 code points");

/** A node that holds others and has no attributes. */
function container<T extends string>(type: T) {
  return z.strictObject({ type: z.literal(type), content: Children.optional() });
}

const HeadingAttrs = z.strictObject({ level: z.union([z.literal(1), z.literal(2), z.literal(3)]) }).partial();
const OrderedListAttrs = z.strictObject({ start: z.number().int().min(0).max(LIST_START_MAX) }).partial();
const TaskItemAttrs = z.strictObject({ checked: z.boolean() }).partial();

/** A cell's or header's attributes (Appendix C): spans in the table's bounds, and a width for each spanned column or none. */
const CellAttrs = z
  .strictObject({
    colspan: z.number().int().min(1).max(TABLE_MAX_COLUMNS),
    rowspan: z.number().int().min(1).max(TABLE_MAX_ROWS),
    colwidth: z.array(z.number().int().min(COLUMN_WIDTH_MIN).max(COLUMN_WIDTH_MAX)).max(TABLE_MAX_COLUMNS).nullable(),
  })
  .partial()
  .refine((attrs) => attrs.colwidth === undefined || attrs.colwidth === null || attrs.colwidth.length === (attrs.colspan ?? 1), "one width for each column a cell spans");

function cell<T extends string>(type: T) {
  return z.strictObject({ type: z.literal(type), attrs: CellAttrs.optional(), content: Children.optional() });
}

/** The columns a row's cells span, each cell's `colspan` or 1. */
function rowColumns(cells: readonly unknown[]): number {
  let n = 0;
  for (const c of cells) {
    const span = isPlain(c) && isPlain(c.attrs) ? c.attrs.colspan : undefined;
    n += typeof span === "number" ? span : 1;
  }
  return n;
}

/** A cell's spans, each 1 when it gives none. */
export type CellSpans = { colspan: number; rowspan: number };

/** A span as a cell gives it, or 1. A span outside a cell's bounds is its own schema's to refuse. */
function spanOf(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : 1;
}

/**
 * Whether a table's cells fit a grid of at most 20 columns, as
 * ProseMirror's table map lays them out: each cell at the first column its
 * row leaves free once the cells of earlier rows that span down into it
 * are placed. A cell that would overlap another, or a row span that runs
 * past the last row, is refused too. Counting each row's own cells is not
 * enough, since a cell spanning 20 columns and 2 rows, then a row of 20
 * more, makes 40 columns (M3C-ASTRA-07).
 */
export function tableGridFits(rows: ReadonlyArray<ReadonlyArray<CellSpans>>): boolean {
  // For each column, how many more rows a cell placed above still covers.
  let below: number[] = [];
  for (const cells of rows) {
    const taken = below.map((n) => n > 0);
    const next = below.map((n) => Math.max(0, n - 1));
    let column = 0;
    for (const { colspan, rowspan } of cells) {
      while (taken[column]) column++;
      if (column + colspan > TABLE_MAX_COLUMNS) return false;
      for (let c = column; c < column + colspan; c++) {
        if (taken[c]) return false;
        taken[c] = true;
        next[c] = rowspan - 1;
      }
      column += colspan;
    }
    below = next;
  }
  return below.every((n) => n === 0);
}

/** A table's rows in JSON, as the grid reads them. */
function jsonGrid(rows: readonly unknown[]): CellSpans[][] {
  return rows.map((row) =>
    (isPlain(row) && Array.isArray(row.content) ? row.content : []).map((cell) => {
      const attrs = isPlain(cell) && isPlain(cell.attrs) ? cell.attrs : {};
      return { colspan: spanOf(attrs.colspan), rowspan: spanOf(attrs.rowspan) };
    }),
  );
}

/** Each node type's own schema (Appendix C). Children are checked as nodes of their own. Read through `Object.hasOwn()`. */
const NODES: Readonly<Record<string, z.ZodType>> = {
  doc: container("doc"),
  paragraph: container("paragraph"),
  blockquote: container("blockquote"),
  bulletList: container("bulletList"),
  listItem: container("listItem"),
  taskList: container("taskList"),
  heading: z.strictObject({
    type: z.literal("heading"),
    attrs: HeadingAttrs.optional(),
    content: Children.optional(),
  }),
  orderedList: z.strictObject({
    type: z.literal("orderedList"),
    attrs: OrderedListAttrs.optional(),
    content: Children.optional(),
  }),
  taskItem: z.strictObject({ type: z.literal("taskItem"), attrs: TaskItemAttrs.optional(), content: Children.optional() }),
  horizontalRule: z.strictObject({ type: z.literal("horizontalRule") }),
  hardBreak: z.strictObject({ type: z.literal("hardBreak"), marks: MarkList.optional() }),
  table: z.strictObject({ type: z.literal("table"), content: Children.min(1).max(TABLE_MAX_ROWS).refine((rows) => tableGridFits(jsonGrid(rows)), "at most 20 columns, spans that fit").optional() }),
  tableRow: z.strictObject({ type: z.literal("tableRow"), content: Children.min(1).refine((cells) => rowColumns(cells) <= TABLE_MAX_COLUMNS, "at most 20 columns") }),
  tableHeader: cell("tableHeader"),
  tableCell: cell("tableCell"),
  text: z.strictObject({ type: z.literal("text"), text: z.string().min(1).regex(TEXT_CHARACTERS), marks: MarkList.optional() }),
  pageMention: z.strictObject({ type: z.literal("pageMention"), attrs: z.strictObject({ link: Handle, text: MentionText }), marks: MarkList.optional() }),
  // An image's ID is a UUID version 4 in lower case, as the server makes it, so a paste's marker never passes.
  image: z.strictObject({ type: z.literal("image"), attrs: z.strictObject({ asset: Handle, alt: ImageAlt.optional() }) }),
};

/**
 * A DM's document's node schemas: a body's, and a secret
 * (docs/design/m4-audiences.md, section 5.9), whose ID is a UUID version 4
 * in lower case, as `crypto.randomUUID()` makes it (OPUS-23).
 */
const DOCUMENT_NODES: Readonly<Record<string, z.ZodType>> = {
  ...NODES,
  secret: z.strictObject({ type: z.literal("secret"), attrs: z.strictObject({ id: Handle }), content: Children.optional() }),
};

/** Each node type's attributes, for a node with any. */
const NODE_ATTRS: ReadonlyMap<string, z.ZodType> = new Map<string, z.ZodType>([
  ["heading", HeadingAttrs],
  ["orderedList", OrderedListAttrs],
  ["taskItem", TaskItemAttrs],
  ["tableCell", CellAttrs],
  ["tableHeader", CellAttrs],
]);

/** How many wrapping elements ProseMirror's clipboard writes around a copy at most: a cell's table, body and row. */
const SLICE_MAX_WRAPPERS = 3;

/**
 * A ProseMirror clipboard slice's `data-pm-slice` value, `openStart
 * openEnd [-wrappers] context`, written again in its canonical form when
 * it is one Hoard's own copy could carry, else null, and the paste cleaner
 * strips it (M3C-ASTRA-06). ProseMirror builds the context's nodes from
 * their names and attributes without its own checks, and a value it cannot
 * read throws before any of the editor's handlers run. So the depths and
 * wrappers stay within the body's bounds, and the context holds at most as
 * many nodes as a body nests, each a type of the schema but the document
 * and text, with attributes its type takes. What the context then builds
 * is checked with the rest of the paste (`checkBody()`).
 */
export function cleanSliceData(value: string): string | null {
  const parts = /^(\d{1,2}) (\d{1,2})(?: -(\d))? (.*)$/s.exec(value);
  if (!parts) return null;
  const openStart = Number(parts[1]);
  const openEnd = Number(parts[2]);
  const wrappers = parts[3] === undefined ? 0 : Number(parts[3]);
  if (openStart > BODY_MAX_DEPTH || openEnd > BODY_MAX_DEPTH || wrappers > SLICE_MAX_WRAPPERS) return null;
  let context: unknown;
  try {
    context = JSON.parse(parts[4]!);
  } catch {
    return null;
  }
  if (!Array.isArray(context) || context.length % 2 !== 0 || context.length > 2 * BODY_MAX_DEPTH) return null;
  for (let i = 0; i < context.length; i += 2) {
    const type: unknown = context[i];
    const attrs: unknown = context[i + 1];
    // An image is a leaf whose ID has no default, so ProseMirror would throw building it as a context node, and a
    // secret is never a body's node, so no paste can open one around what it holds (docs/design/m4-audiences.md).
    if (typeof type !== "string" || type === "doc" || type === "text" || type === "image" || !Object.hasOwn(NODES, type)) return null;
    if (attrs === null || (isPlain(attrs) && Object.keys(attrs).length === 0)) continue;
    if (!NODE_ATTRS.get(type)?.safeParse(attrs).success) return null;
  }
  return `${openStart} ${openEnd}${wrappers > 0 ? ` -${wrappers}` : ""} ${JSON.stringify(context)}`;
}

/** Each mark type's own schema (Appendix C). Read through `Object.hasOwn()`. */
const MARKS: Readonly<Record<string, z.ZodType>> = {
  bold: z.strictObject({ type: z.literal("bold") }),
  italic: z.strictObject({ type: z.literal("italic") }),
  link: z.strictObject({ type: z.literal("link"), attrs: z.strictObject({ href: z.string().max(LINK_MAX).refine(isStoredHref, "an https: or mailto: address in its stored form") }) }),
  pageLink: z.strictObject({ type: z.literal("pageLink"), attrs: z.strictObject({ link: Handle }) }),
};

/** Steps 1 to 3 on one form of the body: the walk, the size against `max`, then each node's and mark's schema. */
function shallowChecks(doc: unknown, max: number, secrets: boolean, look: (() => void) | undefined): BodyCheck & { secrets?: unknown[] } {
  const walked = walk(doc, secrets, look);
  if (!walked.ok) return { ok: false, problem: "invalid", why: walked.why };
  const bytes = jsonBytes(doc, Infinity, look);
  // A DM's document past its size says whether it held a secret, so one that holds none is refused as its body.
  if (bytes > max) return secrets ? { ok: false, problem: "too_big", bytes, secrets: walked.secrets } : { ok: false, problem: "too_big", bytes };
  if ((doc as Plain).type !== "doc") return { ok: false, problem: "invalid", why: "the body is no document" };
  const schemas = secrets ? DOCUMENT_NODES : NODES;
  for (const node of walked.nodes) {
    look?.();
    const schema = typeof node.type === "string" && Object.hasOwn(schemas, node.type) ? schemas[node.type] : undefined;
    if (!schema?.safeParse(node).success) return { ok: false, problem: "invalid", why: "a node outside the schema" };
  }
  if (new Set(walked.secrets).size !== walked.secrets.length) return { ok: false, problem: "invalid", why: "a secret's ID twice" };
  for (const mark of walked.marks) {
    look?.();
    const schema = typeof mark.type === "string" && Object.hasOwn(MARKS, mark.type) ? MARKS[mark.type] : undefined;
    if (!schema?.safeParse(mark).success) return { ok: false, problem: "invalid", why: "a mark outside the schema" };
  }
  return { ok: true, doc: doc as BodyJson, bytes, secrets: walked.secrets };
}

const encoder = new TextEncoder();

/** UTF-8 bytes of text. */
export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/** A string JSON writes as it is, each unit one byte: printable ASCII but a quotation mark and a backslash. */
const PLAIN_ASCII = /^[\x20\x21\x23-\x5b\x5d-\x7e]*$/;

/**
 * The UTF-8 bytes of a string as `JSON.stringify()` writes it, quotation
 * marks included: two for a quotation mark, a backslash and the five
 * control characters with short escapes, six for any other control
 * character and for half a surrogate pair, four for a whole pair, else
 * one to three by the character's UTF-8.
 */
function stringBytes(text: string): number {
  if (PLAIN_ASCII.test(text)) return text.length + 2;
  let n = 2;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20) n += c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d ? 2 : 6;
    else if (c === 0x22 || c === 0x5c) n += 2;
    else if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c < 0xd800 || c > 0xdfff) n += 3;
    else if (c < 0xdc00 && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 6;
  }
  return n;
}

/** Whether `JSON.stringify()` leaves a value out of an object, and writes `null` for it in an array. */
function isSkipped(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

/**
 * The UTF-8 bytes of a value's JSON as `JSON.stringify()` writes it, with
 * no string made, so a value that holds one object in many places is
 * counted without its JSON ever existing. Once the count passes `limit`
 * it stops and answers what it reached, more than `limit` and at most the
 * whole. Each string costs its length once for each place it stands, and
 * a string longer than what is left stops the count before it is read,
 * since its JSON is at least its length and its two quotation marks, so a
 * count with a limit costs about the limit at most. `look` runs once for
 * each object and array, for the caller's clock (ruling 77). A cycle or a
 * BigInt throws, as `JSON.stringify()` does, which no JSON that was
 * parsed or that ProseMirror wrote holds, and a value deeper than the
 * stack throws too, so the caller bounds its depth first.
 */
export function jsonBytes(value: unknown, limit = Infinity, look?: () => void): number {
  let total = 0;
  const seen = new Set<object>();
  // Counts a value whose `toJSON()` already ran, and answers false once the count passes the limit, so each level stops at once.
  const add = (v: unknown, inArray: boolean): boolean => {
    if (typeof v === "string") {
      if (v.length + 2 > limit - total) {
        total += v.length + 2;
        return false;
      }
      total += stringBytes(v);
    } else if (typeof v === "number") total += Number.isFinite(v) ? String(v).length : 4;
    else if (typeof v === "boolean") total += v ? 4 : 5;
    else if (v === null) total += 4;
    else if (typeof v === "bigint") throw new TypeError("a BigInt has no JSON");
    else if (isSkipped(v)) total += inArray ? 4 : 0;
    else {
      const object = v as object;
      if (seen.has(object)) throw new TypeError("a value holds itself");
      seen.add(object);
      look?.();
      if (Array.isArray(object)) {
        total += object.length === 0 ? 2 : object.length + 1;
        for (let i = 0; i < object.length; i++) if (total > limit || !add(resolved(object[i], String(i)), true)) return false;
      } else {
        total += 2;
        let first = true;
        for (const key of Object.keys(object)) {
          const item = resolved((object as Record<string, unknown>)[key], key);
          if (isSkipped(item)) continue;
          total += (first ? 0 : 1) + stringBytes(key) + 1;
          first = false;
          if (total > limit || !add(item, false)) return false;
        }
      }
      seen.delete(object);
    }
    return total <= limit;
  };
  add(resolved(value, ""), false);
  return total;
}

/** A value as `JSON.stringify()` writes it in place of the value itself: what its `toJSON()` answers, if it has one. */
function resolved(value: unknown, key: string): unknown {
  if ((typeof value !== "object" || value === null) && typeof value !== "bigint") return value;
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  return typeof toJSON === "function" ? toJSON.call(value, key) : value;
}

/** The inline nodes whose marks the canonical form leaves out: the shared document keeps marks on text alone (D-261225-27). */
const MARKLESS_NODES: ReadonlySet<string> = new Set(["pageMention", "hardBreak"]);

/** A canonical body with no mark on a mention or a line break, which an older tab or a stored body may still hold. */
function withoutMarklessMarks(node: unknown): unknown {
  if (!isPlain(node)) return node;
  const out: Plain = MARKLESS_NODES.has(node.type as string) && "marks" in node ? Object.fromEntries(Object.entries(node).filter(([key]) => key !== "marks")) : { ...node };
  if (Array.isArray(node.content)) out.content = node.content.map(withoutMarklessMarks);
  return out;
}

/** Steps 4 and 5: ProseMirror's own rules, then steps 1 to 3 again on the canonical form. */
function deepChecks(doc: unknown, max: number, secrets: boolean, look?: () => void): BodyCheck & { secrets?: unknown[] } {
  const sent = shallowChecks(doc, max, secrets, look);
  if (!sent.ok) return sent;
  let canonical: unknown;
  try {
    const node = ProseMirrorNode.fromJSON(editorSchema, firstPageLinks(doc));
    node.check();
    canonical = withoutMarklessMarks(node.toJSON());
  } catch {
    // ProseMirror's words can quote the body, so none of them are kept.
    return { ok: false, problem: "invalid", why: "the schema's content rules refused it" };
  }
  return shallowChecks(canonical, max, secrets, look);
}

/**
 * Whether a body may be stored, and its canonical form when it may, the
 * form the server stores and the editor compares with what it holds, with
 * no mark on a mention or a line break (D-261225-27). A
 * body over 256 KiB, or `maxBytes` for a secret's own body, answers
 * `too_big` with its size, so the page can say it, and anything else
 * outside the schema `invalid`, a secret among them, since only a DM's
 * whole document holds one (`checkDocument()`). It never throws. `look`
 * runs at each turn of the check's own loops, the walk's, the size's and
 * the schemas', for an edit's clock on the server (ruling 77), and may
 * throw to stop the check.
 */
export function checkBody(doc: unknown, opts: { maxBytes?: number; look?: () => void } = {}): BodyCheck {
  const checked = deepChecks(doc, opts.maxBytes ?? BODY_MAX_BYTES, false, opts.look);
  return checked.ok ? { ok: true, doc: checked.doc, bytes: checked.bytes } : checked;
}

/** A secret of a checked document, as the split leaves it: its ID, its place, and its own checked body with its size. */
export type CheckedSecret = { id: string; at: number; place: number; body: BodyJson; bytes: number };

/**
 * A DM's whole document's check (docs/design/m4-audiences.md, sections 5.9
 * and 7): its canonical form with its size, then its public body and each
 * secret as the split leaves them, each checked again on its own. Or why
 * it cannot be stored: `too_big` names the part past its size, the whole
 * document past 512 KiB, the public body past 256 KiB or a secret past 64
 * KiB, `too_many_secrets` a document past 100, and `invalid` the rest. A
 * document without secrets, a Player's among them, is checked the same
 * way, its public body being the whole of it. It never throws.
 */
export type DocumentCheck =
  | { ok: true; doc: BodyJson; bytes: number; body: BodyJson; bodyBytes: number; secrets: CheckedSecret[] }
  | { ok: false; problem: "too_big"; part: "document" | "body" | "secret"; bytes: number; max: number; secret?: string }
  | { ok: false; problem: "too_many_secrets" }
  | { ok: false; problem: "invalid"; why: string };

/**
 * The check of a DM's document, which may hold secrets at its top level
 * (`DocumentCheck`). A document past 512 KiB that holds no secret is its
 * public body alone, so it is refused as a body past 256 KiB, with no
 * word of secrets, as milestone 3 refused it.
 */
export function checkDocument(doc: unknown): DocumentCheck {
  const whole = deepChecks(doc, DOCUMENT_MAX_BYTES, true);
  if (!whole.ok) {
    if (whole.problem === "too_big" && whole.secrets?.length === 0) return { ok: false, problem: "too_big", part: "body", bytes: whole.bytes, max: BODY_MAX_BYTES };
    if (whole.problem === "too_big") return { ok: false, problem: "too_big", part: "document", bytes: whole.bytes, max: DOCUMENT_MAX_BYTES };
    return whole.why === TOO_MANY_SECRETS ? { ok: false, problem: "too_many_secrets" } : whole;
  }
  const split = splitDocument(whole.doc);
  const body = checkBody(split.body);
  if (!body.ok) return body.problem === "too_big" ? { ok: false, problem: "too_big", part: "body", bytes: body.bytes, max: BODY_MAX_BYTES } : body;
  const secrets: CheckedSecret[] = [];
  for (const secret of split.secrets) {
    const own = checkBody(secret.body, { maxBytes: SECRET_MAX_BYTES });
    if (!own.ok) return own.problem === "too_big" ? { ok: false, problem: "too_big", part: "secret", bytes: own.bytes, max: SECRET_MAX_BYTES, secret: secret.id } : own;
    secrets.push({ ...secret, body: own.doc, bytes: own.bytes });
  }
  return { ok: true, doc: whole.doc, bytes: whole.bytes, body: body.doc, bodyBytes: body.bytes, secrets };
}
