import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { BODY_MAX_DEPTH, BODY_MAX_IMAGES, checkBody } from "./check.ts";
import { markdownBlocks } from "./markdown.ts";

/*
 * The editor schema over generated documents (docs/design/m3-pages.md,
 * section 12's Editor schema row, docs/development.md's Property tests):
 * documents inside the schema pass and round-trip through the canonical
 * form, which passes again unchanged, adjacent text with the same marks
 * included, every mutation outside it is refused, and nothing makes the
 * check throw. Pasted Markdown yields only schema content.
 */

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; marks?: Array<{ type: string; attrs?: Record<string, unknown> }>; text?: string };

const CHARS = ["a", "Z", " ", "\t", "é", "é", "\u{1F600}", "ß", "א", "東", "'", "’", "*", "<", "&", " ", " "];
const textString = fc.array(fc.constantFrom(...CHARS), { minLength: 1, maxLength: 12 }).map((parts) => parts.join(""));
const HREFS = ["https://example.com/", "https://example.com/a?b=c#d", "mailto:mira@example.com", "https://xn--caf-dma.example/"];
/**
 * A link handle, a UUID version 4 in lower case, from a few, so a body holds
 * some twice: a page link's and a mention's from pools of their own, as no
 * handle is both (M4C3-ASTRA-11).
 */
const linkHandle = fc.constantFrom("5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f", "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b", "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f");
const mentionHandle = fc.constantFrom("6c1f8f3d-2e4b-4d9f-8a32-8b7c6d5e4f30", "1f7a2b3c-4d5e-4f6a-9b7c-8d9e0f1a2b3c", "d2e3f4a5-b6c7-4d8e-8f9a-1b2c3d4e5f6a");
const mark = fc.oneof(fc.constant({ type: "bold" }), fc.constant({ type: "italic" }), fc.constantFrom(...HREFS).map((href) => ({ type: "link", attrs: { href } })), linkHandle.map((link) => ({ type: "pageLink", attrs: { link } })));
// A page link excludes an outside link, so a text holds one of the two at most.
const marks = fc.uniqueArray(mark, { maxLength: 3, selector: (m) => (m.type === "pageLink" ? "link" : m.type) });
const textNode: fc.Arbitrary<Json> = fc.tuple(textString, marks).map(([text, m]) => (m.length > 0 ? { type: "text", text, marks: m } : { type: "text", text }));
const mentionText = fc.array(fc.constantFrom(...CHARS.filter((c) => c !== "\t")), { minLength: 1, maxLength: 12 }).map((parts) => parts.join(""));
const mention: fc.Arbitrary<Json> = fc.tuple(mentionHandle, mentionText, fc.uniqueArray(fc.constantFrom({ type: "bold" }, { type: "italic" }), { maxLength: 2, selector: (m) => m.type })).map(([link, text, m]) => ({ type: "pageMention", attrs: { link, text }, ...(m.length > 0 ? { marks: m } : {}) }));
const inline = fc.array(fc.oneof({ weight: 6, arbitrary: textNode }, { weight: 1, arbitrary: fc.constant<Json>({ type: "hardBreak" }) }, { weight: 1, arbitrary: mention }), { maxLength: 6 });
const paragraph = inline.map((content): Json => (content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" }));
/** An image's ID, a UUID version 4 in lower case, from a few, so a body holds one image twice now and then. */
const imageId = fc.constantFrom("9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", "1b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e");
/** Descriptions, a ZWJ emoji, a ZWNJ and a stray U+200B among them, which pass (D-261208-123). */
const ALT_CHARS = ["a", " ", "é", "\u{1F600}", "\u{1F468}\u200D\u{1F469}", "\u200C", "\u200B", "א", "東", "<", "&"];
const alt = fc.array(fc.constantFrom(...ALT_CHARS), { maxLength: 12 }).map((parts) => parts.join(""));
const image: fc.Arbitrary<Json> = fc.tuple(imageId, fc.option(alt, { nil: undefined })).map(([asset, a]) => ({ type: "image", attrs: a === undefined ? { asset } : { asset, alt: a } }));
const heading = fc.tuple(fc.constantFrom(1, 2, 3), inline).map(([level, content]): Json => ({ type: "heading", attrs: { level }, ...(content.length > 0 ? { content } : {}) }));

/** Blocks nested at most `depth` more levels, so a document stays inside its 20 levels. */
function blocks(depth: number): fc.Arbitrary<Json[]> {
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
const deepChain = fc.array(fc.constantFrom("blockquote", "bulletList", "taskList"), { minLength: 1, maxLength: 9 }).map((kinds): Json => {
  let node: Json = { type: "paragraph", content: [{ type: "text", text: "deep" }] };
  for (const kind of kinds) {
    if (kind === "blockquote") node = { type: "blockquote", content: [node] };
    else if (kind === "bulletList") node = { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph" }, node] }] };
    else node = { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [{ type: "paragraph" }, node] }] };
  }
  return node;
});

/** Documents of every node, kept small enough to check thousands, and some reaching the depth bound. */
const documents = fc.tuple(blocks(6), fc.option(deepChain, { nil: undefined })).map(([content, deep]): Json => ({ type: "doc", content: deep === undefined ? content : [...content, deep] }));

test("documents inside the schema pass, and their canonical form passes again unchanged, adjacent text with the same marks joined", () => {
  holds(
    fc.property(documents, (doc) => {
      const r = checkBody(doc);
      assert.ok(r.ok, r.ok ? "" : r.problem === "invalid" ? r.why : r.problem);
      const again = checkBody(r.doc);
      assert.ok(again.ok);
      assert.deepEqual(again.doc, r.doc);
      // No two neighboring text nodes in the canonical form carry the same marks.
      const stack: unknown[] = [r.doc];
      while (stack.length > 0) {
        const node = stack.pop() as Json;
        const content = node.content ?? [];
        for (let i = 1; i < content.length; i++) {
          const [a, b] = [content[i - 1], content[i]];
          if (a?.type === "text" && b?.type === "text") assert.notDeepEqual(a.marks ?? [], b.marks ?? []);
        }
        stack.push(...content);
      }
    }),
    300,
  );
});

/** Every node of a document with the path to it, for a mutation to land on one at random. */
function nodesOf(doc: Json): Json[] {
  const out: Json[] = [];
  const stack = [doc];
  while (stack.length > 0) {
    const node = stack.pop()!;
    out.push(node);
    stack.push(...(node.content ?? []));
  }
  return out;
}

/** A mutation outside the schema, applied in place to one node of a copy. */
type Mutation = (node: Json) => boolean;

const MUTATIONS: Record<string, Mutation> = {
  "an unknown node": (n) => (n.content ? (n.content.push({ type: "video" }), true) : false),
  "an unknown mark": (n) => (n.type === "text" ? ((n.marks = [...(n.marks ?? []), { type: "strike" }]), true) : false),
  "an unknown attribute": (n) => ((n.attrs = { ...n.attrs, data: "x" }), true),
  "a style": (n) => ((n.attrs = { ...n.attrs, style: "color:red" }), true),
  "a class": (n) => ((n.attrs = { ...n.attrs, class: "evil" }), true),
  "an http: link": (n) => (n.type === "text" ? ((n.marks = [{ type: "link", attrs: { href: "http://example.com/" } }]), true) : false),
  "a javascript: link": (n) => (n.type === "text" ? ((n.marks = [{ type: "link", attrs: { href: "javascript:alert(1)" } }]), true) : false),
  "a lone surrogate": (n) => (n.type === "text" ? ((n.text = `${n.text}\uD83D`), true) : false),
  "U+0000": (n) => (n.type === "text" ? ((n.text = `\u0000${n.text}`), true) : false),
  "a control character": (n) => (n.type === "text" ? ((n.text = `${n.text}\u0007`), true) : false),
  "an empty text": (n) => (n.type === "text" ? ((n.text = ""), true) : false),
  "a heading past 3": (n) => (n.type === "heading" ? ((n.attrs = { level: 4 }), true) : false),
  "a start past its bound": (n) => (n.type === "orderedList" ? ((n.attrs = { start: 100_001 }), true) : false),
  "a span past its bound": (n) => (n.type === "tableCell" || n.type === "tableHeader" ? ((n.attrs = { colspan: 21 }), true) : false),
  "past 20 levels": (n) => {
    if (!n.content || n.type === "doc") return false;
    let deep: Json = { type: "paragraph" };
    for (let i = 0; i < BODY_MAX_DEPTH + 1; i++) deep = { type: "blockquote", content: [deep] };
    n.content.push(deep);
    return true;
  },
  "100,000 levels deep": (n) => {
    if (n.type !== "doc") return false;
    let deep: Json = { type: "paragraph" };
    for (let i = 0; i < 100_000; i++) deep = { type: "blockquote", content: [deep] };
    n.content = [deep];
    return true;
  },
  "past 256 KiB": (n) => (n.type === "text" ? ((n.text = "x".repeat(270_000)), true) : false),
  "a handle that is no UUID version 4": (n) => (n.type === "pageMention" ? ((n.attrs = { ...n.attrs, link: "Mira" }), true) : n.type === "text" && n.marks?.some((m) => m.type === "pageLink") ? ((n.marks = [{ type: "pageLink", attrs: { link: "5B0F7E2C-1D3A-4C8E-9F21-7A6B5C4D3E2F" } }]), true) : false),
  "a page ID held as a mention's": (n) => (n.type === "pageMention" ? ((n.attrs = { ...n.attrs, pageId: "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f" }), true) : false),
  "a mention's text past 200 code points": (n) => (n.type === "pageMention" ? ((n.attrs = { ...n.attrs, text: "\u{1F600}".repeat(201) }), true) : false),
  "a tab in a mention's text": (n) => (n.type === "pageMention" ? ((n.attrs = { ...n.attrs, text: "Mira\tVell" }), true) : false),
  "an empty mention": (n) => (n.type === "pageMention" ? ((n.attrs = { ...n.attrs, text: "" }), true) : false),
  "a page link beside an outside link": (n) => (n.type === "text" ? ((n.marks = [{ type: "link", attrs: { href: "https://example.com/" } }, { type: "pageLink", attrs: { link: "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f" } }]), true) : false),
  "a mention holding content": (n) => (n.type === "pageMention" ? ((n.content = [{ type: "text", text: "x" }]), true) : false),
  "past 100 images": (n) => (n.type === "doc" ? ((n.content = [...(n.content ?? []), ...Array.from({ length: BODY_MAX_IMAGES + 1 }, (_, i): Json => ({ type: "image", attrs: { asset: `${i.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`, alt: "" } }))]), true) : false),
  "a description past 300 code points": (n) => (n.type === "image" ? ((n.attrs = { ...n.attrs, alt: "\u{1F600}".repeat(301) }), true) : false),
  "a control character in a description": (n) => (n.type === "image" ? ((n.attrs = { ...n.attrs, alt: "a\u0007b" }), true) : false),
  "a line break in a description": (n) => (n.type === "image" ? ((n.attrs = { ...n.attrs, alt: "a\nb" }), true) : false),
  "U+2028 in a description": (n) => (n.type === "image" ? ((n.attrs = { ...n.attrs, alt: "a\u2028b" }), true) : false),
  "U+2029 in a description": (n) => (n.type === "image" ? ((n.attrs = { ...n.attrs, alt: "a\u2029b" }), true) : false),
  "an image ID that is no UUID version 4": (n) => (n.type === "image" ? ((n.attrs = { ...n.attrs, asset: "5b0f7e2c-1d3a-1c8e-9f21-7a6b5c4d3e2f" }), true) : false),
  "an image ID in upper case": (n) => (n.type === "image" ? ((n.attrs = { ...n.attrs, asset: String(n.attrs?.asset).toUpperCase() }), true) : false),
  "a paste's marker as an image ID": (n) => (n.type === "image" ? ((n.attrs = { ...n.attrs, asset: "paste-1" }), true) : false),
  "an image without an ID": (n) => (n.type === "image" ? ((n.attrs = { alt: "x" }), true) : false),
  "an image holding content": (n) => (n.type === "image" ? ((n.content = [{ type: "paragraph" }]), true) : false),
  "an image with marks": (n) => (n.type === "image" ? ((n.marks = [{ type: "bold" }]), true) : false),
  "an image inline": (n) => (n.type === "paragraph" ? ((n.content = [...(n.content ?? []), { type: "image", attrs: { asset: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", alt: "" } }]), true) : false),
};

test("every mutation outside the schema is refused, and none makes the check throw", () => {
  const names = Object.keys(MUTATIONS);
  holds(
    fc.property(documents, fc.constantFrom(...names), fc.nat(), (doc, name, at) => {
      const copy = structuredClone(doc);
      const candidates = nodesOf(copy).filter((n) => MUTATIONS[name]!(structuredClone(n)));
      fc.pre(candidates.length > 0);
      const target = candidates[at % candidates.length]!;
      assert.ok(MUTATIONS[name]!(target));
      const r = checkBody(copy);
      assert.equal(r.ok, false, name);
    }),
    400,
  );
});

test("no value at all makes the check throw, and none outside the schema passes", () => {
  holds(
    fc.property(fc.oneof(fc.jsonValue({ maxDepth: 8 }), fc.anything({ maxDepth: 6 })), (value) => {
      const r = checkBody(value);
      assert.equal(r.ok, false);
    }),
    500,
  );
});

test("pasted Markdown, of any text, yields only schema content", () => {
  const PIECES = ["# ", "## ", "### ", "- ", "1. ", "7) ", "> ", "[ ] ", "[x] ", "**", "*", "_", "`", "| a | b |\n| --- | --- |\n| c | d |\n", "[t](https://example.com/x)", "[t](javascript:x)", "\n", "\n\n", "text", "\\*", "\u0000", "\uD800", "\u0007", "\t", "\u{1F600}", "**a *b **c** d* e**", "**See [**Mira**](https://example.com/m)**", "***", "[**t**](https://example.com/y)"];
  holds(
    fc.property(fc.oneof(fc.string({ maxLength: 200 }), fc.array(fc.constantFrom(...PIECES), { maxLength: 40 }).map((p) => p.join(""))), (text) => {
      const content = markdownBlocks(text);
      if (content.length === 0) return;
      const r = checkBody({ type: "doc", content });
      assert.ok(r.ok, r.ok ? "" : r.problem === "invalid" ? r.why : r.problem);
    }),
    1_000,
  );
});
