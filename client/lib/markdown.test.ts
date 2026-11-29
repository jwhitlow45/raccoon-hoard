import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { inlineMarkdown } from "./markdown.ts";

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
