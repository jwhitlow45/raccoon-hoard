import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MAX_EMPHASIS_DEPTH } from "#core/client/markdown.ts";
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

test("text nested past any stack renders without throwing, at most core's nesting cap deep", () => {
  // 20,001 characters that would nest 4,001 levels deep without core's cap.
  const deep = "* ** ".repeat(2000) + "x" + " ** *".repeat(2000);
  assert.equal(deep.length, 20_001);
  for (const journal of [false, true]) {
    let depth = 0;
    let deepest = 0;
    for (const tag of html(deep, journal).matchAll(/<(\/?)(?:em|strong)>/g)) {
      depth += tag[1] ? -1 : 1;
      deepest = Math.max(deepest, depth);
    }
    assert.ok(deepest > 0 && deepest <= MAX_EMPHASIS_DEPTH, `nested ${deepest} deep`);
  }
});

test("long text still renders as Markdown", () => {
  const long = "**a**" + " ".repeat(10_000);
  assert.equal(html(long), "<strong>a</strong>" + " ".repeat(10_000));
});

test("text whose tree is wider than a call's arguments still renders", () => {
  // Each root and each emphasis holds more children than a function call can take as arguments.
  const wide = "**x** ".repeat(70_000);
  assert.equal(html(wide), "<strong>x</strong> ".repeat(70_000));
  const lines = "x\n".repeat(140_000);
  assert.equal(html(lines, true), "x<br/>".repeat(140_000));
  const inside = "*" + "a **b** ".repeat(70_000) + "*";
  assert.ok(html(inside).startsWith("<em>a <strong>b</strong> a <strong>b</strong>"));
});
