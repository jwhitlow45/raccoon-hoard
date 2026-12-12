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
 * as is a `data:` picture. An outside picture's address is fetched in
 * commit 4, so until then it is dropped with the editor's words.
 *
 * The page's Trusted Types policy lets no script but ProseMirror's parse
 * pasted HTML, so the sheet reads the first `img` tag's attributes as
 * text. Only that tag's attributes are read, and the classifying is the
 * editor's own (`PastedImages.read()`), so a paste means the same in both.
 */

/** What a paste into the sheet adds, or null when it holds no picture. */
export type CoverPaste =
  /** An image of this page's campaign and budget, by its ID, with its copy's description. */
  | { kind: "image"; id: string; alt: string }
  /** A picture to upload for the page, with its description, if it came with one. */
  | { kind: "upload"; source: ImageSource; alt: string }
  /** A paste that adds nothing, with the words that say why. */
  | { kind: "refused"; words: string };

/** The character references an attribute's value may hold, which the `img` tag's own text keeps as written. */
function decoded(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, ref: string) => {
    const lower = ref.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    const code = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** The attributes of the first `img` tag in a paste's HTML, by name in lower case, or null when it holds none. */
export function firstImageTag(html: string): { getAttribute(name: string): string | null } | null {
  const tag = /<img\b((?:[^>"']|"[^"]*"|'[^']*')*)>/i.exec(html);
  if (tag === null) return null;
  const attributes = new Map<string, string>();
  for (const a of tag[1]!.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const name = a[1]!.toLowerCase();
    // The first of a repeated attribute counts, as a parser keeps it.
    if (!attributes.has(name)) attributes.set(name, decoded(a[2] ?? a[3] ?? a[4] ?? ""));
  }
  return { getAttribute: (name) => attributes.get(name.toLowerCase()) ?? null };
}

/**
 * What a paste adds as the cover. Hoard's own copy of an image comes
 * first, since a copy in Hoard carries its ID and no file, then an image
 * file, as one copied in Finder or with a browser's Copy image, then a
 * picture in the paste's HTML. `here` names the page's campaign and its
 * budget, `dms` or the writer's own account, as the editor's paste does.
 */
export function coverPaste(paste: { files: readonly File[]; html: string }, here: { campaign: string; budget: string }): CoverPaste | null {
  const tag = paste.html === "" ? null : firstImageTag(paste.html);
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
  return { kind: "refused", words: IMAGE_WORDS.someDropped };
}
