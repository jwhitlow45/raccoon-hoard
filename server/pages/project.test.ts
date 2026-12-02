import assert from "node:assert/strict";
import { test } from "node:test";
import { PREVIEW_EXCERPT_MAX } from "#shared/pages.ts";
import { excerptOf } from "./project.ts";

/**
 * A preview's excerpt (docs/design/m3-pages.md, section 5.8): the body's
 * first 280 characters as plain text, mentions by their stored text, with
 * "…" when more follows.
 */

const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const text = (t: string) => ({ type: "text", text: t });

test("an excerpt reads blocks apart, mentions by their stored text and line breaks as spaces, each run of space as one", () => {
  const body = {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 2 }, content: [text("Saltmere")] },
      paragraph(text("Met  "), { type: "pageMention", attrs: { link: "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f", text: "Mira Vell" } }, { type: "hardBreak" }, text("\tthere.")),
      { type: "bulletList", content: [{ type: "listItem", content: [paragraph(text("One"))] }, { type: "listItem", content: [paragraph(text("Two"))] }] },
      { type: "horizontalRule" },
      paragraph(),
    ],
  };
  assert.equal(excerptOf(body), "Saltmere Met Mira Vell there. One Two");
  assert.equal(excerptOf({ type: "doc", content: [paragraph()] }), "");
  assert.equal(excerptOf(null), "");
});

test("an excerpt keeps 280 code points, never half a pair, and says more follows, however long the body or its spaces", () => {
  const astral = "\u{1D400}";
  const long = excerptOf({ type: "doc", content: [paragraph(text(astral.repeat(400)))] });
  assert.equal([...long].length, PREVIEW_EXCERPT_MAX + 1);
  assert.ok(long.endsWith(`${astral}…`) && long.isWellFormed());
  assert.equal(excerptOf({ type: "doc", content: [paragraph(text("x".repeat(PREVIEW_EXCERPT_MAX)))] }), "x".repeat(PREVIEW_EXCERPT_MAX), "exactly 280 needs no ellipsis");
  // Spaces that collapse never cut the excerpt short.
  const spaced = excerptOf({ type: "doc", content: Array.from({ length: 200 }, (_, i) => paragraph(text(`${" ".repeat(20)}w${i}`))) });
  assert.equal([...spaced].length, PREVIEW_EXCERPT_MAX + 1);
  assert.ok(spaced.startsWith("w0 w1 w2"));
});
