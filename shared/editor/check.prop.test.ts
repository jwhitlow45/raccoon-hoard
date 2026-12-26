import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { BODY_MAX_DEPTH, BODY_MAX_IMAGES, byteLength, checkBody, jsonBytes } from "./check.ts";
import { documents, type Json } from "./generated.ts";
import { markdownBlocks } from "./markdown.ts";

/*
 * The editor schema over generated documents (docs/design/m3-pages.md,
 * section 12's Editor schema row, docs/development.md's Property tests):
 * documents inside the schema pass and round-trip through the canonical
 * form, which passes again unchanged, adjacent text with the same marks
 * included, every mutation outside it is refused, and nothing makes the
 * check throw. Pasted Markdown yields only schema content. The size's
 * count gives the bytes `JSON.stringify()` writes, and with a limit stops
 * past it.
 */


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

test("jsonBytes() counts the bytes JSON.stringify() writes, half a surrogate pair and every escape included, and with a limit stops past it, never past the whole", () => {
  // Any UTF-16 units, weighted toward the ones JSON writes in more than one byte.
  const text = fc
    .array(fc.oneof(fc.integer({ min: 0, max: 0x7f }), fc.integer({ min: 0, max: 0xffff }), fc.constantFrom(0x00, 0x08, 0x09, 0x0a, 0x0c, 0x0d, 0x1f, 0x22, 0x5c, 0x7f, 0x7ff, 0x800, 0x2028, 0xd83d, 0xde00, 0xdbff, 0xdc00, 0xffff)), { maxLength: 24 })
    .map((units) => String.fromCharCode(...units));
  const { value } = fc.letrec((tie) => ({
    value: fc.oneof(
      { depthSize: "small" },
      text,
      fc.double(),
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
      fc.constant(undefined),
      fc.array(tie("value"), { maxLength: 5 }),
      fc.dictionary(text, tie("value"), { maxKeys: 5 }),
    ),
  }));
  holds(
    fc.property(value, fc.nat({ max: 400 }), (v, limit) => {
      const written = JSON.stringify(v) as string | undefined;
      const exact = written === undefined ? 0 : byteLength(written);
      assert.equal(jsonBytes(v), exact);
      const counted = jsonBytes(v, limit);
      if (exact <= limit) assert.equal(counted, exact);
      else assert.ok(counted > limit && counted <= exact, `${counted} of ${exact} at ${limit}`);
    }),
    1_000,
  );
});
