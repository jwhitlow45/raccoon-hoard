import { createElement, Fragment, type MouseEvent, type ReactNode } from "react";
import { outsideHref } from "#shared/editor/links.ts";
import type { PageImage } from "#shared/images.ts";
import type { LinkMap, LinkTarget, PageSecret } from "#shared/pages.ts";
import { previewQuery } from "../lib/imageAddress.ts";
import { navigate } from "../lib/navigation.ts";
import { pagePath } from "../lib/router.ts";
import { markOf } from "../lib/pageWords.ts";
import { BodyImage } from "./bodyImage.ts";
import { MentionCover } from "./coverAvatar.ts";
import { markIconElement } from "./markIcons.ts";
import { secretBox } from "./secretBox.ts";
import { SECRET_WORDS, secretLabel, type SecretLabel } from "../lib/secretWords.ts";

/*
 * A page's body drawn as the editor draws it, without TipTap
 * (docs/design/m3-pages.md, section 5.4, D-261202-35): before the editor's
 * chunk arrives, and in its place when it fails to load. Each node and mark
 * of commit 3's schema becomes the elements the editor's DOM holds for it,
 * table and checklist node views included, and client/body.css gives them
 * the editor's look, so the page reads the same with or without the
 * editor. The body passed the server's check, so this reads it as given,
 * but every element is chosen here and every attribute read into what it
 * may be: a node or mark this does not know draws nothing, and a link that
 * may not open draws as text. A mention or a page link draws as the
 * editor's views of them do (client/editor/pageLinks.ts): a link to its
 * target with its Status mark when the page's link map names it among the
 * body's, else its stored text with nothing to click (section 5.7). A
 * mention also draws its page's cover before the name, while a page link
 * stays words in its sentence (docs/design/m4b-covers.md, section 5.3,
 * D-261211-111). An image draws as the editor's image does for a
 * reader, sized from the page's facts, with the preview's viewer in its
 * address while the tab previews (docs/design/m4b-images.md, section
 * 5.3).
 */

/** Every node type this draws, which are the schema's (`bodyElements.test.ts` holds them to it). */
export const DRAWN_NODES = ["doc", "paragraph", "text", "hardBreak", "heading", "blockquote", "bulletList", "orderedList", "listItem", "taskList", "taskItem", "horizontalRule", "table", "tableRow", "tableHeader", "tableCell", "pageMention", "image", "secret"] as const;

/** The marks, outermost first, in the order ProseMirror nests them: the schema's order, since TipTap's link has the higher priority. */
export const MARK_ORDER = ["link", "bold", "italic", "pageLink"] as const;

/** TipTap's table view gives a column with no width of its own this many pixels toward the table's least width. */
const CELL_MIN_WIDTH = 25;

/** How deep nodes are drawn. The check holds a body to 20 levels, so this only keeps a malformed one from recursing far. */
const MAX_DEPTH = 32;

type Json = { type?: unknown; attrs?: unknown; content?: unknown; marks?: unknown; text?: unknown };
type MarkName = (typeof MARK_ORDER)[number];
/** A mark as it draws: an outside link's address, or a page link's handle. */
type Mark = { type: MarkName; href: string | null; handle?: string };

/**
 * How a body's links, images and secrets draw: the targets its reader may
 * read, their pages' paths in the app, its images' facts, and each
 * secret's audience as the page's answer names it to its reader, with the
 * label's row PageBody.tsx draws for it, or its words alone.
 */
export type BodyLinks = { links: LinkMap; campaignId: string; images?: readonly PageImage[]; secrets?: readonly PageSecret[]; secretHead?: (label: SecretLabel) => ReactNode };

/**
 * The links of the body being drawn. Drawing is synchronous, so the one
 * call of `bodyElements()` that sets it is the only one reading it.
 */
let drawing: BodyLinks | null = null;

/** A body link's target, from the map's `body` entries alone, so a body mark naming a field's handle reads as dead text (OPUS-24). */
function targetOf(handle: unknown): LinkTarget | null {
  if (drawing === null || typeof handle !== "string" || !Object.hasOwn(drawing.links, handle)) return null;
  const target = drawing.links[handle]!;
  return target.part === "body" ? target : null;
}

/** A page's path in the app. */
function pathOf(pageId: string): string {
  return pagePath(drawing?.campaignId ?? "", pageId);
}

/** Opens a link's page in the app, unless a modifier key or another button asks the browser to. */
function opens(path: string) {
  return (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(path);
    window.scrollTo(0, 0);
  };
}

/** A target's name with its Status mark, as the editor's views draw it: the name, the icon, and the mark in words for a screen reader. */
function markedParts(target: LinkTarget): ReactNode[] {
  const mark = markOf(target.type, target.status);
  const name = createElement("span", { key: "name", className: "hoard-link-name" }, target.title);
  if (mark === null) return [name];
  return [name, createElement(Fragment, { key: "icon" }, markIconElement(mark, 14)), createElement("span", { key: "words", className: "hoard-sr" }, `, ${mark}`)];
}

/**
 * A mention: its target's title as a link when the reader may read it,
 * else its stored text. Its own span names the target, as the editor's
 * copy does, and holds its stored text, a name every reader of the page
 * may read, which a copy of it carries in place of the title drawn
 * (`copyStored()`, docs/design/m4-audiences.md, section 5.11, M4C3-OPUS-8).
 */
function mention(node: Json, key: string): ReactNode {
  const target = targetOf(attrOf(node, "link"));
  const raw = attrOf(node, "text");
  const text = typeof raw === "string" ? raw : "";
  const inner =
    target === null
      ? text
      : createElement(
          "a",
          { className: "hoard-mention-link", href: pathOf(target.pageId), "data-hoard-page": target.pageId, "data-mark": markOf(target.type, target.status) ?? undefined, onClick: opens(pathOf(target.pageId)) },
          // The page's cover before its name, as the editor's view draws it (docs/design/m4b-covers.md, section 5.3).
          ...(target.cover === null ? [] : [createElement(MentionCover, { key: "cover", campaignId: drawing?.campaignId ?? "", type: target.type, cover: target.cover })]),
          ...markedParts(target),
        );
  return createElement("span", { key, className: "hoard-mention", "data-type": "pageMention", "data-hoard-page": target?.pageId, "data-text": text }, inner);
}

/** The elements a copy leaves out: words for a screen reader, as a Status mark's ", dead", and a link's Status icon. A link's mark attribute goes too. */
const NOT_COPIED = ".hoard-sr, .hoard-link-mark";

/** Elements that stand apart from the next one as blocks in a copy's plain text. */
const BLOCKS = new Set(["P", "H1", "H2", "H3", "LI", "BLOCKQUOTE", "TR", "UL", "OL", "TABLE", "HR", "DIV"]);

/**
 * A copy from a body drawn without the editor, as its `copy` event
 * handler (docs/design/m4-audiences.md, section 5.11, M4C3-OPUS-8): the
 * selection's HTML and plain text, each mention as its stored text in its
 * own span naming its target, as the editor's own copy holds it, and none
 * of the words drawn for a screen reader. The title drawn for a live
 * target can be a real name only this reader reads, and a Status in words
 * a value only they read, which a paste the editor cannot name would turn
 * into text every reader reads.
 */
export function copyStored(event: { currentTarget: Element; clipboardData: DataTransfer; preventDefault(): void }): void {
  const selection = event.currentTarget.ownerDocument.getSelection();
  if (selection === null || selection.isCollapsed) return;
  const holder = event.currentTarget.ownerDocument.createElement("div");
  for (let i = 0; i < selection.rangeCount; i++) {
    const range = selection.getRangeAt(i);
    if (range.intersectsNode(event.currentTarget)) holder.append(range.cloneContents());
  }
  for (const gone of Array.from(holder.querySelectorAll(NOT_COPIED))) gone.remove();
  for (const marked of Array.from(holder.querySelectorAll("[data-mark]"))) marked.removeAttribute("data-mark");
  for (const span of Array.from(holder.querySelectorAll('span[data-type="pageMention"]'))) span.replaceChildren(span.getAttribute("data-text") ?? "");
  // Read out as XHTML, each element naming its namespace, which an HTML paste ignores.
  const serializer = new XMLSerializer();
  const html = Array.from(holder.childNodes, (node) => serializer.serializeToString(node).replaceAll(' xmlns="http://www.w3.org/1999/xhtml"', "")).join("");
  event.clipboardData.setData("text/html", html);
  event.clipboardData.setData("text/plain", plainText(holder));
  event.preventDefault();
}

/** A copied fragment's words, a blank line between blocks and a line break for each hard break, as the editor's plain copy reads. */
function plainText(root: Node): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      parts.push(node.textContent ?? "");
      return;
    }
    const tag = node.nodeType === 1 ? (node as Element).tagName : "";
    if (tag === "BR") {
      parts.push("\n");
      return;
    }
    const block = BLOCKS.has(tag);
    if (block) parts.push("\n\n");
    node.childNodes.forEach(walk);
    if (block) parts.push("\n\n");
  };
  walk(root);
  return parts.join("").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "");
}
/** An inline node with its marks, and whether it ends a page link's run, where the link's Status mark draws, as in the editor. */
type Inline = { node: Json; marks: Mark[]; endsLink?: boolean };

function asNode(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

function childrenOf(node: Json): Json[] {
  return Array.isArray(node.content) ? node.content.flatMap((child) => asNode(child) ?? []) : [];
}

function attrOf(node: Json, name: string): unknown {
  const attrs = asNode(node.attrs) as Record<string, unknown> | null;
  return attrs !== null && Object.hasOwn(attrs, name) ? attrs[name] : undefined;
}

/** A whole number from `min` up, else null. */
function wholeFrom(value: unknown, min: number): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min ? value : null;
}

/** The elements of a body: its blocks, or nothing when it is no document. */
export function bodyElements(body: unknown, links: BodyLinks | null = null): ReactNode[] {
  const doc = asNode(body);
  if (doc?.type !== "doc") return [];
  drawing = links;
  try {
    return blocks(childrenOf(doc), 1);
  } finally {
    drawing = null;
  }
}

function blocks(nodes: Json[], depth: number): ReactNode[] {
  return depth > MAX_DEPTH ? [] : nodes.map((node, key) => block(node, key, depth));
}

function block(node: Json, key: number, depth: number): ReactNode {
  const inner = () => blocks(childrenOf(node), depth + 1);
  switch (node.type) {
    case "paragraph":
      return createElement("p", { key }, textblock(childrenOf(node)));
    case "heading": {
      const level = attrOf(node, "level");
      return createElement(level === 2 ? "h2" : level === 3 ? "h3" : "h1", { key }, textblock(childrenOf(node)));
    }
    case "blockquote":
      return createElement("blockquote", { key }, inner());
    case "bulletList":
      return createElement("ul", { key }, inner());
    case "orderedList": {
      // TipTap writes `start` only when the list does not start at 1.
      const start = wholeFrom(attrOf(node, "start"), 0);
      return createElement("ol", { key, start: start === 1 ? undefined : (start ?? undefined) }, inner());
    }
    case "listItem":
      return createElement("li", { key }, inner());
    case "taskList":
      return createElement("ul", { key, "data-type": "taskList" }, inner());
    case "taskItem": {
      // TipTap's checklist view: a label holding the box, then the item's blocks. Here the box only shows its state.
      const checked = attrOf(node, "checked") === true;
      const label = `Task item checkbox for ${textOf(node, 0) || "empty task item"}`;
      return createElement(
        "li",
        { key, "data-checked": String(checked) },
        createElement("label", null, createElement("input", { type: "checkbox", checked, disabled: true, "aria-label": label })),
        createElement("div", null, inner()),
      );
    }
    case "horizontalRule":
      return createElement("hr", { key });
    case "table":
      return table(node, key, depth);
    case "image":
      return image(node, key);
    case "secret":
      return secret(node, key, depth);
    default:
      return null;
  }
}

/**
 * A secret in its frame with its label, as the editor's view draws it for
 * a reader (client/editor/secretNode.tsx), or its blocks alone where its
 * reader reads it as the party does (docs/design/m4-audiences.md, section
 * 5.9, D-261206-21). Only a DM's document holds one at the top level, and
 * a secret's blocks stand at the depth a body's do.
 */
function secret(node: Json, key: number, depth: number): ReactNode {
  const id = attrOf(node, "id");
  const facts = typeof id === "string" ? drawing?.secrets?.find((s) => s.id === id) : undefined;
  const label = secretLabel(facts);
  const inner = blocks(childrenOf(node), depth);
  if (label === null) return createElement("div", { key, className: "hoard-secret hoard-secret-plain" }, inner);
  const head = drawing?.secretHead?.(label) ?? createElement("p", null, label.words);
  // The blocks stand in an element of their own, as the editor's view holds them in TipTap's, so both space them alike.
  return createElement("div", { key, className: "hoard-secret", role: "group", "aria-label": `${SECRET_WORDS.secret}: ${label.words}`, style: secretBox(label) }, createElement(Fragment, { key: "head" }, head), createElement("div", { key: "blocks", className: "hoard-secret-content" }, ...inner));
}

/** An image, from the page's facts of it, or nothing when its ID is no string or no campaign is known. */
function image(node: Json, key: number): ReactNode {
  const id = attrOf(node, "asset");
  const alt = attrOf(node, "alt");
  if (typeof id !== "string" || drawing === null) return null;
  const facts = drawing.images?.find((i) => i.id === id) ?? null;
  return createElement(BodyImage, { key, campaignId: drawing.campaignId, id, alt: typeof alt === "string" ? alt : "", facts, preview: previewQuery(drawing.campaignId) });
}

/** A node's text, all of it, as ProseMirror's `textContent` reads it, where a hard break adds nothing. */
function textOf(node: Json, depth: number): string {
  if (node.type === "text") return typeof node.text === "string" ? node.text : "";
  return depth > MAX_DEPTH ? "" : childrenOf(node).map((child) => textOf(child, depth + 1)).join("");
}

/**
 * A table as TipTap's table view draws it: a wrapper that scrolls, and
 * the table's columns from its first row, each as wide as its cell's
 * stored width, the table as wide as all of them when each has one and at
 * least that wide when not.
 */
function table(node: Json, key: number, depth: number): ReactNode {
  const rows = childrenOf(node).filter((row) => row.type === "tableRow");
  const widths: Array<number | null> = [];
  for (const cell of rows[0] ? childrenOf(rows[0]) : []) {
    const colwidth = attrOf(cell, "colwidth");
    const span = wholeFrom(attrOf(cell, "colspan"), 1) ?? 1;
    for (let i = 0; i < span; i++) widths.push(Array.isArray(colwidth) ? (wholeFrom(colwidth[i], 1) ?? null) : null);
  }
  const total = widths.reduce<number>((sum, width) => sum + (width ?? CELL_MIN_WIDTH), 0);
  const fixed = widths.every((width) => width !== null);
  return createElement(
    "div",
    { key, className: "tableWrapper" },
    createElement(
      "table",
      { style: fixed ? { width: `${total}px` } : { minWidth: `${total}px` } },
      createElement(
        "colgroup",
        null,
        widths.map((width, i) => createElement("col", { key: i, style: width === null ? { minWidth: `${CELL_MIN_WIDTH}px` } : { width: `${Math.max(width, CELL_MIN_WIDTH)}px` } })),
      ),
      createElement(
        "tbody",
        null,
        rows.map((row, i) =>
          createElement(
            "tr",
            { key: i },
            childrenOf(row).map((cell, j) => {
              if (cell.type !== "tableHeader" && cell.type !== "tableCell") return null;
              const spans = { colSpan: wholeFrom(attrOf(cell, "colspan"), 1) ?? 1, rowSpan: wholeFrom(attrOf(cell, "rowspan"), 1) ?? 1 };
              return createElement(cell.type === "tableHeader" ? "th" : "td", { key: j, ...spans }, blocks(childrenOf(cell), depth + 3));
            }),
          ),
        ),
      ),
    ),
  );
}

/** A node's marks this draws, outermost first. A link that may not open is no mark. */
function marksOf(node: Json): Mark[] {
  const marks: Mark[] = [];
  for (const value of Array.isArray(node.marks) ? node.marks : []) {
    const mark = asNode(value);
    const type = MARK_ORDER.find((name) => name === mark?.type);
    if (!mark || !type || marks.some((m) => m.type === type)) continue;
    if (type === "pageLink") {
      const handle = attrOf(mark, "link");
      if (typeof handle === "string") marks.push({ type, href: null, handle });
      continue;
    }
    if (type !== "link") {
      marks.push({ type, href: null });
      continue;
    }
    const raw = attrOf(mark, "href");
    const href = typeof raw === "string" ? outsideHref(raw) : null;
    if (href !== null && href === raw) marks.push({ type, href });
  }
  return marks.sort((a, b) => MARK_ORDER.indexOf(a.type) - MARK_ORDER.indexOf(b.type));
}

/**
 * A textblock's inline content, with each run of marks it shares opened
 * once, as ProseMirror's serializer nests them, and the line break
 * ProseMirror adds after the last when it is no text, so an empty line or
 * a closing hard break keeps its height.
 */
function textblock(nodes: Json[]): ReactNode[] {
  const items: Inline[] = nodes.flatMap((node) =>
    (node.type === "text" && typeof node.text === "string" && node.text !== "") || node.type === "hardBreak" || node.type === "pageMention" ? [{ node, marks: marksOf(node) }] : [],
  );
  const handleOf = (item: Inline | undefined) => item?.marks.find((m) => m.type === "pageLink")?.handle;
  items.forEach((item, i) => {
    const handle = handleOf(item);
    if (handle !== undefined && handleOf(items[i + 1]) !== handle) item.endsLink = true;
  });
  const out = nested(items, 0, "");
  if (items.at(-1)?.node.type !== "text") out.push(createElement("br", { key: "end" }));
  return out;
}

function nested(items: Inline[], depth: number, prefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < items.length; ) {
    const mark = items[i]!.marks[depth];
    const key = `${prefix}${i}`;
    if (!mark) {
      const { node } = items[i]!;
      out.push(node.type === "text" ? (node.text as string) : node.type === "pageMention" ? mention(node, key) : createElement("br", { key }));
      i++;
      continue;
    }
    let end = i + 1;
    while (end < items.length && items[end]!.marks[depth]?.type === mark.type && items[end]!.marks[depth]?.href === mark.href && items[end]!.marks[depth]?.handle === mark.handle) end++;
    const inner = nested(items.slice(i, end), depth + 1, `${key}.`);
    if (mark.type === "pageLink") {
      // Drawn as the editor draws it: the mark's span, each text in it a link of its own when the reader may read
      // the target (the editor's decorations), and the Status mark inside the span after the link's last words,
      // where the editor's widget lands. The mark is the innermost, so `inner` holds one leaf for each item.
      const target = targetOf(mark.handle);
      let children = inner;
      if (target !== null) {
        const status = markOf(target.type, target.status);
        const href = pathOf(target.pageId);
        children = inner.map((leaf, k) => (items[i + k]!.node.type === "text" ? createElement("a", { key: `${key}.${k}a`, className: "hoard-page-link", href, "data-hoard-page": target.pageId, "data-mark": status ?? undefined, onClick: opens(href) }, leaf) : leaf));
        if (status !== null && items[end - 1]?.endsLink === true) children.push(createElement("span", { key: `${key}.mark`, className: "hoard-link-mark" }, markIconElement(status, 14), createElement("span", { className: "hoard-sr" }, `, ${status}`)));
      }
      out.push(createElement("span", { key, "data-type": "pageLink", "data-hoard-page": target?.pageId }, children));
      i = end;
      continue;
    }
    out.push(
      mark.type === "link"
        ? createElement("a", { key, href: mark.href, target: "_blank", rel: "noopener noreferrer" }, inner)
        : createElement(mark.type === "bold" ? "strong" : "em", { key }, inner),
    );
    i = end;
  }
  return out;
}
