import fc from "fast-check";

/*
 * Editor documents for property tests: every node and mark of the schema,
 * nested down to the depth a body allows, with the text, handles, images
 * and attributes a body holds. They stay inside the schema, so a test
 * mutates them to step outside it.
 */

export type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; marks?: Array<{ type: string; attrs?: Record<string, unknown> }>; text?: string };

export const CHARS = ["a", "Z", " ", "\t", "é", "é", "\u{1F600}", "ß", "א", "東", "'", "’", "*", "<", "&", " ", " "];
export const textString = fc.array(fc.constantFrom(...CHARS), { minLength: 1, maxLength: 12 }).map((parts) => parts.join(""));
export const HREFS = ["https://example.com/", "https://example.com/a?b=c#d", "mailto:mira@example.com", "https://xn--caf-dma.example/"];
/**
 * A link handle, a UUID version 4 in lower case, from a few, so a body holds
 * some twice: a page link's and a mention's from pools of their own, as no
 * handle is both (M4C3-ASTRA-11).
 */
export const linkHandle = fc.constantFrom("5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f", "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b", "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f");
export const mentionHandle = fc.constantFrom("6c1f8f3d-2e4b-4d9f-8a32-8b7c6d5e4f30", "1f7a2b3c-4d5e-4f6a-9b7c-8d9e0f1a2b3c", "d2e3f4a5-b6c7-4d8e-8f9a-1b2c3d4e5f6a");
export const mark = fc.oneof(fc.constant({ type: "bold" }), fc.constant({ type: "italic" }), fc.constantFrom(...HREFS).map((href) => ({ type: "link", attrs: { href } })), linkHandle.map((link) => ({ type: "pageLink", attrs: { link } })));
// A page link excludes an outside link and another page link, so a text holds one of them at most.
export const marks = fc.uniqueArray(mark, { maxLength: 3, selector: (m) => (m.type === "pageLink" ? "link" : m.type) });
export const textNode: fc.Arbitrary<Json> = fc.tuple(textString, marks).map(([text, m]) => (m.length > 0 ? { type: "text", text, marks: m } : { type: "text", text }));
export const mentionText = fc.array(fc.constantFrom(...CHARS.filter((c) => c !== "\t")), { minLength: 1, maxLength: 12 }).map((parts) => parts.join(""));
export const mention: fc.Arbitrary<Json> = fc.tuple(mentionHandle, mentionText, fc.uniqueArray(fc.constantFrom({ type: "bold" }, { type: "italic" }), { maxLength: 2, selector: (m) => m.type })).map(([link, text, m]) => ({ type: "pageMention", attrs: { link, text }, ...(m.length > 0 ? { marks: m } : {}) }));
export const inline = fc.array(fc.oneof({ weight: 6, arbitrary: textNode }, { weight: 1, arbitrary: fc.constant<Json>({ type: "hardBreak" }) }, { weight: 1, arbitrary: mention }), { maxLength: 6 });
export const paragraph = inline.map((content): Json => (content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" }));
/** An image's ID, a UUID version 4 in lower case, from a few, so a body holds one image twice now and then. */
export const imageId = fc.constantFrom("9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", "1b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e");
/** Descriptions, a ZWJ emoji, a ZWNJ and a stray U+200B among them, which pass (D-261208-123). */
export const ALT_CHARS = ["a", " ", "é", "\u{1F600}", "\u{1F468}\u200D\u{1F469}", "\u200C", "\u200B", "א", "東", "<", "&"];
export const alt = fc.array(fc.constantFrom(...ALT_CHARS), { maxLength: 12 }).map((parts) => parts.join(""));
export const image: fc.Arbitrary<Json> = fc.tuple(imageId, fc.option(alt, { nil: undefined })).map(([asset, a]) => ({ type: "image", attrs: a === undefined ? { asset } : { asset, alt: a } }));
export const heading = fc.tuple(fc.constantFrom(1, 2, 3), inline).map(([level, content]): Json => ({ type: "heading", attrs: { level }, ...(content.length > 0 ? { content } : {}) }));

/** Blocks nested at most `depth` more levels, so a document stays inside its 20 levels. */
export function blocks(depth: number): fc.Arbitrary<Json[]> {
  const leaf = fc.oneof(paragraph, heading, fc.constant<Json>({ type: "horizontalRule" }), image);
  if (depth <= 0) return fc.array(leaf, { minLength: 1, maxLength: 3 });
  const inner = blocks(depth - 2);
  const item = (type: "listItem" | "taskItem") =>
    fc.tuple(paragraph, fc.array(fc.oneof(leaf, fc.constant(null)), { maxLength: 2 }), fc.boolean(), depth >= 4 ? fc.option(inner, { nil: undefined }) : fc.constant(undefined)).map(([first, rest, checked, nested]): Json => ({
      type,
      ...(type === "taskItem" ? { attrs: { checked } } : {}),
      content: [first, ...(rest.filter((r) => r !== null) as Json[]), ...(nested ?? [])],
    }));
  const cell = fc.tuple(fc.constantFrom("tableCell", "tableHeader"), fc.array(paragraph, { minLength: 1, maxLength: 2 }), fc.option(fc.integer({ min: 20, max: 2_000 }), { nil: undefined })).map(
    ([type, content, width]): Json => ({ type, ...(width === undefined ? {} : { attrs: { colspan: 1, rowspan: 1, colwidth: [width] } }), content }),
  );
  const table = fc.integer({ min: 1, max: 4 }).chain((cols) => fc.array(fc.array(cell, { minLength: cols, maxLength: cols }).map((content): Json => ({ type: "tableRow", content })), { minLength: 1, maxLength: 4 }).map((content): Json => ({ type: "table", content })));
  const container = fc.oneof(
    inner.map((content): Json => ({ type: "blockquote", content })),
    fc.array(item("listItem"), { minLength: 1, maxLength: 3 }).map((content): Json => ({ type: "bulletList", content })),
    fc.tuple(fc.integer({ min: 0, max: 100_000 }), fc.array(item("listItem"), { minLength: 1, maxLength: 3 })).map(([start, content]): Json => ({ type: "orderedList", attrs: { start }, content })),
    fc.array(item("taskItem"), { minLength: 1, maxLength: 3 }).map((content): Json => ({ type: "taskList", content })),
    table,
  );
  return fc.array(fc.oneof({ weight: 3, arbitrary: leaf }, { weight: 2, arbitrary: container }), { minLength: 1, maxLength: 4 });
}

/** A run of blockquotes and lists around a paragraph, down to the deepest level a body allows. */
export const deepChain = fc.array(fc.constantFrom("blockquote", "bulletList", "taskList"), { minLength: 1, maxLength: 9 }).map((kinds): Json => {
  let node: Json = { type: "paragraph", content: [{ type: "text", text: "deep" }] };
  for (const kind of kinds) {
    if (kind === "blockquote") node = { type: "blockquote", content: [node] };
    else if (kind === "bulletList") node = { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph" }, node] }] };
    else node = { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [{ type: "paragraph" }, node] }] };
  }
  return node;
});

/** Documents of every node, kept small enough to check thousands, and some reaching the depth bound. */
export const documents = fc.tuple(blocks(6), fc.option(deepChain, { nil: undefined })).map(([content, deep]): Json => ({ type: "doc", content: deep === undefined ? content : [...content, deep] }));
