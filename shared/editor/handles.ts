/*
 * The links in a body (docs/design/m3-pages.md, sections 1 and 5.7): each
 * mention and page link holds a handle, the `id` of a `page_links` row of
 * the page that holds it, never a page's ID. The save's link sync, its
 * sentences, and turning a refused link into plain text all read a body's
 * links from here, in document order. A body here has passed
 * `checkBody()`, so this reads it as given, but never throws on one that
 * has not.
 */

/** A link's place in its block: its handle, whether a mention or a page link holds it, and its words as UTF-16 offsets into the block's text. */
export type BlockLink = { handle: string; kind: "mention" | "pageLink"; from: number; to: number };

/**
 * A block of text that holds a link, a paragraph or a heading, wherever it
 * sits: in a list item, a check item, a quote or a table cell. Its text
 * reads each mention as its stored text and each line break as a space,
 * as Linked from shows it, and its links are in the order they start.
 */
export type LinkBlock = { text: string; links: BlockLink[] };

type Json = { type?: unknown; attrs?: unknown; content?: unknown; marks?: unknown; text?: unknown };

/** How deep `unlinkHandles()` rewrites. The check holds a body to 20 levels, so this only keeps a malformed one from recursing far. */
const MAX_DEPTH = 32;

function asNode(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

function attr(node: Json, name: string): unknown {
  const attrs = asNode(node.attrs) as Record<string, unknown> | null;
  return attrs !== null && Object.hasOwn(attrs, name) ? attrs[name] : undefined;
}

function children(node: Json): Json[] {
  return Array.isArray(node.content) ? node.content.flatMap((child) => asNode(child) ?? []) : [];
}

/** The handle of a node's page link mark, or null. */
function pageLinkOf(node: Json): string | null {
  if (!Array.isArray(node.marks)) return null;
  for (const mark of node.marks) {
    const m = asNode(mark);
    if (m?.type === "pageLink") {
      const handle = attr(m, "link");
      if (typeof handle === "string") return handle;
    }
  }
  return null;
}

/**
 * The text and links of one block's inline content. A page link over
 * several text nodes in a row is one link. A mention or a line break in it
 * holds no mark (D-261225-27), so the link goes on over it to more text of
 * the same handle, and ends at its last such text.
 */
function readBlock(inline: readonly Json[]): LinkBlock {
  let text = "";
  const links: BlockLink[] = [];
  let open: BlockLink | null = null;
  for (const node of inline) {
    const start = text.length;
    if (node.type === "text") text += typeof node.text === "string" ? node.text : "";
    else if (node.type === "pageMention") text += typeof attr(node, "text") === "string" ? (attr(node, "text") as string) : "";
    else if (node.type === "hardBreak") text += " ";
    const marked = pageLinkOf(node);
    if (open !== null && marked !== open.handle && (marked !== null || node.type === "text")) open = null;
    if (marked !== null) {
      if (open === null) {
        open = { handle: marked, kind: "pageLink", from: start, to: text.length };
        links.push(open);
      } else {
        open.to = text.length;
      }
    }
    const mentioned = node.type === "pageMention" ? attr(node, "link") : undefined;
    if (typeof mentioned === "string") links.push({ handle: mentioned, kind: "mention", from: start, to: text.length });
  }
  links.sort((a, b) => a.from - b.from);
  return { text, links };
}

/**
 * Every block of a body that holds a link, in document order. The walk
 * keeps its own stack, so a deep body never recurses. `look` runs at each
 * node, for an edit's clock on the server (ruling 77).
 */
export function linkBlocks(doc: unknown, look?: () => void): LinkBlock[] {
  const root = asNode(doc);
  if (root === null) return [];
  const blocks: LinkBlock[] = [];
  const stack: Json[] = [root];
  while (stack.length > 0) {
    look?.();
    const node = stack.pop()!;
    if (node.type === "paragraph" || node.type === "heading") {
      const block = readBlock(children(node));
      if (block.links.length > 0) blocks.push(block);
      continue;
    }
    const inner = children(node);
    for (let i = inner.length - 1; i >= 0; i--) stack.push(inner[i]!);
  }
  return blocks;
}

/** The distinct handles a body holds, in the order they first appear. */
export function bodyHandles(doc: unknown): string[] {
  const seen = new Set<string>();
  for (const block of linkBlocks(doc)) for (const link of block.links) seen.add(link.handle);
  return [...seen];
}

/**
 * A body whose words hold one page link each: of two on the same words, as
 * a body stored before one took the other's place can hold them, the first
 * stays: every reader has followed it, and a save named no page for the
 * second. The schema refuses two, so the editor's first content, the
 * device's copies and each save's check pass here first.
 */
export function firstPageLinks<T>(node: T): T {
  const { marks, content } = (asNode(node) ?? {}) as Json;
  let out = node;
  if (Array.isArray(marks)) {
    const first = marks.findIndex((m) => asNode(m)?.type === "pageLink");
    const kept = marks.filter((m, i) => i <= first || asNode(m)?.type !== "pageLink");
    if (kept.length < marks.length) out = { ...out, marks: kept };
  }
  if (Array.isArray(content)) {
    const inner = content.map((child: unknown) => firstPageLinks(child));
    if (inner.some((child, i) => child !== content[i])) out = { ...out, content: inner };
  }
  return out;
}

/** Whether a handle of the document names a mention and a page link both, which no save takes (`MIXED_HANDLE` in check.ts). */
export function mixedHandles(doc: unknown): boolean {
  const kinds = new Map<string, BlockLink["kind"]>();
  for (const block of linkBlocks(doc)) {
    for (const link of block.links) {
      if ((kinds.get(link.handle) ?? link.kind) !== link.kind) return true;
      kinds.set(link.handle, link.kind);
    }
  }
  return false;
}

/**
 * The handles of `handles` a mention of the body holds. No client turns a
 * refused mention into text, since its label is the server's
 * (docs/design/m4-audiences.md, section 5.11, D-261206-46), so a refusal
 * that names one waits for the writer, while a refused page link, whose
 * text was typed, still becomes text.
 */
export function mentionHandles(doc: unknown, handles: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  for (const block of linkBlocks(doc)) for (const link of block.links) if (link.kind === "mention" && handles.has(link.handle)) found.add(link.handle);
  return found;
}

/**
 * The body with the links of `handles` turned into plain text, as the
 * editor and a background send do when the save route answers
 * `400 link_refused` (section 5.7): each such mention becomes its stored
 * text, keeping its other marks, and each such page link loses its mark,
 * keeping its words. `words` names each link turned, in document order
 * and once each, for the line that says so. Text nodes the change leaves
 * side by side with the same marks join again in `checkBody()`'s
 * canonical form.
 */
export function unlinkHandles(doc: unknown, handles: ReadonlySet<string>): { doc: unknown; words: string[] } {
  const words: string[] = [];
  const said = new Set<string>();
  const say = (handle: string, text: string) => {
    if (said.has(handle) || text === "") return;
    said.add(handle);
    words.push(text);
  };
  for (const block of linkBlocks(doc)) for (const link of block.links) if (handles.has(link.handle)) say(link.handle, block.text.slice(link.from, link.to));

  const rewrite = (node: Json, depth: number): Json => {
    if (node.type === "pageMention" && typeof attr(node, "link") === "string" && handles.has(attr(node, "link") as string)) {
      const text = typeof attr(node, "text") === "string" ? (attr(node, "text") as string) : "";
      const marks = Array.isArray(node.marks) ? node.marks.filter((m) => asNode(m)?.type !== "pageLink" || !handles.has(String(attr(asNode(m)!, "link")))) : [];
      return marks.length > 0 ? { type: "text", text, marks } : { type: "text", text };
    }
    let out: Json = node;
    if (Array.isArray(node.marks)) {
      const marks = node.marks.filter((m) => {
        const mark = asNode(m);
        return !(mark?.type === "pageLink" && handles.has(String(attr(mark, "link"))));
      });
      if (marks.length !== node.marks.length) {
        out = { ...node, marks };
        if (marks.length === 0) delete out.marks;
      }
    }
    if (Array.isArray(node.content) && depth < MAX_DEPTH) {
      const content = node.content.map((child) => {
        const c = asNode(child);
        return c === null ? child : rewrite(c, depth + 1);
      });
      // A mention with no text left would be an empty text node, which the schema refuses.
      out = { ...out, content: content.filter((c) => asNode(c)?.type !== "text" || (asNode(c)!.text as string) !== "") };
    }
    return out;
  };
  const root = asNode(doc);
  return { doc: root === null ? doc : rewrite(root, 0), words };
}
