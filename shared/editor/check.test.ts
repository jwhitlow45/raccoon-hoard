import assert from "node:assert/strict";
import { test } from "node:test";
import { BODY_MAX_BYTES, BODY_MAX_DEPTH, BODY_MAX_NODES, checkBody, checkDocument, SHARED_SECRET_HANDLE, tableGridFits } from "./check.ts";
import { autoLinks, isStoredHref, linkProblem, outsideHref } from "./links.ts";
import { markdownBlocks } from "./markdown.ts";

/*
 * `checkBody()` and the outside-link rule case by case
 * (docs/design/m3-pages.md, sections 5.4 and 12's Editor schema row).
 * check.prop.test.ts runs the same rules over generated documents.
 */

const doc = (...content: unknown[]) => ({ type: "doc", content });
const p = (...content: unknown[]) => (content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" });
const text = (t: string, marks?: unknown[]) => (marks ? { type: "text", text: t, marks } : { type: "text", text: t });

/**
 * The start of a body, for a failed assertion's message: at most 200
 * characters, built only on failure and without recursion, since
 * `JSON.stringify()` overflows a smaller stack on the deepest bodies these
 * tests refuse (M3C-OWNER-2).
 */
function glimpse(value: unknown): string {
  let out = "";
  const stack: unknown[] = [value];
  while (stack.length > 0 && out.length < 200) {
    const next = stack.pop();
    if (next !== null && typeof next === "object") {
      out += Array.isArray(next) ? "[" : "{";
      // The first few children, pushed last first so they come off in order, each key before its value.
      const children = Object.entries(next).slice(0, 8).reverse();
      for (const [key, child] of children) stack.push(child, ...(Array.isArray(next) ? [] : [`${key}:`]));
    } else {
      out += `${String(next).slice(0, 40)} `;
    }
  }
  return out.slice(0, 200);
}

function refused(body: unknown, why?: RegExp): void {
  const r = checkBody(body);
  if (r.ok) assert.fail(`the check took ${glimpse(body)}`);
  if (why && r.problem === "invalid") assert.match(r.why, why);
}

/** A document holding every node and mark, as the browser tests' body does. */
export const EVERY_NODE = doc(
  { type: "heading", attrs: { level: 1 }, content: [text("Saltmere")] },
  { type: "heading", attrs: { level: 3 }, content: [text("The docks")] },
  p(text("Ask "), text("Mira", [{ type: "bold" }]), text(" at the "), text("docks", [{ type: "italic" }, { type: "link", attrs: { href: "https://example.com/docks" } }]), { type: "hardBreak" }, text("\tthen leave.")),
  { type: "bulletList", content: [{ type: "listItem", content: [p(text("one")), { type: "bulletList", content: [{ type: "listItem", content: [p(text("nested"))] }] }] }] },
  { type: "orderedList", attrs: { start: 3 }, content: [{ type: "listItem", content: [p(text("three"))] }] },
  { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [p(text("done"))] }, { type: "taskItem", attrs: { checked: false }, content: [p()] }] },
  { type: "blockquote", content: [p(text("A quote"))] },
  { type: "horizontalRule" },
  {
    type: "table",
    content: [
      { type: "tableRow", content: [{ type: "tableHeader", content: [p(text("Name"))] }, { type: "tableHeader", attrs: { colspan: 1, rowspan: 1, colwidth: [120] }, content: [p(text("Role"))] }] },
      { type: "tableRow", content: [{ type: "tableCell", content: [p(text("Mira"))] }, { type: "tableCell", content: [p(text("Harbormaster"))] }] },
    ],
  },
  p(text("mailto link", [{ type: "link", attrs: { href: "mailto:mira@example.com" } }])),
  p(text("Ask "), { type: "pageMention", attrs: { link: "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f", text: "Mira Vell" }, marks: [{ type: "bold" }] }, text(" at "), text("the docks", [{ type: "pageLink", attrs: { link: "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b" } }])),
);

test("a body holding every node and mark passes, and its canonical form fills in every default and passes again unchanged", () => {
  const r = checkBody(EVERY_NODE);
  assert.ok(r.ok);
  const again = checkBody(r.doc);
  assert.ok(again.ok);
  assert.deepEqual(again.doc, r.doc);
  assert.equal(again.bytes, r.bytes);
  const json = JSON.stringify(r.doc);
  assert.ok(json.includes('"colspan":1') && json.includes('"checked":false'), "defaults filled in");
});

test("adjacent text with the same marks is joined in the canonical form, which passes again", () => {
  const r = checkBody(doc(p(text("a".repeat(9_000)), text("b".repeat(9_000)))));
  assert.ok(r.ok);
  assert.deepEqual(r.doc, doc(p(text(`${"a".repeat(9_000)}${"b".repeat(9_000)}`))));
  assert.ok(checkBody(r.doc).ok);
});

test("a body is at most 256 KiB of JSON, measured as sent and again as stored", () => {
  const sized = (n: number) => doc(p(text("x".repeat(n))));
  const overhead = JSON.stringify(sized(0)).length;
  assert.ok(checkBody(sized(BODY_MAX_BYTES - overhead)).ok);
  const over = checkBody(sized(BODY_MAX_BYTES - overhead + 1));
  assert.deepEqual(over, { ok: false, problem: "too_big", bytes: BODY_MAX_BYTES + 1 });
  // Four-byte characters count as bytes, not units.
  assert.equal(checkBody(doc(p(text("\u{1F600}".repeat(BODY_MAX_BYTES / 4))))).ok, false);
  // The canonical form fills in defaults, so a body that fits as sent can grow past the bound.
  const cells = Array.from({ length: 20 }, () => ({ type: "tableCell", content: [p()] }));
  const row = { type: "tableRow", content: cells };
  const tables = Array.from({ length: 30 }, () => ({ type: "table", content: Array.from({ length: 6 }, () => row) }));
  const pad = JSON.stringify(doc(...tables, p(text("")))).length;
  const sent = doc(...tables, p(text("z".repeat(BODY_MAX_BYTES - pad))));
  assert.equal(JSON.stringify(sent).length, BODY_MAX_BYTES);
  const r = checkBody(sent);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.problem, "too_big");
});

test("nodes nest at most 20 deep, a body holds at most 20,000 nodes, and 100,000 levels refuse without throwing", () => {
  const quoted = (n: number) => {
    let node: unknown = p(text("deep"));
    for (let i = 0; i < n; i++) node = { type: "blockquote", content: [node] };
    return doc(node);
  };
  // The document is depth 0 and the text node depth n + 2.
  assert.ok(checkBody(quoted(BODY_MAX_DEPTH - 2)).ok);
  refused(quoted(BODY_MAX_DEPTH - 1), /deep/);
  refused(quoted(100_000), /deep/);
  // The walk counts nodes before the size is measured, so a flood of nodes costs no more than the walk. 20,000 of the
  // smallest node are past 256 KiB too, so a body that fits never meets the count.
  const many = (n: number) => doc(...Array.from({ length: n }, () => p()));
  refused(many(BODY_MAX_NODES), /many nodes/);
  assert.deepEqual(checkBody(many(BODY_MAX_NODES - 1)), { ok: false, problem: "too_big", bytes: JSON.stringify(many(BODY_MAX_NODES - 1)).length });
});

test("refuses every node, mark and attribute outside Appendix C, and every value past its bound", () => {
  const cases: Array<[string, unknown]> = [
    ["an unknown node", doc({ type: "image", attrs: { src: "https://example.com/a.png" } })],
    ["a code block", doc({ type: "codeBlock", content: [text("x")] })],
    ["an unknown mark", doc(p(text("x", [{ type: "strike" }])))],
    ["a style", doc({ type: "paragraph", attrs: { style: "color:red" } })],
    ["a class", doc(p({ type: "text", text: "x", class: "evil" }))],
    ["a link's target", doc(p(text("x", [{ type: "link", attrs: { href: "https://a.example/", target: "_self" } }])))],
    ["a link's rel", doc(p(text("x", [{ type: "link", attrs: { href: "https://a.example/", rel: "opener" } }])))],
    ["an http: link", doc(p(text("x", [{ type: "link", attrs: { href: "http://a.example/" } }])))],
    ["a javascript: link", doc(p(text("x", [{ type: "link", attrs: { href: "javascript:alert(1)" } }])))],
    ["a link not in its stored form", doc(p(text("x", [{ type: "link", attrs: { href: "https://A.example" } }])))],
    ["a link with no host", doc(p(text("x", [{ type: "link", attrs: { href: "https:///path" } }])))],
    ["a link past 2,000", doc(p(text("x", [{ type: "link", attrs: { href: `https://a.example/${"a".repeat(2_000)}` } }])))],
    ["a list's type", doc({ type: "orderedList", attrs: { start: 1, type: "a" }, content: [{ type: "listItem", content: [p()] }] })],
    ["a start past 100,000", doc({ type: "orderedList", attrs: { start: 100_001 }, content: [{ type: "listItem", content: [p()] }] })],
    ["a negative start", doc({ type: "orderedList", attrs: { start: -1 }, content: [{ type: "listItem", content: [p()] }] })],
    ["heading level 4", doc({ type: "heading", attrs: { level: 4 } })],
    ["heading level as text", doc({ type: "heading", attrs: { level: "<script>" } })],
    ["a cell's align", doc({ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { align: "left" }, content: [p()] }] }] })],
    ["colspan 21", doc({ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { colspan: 21 }, content: [p()] }] }] })],
    ["rowspan 101", doc({ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { rowspan: 101 }, content: [p()] }] }] })],
    ["a width out of bounds", doc({ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { colwidth: [10] }, content: [p()] }] }] })],
    ["widths that miss a column", doc({ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { colspan: 2, colwidth: [100] }, content: [p()] }] }] })],
    ["an empty row", doc({ type: "table", content: [{ type: "tableRow", content: [] }] })],
    ["21 columns", doc({ type: "table", content: [{ type: "tableRow", content: Array.from({ length: 21 }, () => ({ type: "tableCell", content: [p()] })) }] })],
    ["101 rows", doc({ type: "table", content: Array.from({ length: 101 }, () => ({ type: "tableRow", content: [{ type: "tableCell", content: [p()] }] })) })],
    // A row span carries its columns down, so these two rows make 40 (M3C-ASTRA-07).
    ["20 columns carried into 20 more", doc({ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { colspan: 20, rowspan: 2 }, content: [p()] }] }, { type: "tableRow", content: [{ type: "tableCell", attrs: { colspan: 20 }, content: [p()] }] }] })],
    ["a row span past the last row", doc({ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { rowspan: 3 }, content: [p()] }] }, { type: "tableRow", content: [{ type: "tableCell", content: [p()] }] }] })],
    ["a lone surrogate", doc(p(text("a\uD800b")))],
    ["U+0000", doc(p(text("a\u0000b")))],
    ["a line break in text", doc(p(text("a\nb")))],
    ["a control character", doc(p(text("a\u001bb")))],
    ["a C1 control", doc(p(text("a\u0085b")))],
    ["a key with U+0000", doc({ type: "paragraph", "\u0000": 1 })],
    ["an empty text node", doc(p(text("")))],
    ["content in a divider", doc({ type: "horizontalRule", content: [] })],
    ["text in a list", doc({ type: "bulletList", content: [text("x")] })],
    ["no document", p()],
    ["an empty document", { type: "doc", content: [] }],
    ["a string", "doc"],
    ["null", null],
    ["an array", [doc(p())]],
    ["a mark that is no object", doc(p({ type: "text", text: "x", marks: ["bold"] }))],
    ["marks that are no list", doc(p({ type: "text", text: "x", marks: { type: "bold" } }))],
    ["a deep attribute", doc({ type: "heading", attrs: { level: JSON.parse("[".repeat(60) + "]".repeat(60)) } })],
  ];
  for (const [name, body] of cases) assert.equal(checkBody(body).ok, false, name);
});

test("a mention holds a handle and its text, and a page link a handle, each bounded as Appendix C gives them", () => {
  const A = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
  const mention = (attrs: Record<string, unknown>) => doc(p({ type: "pageMention", attrs }));
  assert.ok(checkBody(mention({ link: A, text: "Mira Vell" })).ok);
  assert.ok(checkBody(mention({ link: A, text: "\u{1F600}".repeat(200) })).ok, "200 code points, four-byte ones included");
  refused(mention({ link: A, text: "\u{1F600}".repeat(201) }));
  refused(mention({ link: A, text: "" }));
  refused(mention({ link: A, text: "Mira\tVell" }), /node outside/);
  refused(mention({ link: A.toUpperCase(), text: "Mira" }), /node outside/);
  refused(mention({ link: "5b0f7e2c-1d3a-1c8e-9f21-7a6b5c4d3e2f", text: "Mira" }), /node outside/);
  refused(mention({ link: A, text: "Mira", pageId: A }), /node outside/);
  refused(mention({ text: "Mira" }));
  refused(doc(p({ type: "pageMention", attrs: { link: A, text: "Mira" }, content: [text("x")] })), /node outside/);
  assert.ok(checkBody(doc(p(text("docks", [{ type: "pageLink", attrs: { link: A } }])))).ok);
  refused(doc(p(text("docks", [{ type: "pageLink", attrs: { link: "docks" } }]))), /mark outside/);
  refused(doc(p(text("docks", [{ type: "pageLink", attrs: { link: A, href: "https://example.com/" } }]))), /mark outside/);
  refused(doc(p(text("docks", [{ type: "pageLink", attrs: { link: A } }, { type: "link", attrs: { href: "https://example.com/" } }]))), /content rules/);
});

test("words stored with two page links keep the first, whose page the save that stored them named, in a body and in a secret", () => {
  const link = (handle: string) => ({ type: "pageLink", attrs: { link: handle } });
  const A = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
  const B = "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
  const words = (...marks: unknown[]) => p(text("at "), text("the docks", marks));
  const inBody = checkBody(doc(words({ type: "bold" }, link(A), link(B))));
  assert.ok(inBody.ok, JSON.stringify(inBody));
  assert.deepEqual(JSON.parse(JSON.stringify(inBody.doc)), doc(words({ type: "bold" }, link(A))));
  const secret = (...marks: unknown[]) => ({ type: "secret", attrs: { id: "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f" }, content: [words(...marks)] });
  const inSecret = checkDocument(doc(p(), secret(link(B), link(A))));
  assert.ok(inSecret.ok, JSON.stringify(inSecret));
  assert.deepEqual(JSON.parse(JSON.stringify(inSecret.doc)), doc(p(), secret(link(B))));
});

test("an image holds its ID and a description of one line, as docs/design/m4b-images.md, section 1, bounds them, and a body holds at most 100", () => {
  const A = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
  const image = (attrs: Record<string, unknown>) => doc(p(text("before")), { type: "image", attrs });
  const ok = checkBody(image({ asset: A }));
  assert.ok(ok.ok);
  assert.deepEqual(JSON.parse(JSON.stringify((ok.doc.content as unknown[])[1])), { type: "image", attrs: { asset: A, alt: "" } }, "the description defaults to none");
  for (const alt of ["", "A rusted key on a velvet cushion", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", "half\u200Cjoined", "stray\u200Bspace", "\u{1F600}".repeat(300), "x".repeat(300)]) assert.ok(checkBody(image({ asset: A, alt })).ok, JSON.stringify(alt));
  refused(image({ asset: A, alt: "x".repeat(301) }), /node outside/);
  for (const alt of ["a\nb", "a\tb", "a\u0007b", "a\u2028b", "a\u2029b", "a\u0085b"]) refused(image({ asset: A, alt }), /node outside/);
  for (const asset of [A.toUpperCase(), "5b0f7e2c-1d3a-1c8e-9f21-7a6b5c4d3e2f", "paste-1", "", 7]) refused(image({ asset, alt: "" }), /node outside/);
  refused(image({ alt: "x" }), /node outside/);
  refused(image({ asset: A, alt: "", src: "https://example.com/a.png" }), /node outside/);
  refused(image({ asset: A, alt: "", width: 640 }), /node outside/);
  refused(doc(p({ type: "image", attrs: { asset: A, alt: "" } })), /content rules/);
  refused(doc({ type: "image", attrs: { asset: A, alt: "" }, content: [p()] }), /node outside/);
  refused(doc({ type: "image", attrs: { asset: A, alt: "" }, marks: [{ type: "bold" }] }), /node outside/);
  const many = (n: number) => doc(...Array.from({ length: n }, () => ({ type: "image", attrs: { asset: A, alt: "" } })));
  assert.ok(checkBody(many(100)).ok, "100 images, one picture used 100 times");
  refused(many(101), /too many images/);
});

test("a body holds at most 500 distinct handles, mentions' and page links' together, and a handle used twice counts once", () => {
  const handle = (i: number) => `${i.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
  const body = (n: number, twice = false) => doc(p(...Array.from({ length: n }, (_, i) => (i % 2 === 0 ? { type: "pageMention", attrs: { link: handle(twice ? 0 : i), text: "M" } } : text(`l${i}`, [{ type: "pageLink", attrs: { link: handle(twice ? 1 : i) } }])))));
  assert.ok(checkBody(body(500)).ok);
  refused(body(501), /too many links/);
  assert.ok(checkBody(body(600, true)).ok);
});

test("a handle a mention and a page link both name is refused, in a body and across a document's secrets (M4C3-ASTRA-11)", () => {
  const h = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
  const mixed = doc(p(text("Ask "), text("her", [{ type: "pageLink", attrs: { link: h } }]), text(" or "), { type: "pageMention", attrs: { link: h, text: "Mira Vell" } }));
  refused(mixed, /a handle names a mention and a page link/);
  const across = doc(p(text("her", [{ type: "pageLink", attrs: { link: h } }])), { type: "secret", attrs: { id: "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b" }, content: [p({ type: "pageMention", attrs: { link: h, text: "Mira Vell" } })] });
  const checked = checkDocument(across);
  assert.ok(!checked.ok && checked.problem === "invalid" && /a handle names a mention and a page link/.test(checked.why), JSON.stringify(checked));
  // A mention inside a page link's run keeps its own handle, as the editor makes one.
  assert.ok(checkBody(doc(p(text("the ", [{ type: "pageLink", attrs: { link: h } }]), { type: "pageMention", attrs: { link: "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f", text: "Mira Vell" }, marks: [{ type: "pageLink", attrs: { link: h } }] }))).ok);
});

test("a handle two secrets hold is refused, as a mention or a page link, while the public body may share one with a secret and one secret may hold it twice (M4C4-ASTRA-01)", () => {
  const h = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
  const secret = (id: string, ...content: unknown[]) => ({ type: "secret", attrs: { id }, content });
  const [one, two] = ["0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b", "1f7a2b3c-4d5e-4f6a-9b7c-8d9e0f1a2b3c"];
  const mention = p({ type: "pageMention", attrs: { link: h, text: "Mira Vell" } });
  const linked = p(text("her", [{ type: "pageLink", attrs: { link: h } }]));
  const why = (checked: ReturnType<typeof checkDocument>) => (checked.ok ? "stored" : checked.problem === "invalid" ? checked.why : checked.problem);
  assert.equal(why(checkDocument(doc(secret(one, mention), p(text("Open.")), secret(two, mention)))), SHARED_SECRET_HANDLE, "two mentions");
  assert.equal(why(checkDocument(doc(secret(one, linked), secret(two, linked)))), SHARED_SECRET_HANDLE, "two page links");
  const markOnMention = p({ type: "pageMention", attrs: { link: "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f", text: "M" }, marks: [{ type: "pageLink", attrs: { link: h } }] });
  assert.equal(why(checkDocument(doc(secret(one, markOnMention), secret(two, linked)))), SHARED_SECRET_HANDLE, "a page link's mark on a mention in one secret and a page link in another");
  assert.equal(why(checkDocument(doc(mention, secret(one, mention)))), "stored", "the public body and a secret");
  assert.equal(why(checkDocument(doc(secret(one, mention, mention)))), "stored", "one secret twice");
  assert.equal(why(checkDocument(doc(mention, secret(one, mention), p(text("between")), mention))), "stored", "the public body on both sides of a secret");
  // A body that is no DM's document holds no secrets, so the rule never reads one there.
  assert.ok(checkBody(doc(mention, mention)).ok);
});

test("a tab stays in text, as do four-byte characters and right-to-left text", () => {
  assert.ok(checkBody(doc(p(text("a\tb \u{1F600} אב")))).ok);
});

test("an outside link opens only https: with a host or mailto:, at most 2,000 characters, in its stored form", () => {
  assert.equal(outsideHref(" https://Example.com "), "https://example.com/");
  assert.equal(outsideHref("mailto:mira@example.com"), "mailto:mira@example.com");
  for (const bad of ["http://example.com", "javascript:alert(1)", "data:text/html,x", "ftp://a.example/", "https://", "example.com", "readme.md", "", `https://a.example/${"a".repeat(2_000)}`]) assert.equal(outsideHref(bad), null, bad);
  assert.equal(isStoredHref("https://example.com/"), true);
  assert.equal(isStoredHref("https://example.com"), false);
  assert.equal(autoLinks("https://example.com"), true);
  assert.equal(autoLinks("mailto:a@b.example"), true);
  for (const text of ["example.com", "readme.md", "www.example.com", "http://example.com", "a@b.example"]) assert.equal(autoLinks(text), false, text);
  assert.equal(linkProblem("  "), "empty");
  assert.equal(linkProblem("example.com"), "scheme");
  assert.equal(linkProblem("http://example.com"), "scheme");
  assert.equal(linkProblem(`https://a.example/${"a".repeat(2_000)}`), "long");
  assert.equal(linkProblem("https://example.com"), null);
});

test("pasted Markdown keeps headings, lists, checklists, quotes, a table, bold, italic and https: links, and the rest stays as typed", () => {
  const blocks = markdownBlocks("# Saltmere\n\nAsk **Mira** at the *docks*, see [map](https://example.com/map).\nNext line\n\n- one\n- [ ] buy rope\n- [x] **paid**\n\n3. three\n4. four\n\n> quoted\n\n| Name | Role |\n| --- | --- |\n| Mira | Harbormaster |\n\n[bad](javascript:alert(1)) and `code` and ~~strike~~");
  const r = checkBody({ type: "doc", content: blocks });
  assert.ok(r.ok, JSON.stringify(blocks));
  assert.deepEqual(
    blocks.map((b) => b.type),
    ["heading", "paragraph", "bulletList", "taskList", "orderedList", "blockquote", "table", "paragraph"],
  );
  assert.deepEqual(blocks[3], { type: "taskList", content: [{ type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "buy rope" }] }] }, { type: "taskItem", attrs: { checked: true }, content: [{ type: "paragraph", content: [{ type: "text", text: "paid", marks: [{ type: "bold" }] }] }] }] });
  assert.deepEqual(blocks[4]?.attrs, { start: 3 });
  const link = JSON.stringify(blocks[1]);
  assert.ok(link.includes('"href":"https://example.com/map"') && link.includes("hardBreak"));
  assert.equal(JSON.stringify(blocks.at(-1)).includes("javascript"), true, "an unsafe link stays as its literal text");
  assert.equal(JSON.stringify(blocks.at(-1)).includes('"link"'), false);
  assert.deepEqual(markdownBlocks(""), []);
});

test("Markdown with the same emphasis nested gives each text one mark of a type, so the check takes it (M3C-ASTRA-04)", () => {
  const nested = markdownBlocks("**a *b **c** d* e**");
  assert.ok(checkBody({ type: "doc", content: nested }).ok, JSON.stringify(nested));
  assert.ok(JSON.stringify(nested).includes('{"type":"text","text":"c","marks":[{"type":"bold"},{"type":"italic"}]}'));
  const linked = markdownBlocks("**See [**Mira**](https://example.com/m)**");
  assert.ok(checkBody({ type: "doc", content: linked }).ok, JSON.stringify(linked));
  assert.ok(JSON.stringify(linked).includes('{"type":"text","text":"Mira","marks":[{"type":"bold"},{"type":"link","attrs":{"href":"https://example.com/m"}}]}'));
});

test("a table whose row spans fit takes its spans as ProseMirror's table map lays them out (M3C-ASTRA-07)", () => {
  const cell = (attrs: Record<string, number> = {}) => ({ type: "tableCell", attrs, content: [p()] });
  const fits = doc({ type: "table", content: [{ type: "tableRow", content: [cell({ colspan: 10, rowspan: 2 }), cell({ colspan: 10 })] }, { type: "tableRow", content: [cell({ colspan: 10 })] }] });
  assert.ok(checkBody(fits).ok);
  assert.equal(tableGridFits([[{ colspan: 20, rowspan: 2 }], [{ colspan: 20, rowspan: 1 }]]), false);
  assert.equal(tableGridFits([[{ colspan: 20, rowspan: 2 }], []]), true);
});

test("the canonical form holds no mark on a mention or a line break, which a body that has one may still send, and keeps every mark on text (D-261225-27)", () => {
  const marked = doc(p(text("Ask ", [{ type: "bold" }]), { type: "pageMention", attrs: { link: "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f", text: "Mira Vell" }, marks: [{ type: "bold" }, { type: "italic" }] }, { type: "hardBreak", marks: [{ type: "bold" }] }, text("at dusk", [{ type: "bold" }])));
  const r = checkBody(marked);
  assert.ok(r.ok, "taken, not refused");
  const line = (r.doc as { content: Array<{ content: Array<{ type: string; marks?: unknown[] }> }> }).content[0]!.content;
  assert.deepEqual(line.map((n) => [n.type, n.marks?.length ?? 0]), [["text", 1], ["pageMention", 0], ["hardBreak", 0], ["text", 1]]);
  const whole = checkDocument(marked);
  assert.ok(whole.ok && !JSON.stringify(whole.doc).includes('"hardBreak","marks"') && JSON.stringify(whole.body) === JSON.stringify(r.doc));
});
