import { parseMarkdown, type Block, type Inline } from "#core/client/markdown.ts";
import { wellFormed } from "../wellFormed.ts";
import { LIST_START_MAX } from "./extensions.ts";
import { outsideHref } from "./links.ts";

/*
 * Text pasted without HTML, read as Markdown (docs/design/m3-pages.md,
 * section 5.4, D-261202-14): core's `parseMarkdown()` with its `journal`
 * option builds a tree, never HTML, and this turns the tree into the
 * editor's nodes. Headings, lists, quotes, a pipe table, bold, italic,
 * `https:` links and line breaks come through, a list item starting `[ ]`
 * or `[x]` becomes a checklist item, and anything outside that subset
 * stays as typed, as core leaves it. A candidate for raccoon-core later
 * (section 10).
 */

/** A node in the editor's JSON. */
export type JsonNode = { type: string; attrs?: Record<string, unknown>; content?: JsonNode[]; marks?: JsonMark[]; text?: string };
type JsonMark = { type: string; attrs?: Record<string, unknown> };

/** Text a body may hold: half characters made whole, and control characters but tab gone. */
export function bodyText(text: string): string {
  return wellFormed(text).replace(/[\x00-\x08\x0A-\x1F\x7F-\x9F]/g, "");
}

/**
 * The marks with one more, unless one of its type is already there: the
 * schema allows one mark of a type on a text node, so `**a *b **c***` bolds
 * `c` once, and a link inside a link keeps the outer one (M3C-ASTRA-04).
 */
function withMark(marks: readonly JsonMark[], mark: JsonMark): readonly JsonMark[] {
  return marks.some((m) => m.type === mark.type) ? marks : [...marks, mark];
}

/** The inline nodes of core's tree, each text node carrying the marks around it. */
function inlineNodes(content: readonly Inline[], marks: readonly JsonMark[] = []): JsonNode[] {
  const out: JsonNode[] = [];
  for (const node of content) {
    switch (node.kind) {
      case "text":
      case "code": {
        const text = bodyText(node.text);
        if (text !== "") out.push(marks.length > 0 ? { type: "text", text, marks: [...marks] } : { type: "text", text });
        break;
      }
      case "bold":
        out.push(...inlineNodes(node.children, withMark(marks, { type: "bold" })));
        break;
      case "italic":
        out.push(...inlineNodes(node.children, withMark(marks, { type: "italic" })));
        break;
      case "break":
        out.push({ type: "hardBreak" });
        break;
      case "link": {
        const href = outsideHref(node.href);
        out.push(...inlineNodes(node.children, href === null ? marks : withMark(marks, { type: "link", attrs: { href } })));
        break;
      }
      default:
        // A kind a later core tag adds fails the typecheck here rather than dropping the pasted text.
        node satisfies never;
    }
  }
  return out;
}

function paragraph(content: readonly Inline[]): JsonNode {
  const inline = inlineNodes(content);
  return inline.length > 0 ? { type: "paragraph", content: inline } : { type: "paragraph" };
}

/** `[ ] ` or `[x] ` at the start of an item, which makes it a checklist item. */
const CHECKBOX = /^\[( |x|X)\] /;

/** Whether an item starts with a checkbox, and the item without it. */
function checkbox(item: readonly Inline[]): { checked: boolean; rest: Inline[] } | null {
  const first = item[0];
  if (first?.kind !== "text") return null;
  const m = CHECKBOX.exec(first.text);
  if (!m) return null;
  const text = first.text.slice(m[0].length);
  return { checked: m[1] !== " ", rest: text === "" ? item.slice(1) : [{ kind: "text", text }, ...item.slice(1)] };
}

/** A list's items as runs: checklist items in a checklist, the rest in a bulleted or numbered list, in their order. */
function lists(block: Extract<Block, { kind: "list" }>): JsonNode[] {
  const out: JsonNode[] = [];
  let run: { task: boolean; items: JsonNode[] } | null = null;
  const close = () => {
    if (!run) return;
    if (run.task) out.push({ type: "taskList", content: run.items });
    else if (block.start === undefined) out.push({ type: "bulletList", content: run.items });
    else out.push({ type: "orderedList", attrs: { start: Math.min(Math.max(block.start, 0), LIST_START_MAX) }, content: run.items });
    run = null;
  };
  for (const item of block.items) {
    const task = checkbox(item);
    if (!run || run.task !== (task !== null)) {
      close();
      run = { task: task !== null, items: [] };
    }
    run.items.push(task ? { type: "taskItem", attrs: { checked: task.checked }, content: [paragraph(task.rest)] } : { type: "listItem", content: [paragraph(item)] });
  }
  close();
  return out;
}

function blocks(list: readonly Block[]): JsonNode[] {
  const out: JsonNode[] = [];
  for (const block of list) {
    switch (block.kind) {
      case "heading": {
        const inline = inlineNodes(block.content);
        out.push({ type: "heading", attrs: { level: block.level }, ...(inline.length > 0 ? { content: inline } : {}) });
        break;
      }
      case "paragraph":
        out.push(paragraph(block.content));
        break;
      case "list":
        out.push(...lists(block));
        break;
      case "table": {
        const row = (cells: readonly Inline[][], type: "tableHeader" | "tableCell"): JsonNode => ({ type: "tableRow", content: cells.map((c) => ({ type, content: [paragraph(c)] })) });
        out.push({ type: "table", content: [row(block.header, "tableHeader"), ...block.rows.map((r) => row(r, "tableCell"))] });
        break;
      }
      case "quote": {
        const inner = blocks(block.blocks);
        out.push({ type: "blockquote", content: inner.length > 0 ? inner : [{ type: "paragraph" }] });
        break;
      }
      case "image":
        // Only core's guide option makes images, which a paste never sets.
        break;
      default:
        block satisfies never;
    }
  }
  return out;
}

/** Pasted text as the editor's blocks, read as Markdown. Empty text gives none. */
export function markdownBlocks(text: string): JsonNode[] {
  return blocks(parseMarkdown(text.replace(/\r\n?/g, "\n"), { journal: true }));
}
