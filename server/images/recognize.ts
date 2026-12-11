/*
 * Recognition by the first bytes (docs/design/m4b-images.md, section 5.4,
 * D-261208-144), in the decoder child: JPEG, PNG and APNG, GIF and WebP by
 * their signatures, and AVIF or HEIC by a brand of their first `ftyp` box,
 * only to refuse them with words of their own. A file's name or its sent
 * type decides nothing. SVG has no signature, being text, so it never
 * matches. With four types left, a signature check is a few lines, which
 * keeps `file-type`'s parsers and their dependencies off the path a
 * hostile file takes.
 */

/** The four types the server decodes, in sharp's names for them. */
export type ImageFormat = "jpeg" | "png" | "gif" | "webp";

/** What the first bytes say: one of the four, an AVIF or HEIC file to refuse by name, or anything else. */
export type Recognized = ImageFormat | "avif" | null;

/** How many bytes recognition reads, enough for an `ftyp` box with many compatible brands. */
export const RECOGNITION_BYTES = 4_096;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The brands that name an AVIF or a HEIC file, major or compatible (section 5.4). */
export const HEIF_BRANDS: ReadonlySet<string> = new Set(["avif", "avis", "heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"]);

function startsWith(head: Uint8Array, bytes: readonly number[], at = 0): boolean {
  if (head.length < at + bytes.length) return false;
  return bytes.every((b, i) => head[at + i] === b);
}

function ascii(head: Uint8Array, at: number, length: number): string {
  return String.fromCharCode(...head.subarray(at, at + length));
}

/**
 * The brands of a file's first box when it is an `ftyp` box: its major
 * brand and each compatible brand, read only as far as the box and the
 * bytes given reach. Null when the first box is no `ftyp`.
 */
export function ftypBrands(head: Uint8Array): string[] | null {
  if (head.length < 16 || ascii(head, 4, 4) !== "ftyp") return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const size = view.getUint32(0);
  // A size of 0 runs to the file's end, and 1 is a 64-bit size after the type, which no real ftyp box needs: either way the
  // brands are read as far as the bytes given go.
  const end = size >= 16 ? Math.min(size, head.length) : head.length;
  const brands = [ascii(head, 8, 4)];
  for (let at = 16; at + 4 <= end; at += 4) brands.push(ascii(head, at, 4));
  return brands;
}

/** What a file's first bytes say it is. */
export function recognize(head: Uint8Array): Recognized {
  if (startsWith(head, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWith(head, PNG_SIGNATURE)) return "png";
  const six = head.length >= 6 ? ascii(head, 0, 6) : "";
  if (six === "GIF87a" || six === "GIF89a") return "gif";
  if (head.length >= 12 && ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 4) === "WEBP") return "webp";
  const brands = ftypBrands(head);
  if (brands?.some((b) => HEIF_BRANDS.has(b))) return "avif";
  return null;
}
