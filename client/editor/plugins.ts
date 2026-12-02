import { combineTransactionSteps, Extension, getChangedRanges } from "@tiptap/core";
import { DOMParser, Fragment, Slice, type Mark, type Node as ProseMirrorNode, type Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { ReplaceAroundStep, ReplaceStep } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { BODY_MAX_DEPTH, checkBody } from "#shared/editor/check.ts";
import { TABLE_MAX_COLUMNS, TABLE_MAX_ROWS } from "#shared/editor/extensions.ts";
import { outsideHref } from "#shared/editor/links.ts";
import { bodyText, markdownBlocks } from "#shared/editor/markdown.ts";
import { cleanPastedHtml } from "#shared/editor/pastedHtml.ts";

/*
 * What the editor does on this side beyond the schema
 * (docs/design/m3-pages.md, sections 5.4 and 5.5): it keeps the body
 * inside what `checkBody()` takes as it is typed, pasted or dropped, so
 * autosave never meets a body it cannot send, and it reads pasted text as
 * Markdown and pasted HTML through ProseMirror's own parser.
 */

/** Lines the editor shows after a paste (Appendix G). */
export type PasteLine = "image" | "too_much";

/** The textblocks a set of transactions touched, by their positions in the new document. */
function touchedTextblocks(transactions: readonly Transaction[], state: EditorState): Array<{ node: ProseMirrorNode; pos: number }> {
  const first = transactions[0];
  if (!first) return [];
  const ranges = getChangedRanges(combineTransactionSteps(first.before, [...transactions]));
  const seen = new Set<number>();
  const out: Array<{ node: ProseMirrorNode; pos: number }> = [];
  for (const { newRange } of ranges) {
    const from = Math.max(0, newRange.from - 1);
    const to = Math.min(state.doc.content.size, newRange.to + 1);
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (!node.isTextblock) return true;
      if (!seen.has(pos)) {
        seen.add(pos);
        out.push({ node, pos });
      }
      return false;
    });
  }
  return out;
}

/** A node's marks with each link in its stored form, and a link that may not open dropped. Null when nothing changes. */
function fixedMarks(marks: readonly Mark[], schema: Schema): readonly Mark[] | null {
  let changed = false;
  const out: Mark[] = [];
  for (const mark of marks) {
    if (mark.type.name !== "link") {
      out.push(mark);
      continue;
    }
    const raw: unknown = mark.attrs.href;
    const href = typeof raw === "string" ? outsideHref(raw) : null;
    if (href === raw) {
      out.push(mark);
      continue;
    }
    changed = true;
    if (href !== null) out.push(schema.marks.link!.create({ href }));
  }
  return changed ? out : null;
}

/**
 * Text and links as the check takes them, after every change: half
 * characters made whole, control characters but tab gone, each link in
 * its stored form, and a link that may not open turned back into text.
 * Typing, IME input, a paste and TipTap's own autolink all pass through it.
 */
function tidyPlugin(): Plugin {
  return new Plugin({
    key: new PluginKey("hoardTidy"),
    appendTransaction(transactions, _old, state) {
      if (!transactions.some((tr) => tr.docChanged)) return null;
      const fixes: Array<{ from: number; to: number; node: ProseMirrorNode | null }> = [];
      for (const { node: block, pos } of touchedTextblocks(transactions, state)) {
        block.forEach((child, offset) => {
          const at = pos + 1 + offset;
          const marks = fixedMarks(child.marks, state.schema);
          const text = child.isText ? bodyText(child.text ?? "") : null;
          if (marks === null && (text === null || text === child.text)) return;
          const next = child.isText ? (text === "" ? null : state.schema.text(text ?? "", marks ?? child.marks)) : child.mark(marks ?? child.marks);
          fixes.push({ from: at, to: at + child.nodeSize, node: next });
        });
      }
      if (fixes.length === 0) return null;
      const tr = state.tr;
      // From the end, so each fix leaves the positions of the ones before it alone.
      for (const fix of fixes.sort((a, b) => b.from - a.from)) {
        if (fix.node) tr.replaceWith(fix.from, fix.to, fix.node);
        else tr.delete(fix.from, fix.to);
      }
      return tr.setMeta("addToHistory", false);
    },
  });
}

/** Whether a step can nest blocks deeper or add rows or columns: anything but typing or deleting inline content and changing marks. */
function changesStructure(tr: Transaction): boolean {
  return tr.steps.some((step) => {
    if (step instanceof ReplaceAroundStep) return true;
    if (!(step instanceof ReplaceStep)) return false;
    const slice = step.slice;
    if (slice.size === 0) return false;
    if (slice.openStart > 0 || slice.openEnd > 0) return true;
    let block = false;
    slice.content.forEach((node) => {
      if (!node.isInline) block = true;
    });
    return block;
  });
}

/**
 * A table's width as prosemirror-tables reads it (its `TableMap`): the
 * widest row's columns, each row's cells' spans with those spanning down
 * into it from the rows above. A row span past the last row or a cell
 * that overlaps another does not widen it, and prosemirror-tables'
 * `fixTables()` mends both in the transaction it appends.
 */
function tableWidth(table: ProseMirrorNode): number {
  const spanning: Array<{ row: number; colspan: number; rowspan: number }> = [];
  let width = 0;
  table.forEach((row, _offset, r) => {
    let columns = 0;
    for (const cell of spanning) if (cell.row + cell.rowspan > r) columns += cell.colspan;
    row.forEach((cell) => {
      const colspan = typeof cell.attrs.colspan === "number" ? cell.attrs.colspan : 1;
      const rowspan = typeof cell.attrs.rowspan === "number" ? cell.attrs.rowspan : 1;
      columns += colspan;
      if (rowspan > 1) spanning.push({ row: r, colspan, rowspan });
    });
    width = Math.max(width, columns);
  });
  return width;
}

/**
 * Whether a document keeps the check's depth and table bounds
 * (Appendix C): 100 rows and 20 columns at most, a row span carried down
 * counted. A table whose spans run past its last row or overlap passes,
 * so a pasted table with careless spans is mended rather than refused
 * (M3C-OPUS-13): `pasteFits()` and the save then run `checkBody()`, which
 * takes only a table that lays out whole.
 */
export function withinBounds(doc: ProseMirrorNode): boolean {
  let ok = true;
  const visit = (node: ProseMirrorNode, depth: number): void => {
    if (!ok) return;
    if (depth > BODY_MAX_DEPTH) {
      ok = false;
      return;
    }
    if (node.type.name === "table" && (node.childCount > TABLE_MAX_ROWS || tableWidth(node) > TABLE_MAX_COLUMNS)) ok = false;
    node.forEach((child) => visit(child, depth + 1));
  };
  visit(doc, 0);
  return ok;
}

/** A change that would nest blocks past 20 levels or make a table past its bounds does not happen, as a list indented once too often. */
function boundsPlugin(): Plugin {
  return new Plugin({
    key: new PluginKey("hoardBounds"),
    filterTransaction(tr) {
      return !tr.docChanged || !changesStructure(tr) || withinBounds(tr.doc);
    },
  });
}

/** Headings 4 to 6 from a word processor become heading 3, since the schema stops at 3 (section 5.4). */
function clipboardParser(schema: Schema): DOMParser {
  const base = DOMParser.fromSchema(schema);
  const deeper = ["h4", "h5", "h6"].map((tag) => ({ tag, node: "heading", attrs: { level: 3 } }));
  return new DOMParser(schema, [...base.rules, ...deeper]);
}

/**
 * Pasted text's blocks, open where a paragraph joins the line at the cursor
 * as typed text would, and closed where a heading, a list or a table
 * starts or ends, so it stands as its own block rather than joining its
 * text to the cursor's line.
 */
function textOpen(content: Fragment): Slice {
  const joins = (node: ProseMirrorNode | null) => node?.type.name === "paragraph";
  return new Slice(content, joins(content.firstChild) ? 1 : 0, joins(content.lastChild) ? 1 : 0);
}

/** Text as paragraphs, a line each, as Ctrl+Shift+V pastes it and as Markdown the schema cannot hold falls back to. */
function plainSlice(text: string, schema: Schema): Slice {
  const paragraphs = text.split(/(?:\r\n?|\n)+/).map((line) => {
    const clean = bodyText(line);
    return schema.nodes.paragraph!.create(null, clean === "" ? null : schema.text(clean));
  });
  return textOpen(Fragment.fromArray(paragraphs));
}

/** Pasted text without HTML: read as Markdown, or as plain paragraphs for Ctrl+Shift+V. */
function textSlice(text: string, plain: boolean, schema: Schema): Slice {
  if (plain) return plainSlice(text, schema);
  const blocks = markdownBlocks(text);
  if (blocks.length === 0) return Slice.empty;
  try {
    return textOpen(Fragment.fromArray(blocks.map((b) => schema.nodeFromJSON(b))));
  } catch {
    // Markdown the schema cannot hold goes in as typed.
    return plainSlice(text, schema);
  }
}

/**
 * Whether a paste of `slice` leaves a body autosave can send: the page as
 * the paste would leave it, once every plugin has done its part, passes
 * `checkBody()`, so a paste never lands a body the check refuses, whatever
 * its marks, its tables or its slice data built (M3C-ASTRA-04, M3C-OPUS-3).
 * A plugin that refuses the paste, as the bounds do, refuses it here too.
 */
function pasteFits(view: EditorView, slice: Slice): boolean {
  const { state, transactions } = view.state.applyTransaction(view.state.tr.replaceSelection(slice).setMeta("paste", true));
  return transactions.length > 0 && checkBody(state.doc.toJSON()).ok;
}

/**
 * Paste (section 5.4): HTML cut to what the schema reads
 * (shared/editor/pastedHtml.ts says why), then through ProseMirror's
 * parser into the schema, text without HTML as Markdown, Ctrl+Shift+V as plain paragraphs, an
 * image alone dropped with a line, and a paste past the page's bounds
 * refused whole with a line.
 */
function pastePlugin(line: (which: PasteLine | null) => void, schema: Schema): Plugin {
  let imageInHtml = false;
  // Set when reading the clipboard threw: the paste then puts nothing in, with words, and the browser's own paste,
  // which would take the clipboard's HTML as it is, never runs, since ProseMirror stops it only once it has a slice.
  let failed = false;
  return new Plugin({
    key: new PluginKey("hoardPaste"),
    props: {
      clipboardParser: clipboardParser(schema),
      transformPastedHTML(html) {
        failed = false;
        try {
          const cleaned = cleanPastedHtml(html);
          imageInHtml = cleaned.image;
          return cleaned.html;
        } catch {
          failed = true;
          return "";
        }
      },
      clipboardTextParser(text, _context, plain) {
        imageInHtml = false;
        failed = false;
        try {
          return textSlice(text, plain, schema);
        } catch {
          failed = true;
          return Slice.empty;
        }
      },
      // ProseMirror opens every pasted slice as far as it goes once the parser is done, which would join a
      // heading pasted as Markdown into the line at the cursor. Text keeps the depths textOpen gives it.
      transformPasted(slice, _view, asText) {
        return asText ? textOpen(slice.content) : slice;
      },
      handlePaste(view, event, slice) {
        const data = event.clipboardData;
        const onlyImages = data !== null && data.getData("text/plain") === "" && data.getData("text/html") === "" && [...data.files].some((f) => f.type.startsWith("image/"));
        if (onlyImages) {
          line("image");
          return true;
        }
        let fits = false;
        try {
          fits = !failed && pasteFits(view, slice);
          // Text the check refuses as Markdown goes in as typed, when that fits.
          if (!fits && !failed && data !== null && data.getData("text/html") === "") {
            const plain = plainSlice(data.getData("text/plain"), schema);
            if (pasteFits(view, plain)) {
              view.dispatch(view.state.tr.replaceSelection(plain).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
              line(null);
              return true;
            }
          }
        } catch {
          fits = false;
        }
        failed = false;
        if (!fits) {
          imageInHtml = false;
          line("too_much");
          return true;
        }
        // Each paste replaces the last one's line. The editor keeps this one through the paste's own update.
        line(imageInHtml ? "image" : null);
        imageInHtml = false;
        return false;
      },
    },
  });
}

/** The editor's rules on this side, before every other extension's, so a paste past its bounds is refused before anything else reads it. */
export const HoardEditor = Extension.create<{ onPasteLine: (which: PasteLine | null) => void }>({
  name: "hoardEditor",
  priority: 1_100,
  addOptions() {
    return { onPasteLine: () => undefined };
  },
  addProseMirrorPlugins() {
    return [tidyPlugin(), boundsPlugin(), pastePlugin((which) => this.options.onPasteLine(which), this.editor.schema)];
  },
});
