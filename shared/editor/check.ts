import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { z } from "zod";
import { storable } from "#core/rules/text.ts";
// Sets zod's jitless mode before the schemas below are made (shared/accounts.ts says why).
import "../accounts.ts";
import { IMAGE_ALT_MAX } from "../pages.ts";
import { COLUMN_WIDTH_MAX, COLUMN_WIDTH_MIN, LIST_START_MAX, MENTION_TEXT_MAX, TABLE_MAX_COLUMNS, TABLE_MAX_ROWS } from "./extensions.ts";
import { isStoredHref, LINK_MAX } from "./links.ts";
import { editorSchema } from "./schema.ts";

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
 *    since measuring the size writes the JSON out, which recurses.
 * 2. The document's JSON is at most 256 KiB.
 * 3. Each node and mark passes a strict zod schema of its own: a closed
 *    list of types, each attribute bounded, and nothing Appendix C does
 *    not list.
 * 4. `Node.fromJSON()` and `check()` apply the schema's content rules.
 * 5. Every check above runs again on the canonical `toJSON()`, which fills
 *    in every default attribute and joins adjacent text with the same
 *    marks, and which the server stores.
 */

/** A body's most bytes of JSON (D-261202-15). */
export const BODY_MAX_BYTES = 256 * 1024;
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
 * add 4 more, so a deeper value is never part of a body.
 */
const JSON_MAX_DEPTH = 2 * BODY_MAX_DEPTH + 8;

/** A body as JSON. */
export type BodyJson = { type: "doc"; content?: unknown[] };

/** A check's outcome. `why` names the rule that refused a body, for tests, and never quotes it. */
export type BodyCheck = { ok: true; doc: BodyJson; bytes: number } | { ok: false; problem: "too_big"; bytes: number } | { ok: false; problem: "invalid"; why: string };

type Plain = Record<string, unknown>;

function isPlain(value: unknown): value is Plain {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What the walk found: each node and each mark, for their schemas, or why the body fails. */
type Walked = { ok: true; nodes: Plain[]; marks: Plain[] } | { ok: false; why: string };

/**
 * Step 1, without recursion. A node is the document or an object in a
 * node's `content`, a mark an object in a node's `marks`. Only these two
 * arrays nest nodes and marks, so an object anywhere else is checked for
 * its strings and its depth alone, and step 3 refuses it.
 */
function walk(doc: unknown): Walked {
  if (!isPlain(doc)) return { ok: false, why: "the body is no object" };
  const nodes: Plain[] = [];
  const marks: Plain[] = [];
  const handles = new Set<string>();
  let images = 0;
  // Each entry: a value, its JSON depth, and its node depth when it is a node, else -1, or -2 for a mark.
  const stack: Array<[unknown, number, number]> = [[doc, 0, 0]];
  while (stack.length > 0) {
    const [value, jsonDepth, nodeDepth] = stack.pop()!;
    if (jsonDepth > JSON_MAX_DEPTH) return { ok: false, why: "the body nests too deep" };
    if (typeof value === "string") {
      if (!storable(value)) return { ok: false, why: "a string jsonb cannot store" };
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) stack.push([item, jsonDepth + 1, -1]);
      continue;
    }
    if (!isPlain(value)) continue;
    if (nodeDepth >= 0) {
      if (nodeDepth > BODY_MAX_DEPTH) return { ok: false, why: "nodes nest too deep" };
      nodes.push(value);
      if (nodes.length > BODY_MAX_NODES) return { ok: false, why: "too many nodes" };
      if (value.type === "image" && ++images > BODY_MAX_IMAGES) return { ok: false, why: "too many images" };
    } else if (nodeDepth === -2) {
      marks.push(value);
    }
    if ((nodeDepth >= 0 || nodeDepth === -2) && isPlain(value.attrs) && typeof value.attrs.link === "string") {
      handles.add(value.attrs.link);
      if (handles.size > BODY_MAX_HANDLES) return { ok: false, why: "too many links" };
    }
    for (const [key, item] of Object.entries(value)) {
      if (!storable(key)) return { ok: false, why: "a key jsonb cannot store" };
      if (nodeDepth >= 0 && (key === "content" || key === "marks") && Array.isArray(item)) {
        for (const child of item) stack.push([child, jsonDepth + 2, key === "content" ? nodeDepth + 1 : -2]);
      } else {
        stack.push([item, jsonDepth + 1, -1]);
      }
    }
  }
  return { ok: true, nodes, marks };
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
    // An image is a leaf whose ID has no default, so ProseMirror would throw building it as a context node.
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

/** Steps 1 to 3 on one form of the body: the walk, the size, then each node's and mark's schema. */
function shallowChecks(doc: unknown): BodyCheck {
  const walked = walk(doc);
  if (!walked.ok) return { ok: false, problem: "invalid", why: walked.why };
  const bytes = byteLength(JSON.stringify(doc));
  if (bytes > BODY_MAX_BYTES) return { ok: false, problem: "too_big", bytes };
  if ((doc as Plain).type !== "doc") return { ok: false, problem: "invalid", why: "the body is no document" };
  for (const node of walked.nodes) {
    const schema = typeof node.type === "string" && Object.hasOwn(NODES, node.type) ? NODES[node.type] : undefined;
    if (!schema?.safeParse(node).success) return { ok: false, problem: "invalid", why: "a node outside the schema" };
  }
  for (const mark of walked.marks) {
    const schema = typeof mark.type === "string" && Object.hasOwn(MARKS, mark.type) ? MARKS[mark.type] : undefined;
    if (!schema?.safeParse(mark).success) return { ok: false, problem: "invalid", why: "a mark outside the schema" };
  }
  return { ok: true, doc: doc as BodyJson, bytes };
}

const encoder = new TextEncoder();

/** UTF-8 bytes of text. */
export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/**
 * Whether a body may be stored, and its canonical form when it may, the
 * form the server stores and the editor compares with what it holds. A
 * body over 256 KiB answers `too_big` with its size, so the page can say
 * it, and anything else outside the schema `invalid`. It never throws.
 */
export function checkBody(doc: unknown): BodyCheck {
  const sent = shallowChecks(doc);
  if (!sent.ok) return sent;
  let canonical: unknown;
  try {
    const node = ProseMirrorNode.fromJSON(editorSchema, doc);
    node.check();
    canonical = node.toJSON();
  } catch {
    // ProseMirror's words can quote the body, so none of them are kept.
    return { ok: false, problem: "invalid", why: "the schema's content rules refused it" };
  }
  return shallowChecks(canonical);
}
