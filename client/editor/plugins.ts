import { combineTransactionSteps, Extension, getChangedRanges } from "@tiptap/core";
import { DOMParser, Fragment, Slice, type Mark, type Node as ProseMirrorNode, type Schema } from "@tiptap/pm/model";
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { dropPoint, ReplaceAroundStep, ReplaceStep } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { BODY_MAX_DEPTH, BODY_MAX_IMAGES, checkDocument } from "#shared/editor/check.ts";
import { TABLE_MAX_COLUMNS, TABLE_MAX_ROWS } from "#shared/editor/extensions.ts";
import { outsideHref } from "#shared/editor/links.ts";
import { bodyText, markdownBlocks } from "#shared/editor/markdown.ts";
import { cleanPastedHtml } from "#shared/editor/pastedHtml.ts";
import { EDITOR_WORDS } from "../lib/editorWords.ts";
import type { ImageSource } from "../lib/imageAdds.ts";
import { checkImageFile, PickError } from "../lib/imageUpload.ts";
import { IMAGE_WORDS } from "../lib/imageWords.ts";
import { SECRET_WORDS } from "../lib/secretWords.ts";
import { wordEnds } from "./composing.ts";
import { imagesIn, placeAt, placeAtCursor, type AddingPlace } from "./imageAdding.ts";
import { PastedImages, takeMarkers, type PastedPlace } from "./pastedImages.ts";
import { joinLinks, typedInLink } from "./linkRange.ts";
import type { ShownTarget } from "./linkView.ts";
import { CHECKING, deadMentionsAsText, refusedWords, renewLinks } from "./secrets.ts";
import { typeOver } from "./typeOver.ts";

/*
 * What the editor does on this side beyond the schema
 * (docs/design/m3-pages.md, sections 5.4 and 5.5): it keeps the body
 * inside what `checkDocument()` takes as it is typed, pasted or dropped, so
 * autosave never meets a body it cannot send, and it reads pasted text as
 * Markdown and pasted HTML through ProseMirror's own parser. Pictures
 * pasted or dropped, as files or in HTML, are added as images
 * (docs/design/m4b-images.md, section 5.6).
 */

/** The most images one paste or drop adds (section 5.6). */
export const PASTE_MAX_IMAGES = 10;

/** An image to add, where it goes, its description, and whether its description field takes the focus once it is placed. */
export type ImageToAdd = { place: AddingPlace; source: ImageSource; alt: string; focus: boolean };

/** What the image steps read and dispatch through: an editor's view, or a test's stand-in. */
export type ViewLike = Pick<EditorView, "state" | "dispatch">;

/** What a paste or a drop of pictures needs of the editor: the paste's markers, and its adds. */
export type EditorImages = {
  pasted: PastedImages;
  /** Dispatches `tr` with the adding states of `images` at their places, which are in `tr`'s document, then sends them. */
  add(view: ViewLike, tr: Transaction, images: readonly ImageToAdd[]): void;
  /** How many images are on their way, which a body's 100 count. */
  pending(): number;
  online(): boolean;
  /** Whether the server adds an image from its address, so a pasted outside picture is fetched rather than dropped (section 5.5). */
  fetches(): boolean;
};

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

/** The inline nodes that hold no mark: the shared document keeps marks on text alone (D-261225-27). */
const MARKLESS = new Set(["pageMention", "hardBreak"]);

/**
 * Text and links as the check takes them, after every change: half
 * characters made whole, control characters but tab gone, each link in
 * its stored form, a link that may not open turned back into text, and a
 * mention or a line break left with no mark, so **Bold** over a line
 * bolds its text and never the name in it, and a page link over a line
 * break stays on the text either side (D-261225-27). Typing, IME input, a
 * paste, a drop, a mark from the bar and TipTap's own autolink all pass
 * through it, since a mark's step counts as a change of its range.
 */
export function tidyPlugin(): Plugin {
  return new Plugin({
    key: new PluginKey("hoardTidy"),
    appendTransaction(transactions, _old, state) {
      if (!transactions.some((tr) => tr.docChanged)) return null;
      const fixes: Array<{ from: number; to: number; node: ProseMirrorNode | null }> = [];
      for (const { node: block, pos } of touchedTextblocks(transactions, state)) {
        block.forEach((child, offset) => {
          const at = pos + 1 + offset;
          const marks = MARKLESS.has(child.type.name) ? (child.marks.length > 0 ? [] : null) : fixedMarks(child.marks, state.schema);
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
 * (M3C-OPUS-13): `pasteFits()` and the save then run `checkDocument()`,
 * which takes only a table that lays out whole.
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
    // A secret's blocks stand at the depth a body's do, as its own body stores them (docs/design/m4-audiences.md, section 5.9).
    const inner = depth === 1 && node.type.name === "secret" ? depth : depth + 1;
    node.forEach((child) => visit(child, inner));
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

/**
 * Reads pasted HTML. Headings 4 to 6 from a word processor become heading
 * 3, since the schema stops at 3 (section 5.4), and a page link copied as
 * several texts comes in as one (`joinLinks()`).
 */
function clipboardParser(schema: Schema, links: DropLinks | null): DOMParser {
  const base = DOMParser.fromSchema(schema);
  const deeper = ["h4", "h5", "h6"].map((tag) => ({ tag, node: "heading", attrs: { level: 3 } }));
  const parser = new DOMParser(schema, [...base.rules, ...deeper]);
  if (links === null) return parser;
  const parse = parser.parseSlice.bind(parser);
  parser.parseSlice = (dom, options) => joinLinks(parse(dom, options), (handle) => links.pageOf(handle));
  return parser;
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
 * `checkDocument()`, a DM's secrets and all (docs/design/m4-audiences.md,
 * section 5.9), so a paste never lands a body the check refuses, whatever
 * its marks, its tables or its slice data built (M3C-ASTRA-04, M3C-OPUS-3).
 * A plugin that refuses the paste, as the bounds do, refuses it here too.
 */
export function pasteFits(view: ViewLike, slice: Slice, pending: number): boolean {
  return fits(view, view.state.tr.replaceSelection(slice).setMeta("paste", true), 0, pending);
}

/**
 * Whether a transaction leaves a body autosave can send, as `pasteFits()`
 * asks, with `adding` more images still to come and the `pending` ones on
 * their way counted against the body's 100, so no paste or drop, of
 * pictures or of copies kept by their IDs, takes the body past them
 * (docs/design/m4b-images.md, section 5.6, M4B3-ASTRA-03).
 */
function fits(view: ViewLike, tr: Transaction, adding: number, pending: number): boolean {
  // Applied only to be checked, so the rule for secrets says nothing of a step it refuses here (B2-FABLE-11). The mark
  // goes after, since a paste that fits dispatches this same transaction.
  const { state, transactions } = view.state.applyTransaction(tr.setMeta(CHECKING, true));
  tr.setMeta(CHECKING, false);
  return transactions.length > 0 && checkDocument(state.doc.toJSON()).ok && imagesIn(state.doc) + pending + adding <= BODY_MAX_IMAGES;
}

/**
 * Why a paste that does not fit is refused, in the line the page shows: a
 * paste over a selection that holds a secret would take it away, and one
 * over a selection that starts or ends in one would take text from both
 * sides of its edge, which the rule for secrets refuses, and says so as
 * typing over one does (client/editor/secrets.ts), rather than calling the
 * paste too much (B2-FABLE-11).
 */
function pasteRefused(tr: Transaction): string {
  return refusedWords(tr) ?? EDITOR_WORDS.tooMuch;
}

/** The image files of a paste or a drop, SVG included, which the check before sending refuses with words. */
function imageFiles(files: FileList | null | undefined): File[] {
  return files ? [...files].filter((f) => f.type.startsWith("image/")) : [];
}

/**
 * A pasted picture's source as the editor adds it, or null for one that is
 * dropped: an address elsewhere while the server fetches none, or no
 * picture. Nothing in the paste is requested here: the server fetches an
 * address once the paste's transaction landed (section 5.6).
 */
function addable(place: PastedPlace, fetches: boolean): ImageSource | null {
  switch (place.source.kind) {
    case "copy":
      return { kind: "copy", campaign: place.source.campaign, id: place.source.id };
    case "data":
      return { kind: "data", image: place.source.image };
    case "address":
      return fetches ? { kind: "address", address: place.source.address } : null;
    case "none":
      return null;
  }
}

/**
 * Files pasted or dropped as images (section 5.6): at most 10, each
 * checked before it is sent, at one place, none while offline, and none
 * when they would take the body past 100 images. Says its words in the
 * status line through `note`, null clearing it.
 */
export function addFiles(view: ViewLike, images: EditorImages, files: readonly File[], place: AddingPlace, note: (words: string | null) => void): void {
  if (!images.online()) return note(IMAGE_WORDS.offlinePaste);
  let words: string | null = files.length > PASTE_MAX_IMAGES ? IMAGE_WORDS.firstTen : null;
  const sent: File[] = [];
  for (const file of files.slice(0, PASTE_MAX_IMAGES)) {
    try {
      checkImageFile(file);
      sent.push(file);
    } catch (err) {
      if (!(err instanceof PickError)) throw err;
      words = err.message;
    }
  }
  if (sent.length > 0 && imagesIn(view.state.doc) + images.pending() + sent.length > BODY_MAX_IMAGES) return note(EDITOR_WORDS.tooMuch);
  images.add(
    view,
    view.state.tr,
    sent.map((file) => ({ place, source: { kind: "file", file }, alt: "", focus: false })),
  );
  note(words);
}

/**
 * A paste's or a drop's one transaction once its slice went in, with
 * pictures in it (section 5.6): each marker taken out where it stood, the
 * other plugins' filters and `checkDocument()` run on the document it leaves,
 * the images on their way counted, then dispatched once with the adding
 * states of the pictures to add at their places, and only then sent, so a
 * paste the bounds refuse sends nothing. Answers false when `tr` held no
 * marker, so the editor pastes as it always did.
 */
export function addPasted(view: ViewLike, images: EditorImages, tr: Transaction, note: (words: string | null) => void): boolean {
  const places = takeMarkers(tr, (asset) => images.pasted.source(asset));
  if (places.length === 0) return false;
  return sendAdds(view, images, tr, places, note);
}

/** The pictures of `places` added with `tr`, which they stand in: at most 10, none offline, and words for any dropped. */
function sendAdds(view: ViewLike, images: EditorImages, tr: Transaction, places: readonly PastedPlace[], note: (words: string | null) => void): boolean {
  const fetches = images.fetches();
  const kept = places.flatMap((place) => {
    const source = addable(place, fetches);
    return source === null ? [] : [{ place: { pos: place.pos }, source, alt: place.alt, focus: false }];
  });
  let words: string | null = kept.length < places.length ? IMAGE_WORDS.someDropped : null;
  let adds: ImageToAdd[] = kept;
  if (adds.length > 0 && !images.online()) {
    adds = [];
    words = IMAGE_WORDS.offlinePaste;
  } else if (adds.length > PASTE_MAX_IMAGES) {
    adds = adds.slice(0, PASTE_MAX_IMAGES);
    words = IMAGE_WORDS.firstTen;
  }
  // A paste of pictures alone that adds none changes nothing, so the line stays whole (M4B3-OPUS-05).
  if (adds.length === 0 && !tr.docChanged) {
    note(words);
    return true;
  }
  if (!fits(view, tr, adds.length, images.pending())) {
    note(pasteRefused(tr));
    return true;
  }
  images.add(view, tr, adds);
  note(words);
  return true;
}

/**
 * The image nodes of a slice that holds pictures and nothing else, in
 * order, or null: each of its blocks an image or an empty paragraph, the
 * only paragraph that holds no text, since an image is a block. A table,
 * a list, a quote or any other container keeps its shape through the
 * paste, its pictures added where they stand, rather than its images
 * taken out of it (M4B3-ASTRA-06).
 */
function picturesOnly(slice: Slice): ProseMirrorNode[] | null {
  const found: ProseMirrorNode[] = [];
  let other = false;
  slice.content.forEach((node) => {
    if (node.type.name === "image") found.push(node);
    else if (node.type.name !== "paragraph" || node.content.size > 0) other = true;
  });
  return other || found.length === 0 ? null : found;
}

/**
 * A paste of pictures and nothing else, as one copied from a web page:
 * they go where pasted files go, after the line that holds the cursor, in
 * order, and the line is not split (M4B3-OPUS-05). Hoard's copies kept by
 * their IDs go in at once, and the rest are added there.
 */
export function addPictures(view: ViewLike, images: EditorImages, pictures: readonly ProseMirrorNode[], note: (words: string | null) => void): boolean {
  const tr = view.state.tr.scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste");
  let at = placeAtCursor(view.state).pos;
  const places: PastedPlace[] = [];
  for (const node of pictures) {
    if (!PastedImages.isMarker(node.attrs.asset)) {
      tr.insert(at, node);
      at += node.nodeSize;
    } else places.push({ pos: at, source: images.pasted.source(node.attrs.asset) ?? { kind: "none" }, alt: String(node.attrs.alt ?? "") });
  }
  return sendAdds(view, images, tr, places, note);
}

/**
 * A paste can leave a block with no text selected, an image or a divider,
 * the paste's own last block or one already after where it landed, and the
 * next key would replace it. So the cursor goes to the next line of text
 * after it (D-261212-5, M4B4-FABLE-2). With no line of text after it, an
 * empty line goes after it, with the cursor in it, as an image added on an
 * empty line keeps the line below it (D-261211-25, M4B3-FABLE-16).
 */
function cursorAfterPasted(state: EditorState): Transaction | null {
  const { selection } = state;
  if (!(selection instanceof NodeSelection) || !selection.node.isBlock || !selection.node.isLeaf) return null;
  const next = Selection.findFrom(state.doc.resolve(selection.to), 1, true);
  if (next !== null) return state.tr.setSelection(next);
  const paragraph = state.schema.nodes.paragraph!;
  const $to = state.doc.resolve(selection.to);
  const index = $to.index();
  if (!$to.parent.canReplaceWith(index, index, paragraph)) return null;
  const tr = state.tr.insert(selection.to, paragraph.create());
  return tr.setSelection(TextSelection.create(tr.doc, selection.to + 1));
}

/** What a drop that copies needs of the page's links: each link's target as the editor knows it, and a way to make a new link to it. */
export type DropLinks = {
  pageOf(handle: string): string | null;
  resolve(handle: string): ShownTarget | null;
  made(handle: string, pageId: string, target: ShownTarget | null): void;
  storedText(handle: string, text: string): string;
};

/**
 * A slice a drop copies within the page, with a new handle for each link,
 * each named with its target as the editor knows it, so the next save
 * sends it in `newLinks` as a paste's (docs/design/m4-audiences.md, As
 * built of milestone 4c's commit 2). A copy that kept its handles would
 * hold one handle twice, which shares one row, so its sentence and, inside
 * a secret, its audience would follow whichever copy the save met first. A
 * link whose target the editor cannot name stays the dead link it was. The
 * same slice when it holds no link.
 */
export function renewDropped(slice: Slice, links: DropLinks, schema: Schema, fresh: () => string = () => crypto.randomUUID()): Slice {
  if (slice.size === 0) return slice;
  const json = slice.toJSON() as { content: unknown[]; openStart?: number; openEnd?: number };
  const renewed = new Map<string, string>();
  // A mention the editor cannot name a target for drops as text, since its new handle would hold the save.
  const content = deadMentionsAsText(renewLinks(json.content, renewed, fresh), renewed, (old) => links.pageOf(old) !== null, (old, text) => links.storedText(old, text));
  if (renewed.size === 0) return slice;
  for (const [old, handle] of renewed) {
    const pageId = links.pageOf(old);
    if (pageId !== null) links.made(handle, pageId, links.resolve(old));
  }
  return Slice.fromJSON(schema, { ...json, content });
}

/**
 * Drops a slice at the point under the pointer, as ProseMirror's own drop
 * does: at the nearest point the slice fits, with the dropped content
 * selected, a single selectable node as a node. For a copy whose handles
 * `renewDropped()` renewed, which ProseMirror's drop would put in unchanged.
 */
function dropAt(view: EditorView, event: DragEvent, slice: Slice): boolean {
  const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (at === null) return true;
  const insert = dropPoint(view.state.doc, at.pos, slice) ?? at.pos;
  const tr = view.state.tr;
  const node = slice.openStart === 0 && slice.openEnd === 0 && slice.content.childCount === 1 ? slice.content.firstChild : null;
  const before = tr.doc;
  if (node !== null) tr.replaceRangeWith(insert, insert, node);
  else tr.replaceRange(insert, insert, slice);
  if (tr.doc.eq(before)) return true;
  const $pos = tr.doc.resolve(insert);
  if (node !== null && NodeSelection.isSelectable(node) && $pos.nodeAfter?.sameMarkup(node)) {
    tr.setSelection(new NodeSelection($pos));
  } else {
    let end = tr.mapping.map(insert);
    tr.mapping.maps[tr.mapping.maps.length - 1]?.forEach((_from, _to, _newFrom, newTo) => (end = newTo));
    tr.setSelection(TextSelection.between($pos, tr.doc.resolve(end)));
  }
  view.focus();
  view.dispatch(tr.scrollIntoView().setMeta("uiEvent", "drop"));
  return true;
}

/**
 * Paste (section 5.4): HTML cut to what the schema reads
 * (shared/editor/pastedHtml.ts says why), then through ProseMirror's
 * parser into the schema, text without HTML as Markdown, Ctrl+Shift+V as
 * plain paragraphs, and a paste past the page's bounds refused whole with
 * a line. Image files, and pictures in HTML, are added as images at their
 * places (docs/design/m4b-images.md, section 5.6), and a drop does the
 * same at the drop point. A drop that copies within the page renews its
 * links' handles (`renewDropped()`).
 */
export function pastePlugin(note: (words: string | null) => void, schema: Schema, images: EditorImages | null, links: DropLinks | null = null): Plugin {
  // Set when reading the clipboard threw: the paste then puts nothing in, with words, and the browser's own paste,
  // which would take the clipboard's HTML as it is, never runs, since ProseMirror stops it only once it has a slice.
  let failed = false;
  return new Plugin({
    key: new PluginKey("hoardPaste"),
    // Only a paste that put the cursor somewhere: one that adds pictures after the line leaves the selection where it was.
    appendTransaction: (transactions, _old, state) => (transactions.some((tr) => tr.getMeta("paste") === true && tr.selectionSet) ? cursorAfterPasted(state) : null),
    props: {
      clipboardParser: clipboardParser(schema, links),
      transformPastedHTML(html) {
        failed = false;
        // A paste's markers are its own, made as its HTML is parsed next.
        images?.pasted.begin();
        try {
          return cleanPastedHtml(html).html;
        } catch {
          failed = true;
          return "";
        }
      },
      clipboardTextParser(text, _context, plain) {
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
        const files = imageFiles(data?.files);
        // Image files with no text or with no HTML count as files (D-261211-24): a file copied in Finder carries its name
        // as text and no HTML, a browser's Copy image the reverse, while a word processor's picture comes with both.
        if (images !== null && files.length > 0 && (data?.getData("text/plain") === "" || data?.getData("text/html") === "")) {
          failed = false;
          addFiles(view, images, files, placeAtCursor(view.state), note);
          return true;
        }
        if (!failed && images !== null) {
          try {
            const pictures = picturesOnly(slice);
            if (pictures !== null) return addPictures(view, images, pictures, note);
            const tr = view.state.tr.replaceSelection(slice).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste");
            if (addPasted(view, images, tr, note)) return true;
          } catch {
            failed = true;
          }
        }
        const pending = images?.pending() ?? 0;
        let fits = false;
        try {
          fits = !failed && pasteFits(view, slice, pending);
          // Text the check refuses as Markdown goes in as typed, when that fits.
          if (!fits && !failed && data !== null && data.getData("text/html") === "") {
            const plain = plainSlice(data.getData("text/plain"), schema);
            if (pasteFits(view, plain, pending)) {
              view.dispatch(view.state.tr.replaceSelection(plain).scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
              note(null);
              return true;
            }
          }
        } catch {
          fits = false;
        }
        failed = false;
        if (!fits) {
          note(pasteRefused(view.state.tr.replaceSelection(slice)));
          return true;
        }
        // Each paste replaces the last one's line. The editor keeps this one through the paste's own update.
        note(null);
        return false;
      },
      // A drop of image files adds them at the drop point, and dropped HTML with pictures adds them where they stood. A
      // drag within the page moves its own nodes, images included, as ProseMirror does.
      handleDrop(view, event, slice, moved) {
        // A drag that copies a secret would hold its ID twice, which the editor's rule for secrets refuses
        // (client/editor/secrets.ts): the drop does nothing, rather than say the paste is too much. One of text over a
        // secret's edge says why, as the drag that moves such text does by that rule.
        if (!moved && holdsSecret(slice)) {
          if (startsOrEndsInSecret(slice)) note(SECRET_WORDS.acrossEdge);
          return true;
        }
        if (moved) return false;
        // A copy goes in with new handles, so it drops here rather than as ProseMirror's own drop, which keeps them.
        const copy = links === null ? slice : renewDropped(slice, links, schema);
        if (images === null) return copy === slice ? false : dropAt(view, event, copy);
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
        const files = imageFiles(event.dataTransfer?.files);
        if (files.length > 0) {
          if (at !== null) addFiles(view, images, files, placeAt(view.state.doc, at.pos, schema.nodes.image!), note);
          return true;
        }
        if (at === null || copy.size === 0) return false;
        try {
          const pos = dropPoint(view.state.doc, at.pos, copy) ?? at.pos;
          const tr = view.state.tr.replaceRange(pos, pos, copy).scrollIntoView().setMeta("uiEvent", "drop");
          if (addPasted(view, images, tr, note)) return true;
          // Nothing to add, as a drag copy of an image or Hoard's copies from another tab: it drops once the body fits,
          // the images on their way counted (M4B3-OPUS-04).
          if (fits(view, tr, 0, images.pending())) return copy === slice ? false : dropAt(view, event, copy);
          note(EDITOR_WORDS.tooMuch);
          return true;
        } catch {
          note(EDITOR_WORDS.tooMuch);
          return true;
        }
      },
    },
  });
}

/** Whether a slice holds a part of a secret, as one of text over a secret's edge does at its start or its end. */
function startsOrEndsInSecret({ content, openStart, openEnd }: Slice): boolean {
  return (openStart > 0 && content.firstChild?.type.name === "secret") || (openEnd > 0 && content.lastChild?.type.name === "secret");
}

/** Whether a slice holds a secret at its top, as a drag of a selection across one does. */
function holdsSecret(slice: Slice): boolean {
  let found = false;
  slice.content.forEach((node) => {
    if (node.type.name === "secret") found = true;
  });
  return found;
}

/** The editor's rules on this side, before every other extension's, so a paste past its bounds is refused before anything else reads it. */
export const HoardEditor = Extension.create<{ onNote: (words: string | null) => void; images: EditorImages | null; links: DropLinks | null }>({
  name: "hoardEditor",
  priority: 1_100,
  addOptions() {
    return { onNote: () => undefined, images: null, links: null };
  },
  addProseMirrorPlugins() {
    return [tidyPlugin(), boundsPlugin(), pastePlugin((words) => this.options.onNote(words), this.editor.schema, this.options.images, this.options.links)];
  },
});

/** Typing beside a name in a link (`typedInLink()`) and over text that touches one (`typeOver()`), and the end of each composed word (`wordEnds()`), after every other extension's rules, so Markdown typed there still counts. */
export const TypedInLink = Extension.create({
  name: "typedInLink",
  priority: 1,
  addProseMirrorPlugins: () => [typedInLink(), typeOver(), wordEnds()],
});
