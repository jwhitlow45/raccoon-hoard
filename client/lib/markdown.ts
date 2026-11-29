import { createElement, Fragment, type ReactNode } from "react";
import { parseInline, type Inline } from "#core/client/markdown.ts";

/**
 * Past this many characters, text renders as plain text and is never parsed.
 * raccoon-core's parser nests emphasis to any depth, so a long run of
 * markers builds a tree deep enough that rendering it overflows the stack,
 * as does any reader that recurses through it, such as core's inlineText or
 * headingSlug. 4,000 is the most user text RaccoonVTT takes in one block
 * (journalBlockChars in its shared/limits.ts), and text that long nests at
 * most about 800 levels, well inside every stack. The cap goes when core
 * bounds the nesting itself.
 */
export const MARKDOWN_MAX_LENGTH = 4000;

/**
 * Inline Markdown as React elements: `**bold**`, `*italic*`, and with the
 * journal option line breaks and https links. raccoon-core's parser makes a
 * tree, never HTML, and this turns the tree into elements, so nothing in
 * the text can become markup. Text over MARKDOWN_MAX_LENGTH stays the
 * string it is, never flattened from a tree. Written with createElement
 * rather than JSX, so Node runs it, and its test, by stripping types alone.
 *
 * The `code` case below exists for the typecheck alone: core makes code
 * spans only with its guide option, which this never passes.
 */
export function inlineMarkdown(text: string, options: { journal?: boolean } = {}): ReactNode {
  if (text.length > MARKDOWN_MAX_LENGTH) return createElement(Fragment, null, text);
  return createElement(Fragment, null, ...parseInline(text, options).map(render));
}

function render(node: Inline, key: number): ReactNode {
  switch (node.kind) {
    case "text":
      return node.text;
    case "bold":
      return createElement("strong", { key }, ...node.children.map(render));
    case "italic":
      return createElement("em", { key }, ...node.children.map(render));
    case "break":
      return createElement("br", { key });
    case "link":
      return createElement("a", { key, href: node.href, rel: "noopener noreferrer", target: "_blank" }, ...node.children.map(render));
    case "code":
      return createElement("code", { key }, node.text);
    default:
      // A kind added by a later core tag fails the typecheck here, rather
      // than rendering as nothing and dropping the reader's text.
      return node satisfies never;
  }
}
