import { createElement, Fragment, type ReactNode } from "react";
import { parseInline, type Inline } from "#core/client/markdown.ts";

/**
 * Inline Markdown as React elements: `**bold**`, `*italic*`, and with the
 * journal option line breaks and https links. raccoon-core's parser makes a
 * tree, never HTML, and this turns the tree into elements, so nothing in
 * the text can become markup. Core caps emphasis nesting
 * (MAX_EMPHASIS_DEPTH), so text of any length renders without overflowing
 * the stack. Written with createElement rather than JSX, so Node runs it,
 * and its test, by stripping types alone.
 *
 * The `code` case below exists for the typecheck alone: core makes code
 * spans only with its guide option, which this never passes. Children go
 * to createElement as one array, never spread, since a long text's tree can
 * be wider than the most arguments a call takes.
 */
export function inlineMarkdown(text: string, options: { journal?: boolean } = {}): ReactNode {
  return createElement(Fragment, null, parseInline(text, options).map(render));
}

function render(node: Inline, key: number): ReactNode {
  switch (node.kind) {
    case "text":
      return node.text;
    case "bold":
      return createElement("strong", { key }, node.children.map(render));
    case "italic":
      return createElement("em", { key }, node.children.map(render));
    case "break":
      return createElement("br", { key });
    case "link":
      return createElement("a", { key, href: node.href, rel: "noopener noreferrer", target: "_blank" }, node.children.map(render));
    case "code":
      return createElement("code", { key }, node.text);
    default:
      // A kind added by a later core tag fails the typecheck here, rather
      // than rendering as nothing and dropping the reader's text.
      return node satisfies never;
  }
}
