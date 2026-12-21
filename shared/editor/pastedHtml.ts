import { cleanDescription } from "../pages.ts";
import { cleanSliceData } from "./check.ts";

/*
 * Pasted HTML, cut to what the editor's schema can read before
 * ProseMirror parses it (docs/design/m3-pages.md, section 5.4).
 *
 * ProseMirror parses pasted HTML into a detached document through its
 * `ProseMirrorClipboard` policy, where nothing runs or loads. Chrome still
 * checks the page's Content Security Policy as it parses there: an event
 * handler, a style attribute, a style sheet or a `base` in the clipboard is
 * refused and reported as a violation, and a refused style attribute takes
 * the bold and italic that Google Docs and Word write as inline styles
 * with it. So the HTML first passes through this allowlist, which reads it
 * as text and writes out only the elements and attributes the schema's
 * parse rules use, with bold and italic styles turned into `strong` and
 * `em`. Its output's every tag is one this writes, and its text and
 * attribute values are escaped, so however the input is formed, nothing
 * else reaches the parser. The schema still decides what the paste becomes.
 * An outside picture that is a decoration, an emoji or a small icon,
 * becomes its description's text (`isDecoration()`).
 * It reads the clipboard in one pass, however large or hostile, so a paste
 * of many tags or attributes cannot stall the tab.
 */

/**
 * Elements kept, by their tag, with the attributes each keeps. A map, so a
 * tag such as `constructor` or `__proto__` finds nothing an object would
 * inherit (M3C-ASTRA-05).
 */
const KEPT: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ["p", []],
  ["br", []],
  ["hr", []],
  ["h1", []],
  ["h2", []],
  ["h3", []],
  ["h4", []],
  ["h5", []],
  ["h6", []],
  ["b", []],
  ["strong", []],
  ["i", []],
  ["em", []],
  ["a", ["href"]],
  ["ul", ["data-type"]],
  ["ol", ["start"]],
  ["li", ["data-type", "data-checked"]],
  ["blockquote", []],
  ["table", []],
  ["thead", []],
  ["tbody", []],
  ["tfoot", []],
  ["tr", []],
  ["td", ["colspan", "rowspan", "colwidth"]],
  ["th", ["colspan", "rowspan", "colwidth"]],
  ["div", []],
  // A mention or a page link copied from Hoard names its target, which the client's parse rule reads as a new handle
  // (section 5.7), and a mention its stored text, which the rule takes as its text over any name drawn inside it
  // (docs/design/m4-audiences.md, section 5.11, M4C3-OPUS-12).
  ["span", ["data-type", "data-hoard-page", "data-text"]],
  // A picture keeps its description, its address and Hoard's own marks of an image copied in Hoard, its ID, campaign and
  // budget, and drops every other attribute, `srcset` among them (docs/design/m4b-images.md, section 5.6). The client's
  // parse rule reads each as a marker of an image to add, and nothing loads in the detached document it is parsed in.
  ["img", ["alt", "src", "data-hoard-image", "data-hoard-campaign", "data-hoard-owner"]],
]);

/** Elements whose content the browser reads as raw text up to their end tag, so a tag inside one is no tag. They go whole. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "noembed", "noframes", "iframe", "noscript", "plaintext"]);

/** Other elements dropped with everything inside them. */
const DROPPED = new Set(["template", "object", "select", "svg", "math", "head", "video", "audio", "canvas", "map", "frameset", "button", "datalist"]);

/** Elements with no end tag. */
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr", "keygen", "frame"]);

/** Where ProseMirror marks its own copies, so a paste from Hoard keeps its slice's depth (`cleanSliceData()`). */
const PM_SLICE = "data-pm-slice";

const NAME = /^[a-zA-Z][^\s/>\u0000]*/;

/** An attribute's name, as the browser reads it, up to whitespace, `/`, `>` or `=`. */
const ATTR_NAME = /[^\s/>=]*/y;

/** An unquoted attribute value, up to whitespace or `>`. */
const UNQUOTED = /[^\s>]*/y;

/** How deep kept elements nest. ProseMirror keeps 20 levels at most, so a tag past this is dropped and its text kept. */
const MAX_OPEN = 256;

/** An `&` that starts no entity, which escaping turns into `&amp;` and leaves an entity as it is, so text and values read the same after. */
const BARE_AMP = /&(?![a-zA-Z][a-zA-Z0-9]{0,31};|#[0-9]{1,7};|#[xX][0-9a-fA-F]{1,6};)/g;

type Tag = { kind: "start"; name: string; attrs: Map<string, string>; selfClosing: boolean } | { kind: "end"; name: string };

/** Escapes text for the content of an element. */
function escapeText(text: string): string {
  return text.replace(BARE_AMP, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Escapes plain text the cleaner wrote itself, every `&` included, since it holds no reference left to keep. */
function escapeAll(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Escapes an attribute's value for a double-quoted attribute. An entity stays, so `?a=1&amp;b=2` keeps its meaning. */
function escapeAttr(value: string): string {
  return value.replace(BARE_AMP, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Matches `pattern`, a sticky regex, at `at`. */
function matchAt(pattern: RegExp, html: string, at: number): string {
  pattern.lastIndex = at;
  return pattern.exec(html)?.[0] ?? "";
}

/** Reads a tag starting at `at`, which holds `<`. Returns it and where it ends, or null when the `<` starts no tag. */
function readTag(html: string, at: number): { tag: Tag; end: number } | null {
  const closing = html[at + 1] === "/";
  const nameStart = at + (closing ? 2 : 1);
  const name = NAME.exec(html.slice(nameStart, nameStart + 64))?.[0];
  if (!name) return null;
  let i = nameStart + name.length;
  const attrs = new Map<string, string>();
  let selfClosing = false;
  while (i < html.length) {
    const c = html[i]!;
    if (c === ">") {
      i++;
      break;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "/") {
      selfClosing = html[i + 1] === ">";
      i++;
      continue;
    }
    // A name starting with `=` takes it as its first character, as the browser reads it.
    const attrName = (matchAt(ATTR_NAME, html, i) || html[i]!).toLowerCase();
    i += attrName.length;
    while (i < html.length && /\s/.test(html[i]!)) i++;
    let value = "";
    if (html[i] === "=") {
      i++;
      while (i < html.length && /\s/.test(html[i]!)) i++;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        value = close === -1 ? html.slice(i + 1) : html.slice(i + 1, close);
        i = close === -1 ? html.length : close + 1;
      } else {
        value = matchAt(UNQUOTED, html, i);
        i += value.length;
      }
    }
    if (!attrs.has(attrName)) attrs.set(attrName, value);
  }
  const lower = name.toLowerCase();
  return { tag: closing ? { kind: "end", name: lower } : { kind: "start", name: lower, attrs, selfClosing }, end: i };
}

/** The decoded text of an attribute's value, for reading a style. Only the entities a style needs. */
function decoded(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}

/**
 * A declaration's value without its `!important`. A string test, since a
 * pattern of the form `\s*!important$` tries each space of a long run of
 * them again and takes time quadratic in its length.
 */
function withoutImportant(value: string): string {
  return value.endsWith("!important") ? value.slice(0, -"!important".length).trimEnd() : value;
}

/** What a style attribute says of weight and slant: bold, not bold, italic or not italic. */
function styleMarks(style: string): { bold: boolean | null; italic: boolean | null } {
  let bold: boolean | null = null;
  let italic: boolean | null = null;
  for (const declaration of decoded(style).split(";")) {
    const [prop, ...rest] = declaration.split(":");
    const value = withoutImportant(rest.join(":").trim().toLowerCase());
    switch (prop?.trim().toLowerCase()) {
      case "font-weight":
        bold = /^(bold|bolder|[6-9]00)$/.test(value) ? true : /^(normal|lighter|[1-5]00)$/.test(value) ? false : bold;
        break;
      case "font-style":
        italic = value === "italic" || value === "oblique" ? true : value === "normal" ? false : italic;
        break;
    }
  }
  return { bold, italic };
}

/** The most pixels a side of a decoration declares (Appendix C). */
const DECORATION_PX = 48;
const EMOJI_CLASSES = new Set(["emoji", "emojione", "twemoji", "c-emoji", "wp-smiley"]);
const EMOJI_ATTRIBUTES = ["data-emoji", "data-emoji-id", "data-emoji-name", "data-stringify-emoji"];
const EMOJI_ALT = /^:[A-Za-z0-9_+-]{1,64}:$/;

/**
 * Whether a declared width or height is a decoration's: at most 48, in
 * pixels or with no unit. Trimmed first, so the pattern has one run of
 * spaces to read, and reads a long one in one pass (M4B4-FABLE-1).
 */
function smallSide(value: string | null | undefined): boolean {
  if (value === null || value === undefined) return false;
  const side = /^(\d+(?:\.\d+)?)\s*(?:px)?$/i.exec(entities(value).trim());
  return side !== null && Number(side[1]) <= DECORATION_PX;
}

/**
 * Whether an outside `img` is a decoration, an emoji or an icon rather
 * than a picture (docs/design/m4b-images.md, section 5.6, D-261208-134,
 * Appendix C's markers): a declared width or height of at most 48 px, an
 * `alt` of the `:name:` form, an emoji's class, `data-type` or
 * `data-stringify-type`, or one of the emoji data attributes. Hoard's own
 * copy of an image is never one. A decoration becomes its `alt` text in
 * place, so a chat app's emoji neither splits its paragraph nor spends a
 * fetch. `attr` reads an attribute's value as written, or null.
 */
export function isDecoration(attr: (name: string) => string | null | undefined): boolean {
  if (attr("data-hoard-image") != null) return false;
  if (smallSide(attr("width")) || smallSide(attr("height"))) return true;
  const alt = attr("alt");
  if (alt != null && EMOJI_ALT.test(entities(alt).trim())) return true;
  const classes = (attr("class") ?? "").toLowerCase().split(/\s+/);
  if (classes.some((c) => EMOJI_CLASSES.has(c))) return true;
  for (const name of ["data-type", "data-stringify-type"]) if (entities(attr(name) ?? "").trim().toLowerCase() === "emoji") return true;
  return EMOJI_ATTRIBUTES.some((name) => attr(name) != null);
}

/**
 * The text of an attribute's value with its character references
 * decoded: numeric ones, and the named ones a description needs. Another
 * named reference stays as written. Where the text is written out again,
 * as a decoration's `alt` is, its `&` is escaped, so such a reference
 * shows as its letters, as `&eacute;`. That is display only, and browsers
 * rarely write one to the clipboard.
 */
function entities(value: string): string {
  return value.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos|nbsp);/g, (whole, ref: string) => {
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
    if (!ref.startsWith("#")) return named[ref] ?? whole;
    const code = ref[1] === "x" || ref[1] === "X" ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** An open element: its tag, what it wrote that its end tag closes, innermost last, and the pictures that follow its end. */
type Open = { name: string; closes: string[]; after: string };

/**
 * Elements of a line of text, a picture inside which is written after the
 * element ends, so it becomes a block after its paragraph rather than
 * splitting it (docs/design/m4b-images.md, section 5.6).
 */
const TEXT_LINES = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6"]);

/** An element's end tags, then the pictures held for after it. */
function closing(element: Open): string {
  return element.closes.reverse().map((name) => `</${name}>`).join("") + element.after;
}

/** Pasted HTML cut to the elements and attributes the schema reads. */
export function cleanPastedHtml(html: string): { html: string } {
  let out = "";
  const open: Open[] = [];
  /** The dropped element being skipped, and how deep in it the reader is. */
  let dropping: { name: string; depth: number } | null = null;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    const textEnd = lt === -1 ? html.length : lt;
    if (textEnd > i && !dropping) out += escapeText(html.slice(i, textEnd));
    if (lt === -1) break;
    i = lt;
    // Comments, doctypes, CDATA and processing instructions go whole.
    if (html.startsWith("<!--", i)) {
      const close = html.indexOf("-->", i + 4);
      i = close === -1 ? html.length : close + 3;
      continue;
    }
    if (html[i + 1] === "!" || html[i + 1] === "?") {
      const close = html.indexOf(">", i);
      i = close === -1 ? html.length : close + 1;
      continue;
    }
    const read = readTag(html, i);
    if (!read) {
      if (!dropping) out += "&lt;";
      i++;
      continue;
    }
    i = read.end;
    const { tag } = read;
    if (dropping) {
      if (tag.name === dropping.name) dropping.depth += tag.kind === "start" && !tag.selfClosing ? 1 : tag.kind === "end" ? -1 : 0;
      if (dropping.depth === 0) dropping = null;
      continue;
    }
    if (tag.kind === "start") {
      if (RAW_TEXT.has(tag.name)) {
        // Raw text runs to its end tag, whatever it holds. The names are this file's own, so safe in a pattern.
        const end = new RegExp(`</${tag.name}`, "ig");
        end.lastIndex = i;
        const close = end.exec(html)?.index ?? -1;
        const after = close === -1 ? -1 : html.indexOf(">", close);
        i = after === -1 ? html.length : after + 1;
        continue;
      }
      if (DROPPED.has(tag.name)) {
        if (!tag.selfClosing) dropping = { name: tag.name, depth: 1 };
        continue;
      }
      // A decoration is its description, cleaned as one is, where it stood in the line.
      if (tag.name === "img" && isDecoration((name) => tag.attrs.get(name))) {
        out += escapeAll(cleanDescription(entities(tag.attrs.get("alt") ?? "")));
        continue;
      }
      const kept = open.length < MAX_OPEN ? KEPT.get(tag.name) : undefined;
      const style = tag.attrs.get("style");
      const marks = style === undefined ? { bold: null, italic: null } : styleMarks(style);
      const closes: string[] = [];
      // Docs wraps a whole paste in a b of normal weight, and Word italic in a span: the style decides, not the tag.
      const plainB = (tag.name === "b" && marks.bold === false) || (tag.name === "i" && marks.italic === false);
      if (kept && !plainB) {
        const attrs = kept.flatMap((name) => (tag.attrs.has(name) ? [` ${name}="${escapeAttr(tag.attrs.get(name)!)}"`] : []));
        // ProseMirror's own slice data stays only in a form it can read and the body's bounds allow.
        const slice = tag.attrs.has(PM_SLICE) ? cleanSliceData(decoded(tag.attrs.get(PM_SLICE)!)) : null;
        if (slice !== null) attrs.push(` ${PM_SLICE}="${escapeAttr(slice)}"`);
        const written = `<${tag.name}${attrs.join("")}>`;
        // The outermost line holds it, so a picture in lines nested by a careless source still follows them all, and a second
        // cleaning moves nothing.
        const line = tag.name === "img" ? open.find((o) => TEXT_LINES.has(o.name) && o.closes.includes(o.name)) : undefined;
        if (line !== undefined) line.after += written;
        else out += written;
        if (!VOID.has(tag.name)) closes.push(tag.name);
      }
      // A `/>` closes nothing in HTML outside SVG and MathML, which go whole, so only a void element has no end.
      if (VOID.has(tag.name) || open.length >= MAX_OPEN) continue;
      if (marks.bold && tag.name !== "b" && tag.name !== "strong") {
        out += "<strong>";
        closes.push("strong");
      }
      if (marks.italic && tag.name !== "i" && tag.name !== "em") {
        out += "<em>";
        closes.push("em");
      }
      open.push({ name: tag.name, closes, after: "" });
      continue;
    }
    // An end tag closes the innermost open element of its name, and everything opened inside it.
    const at = open.map((o) => o.name).lastIndexOf(tag.name);
    if (at === -1) continue;
    for (const element of open.splice(at).reverse()) out += closing(element);
  }
  for (const element of open.reverse()) out += closing(element);
  return { html: out };
}
