import { isDecoration } from "#shared/editor/pastedHtml.ts";
import { PastedImages } from "../editor/pastedImages.ts";
import type { ImageSource } from "./imageAdds.ts";
import { checkImageFile, PickError } from "./imageUpload.ts";
import { IMAGE_WORDS } from "./imageWords.ts";

/*
 * A paste into **Add a cover** (docs/design/m4b-covers.md, sections 5.1
 * and 8): an image file, or Hoard's own copy of an image, read as the
 * editor reads one (docs/design/m4b-images.md, section 5.6). A copy of an
 * image of this page's campaign and budget is that image again, by its
 * ID, and any other is read from its address there and uploaded again,
 * as is a `data:` picture. An outside picture's address is fetched by the
 * server while it fetches images by address, and dropped with the
 * editor's words while it does not (docs/design/m4b-images.md, section
 * 5.5). A decoration, an emoji or a small icon, is no picture here, as the
 * editor makes one text (`isDecoration()`), and the first picture after
 * it is the cover (D-261212-6).
 *
 * The page's Trusted Types policy lets no script but ProseMirror's parse
 * pasted HTML, so the sheet reads the `img` tags' attributes as text, in
 * order, up to the first that is no decoration. Only tags' attributes are
 * read, and the classifying is the editor's own (`PastedImages.read()`),
 * so a paste means the same in both.
 */

/** What a paste into the sheet adds, or null when it holds no picture. */
export type CoverPaste =
  /** An image of this page's campaign and budget, by its ID, with its copy's description. */
  | { kind: "image"; id: string; alt: string }
  /** A picture to upload for the page, with its description, if it came with one. */
  | { kind: "upload"; source: ImageSource; alt: string }
  /** A paste that adds nothing, with the words that say why. */
  | { kind: "refused"; words: string };

/** The character references an attribute's value may hold, which the `img` tag's own text keeps as written. A browser writes U+00A0 as `&nbsp;`. */
function decoded(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (whole, ref: string) => {
    const lower = ref.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    if (lower === "nbsp") return "\u00a0";
    const code = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** HTML's whitespace between attributes. */
function isSpace(c: string | undefined): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
}

type ImageTag = { getAttribute(name: string): string | null };

/**
 * The `img` tags of a paste's HTML, in order, each by its attributes, by
 * name in lower case. One pass from the start, each character read once:
 * a pattern that tries again from each `<img` scans the rest of a paste
 * full of unclosed tags again each time, which a page's copy handler can
 * make freeze the tab. So `<img` is read as a tag only when whitespace,
 * `/` or `>` follows it, as a parser reads one, the next search starts
 * where a tag ended, and a tag the paste never closes, or a quoted value
 * it never ends, ends the reading there.
 */
function* imageTags(html: string): Generator<ImageTag> {
  let at = 0;
  for (;;) {
    at = html.indexOf("<", at);
    if (at === -1) return;
    if (html.slice(at + 1, at + 4).toLowerCase() !== "img" || !(isSpace(html[at + 4]) || html[at + 4] === "/" || html[at + 4] === ">")) {
      at += 1;
      continue;
    }
    const read = tagFrom(html, at + 4);
    if (read === null) return;
    yield read.tag;
    at = read.end;
  }
}

/** One tag's attributes, read from just after its name, and where it ends, or null when the paste never closes it. */
function tagFrom(html: string, from: number): { tag: ImageTag; end: number } | null {
  const attributes = new Map<string, string>();
  let i = from;
  for (;;) {
    while (isSpace(html[i]) || html[i] === "/") i++;
    if (i >= html.length) return null;
    if (html[i] === ">") return { tag: { getAttribute: (name) => attributes.get(name.toLowerCase()) ?? null }, end: i + 1 };
    // A name runs to whitespace, `/`, `>` or `=`, though one may begin with `=`, as a parser reads it.
    const nameStart = i;
    i++;
    while (i < html.length && !isSpace(html[i]) && html[i] !== "/" && html[i] !== ">" && html[i] !== "=") i++;
    const name = html.slice(nameStart, i).toLowerCase();
    while (isSpace(html[i])) i++;
    let value = "";
    if (html[i] === "=") {
      i++;
      while (isSpace(html[i])) i++;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const end = html.indexOf(quote, i + 1);
        if (end === -1) return null;
        value = html.slice(i + 1, end);
        i = end + 1;
      } else {
        const valueStart = i;
        while (i < html.length && !isSpace(html[i]) && html[i] !== ">") i++;
        value = html.slice(valueStart, i);
      }
    }
    // The first of a repeated attribute counts, as a parser keeps it.
    if (!attributes.has(name)) attributes.set(name, decoded(value));
  }
}

/** The attributes of the first `img` tag in a paste's HTML, or null when it holds none. */
export function firstImageTag(html: string): ImageTag | null {
  for (const tag of imageTags(html)) return tag;
  return null;
}

/**
 * The first `img` tag in a paste's HTML that is no decoration, an emoji
 * or a small icon (`isDecoration()`), or null. A cover is never one, so a
 * chat's emoji or a 40 px avatar before a picture leaves the picture to
 * be the cover (D-261212-6).
 */
export function firstPicture(html: string): ImageTag | null {
  for (const tag of imageTags(html)) if (!isDecoration((name) => tag.getAttribute(name))) return tag;
  return null;
}

/**
 * What a paste adds as the cover. Hoard's own copy of an image comes
 * first, since a copy in Hoard carries its ID and no file, then an image
 * file, as one copied in Finder or with a browser's Copy image, then a
 * picture in the paste's HTML. `here` names the page's campaign and its
 * budget, `dms` or the writer's own account, as the editor's paste does,
 * and whether the server fetches images by address.
 */
export function coverPaste(paste: { files: readonly File[]; html: string }, here: { campaign: string; budget: string; fetches: boolean }): CoverPaste | null {
  const tag = paste.html === "" ? null : firstPicture(paste.html);
  const reader = new PastedImages({ campaign: here.campaign, budget: () => here.budget });
  const read = tag === null ? null : reader.read(tag);
  if (read !== null && tag?.getAttribute("data-hoard-image") != null) {
    const source = reader.source(read.asset);
    if (source === null) return { kind: "image", id: read.asset, alt: read.alt };
    if (source.kind === "copy") return { kind: "upload", source, alt: read.alt };
  }
  const file = paste.files.find((f) => f.type.startsWith("image/")) ?? paste.files[0];
  if (file !== undefined) {
    try {
      checkImageFile(file);
    } catch (err) {
      if (err instanceof PickError) return { kind: "refused", words: err.message };
      throw err;
    }
    return { kind: "upload", source: { kind: "file", file }, alt: "" };
  }
  if (read === null) return null;
  const source = reader.source(read.asset);
  if (source === null) return { kind: "image", id: read.asset, alt: read.alt };
  if (source.kind === "copy" || source.kind === "data") return { kind: "upload", source, alt: read.alt };
  if (source.kind === "address" && here.fetches) return { kind: "upload", source, alt: read.alt };
  return { kind: "refused", words: IMAGE_WORDS.someDropped };
}
