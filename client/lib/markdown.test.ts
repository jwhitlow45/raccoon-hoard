import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { inlineMarkdown, MARKDOWN_MAX_LENGTH } from "./markdown.ts";

const html = (text: string, journal = false) => renderToStaticMarkup(inlineMarkdown(text, { journal }));

test("bold and italic become elements", () => {
  assert.equal(html("Before you share, use **Preview as** on *any* page."), "Before you share, use <strong>Preview as</strong> on <em>any</em> page.");
});

test("markup in the text stays text", () => {
  assert.equal(html('<img src=x onerror="alert(1)"> **<b>**'), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt; <strong>&lt;b&gt;</strong>");
});

test("a journal's https link opens apart from the app, and any other address stays as its text", () => {
  assert.equal(html("[map](https://example.com/map)", true), '<a href="https://example.com/map" rel="noopener noreferrer" target="_blank">map</a>');
  assert.equal(html("[x](javascript:alert(1))", true), "[x](javascript:alert(1))");
  assert.equal(html("[map](https://example.com/map)"), "[map](https://example.com/map)", "links only with the journal option");
});

test("text nested past any stack renders as plain text, without throwing", () => {
  // 20,001 characters that core's parser nests 4,001 levels deep.
  const deep = "* ** ".repeat(2000) + "x" + " ** *".repeat(2000);
  assert.equal(deep.length, 20_001);
  assert.equal(html(deep), deep);
  assert.equal(html(deep, true), deep);
});

test("Markdown renders up to the cap, and plain text past it", () => {
  const atCap = "**a**" + " ".repeat(MARKDOWN_MAX_LENGTH - 5);
  assert.equal(html(atCap), "<strong>a</strong>" + " ".repeat(MARKDOWN_MAX_LENGTH - 5));
  assert.equal(html(atCap + " "), "**a**" + " ".repeat(MARKDOWN_MAX_LENGTH - 4));
});

test("the same nesting, cut to fit under the cap, still renders as Markdown", () => {
  const n = Math.floor((MARKDOWN_MAX_LENGTH - 1) / 10);
  assert.match(html("* ** ".repeat(n) + "x" + " ** *".repeat(n)), /^<em> <strong> <em>/);
});
