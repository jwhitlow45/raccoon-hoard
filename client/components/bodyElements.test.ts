import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { editorSchema } from "#shared/editor/schema.ts";
import { bodyElements, copyStored, dragStored, DRAWN_NODES, MARK_ORDER } from "./bodyElements.ts";

/*
 * The read-only body drawn as the editor draws it (M3C-OWNER-1,
 * D-261202-35): every node and mark of the schema, hard breaks included,
 * as the editor's DOM holds them. e2e/editor.e2e.ts holds the drawing to
 * the live editor's, element by element and box by box.
 */

const html = (body: unknown) => renderToStaticMarkup(createElement("div", null, bodyElements(body)));
const doc = (...content: unknown[]) => ({ type: "doc", content });
const p = (...content: unknown[]) => ({ type: "paragraph", content });
const text = (t: string, ...marks: unknown[]) => (marks.length > 0 ? { type: "text", text: t, marks } : { type: "text", text: t });
const link = (href: string) => ({ type: "link", attrs: { href } });

test("it draws every node and mark the schema holds, the marks in the schema's order", () => {
  assert.deepEqual([...DRAWN_NODES].sort(), Object.keys(editorSchema.nodes).sort());
  assert.deepEqual([...MARK_ORDER], Object.keys(editorSchema.marks));
});

test("a hard break draws as a line break, and a line that is empty or ends in one keeps the break ProseMirror adds after it", () => {
  assert.equal(html(doc(p(text("the docks"), { type: "hardBreak" }, text("then the road")))), "<div><p>the docks<br/>then the road</p></div>");
  assert.equal(html(doc(p(text("last"), { type: "hardBreak" }))), "<div><p>last<br/><br/></p></div>");
  assert.equal(html(doc({ type: "paragraph" }, { type: "heading", attrs: { level: 2 } })), "<div><p><br/></p><h2><br/></h2></div>");
});

test("marks nest as ProseMirror's serializer nests them, a run opened once, a link outermost", () => {
  const body = doc(p(text("a ", { type: "bold" }), text("b", { type: "italic" }, { type: "bold" }), text(" c", { type: "italic" }), text("see ", link("https://example.com/m")), text("Mira", { type: "bold" }, link("https://example.com/m")), { type: "hardBreak", marks: [{ type: "italic" }] }, text("end")));
  assert.equal(
    html(body),
    '<div><p><strong>a <em>b</em></strong><em> c</em><a href="https://example.com/m" target="_blank" rel="noopener noreferrer">see <strong>Mira</strong></a><em><br/></em>end</p></div>',
  );
});

test("every block draws as the editor's DOM holds it: headings, lists, a numbered list's start, checklists, a quote, a rule and a table", () => {
  const body = doc(
    { type: "heading", attrs: { level: 1 }, content: [text("One")] },
    { type: "heading", attrs: { level: 3 }, content: [text("Three")] },
    { type: "bulletList", content: [{ type: "listItem", content: [p(text("a")), { type: "orderedList", attrs: { start: 3 }, content: [{ type: "listItem", content: [p(text("b"))] }] }] }] },
    { type: "orderedList", attrs: { start: 1 }, content: [{ type: "listItem", content: [p(text("c"))] }] },
    { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [p(text("done"), { type: "hardBreak" }, text("twice"))] }, { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph" }] }] },
    { type: "blockquote", content: [p(text("quoted"))] },
    { type: "horizontalRule" },
  );
  assert.equal(
    html(body),
    "<div><h1>One</h1><h3>Three</h3>" +
      '<ul><li><p>a</p><ol start="3"><li><p>b</p></li></ol></li></ul><ol><li><p>c</p></li></ol>' +
      '<ul data-type="taskList"><li data-checked="true"><label><input type="checkbox" disabled="" aria-label="Task item checkbox for donetwice" checked=""/></label><div><p>done<br/>twice</p></div></li>' +
      '<li data-checked="false"><label><input type="checkbox" disabled="" aria-label="Task item checkbox for empty task item"/></label><div><p><br/></p></div></li></ul>' +
      "<blockquote><p>quoted</p></blockquote><hr/></div>",
  );
});

test("a table draws as TipTap's table view does, its columns' widths from its first row, spans kept", () => {
  const cell = (type: string, t: string, attrs: Record<string, unknown> = {}) => ({ type, attrs: { colspan: 1, rowspan: 1, colwidth: null, ...attrs }, content: [p(text(t))] });
  const fixed = doc({ type: "table", content: [{ type: "tableRow", content: [cell("tableHeader", "Wide", { colspan: 2, colwidth: [120, 90] }), cell("tableHeader", "Third", { colwidth: [150] })] }, { type: "tableRow", content: [cell("tableCell", "Tall", { rowspan: 2 }), cell("tableCell", "b"), cell("tableCell", "c")] }, { type: "tableRow", content: [cell("tableCell", "e"), cell("tableCell", "f")] }] });
  assert.equal(
    html(fixed),
    '<div><div class="tableWrapper"><table style="width:360px"><colgroup><col style="width:120px"/><col style="width:90px"/><col style="width:150px"/></colgroup><tbody>' +
      '<tr><th colSpan="2" rowSpan="1"><p>Wide</p></th><th colSpan="1" rowSpan="1"><p>Third</p></th></tr>' +
      '<tr><td colSpan="1" rowSpan="2"><p>Tall</p></td><td colSpan="1" rowSpan="1"><p>b</p></td><td colSpan="1" rowSpan="1"><p>c</p></td></tr>' +
      '<tr><td colSpan="1" rowSpan="1"><p>e</p></td><td colSpan="1" rowSpan="1"><p>f</p></td></tr></tbody></table></div></div>',
  );
  const loose = doc({ type: "table", content: [{ type: "tableRow", content: [cell("tableCell", "a", { colwidth: [80] }), cell("tableCell", "b")] }] });
  assert.match(html(loose), /<table style="min-width:105px"><colgroup><col style="width:80px"\/><col style="min-width:25px"\/><\/colgroup>/);
});

test("what the schema does not hold draws nothing, and a link that may not open draws as its text", () => {
  assert.equal(html(null), "<div></div>");
  assert.equal(html({ type: "paragraph", content: [text("x")] }), "<div></div>");
  assert.equal(html(doc({ type: "script", content: [text("alert(1)")] }, p(text("kept")))), "<div><p>kept</p></div>");
  assert.equal(html(doc(p({ type: "image", attrs: { src: "https://example.com/x.png" } }, text("y", { type: "underline" }, { type: "bold" })))), "<div><p><strong>y</strong></p></div>");
  for (const href of ["javascript:alert(1)", "http://example.com/", "https://Example.com", 7]) {
    assert.equal(html(doc(p(text("go", { type: "link", attrs: { href } })))), "<div><p>go</p></div>", String(href));
  }
  assert.equal(html(doc({ type: "orderedList", attrs: { start: -2 }, content: [{ type: "listItem", content: [p(text("n"))] }] })), "<div><ol><li><p>n</p></li></ol></div>");
  assert.equal(html(doc({ type: "heading", attrs: { level: 9 }, content: [text("h")] })), "<div><h1>h</h1></div>");
  // A body nested past any the check takes stops drawing rather than recursing on.
  let deep: unknown = p(text("bottom"));
  for (let i = 0; i < 5_000; i++) deep = { type: "blockquote", content: [deep] };
  assert.doesNotMatch(html(doc(deep)), /bottom/);
});

test("a mention or page link the map names among the body's draws as a link to its page with its Status mark, and any other as its text (section 5.7, OPUS-24)", () => {
  const A = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
  const B = "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
  const F = "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f";
  const PAGE = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
  const body = doc(
    p(
      text("Ask "),
      { type: "pageMention", attrs: { link: A, text: "Mira" } },
      text(" at "),
      text("the old", { type: "pageLink", attrs: { link: B } }),
      text(" docks", { type: "bold" }, { type: "pageLink", attrs: { link: B } }),
      text(", "),
      { type: "pageMention", attrs: { link: F, text: "Saltmere" } },
      text(" and "),
      { type: "pageMention", attrs: { link: "9f9f9f9f-0000-4000-8000-000000000000", text: "Corin" } },
    ),
  );
  const links = {
    [A]: { pageId: PAGE, title: "Mira Vell", type: "person" as const, status: "dead", part: "body", cover: null },
    [B]: { pageId: PAGE, title: "Mira Vell", type: "person" as const, status: null, part: "body", cover: null },
    [F]: { pageId: PAGE, title: "Saltmere", type: "place" as const, status: null, part: "location", cover: null },
  };
  const drawn = renderToStaticMarkup(createElement("div", null, bodyElements(body, { links, campaignId: "camp" })));
  assert.match(drawn, new RegExp(`<span class="hoard-mention" data-type="pageMention" data-hoard-page="9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d" data-text="Mira"><a class="hoard-mention-link" href="/c/camp/pages/${PAGE}" data-hoard-page="${PAGE}" data-mark="dead"><span class="hoard-link-name">Mira Vell</span><svg [^>]*aria-hidden="true"[^>]*>.*?</svg><span class="hoard-sr">, dead</span></a></span>`));
  // As ProseMirror nests marks, bold outside the page link, and its decorations inside: so the run draws as two links, as the editor's do.
  const linked = (words: string) => `<span data-type="pageLink" data-hoard-page="${PAGE}"><a class="hoard-page-link" href="/c/camp/pages/${PAGE}" data-hoard-page="${PAGE}">${words}</a></span>`;
  assert.ok(drawn.includes(`${linked("the old")}<strong>${linked(" docks")}</strong>`), "a page link keeps the words as typed");
  assert.ok(drawn.includes('<span class="hoard-mention" data-type="pageMention" data-text="Saltmere">Saltmere</span>'), "a field's handle in the body is dead text");
  assert.ok(drawn.includes('<span class="hoard-mention" data-type="pageMention" data-text="Corin">Corin</span>'), "a target the reader cannot read is its stored text");
  // With no map at all, every link is its text.
  const plain = html(body);
  assert.equal(plain.includes("<a"), false);
  assert.ok(plain.includes("Mira") && plain.includes('<span data-type="pageLink">the old</span><strong><span data-type="pageLink"> docks</span></strong>'));
  // A marked page link's Status mark draws once, at the end of its run.
  const dead = { [B]: { ...links[B]!, status: "dead" } };
  const marked = renderToStaticMarkup(createElement("div", null, bodyElements(body, { links: dead, campaignId: "camp" })));
  assert.equal(marked.match(/hoard-link-mark/g)?.length, 1);
  assert.ok(/ docks<\/a><span class="hoard-link-mark">.*?<\/span><\/span><\/span><\/strong>/.test(marked), "inside the link's span, where the editor's widget lands");
});

test("an image draws as the editor's image does for a reader: sized from its facts with both files in srcset, its description as alt, and the preview's viewer in its addresses", async () => {
  const { endPreview, startPreview } = await import("../lib/preview.ts");
  const campaign = "6f1e2d3c-4b5a-4c6d-8e7f-9a0b1c2d3e4f";
  const [a, b] = ["9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", "1b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e"];
  const drawn = (body: unknown) => renderToStaticMarkup(createElement("div", null, bodyElements(body, { links: {}, campaignId: campaign, images: [{ id: a, width: 2048, height: 1024, phone: true }] })));
  const body = doc({ type: "image", attrs: { asset: a, alt: "A rusted key" } }, { type: "image", attrs: { asset: b, alt: "" } });
  const base = `/api/campaigns/${campaign}/images`;
  assert.equal(
    drawn(body),
    `<div><div class="hoard-image" data-hoard-image="${a}"><img class="hoard-image-picture" alt="A rusted key" src="${base}/${a}/full" width="2048" height="1024" srcSet="${base}/${a}/phone 1024w, ${base}/${a}/full 2048w" sizes="(max-width: 800px) 100vw, 760px" loading="lazy" decoding="async"/></div>` +
      `<div class="hoard-image" data-hoard-image="${b}"><img class="hoard-image-picture" alt="" src="${base}/${b}/full" loading="lazy" decoding="async"/></div></div>`,
  );
  startPreview(campaign, { kind: "party" });
  try {
    assert.match(drawn(body), new RegExp(`src="${base}/${a}/full\\?preview=party"`));
  } finally {
    endPreview();
  }
  // Without the page's campaign, as before its links arrive, an image draws nothing rather than an address it cannot build.
  assert.equal(html(body), "<div></div>");
});

test("a mention's stored text is the label the page's labels give its handle before the text it holds, as the editor's is, for a live target and one drawn as text (M4C3-ASTRA-14, B3-FABLE-26)", () => {
  const LIVE = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
  const GONE = "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
  const BARE = "c1d2e3f4-a5b6-4c7d-9e8f-0a1b2c3d4e5f";
  const PAGE = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
  // Texts from before a hide, which the page's labels have moved on from.
  const body = doc(p({ type: "pageMention", attrs: { link: LIVE, text: "Mira Vell" } }, text(" and "), { type: "pageMention", attrs: { link: GONE, text: "Ash" } }, text(" and "), { type: "pageMention", attrs: { link: BARE, text: "Corin" } }));
  const links = { [LIVE]: { pageId: PAGE, title: "Mira Vell", type: "person" as const, status: null, part: "body", cover: null } };
  const labels = { [LIVE]: "The Harbormaster", [GONE]: "Bree" };
  const drawn = renderToStaticMarkup(createElement("div", null, bodyElements(body, { links, campaignId: "camp", labels })));
  assert.ok(drawn.includes(`<span class="hoard-mention" data-type="pageMention" data-hoard-page="${PAGE}" data-text="The Harbormaster"><a class="hoard-mention-link"`), drawn);
  assert.ok(drawn.includes('<span class="hoard-link-name">Mira Vell</span>'), "a live target draws its name as its reader reads it");
  assert.ok(drawn.includes('<span class="hoard-mention" data-type="pageMention" data-text="Bree">Bree</span>'), "a mention drawn as text draws its label");
  assert.ok(drawn.includes('<span class="hoard-mention" data-type="pageMention" data-text="Corin">Corin</span>'), "a handle the labels do not name keeps its text");
  assert.ok(!drawn.includes('data-text="Mira Vell"') && !drawn.includes("Ash"), drawn);
  // A reader's page carries no labels, so each mention holds its own text.
  const read = renderToStaticMarkup(createElement("div", null, bodyElements(body, { links, campaignId: "camp" })));
  assert.ok(read.includes('data-text="Mira Vell"') && read.includes('data-text="Ash">Ash</span>'), read);
});

test("a mention draws its page's cover before the name, decorative and from the small file, while a page link to the same page stays words (docs/design/m4b-covers.md, section 5.3, D-261211-111)", () => {
  const A = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
  const B = "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
  const PAGE = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
  const IMAGE = "1c6d2f0e-1d1c-4b7a-8a52-3c1f4e2d7a12";
  const cover = { id: IMAGE, width: 2_048, height: 512, x: 0.1, y: 0.1 };
  const body = doc(p(text("Ask "), { type: "pageMention", attrs: { link: A, text: "Mira" } }, text(" at "), text("her rooms", { type: "pageLink", attrs: { link: B } })));
  const links = {
    [A]: { pageId: PAGE, title: "Mira Vell", type: "person" as const, status: null, part: "body", cover },
    [B]: { pageId: PAGE, title: "Mira Vell", type: "person" as const, status: null, part: "body", cover },
  };
  const drawn = renderToStaticMarkup(createElement("div", null, bodyElements(body, { links, campaignId: "camp" })));
  assert.match(drawn, new RegExp(`<a class="hoard-mention-link" href="/c/camp/pages/${PAGE}" data-hoard-page="${PAGE}"><img class="hoard-mention-cover" src="/api/campaigns/camp/images/${IMAGE}/small" alt="" loading="lazy" decoding="async" data-cover="${IMAGE}" style="[^"]*object-position:0% 50%;[^"]*border-radius:50%[^"]*"/><span class="hoard-link-name">Mira Vell</span></a>`));
  assert.equal((drawn.match(/hoard-mention-cover/g) ?? []).length, 1, "the page link draws no cover");
  const none = renderToStaticMarkup(createElement("div", null, bodyElements(body, { links: { ...links, [A]: { ...links[A]!, cover: null } }, campaignId: "camp" })));
  assert.equal(none.includes("<img"), false, "a page with no cover draws nothing before its name");
});

test("a secret draws in its frame with its label for a DM and a chosen reader, and as ordinary text for a reader of the party's (docs/design/m4-audiences.md, D-261206-21)", () => {
  const S1 = "11111111-1111-4111-8111-111111111111";
  const body = doc(p(text("open")), { type: "secret", attrs: { id: S1 }, content: [p(text("hidden"))] });
  const drawn = (secret: Record<string, unknown> | null) =>
    renderToStaticMarkup(createElement("div", null, bodyElements(body, { links: {}, campaignId: "c", secrets: secret === null ? [] : [{ id: S1, at: 1, body: {}, updatedAt: "", ...secret }] })));
  assert.equal(drawn({}), '<div><p>open</p><div class="hoard-secret hoard-secret-plain"><p>hidden</p></div></div>', "read as the party does: its blocks alone");
  const shared = drawn({ you: true });
  assert.match(shared, /aria-label="Secret: Shared with you"/);
  assert.match(shared, /<p>Shared with you<\/p><div class="hoard-secret-content"><p>hidden<\/p><\/div>/);
  assert.match(shared, /dashed/);
  assert.match(drawn({ audience: "dms", readers: [] }), /aria-label="Secret: Only you"/);
  assert.match(drawn({ audience: "party", readers: [] }), /aria-label="Secret: The party sees this"/);
  assert.match(drawn({ audience: "chosen", readers: [{ id: "b", displayName: "Bree" }] }), /aria-label="Secret: Shared with Bree"/);
  assert.match(drawn(null), /aria-label="Secret: Only you"/, "a secret the answer does not carry is one the DM just made");
});

test("a copy or a drag from a text field, or from inside one, leaves its own selection to the browser while the page holds another, as Firefox keeps the page's when a click moves the focus into the field (B3-FABLE-23)", (t) => {
  // The page's selection, over a name drawn live: reading it at all is the leak.
  let read = 0;
  const doc = {
    getSelection: () => {
      read++;
      return { isCollapsed: false, rangeCount: 1, getRangeAt: () => assert.fail("the page's selection was read for a text field's copy or drag") };
    },
  } as unknown as Document;
  // Nodes as the drag listener tells them from other targets.
  class FakeNode {}
  const before = Object.getOwnPropertyDescriptor(globalThis, "Node");
  Object.defineProperty(globalThis, "Node", { value: FakeNode, configurable: true, writable: true });
  const node = <T extends object>(fields: T): T => Object.assign(Object.create(FakeNode.prototype) as object, fields) as T;
  const field = (tag: "input" | "textarea") => {
    const element: object = node({ nodeType: 1, tagName: tag.toUpperCase(), parentElement: null, closest: (selector: string) => (selector.split(",").some((s) => s.trim() === tag) ? element : null) });
    return element;
  };
  // A text node in a field reaches the field as its closest element.
  const inside = (tag: "input" | "textarea") => node({ nodeType: 3, parentElement: field(tag) });
  t.after(() => {
    if (before === undefined) delete (globalThis as { Node?: unknown }).Node;
    else Object.defineProperty(globalThis, "Node", before);
  });
  for (const target of [field("input"), field("textarea"), inside("textarea")]) {
    const put = new Map<string, string>();
    const data = { getData: (type: string) => put.get(type) ?? "", setData: (type: string, value: string) => void put.set(type, value), clearData: () => put.clear() } as unknown as DataTransfer;
    let prevented = false;
    copyStored({ target: target as unknown as EventTarget, clipboardData: data, defaultPrevented: false, preventDefault: () => (prevented = true) }, doc);
    assert.deepEqual([put.size, prevented], [0, false], "the clipboard and the default are the browser's");
    put.set("text/plain", "words the DM selected in the field");
    dragStored({ target: target as unknown as EventTarget, dataTransfer: data, defaultPrevented: false }, doc);
    assert.deepEqual([...put], [["text/plain", "words the DM selected in the field"]], "a drag carries the field's own text");
  }
  assert.equal(read, 0);
});
