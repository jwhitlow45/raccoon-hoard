import type { AnyExtension } from "@tiptap/core";
import { Link } from "@tiptap/extension-link";
import { OrderedList, TaskItem, TaskList } from "@tiptap/extension-list";
import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import { StarterKit } from "@tiptap/starter-kit";
import { autoLinks, outsideHref } from "./links.ts";

/*
 * The editor's extensions without their React parts
 * (docs/design/m3-pages.md, section 5.4, Appendix C). The client's editor
 * and the server's check both build their ProseMirror schema from this
 * list with TipTap's `getSchema()`, so they check one schema, which
 * shared/editor/schema.test.ts pins node by node, mark by mark and
 * attribute by attribute.
 *
 * TipTap 3 gives some nodes and marks attributes Appendix C leaves out (a
 * link's `target`, `rel`, `class` and `title`, a list's `type`, a cell's
 * `align`), and pasted HTML fills them, so Hoard's own Link, ordered list
 * and cells drop them. Every attribute that stays is read from pasted HTML
 * into its bounds, so a paste never makes a body the server refuses.
 */

/** The most rows a table holds, and the most columns a row spans (Appendix C). */
export const TABLE_MAX_ROWS = 100;
export const TABLE_MAX_COLUMNS = 20;

/** A numbered list's least and greatest first number (Appendix C). */
export const LIST_START_MAX = 100_000;

/** A column's narrowest and widest width in pixels, when a cell keeps one (Appendix C). */
export const COLUMN_WIDTH_MIN = 20;
export const COLUMN_WIDTH_MAX = 2_000;

/** A whole number from `min` to `max` read from an HTML attribute, else `fallback`. */
function boundedInt(text: string | null, min: number, max: number, fallback: number): number {
  if (text === null || !/^\s*\d{1,7}\s*$/.test(text)) return fallback;
  const n = Number(text);
  return n >= min && n <= max ? n : fallback;
}

/** An element as TipTap's attribute parsers receive it, kept to what these read, since the server's code has no DOM types. */
type Element = { getAttribute(name: string): string | null };

/** A link mark that keeps `href` alone. The renderer sets `target` and `rel` itself, from `HTMLAttributes`. */
const HrefLink = Link.extend({
  addAttributes() {
    return { href: { default: null, parseHTML: (element: Element) => element.getAttribute("href") } };
  },
});

/** A numbered list with no `type`, its `start` read into its bounds. */
const StartOnlyOrderedList = OrderedList.extend({
  addAttributes() {
    return { start: { default: 1, parseHTML: (element: Element) => boundedInt(element.getAttribute("start"), 0, LIST_START_MAX, 1) } };
  },
});

/** A cell's span from pasted HTML, within the table's bounds, else 1. */
function span(name: "colspan" | "rowspan", max: number) {
  return { default: 1, parseHTML: (element: Element) => boundedInt(element.getAttribute(name), 1, max, 1) };
}

/** A cell's column widths from pasted HTML: one width in bounds for each column it spans, else none. */
const colwidth = {
  default: null,
  parseHTML: (element: Element): number[] | null => {
    const text = element.getAttribute("colwidth");
    if (text === null) return null;
    const widths = text.split(",").map((w) => boundedInt(w, COLUMN_WIDTH_MIN, COLUMN_WIDTH_MAX, 0));
    const spans = boundedInt(element.getAttribute("colspan"), 1, TABLE_MAX_COLUMNS, 1);
    return widths.length === spans && widths.every((w) => w > 0) ? widths : null;
  },
};

/** A table cell or header with no `align`, its spans and widths read into their bounds. */
function plainCell<T extends typeof TableCell | typeof TableHeader>(cell: T): T {
  return cell.extend({
    addAttributes() {
      return { colspan: span("colspan", TABLE_MAX_COLUMNS), rowspan: span("rowspan", TABLE_MAX_ROWS), colwidth };
    },
  }) as T;
}

/**
 * A table drawn without the `style` attributes TipTap writes for its
 * column widths, which the Content Security Policy's `style-src 'self'`
 * refuses as markup. The editor draws tables through TipTap's table view,
 * which sets widths through the style API, so this shape is only what
 * copying a table puts on the clipboard.
 */
const PlainTable = Table.extend({
  renderHTML() {
    return ["table", {}, ["tbody", 0]];
  },
});

/**
 * Appendix C's extensions. TrailingNode is left out, since its empty
 * paragraph after a closing table or list would change a page by opening
 * it, and **Add text** gives a way to write after one.
 */
export const editorExtensions: readonly AnyExtension[] = [
  StarterKit.configure({
    code: false,
    codeBlock: false,
    strike: false,
    underline: false,
    link: false,
    orderedList: false,
    trailingNode: false,
    heading: { levels: [1, 2, 3] },
  }),
  HrefLink.configure({
    openOnClick: false,
    autolink: true,
    linkOnPaste: true,
    defaultProtocol: "https",
    protocols: [],
    HTMLAttributes: { target: "_blank", rel: "noopener noreferrer", class: null },
    isAllowedUri: (url: string) => outsideHref(url) !== null,
    shouldAutoLink: (url: string) => autoLinks(url),
  }),
  StartOnlyOrderedList,
  TaskList,
  TaskItem.configure({ nested: true }),
  PlainTable.configure({ resizable: false, renderWrapper: false }),
  TableRow,
  plainCell(TableHeader),
  plainCell(TableCell),
];
