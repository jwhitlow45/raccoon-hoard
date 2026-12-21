import assert from "node:assert/strict";
import { describe, test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { cleanPastedHtml } from "./pastedHtml.ts";

/*
 * The paste allowlist (docs/design/m3-pages.md, section 5.4): word
 * processors' HTML keeps what the schema reads, with inline bold and
 * italic as tags, and any input, however hostile or malformed, comes out
 * as nothing but allowlisted tags and attributes around escaped text. The
 * browser test pastes the same samples and checks the Content Security
 * Policy and what renders.
 */

const clean = (html: string) => cleanPastedHtml(html).html;

/** Each attribute an element may keep, besides ProseMirror's own slice mark on any of them. */
const ALLOWED: Record<string, readonly string[]> = {
  p: [],
  br: [],
  hr: [],
  h1: [],
  h2: [],
  h3: [],
  h4: [],
  h5: [],
  h6: [],
  b: [],
  strong: [],
  i: [],
  em: [],
  a: ["href"],
  ul: ["data-type"],
  ol: ["start"],
  li: ["data-type", "data-checked"],
  blockquote: [],
  table: [],
  thead: [],
  tbody: [],
  tfoot: [],
  tr: [],
  td: ["colspan", "rowspan", "colwidth"],
  th: ["colspan", "rowspan", "colwidth"],
  div: [],
  span: ["data-type", "data-hoard-page", "data-text"],
  img: ["alt", "src", "data-hoard-image", "data-hoard-campaign", "data-hoard-owner"],
};
const VOID = new Set(["br", "hr", "img"]);

/**
 * Reads the cleaner's output strictly: every `<` starts a tag of the
 * allowlist with only its attributes, each double-quoted with no `<`, `>`
 * or `"` inside, and every element but a void one closes in order.
 */
function wellFormed(out: string): void {
  const open: string[] = [];
  const tag = /<(\/?)([a-z0-9]+)((?: [a-z-]+="[^"<>]*")*)>/y;
  let i = 0;
  while (i < out.length) {
    const lt = out.indexOf("<", i);
    const text = out.slice(i, lt === -1 ? out.length : lt);
    assert.equal(text.includes(">"), false, `a bare > in text: ${JSON.stringify(text)}`);
    if (lt === -1) break;
    tag.lastIndex = lt;
    const m = tag.exec(out);
    assert.ok(m, `a < that starts no allowed tag at ${lt}: ${JSON.stringify(out.slice(lt, lt + 40))}`);
    const [whole, closing, name, attrs] = m;
    const allowed = Object.hasOwn(ALLOWED, name!) ? ALLOWED[name!] : undefined;
    assert.ok(allowed, `an element off the list: ${name}`);
    for (const [, attr] of attrs!.matchAll(/ ([a-z-]+)="[^"<>]*"/g)) assert.ok(allowed.includes(attr!) || attr === "data-pm-slice", `${name} kept ${attr}`);
    if (closing) {
      assert.equal(attrs, "");
      assert.equal(open.pop(), name, "elements close in order");
    } else if (!VOID.has(name!)) open.push(name!);
    i = lt + whole!.length;
  }
  assert.deepEqual(open, [], "every element closes");
}

describe("pasted HTML", () => {
  test("a Google Docs paste keeps its headings, lists, table and link, with its inline bold and italic as tags and its outer b of normal weight gone", () => {
    const docs =
      '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><h1 dir="ltr"><span style="font-size:20pt;">Docs title</span></h1><p dir="ltr"><span style="font-weight:700;">Docs bold</span><span style="font-weight:400;"> and </span><span style="font-style:italic;font-weight:400;">Docs italic</span></p><ul><li dir="ltr"><p dir="ltr"><span>Docs item</span></p></li></ul><table><tbody><tr><td><p><span>cell</span></p></td></tr></tbody></table><p dir="ltr"><a href="https://example.com/?a=1&amp;b=2" style="text-decoration:none;"><span style="color:#1155cc;">Docs link</span></a></p></b>';
    assert.equal(
      clean(docs),
      '<h1><span>Docs title</span></h1><p><span><strong>Docs bold</strong></span><span> and </span><span><em>Docs italic</em></span></p><ul><li><p><span>Docs item</span></p></li></ul><table><tbody><tr><td><p><span>cell</span></p></td></tr></tbody></table><p><a href="https://example.com/?a=1&amp;b=2"><span>Docs link</span></a></p>',
    );
  });

  test("a Word paste loses its style sheet, classes and comments, and keeps bold and italic as tags or styles", () => {
    const word =
      "<html xmlns:o=\"urn:schemas-microsoft-com:office:office\"><head><style>p.MsoNormal{margin:0;font-family:Calibri}</style></head><body><!--StartFragment--><p class=MsoNormal><b>Word bold</b> <i>Word italic</i> <span style='font-weight:bold'>styled bold</span> <span style='font-style:italic'>styled italic</span> <i style='font-style:normal'>not italic</i></p><h5>Word heading</h5><ol start=4><li class=MsoListParagraph>Word item</li></ol><!--EndFragment--></body></html>";
    assert.equal(
      clean(word),
      '<p><b>Word bold</b> <i>Word italic</i> <span><strong>styled bold</strong></span> <span><em>styled italic</em></span> not italic</p><h5>Word heading</h5><ol start="4"><li>Word item</li></ol>',
    );
  });

  test("scripts, styles, frames, SVG and their content go, as do event handlers, styles, classes and every attribute off the list", () => {
    const hostile =
      '<p onclick="steal()" style="color:red" class="x" id="y" title="t">Hello <img src=x onerror="steal()"> <a href="javascript:steal()" target="_blank" rel="opener" onmouseover=steal()>link</a></p><script>steal()</script><style>*{background:url(https://evil.example/)}</style><iframe srcdoc="<script>steal()</script>">inside</iframe><svg><script>steal()</script><a href="x">svg link</a></svg><base href="https://evil.example/"><link rel="stylesheet" href="https://evil.example/s.css"><form action="https://evil.example/"><input name="q" value="v"><button formaction="x">Go</button></form><math><mi xlink:href="javascript:steal()">m</mi></math><object data="x">obj</object><template><p>t</p></template><noscript><p>ns</p></noscript><textarea><p>ta</p></textarea>';
    const out = cleanPastedHtml(hostile);
    assert.equal(out.html, '<p>Hello  <a href="javascript:steal()">link</a></p><img src="x">');
    wellFormed(out.html);
  });

  test("malformed HTML comes out well formed: stray brackets, unclosed and misnested tags, quotes in values, upper case and comments", () => {
    assert.equal(clean("a < b and c > d & e &amp; f"), "a &lt; b and c &gt; d &amp; e &amp; f");
    assert.equal(clean("<P>One<B>two</P>three"), "<p>One<b>two</b></p>three");
    assert.equal(clean("<b><i>x</b>y</i>"), "<b><i>x</i></b>y");
    assert.equal(clean(`<a href='say "hi" <now>'>q</a>`), '<a href="say &quot;hi&quot; &lt;now&gt;">q</a>');
    assert.equal(clean('<a href="x>y">z</a>'), '<a href="x&gt;y">z</a>');
    assert.equal(clean("<!-- <script>steal()</script> -->kept<!DOCTYPE html><?xml x?>"), "kept");
    assert.equal(clean("<p/>text<br/>"), "<p>text<br></p>");
    assert.equal(clean("<script>never closed <p>x</p>"), "");
    assert.equal(clean("<p>open <em>to the end"), "<p>open <em>to the end</em></p>");
    assert.equal(clean("<sCrIpT>steal()</ScRiPt>after"), "after");
    // A style's content is raw text to its first end tag, whatever looks like a tag inside it, as the browser reads it.
    assert.equal(clean('<style>x<y title="</style>">z</style><p>after</p>'), '"&gt;z<p>after</p>');
    assert.equal(clean('<p data-pm-slice="1 1 []" data-x="y">pm</p>'), '<p data-pm-slice="1 1 []">pm</p>');
  });

  test("a tag or attribute named as an object's own property, constructor or __proto__ among them, is dropped like any other off the list (M3C-ASTRA-05)", () => {
    for (const name of ["constructor", "toString", "hasOwnProperty", "valueOf", "prototype"]) {
      assert.equal(clean(`<p>a</p><${name}>x</${name}>`), "<p>a</p>x");
      assert.equal(clean(`<p ${name}="y">a</p>`), "<p>a</p>");
    }
    // No tag starts with an underscore, so the browser reads this one as text, and so does the cleaner.
    assert.equal(clean("<p>a</p><__proto__>x</__proto__>"), "<p>a</p>&lt;__proto__&gt;x&lt;/__proto__&gt;");
    assert.equal(clean('<p __proto__="y">a</p>'), "<p>a</p>");
  });

  test("ProseMirror's slice data stays only in a form it can read, its depths and context within the body's bounds (M3C-ASTRA-06)", () => {
    const kept = (value: string) => clean(`<p data-pm-slice="${value.replace(/"/g, "&quot;")}">x</p>`);
    assert.equal(kept('2 2 ["bulletList",null,"listItem",null]'), '<p data-pm-slice="2 2 [&quot;bulletList&quot;,null,&quot;listItem&quot;,null]">x</p>');
    assert.equal(kept('1 1 -3 ["heading",{"level":2}]'), '<p data-pm-slice="1 1 -3 [&quot;heading&quot;,{&quot;level&quot;:2}]">x</p>');
    for (const hostile of ["0 0 null", "0 0 {}", '0 0 ["image",null]', '0 0 ["image",{}]', "0 0 [1,2]", '0 0 ["doc",null]', '0 0 ["text",null]', '0 0 ["constructor",null]', '0 0 ["__proto__",null]', '0 0 ["heading",{"level":9}]', '0 0 ["paragraph",{"x":1}]', '0 0 ["bulletList"]', "21 0 []", "0 21 []", "1 1 -4 []", "1 1", "x 1 []", `0 0 ${JSON.stringify(Array.from({ length: 21 }, () => ["blockquote", null]).flat())}`]) {
      assert.equal(kept(hostile), "<p>x</p>", hostile);
    }
  });

  test("a mention or a page link copied from Hoard keeps the page it names and a mention its stored text, and nothing else of its own (section 5.7, M4C3-OPUS-12)", () => {
    const page = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
    const copied = `<p>Ask <span data-type="pageMention" data-hoard-page="${page}" data-text="The Harbormaster" data-link="secret" class="x" contenteditable="false">Mira Vell</span> about <span data-type="pageLink" data-hoard-page="${page}" onclick="steal()">the docks</span></p>`;
    assert.equal(cleanPastedHtml(copied).html, `<p>Ask <span data-type="pageMention" data-hoard-page="${page}" data-text="The Harbormaster">Mira Vell</span> about <span data-type="pageLink" data-hoard-page="${page}">the docks</span></p>`);
    // An anchor keeps its address alone, so no other element carries a page's ID through.
    assert.equal(cleanPastedHtml(`<a href="https://example.com/" data-hoard-page="${page}">x</a>`).html, '<a href="https://example.com/">x</a>');
  });

  test("a picture keeps its description, its address and Hoard's own marks of a copied image, and nothing else, srcset among them (docs/design/m4b-images.md, section 5.6)", () => {
    const id = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
    assert.equal(
      clean(`<p>A<img src="https://example.com/a.png" srcset="https://evil.example/b.png 2x" alt="A rusted key" width="640" class="photo" onerror="steal()" style="x" loading="eager" data-hoard-image="${id}" data-hoard-campaign="${id}" data-hoard-owner="dms" data-x="y"></p>`),
      `<p>A</p><img alt="A rusted key" src="https://example.com/a.png" data-hoard-image="${id}" data-hoard-campaign="${id}" data-hoard-owner="dms">`,
    );
    assert.equal(clean('<img src="data:image/png;base64,iVBOR" alt=\'"><script>\'>'), '<img alt="&quot;&gt;&lt;script&gt;" src="data:image/png;base64,iVBOR">');
    // A picture has no end tag, so one written with an end tag closes nothing that follows it.
    assert.equal(clean('<img src="x"></img><p>after</p>'), '<img src="x"><p>after</p>');
  });

  test("a picture inside a line of text is written after the line, so it becomes a block after its paragraph and the paragraph stays whole", () => {
    assert.equal(clean('<p>Before <b>bold<img src="a"></b> after</p><p>next</p>'), '<p>Before <b>bold</b> after</p><img src="a"><p>next</p>');
    assert.equal(clean('<h2>Map <img alt="m" src="b"> of <img src="c">Vel</h2>'), '<h2>Map  of Vel</h2><img alt="m" src="b"><img src="c">');
    assert.equal(clean('<p>open <img src="d">'), '<p>open </p><img src="d">', "a line never closed still ends before its pictures");
    // In a list item or a cell with no paragraph of its own, the picture stays where it stood, inside the item.
    assert.equal(clean('<ul><li>item <img src="e"> rest</li></ul>'), '<ul><li>item <img src="e"> rest</li></ul>');
    // A b of normal weight writes no tag of its own, so a picture inside it still follows its paragraph.
    assert.equal(clean('<b style="font-weight:normal"><p>x<img src="f"></p></b>'), '<p>x</p><img src="f">');
  });

  test("an outside picture that is a decoration, an emoji or a small icon by Appendix C's markers, becomes its description's text in place, cleaned, and every other picture stays (D-261208-134)", () => {
    // Discord's and Slack's emoji, a wiki's icon, and each other marker alone.
    assert.equal(clean('<p>Nice <img class="emoji" alt=":thumbsup:" src="https://cdn.discordapp.com/emojis/1.png" draggable="false"> work</p>'), "<p>Nice :thumbsup: work</p>");
    assert.equal(clean('<p>ok <img class="c-emoji c-emoji__medium" data-stringify-type="emoji" data-stringify-emoji=":smile:" alt=":smile:" src="https://a.slack-edge.com/s.png"></p>'), "<p>ok :smile:</p>");
    assert.equal(clean('<p>Note <img alt="Information icon" src="https://w.example.org/i.png" width="16" height="16"> here</p>'), "<p>Note Information icon here</p>");
    const decorations = [
      'width="48"',
      'height="48px"',
      'width=" 20 PX "',
      'width="0"',
      'class="Twemoji big"',
      'class="emojione"',
      'class="wp-smiley"',
      'data-type="emoji"',
      'data-stringify-type="Emoji"',
      "data-emoji",
      'data-emoji-id="1"',
      'data-emoji-name="x"',
      'data-stringify-emoji=""',
    ];
    for (const marker of decorations) assert.equal(clean(`<p>a<img ${marker} alt="Icon" src="https://example.com/i.png">b</p>`), "<p>aIconb</p>", marker);
    assert.equal(clean('<p>a<img alt=":party_parrot+1:" src="https://example.com/p.gif">b</p>'), "<p>a:party_parrot+1:b</p>", "an alt of the :name: form");
    // Its description is cleaned as a description is, its references read, and it never becomes markup.
    assert.equal(clean('<p><img width="12" alt="One&#10;two&amp;&lt;b&gt;‏ three"></p>'), "<p>One two&amp;&lt;b&gt; three</p>");
    assert.equal(clean('<p>x<img width="12" src="https://example.com/i.png">y</p>'), "<p>xy</p>", "a decoration with no description leaves nothing");
    // A picture is no decoration: a side past 48, a percentage, a class or alt that only looks like one, or Hoard's own copy.
    const pictures = ['width="49"', 'height="100%"', 'width="12em"', 'class="emojis"', 'alt=":not an emoji:"', 'alt="::"', 'data-type="emojis"'];
    for (const marker of pictures) assert.match(clean(`<p>a<img ${marker} src="https://example.com/i.png">b</p>`), /^<p>ab<\/p><img /, marker);
    const id = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
    assert.equal(clean(`<p>a<img width="16" class="emoji" data-hoard-image="${id}" alt="Seal"></p>`), `<p>a</p><img alt="Seal" data-hoard-image="${id}">`);
  });

  test("a large hostile clipboard is read in one pass", () => {
    for (const html of ["<script>".repeat(100_000), "<script></script>".repeat(60_000), "<STYLE></STYLE>x".repeat(50_000), `<p ${"a ".repeat(500_000)}>`, "<div>".repeat(200_000), `<a href=${"x".repeat(1_000_000)}>`, "</p>".repeat(200_000), "<b>".repeat(50_000) + "</i>".repeat(50_000), `<img width="1${" ".repeat(1_000_000)}x">`, `<img height="1${" ".repeat(1_000_000)}px x">`, `<span style="font-weight:a${" ".repeat(1_000_000)}b">x</span>`]) {
      const started = performance.now();
      wellFormed(clean(html));
      assert.ok(performance.now() - started < 2_000, `${html.slice(0, 20)}… took too long`);
    }
  });

  test("any input comes out as allowlisted tags around escaped text, and cleaning it again changes nothing", () => {
    // Names an object inherits, so a lookup that reads them from a plain object fails here (M3C-ASTRA-05).
    const inherited = ["constructor", "__proto__", "toString", "hasOwnProperty"];
    const names = [...Object.keys(ALLOWED), "script", "style", "iframe", "svg", "math", "img", "textarea", "title", "button", "select", "base", "meta", "object", "template", "noscript", "x-y", "scriptx", "P", "SCRIPT", ...inherited];
    const attrNames = ["href", "src", "srcset", "alt", "onclick", "onerror", "style", "class", "width", "data-emoji", "start", "colspan", "data-type", "data-checked", "data-pm-slice", "data-hoard-page", "data-text", "data-hoard-image", "data-hoard-campaign", "data-hoard-owner", "xlink:href", "=", "/", "id", ...inherited];
    const values = fc.oneof(
      fc.string({ maxLength: 12 }),
      fc.constantFrom("javascript:alert(1)", "font-weight:bold", "font-style:italic", "font-weight:normal", "https://example.com/?a=1&amp;b=2", '">', "'", "<script>", "&quot;", "4", "taskList", "0 0 null", "1 1 []", "1 1 [&quot;bulletList&quot;,null]", "emoji", ":a:", "&lt;b&gt;", "&#10;"),
    );
    const attr = fc.tuple(fc.constantFrom(...attrNames), fc.option(values, { nil: undefined }), fc.constantFrom('"', "'", "")).map(([name, value, quote]) => (value === undefined ? ` ${name}` : ` ${name}=${quote}${value}${quote}`));
    const piece = fc.oneof(
      fc.string({ maxLength: 8 }),
      fc.constantFrom("<", ">", "&", "&amp;", "&lt;", "</", "<!--", "-->", "<!", "<?", "/>", '"', "'", "\u0000"),
      fc.tuple(fc.constantFrom(...names), fc.array(attr, { maxLength: 3 }), fc.constantFrom(">", "/>", "")).map(([name, attrs, end]) => `<${name}${attrs.join("")}${end}`),
      fc.constantFrom(...names).map((name) => `</${name}>`),
    );
    holds(
      fc.property(fc.array(piece, { maxLength: 40 }), (pieces) => {
        const out = clean(pieces.join(""));
        wellFormed(out);
        assert.equal(clean(out), out, "cleaning again changes nothing");
      }),
      2_000,
    );
  });
});
