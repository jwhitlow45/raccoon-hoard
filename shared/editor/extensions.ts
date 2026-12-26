import { Mark, Node, type AnyExtension } from "@tiptap/core";
import { Link } from "@tiptap/extension-link";
import { OrderedList, TaskItem, TaskList } from "@tiptap/extension-list";
import { Mention } from "@tiptap/extension-mention";
import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import { StarterKit } from "@tiptap/starter-kit";
import { findSuggestionMatch, type SuggestionOptions } from "@tiptap/suggestion";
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

/** A mention's longest stored text, in code points (Appendix C). */
export const MENTION_TEXT_MAX = 200;

/**
 * The two ways a writer opens the page menu at the cursor (section 5.7):
 * `@`, and `[[`, which closes once `]]` is typed. Both stay open across
 * spaces, so "@Ser Ald" still asks for "Ser Ald". The client's
 * PageMention adds the menu itself to each.
 */
export const PAGE_TRIGGERS: ReadonlyArray<Pick<SuggestionOptions, "char" | "allowSpaces" | "findSuggestionMatch">> = [
  { char: "@", allowSpaces: true },
  {
    char: "[[",
    allowSpaces: true,
    findSuggestionMatch: (config) => {
      const match = findSuggestionMatch(config);
      return match !== null && match.query.includes("]]") ? null : match;
    },
  },
];

/**
 * A mention of a page (section 5.7, Appendix C): an inline atom holding a
 * handle, the `id` of a `page_links` row of the page that holds it, and
 * the text the writer chose, which every reader without the target reads
 * as plain text. It never holds the target's page ID. Mention's own
 * attributes, its Markdown form and its Backspace, which types its
 * trigger back, are left out. It reads no pasted HTML here: the client's
 * PageMention reads Hoard's own copies, each as a new handle.
 */
export const PageMention = Mention.extend({
  name: "pageMention",
  addAttributes() {
    return { link: { default: null }, text: { default: null } };
  },
  parseHTML() {
    return [];
  },
  renderHTML({ node }) {
    return ["span", { "data-type": "pageMention" }, String(node.attrs.text ?? "")];
  },
  renderText({ node }) {
    return String(node.attrs.text ?? "");
  },
  addKeyboardShortcuts() {
    return {};
  },
}).configure({ suggestions: [...PAGE_TRIGGERS] });

/**
 * A page link on typed text (section 5.7, Appendix C): a mark holding a
 * handle as a mention does, over the words the writer typed. It excludes
 * an outside link, both ways, and another page link, so a link set over
 * linked words takes the old one's place, and it does not grow as typing
 * goes on at its end. Like PageMention, it reads no pasted HTML here.
 */
export const PageLink = Mark.create({
  name: "pageLink",
  inclusive: false,
  excludes: "link pageLink",
  addAttributes() {
    return { link: { default: null } };
  },
  parseHTML() {
    return [];
  },
  renderHTML() {
    return ["span", { "data-type": "pageLink" }, 0];
  },
});

/**
 * An image (docs/design/m4b-images.md, sections 1 and 5.6, D-261208-108,
 * D-261208-124): a block, so it may stand wherever a block may, an atom
 * with no content that a writer may drag, holding the image's ID and its
 * description. `asset` has no default, so ProseMirror refuses a node made
 * without one, and `checkBody()` takes only a UUID version 4 in lower case
 * there, so a paste's transient marker, which holds no such ID, can never
 * be saved. It reads no pasted HTML here: the client's image reads Hoard's
 * own copies and every other pasted picture, and draws the picture itself.
 */
export const HoardImage = Node.create({
  name: "image",
  group: "block",
  atom: true,
  draggable: true,
  selectable: true,
  addAttributes() {
    // TipTap reads each attribute from a pasted element by its name on top of a parse rule's own, which would put a
    // description back as pasted, uncleaned, so neither reads anything: the client's parse rule decides both.
    return { asset: { default: undefined, isRequired: true, parseHTML: () => null }, alt: { default: "", parseHTML: () => null } };
  },
  parseHTML() {
    return [];
  },
  renderHTML({ node }) {
    return ["img", { "data-hoard-image": String(node.attrs.asset ?? ""), alt: String(node.attrs.alt ?? "") }];
  },
  renderText({ node }) {
    return String(node.attrs.alt ?? "");
  },
});

/**
 * A secret (docs/design/m4-audiences.md, sections 1 and 5.9, D-261206-18,
 * D-261206-20): a block of a DM's page with an audience of its own, in the
 * one document a DM edits. Its group is its own, which only the document
 * takes, so it stands at the top level alone and never holds another. Its
 * ID has no default, and `checkDocument()` takes only a UUID version 4 in
 * lower case, each once a document, as the editor makes it. It reads no
 * pasted HTML, so a paste keeps a secret's blocks and never its ID or its
 * place apart: only the editor's own steps make a secret.
 */
export const SecretBlock = Node.create({
  name: "secret",
  group: "secret",
  content: "block+",
  defining: true,
  isolating: true,
  addAttributes() {
    return { id: { default: undefined, isRequired: true, parseHTML: () => null } };
  },
  parseHTML() {
    return [];
  },
  renderHTML() {
    return ["section", { "data-hoard-secret": "" }, 0];
  },
});

/**
 * The document: blocks, with a DM's secrets among them at the top level
 * (D-261206-18). A body a reader receives, and each secret's own, holds
 * none, which `checkBody()` keeps.
 */
export const HoardDocument = Node.create({
  name: "doc",
  topNode: true,
  content: "(block | secret)+",
});

/**
 * Appendix C's extensions. TrailingNode is left out, since its empty
 * paragraph after a closing table or list would change a page by opening
 * it, and **Add text** gives a way to write after one.
 */
export const editorExtensions: readonly AnyExtension[] = [
  HoardDocument,
  StarterKit.configure({
    document: false,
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
  PageMention,
  PageLink,
  HoardImage,
  SecretBlock,
];
