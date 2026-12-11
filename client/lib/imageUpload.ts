import { IMAGE_FULL_PX, IMAGE_UPLOAD_MAX_BYTES } from "#shared/images.ts";
import { IMAGE_WORDS } from "./imageWords.ts";

/*
 * Getting a picture ready to upload (docs/design/m4b-images.md, section
 * 5.4, What the client does first). A picture larger than 2,048 px is
 * drawn down to it in the browser, upright, and the smaller of that drawing
 * and the original is sent, which spares a phone's data and the server's
 * slots. The server checks and re-encodes everything anyway, so this step
 * is a convenience and never a trust boundary.
 *
 * Copied from RaccoonVTT at commit 282963d130ec:
 * `checkImageFile()` and `prepareImageUpload()` from
 * client/features/images/upload.ts, `fitWithin()`, `outputType()` and
 * `smaller()` from sizing.ts, and `honorsImageOrientation()` with its probe
 * from orientation.ts (Appendix G). Hoard's copy changes these: it draws
 * down to 2,048 px, `outputType()` follows the drawing's transparency
 * rather than the file's type, JPEG when it is opaque and PNG otherwise, a
 * drawing still past 10 MiB is drawn again smaller until it fits, and every
 * picture the server never decodes, an AVIF or a WebP that `webpUnread()`
 * names, is drawn and the drawing sent, whatever its size, if the browser
 * can decode it (D-261208-138, D-261208-139, D-261211-13). The words are
 * Hoard's (Appendix C), and the browser's drawing steps come in as
 * `Drawing`, so the rules are tested without a browser.
 */

/** Why a file is refused before it is sent, with words Appendix C gives. */
export class PickError extends Error {}

/** The types the picker offers: the server's four and AVIF, which the client draws (section 5.6). */
export const PICKER_TYPES = "image/jpeg,image/png,image/webp,image/gif,image/avif";

/** SVG is an image type that can carry script, and the server refuses it, so it is refused here first. */
export function checkImageFile(file: Blob): void {
  if (/^image\/svg/i.test(file.type)) throw new PickError(IMAGE_WORDS.svg);
  if (!file.type.startsWith("image/")) throw new PickError(IMAGE_WORDS.notImage);
}

/**
 * The size to draw an image at so its long side is at most `maxPx`, keeping
 * the aspect ratio and never enlarging. Null when it already fits, so the
 * original bytes can go up untouched.
 */
export function fitWithin(width: number, height: number, maxPx: number): { width: number; height: number } | null {
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) return null;
  const long = Math.max(width, height);
  if (long <= maxPx) return null;
  const scale = maxPx / long;
  return {
    width: Math.max(1, Math.min(maxPx, Math.round(width * scale))),
    height: Math.max(1, Math.min(maxPx, Math.round(height * scale))),
  };
}

/**
 * What a drawing is encoded as: JPEG when it is opaque, a photo's or not,
 * and PNG when it has transparency. Never WebP, since a browser's WebP
 * encoder compresses the transparency, which the server never decodes
 * (D-261211-13).
 */
export function outputType(transparent: boolean): "image/jpeg" | "image/png" {
  return transparent ? "image/png" : "image/jpeg";
}

/** Keep the re-encoded file only when it actually came out smaller. */
export function smaller<T extends { size: number }>(original: T, encoded: T | null): T {
  return encoded && encoded.size > 0 && encoded.size < original.size ? encoded : original;
}

/** Whether a file says it is AVIF, which the server never decodes, so the browser draws it whatever its size. */
export function isAvif(file: Blob): boolean {
  return /^image\/avif$/i.test(file.type);
}

function fourcc(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
}

/** Whether the chunks from `start` to `end` hold a `VP8L` chunk or an `ALPH` chunk whose compression is not 0, looking inside `ANMF` frames. */
function unreadChunks(bytes: Uint8Array, start: number, end: number): boolean {
  for (let at = start; at + 8 <= end; ) {
    const size = (bytes[at + 4]! | (bytes[at + 5]! << 8) | (bytes[at + 6]! << 16)) + bytes[at + 7]! * 0x1000000;
    const type = fourcc(bytes, at);
    const data = at + 8;
    const stop = Math.min(end, data + size);
    if (type === "VP8L") return true;
    // ALPH's first byte ends in its two compression bits: 0 is raw, 1 is the lossless bitstream VP8L's decoder reads.
    if (type === "ALPH" && data < stop && (bytes[data]! & 0x03) !== 0) return true;
    // A frame's 16 bytes of position, size, duration and flags come before its own chunks.
    if (type === "ANMF" && unreadChunks(bytes, data + 16, stop)) return true;
    at = data + size + (size & 1);
  }
  return false;
}

/**
 * Whether a file is a WebP the server never decodes (D-261211-13): one
 * holding a `VP8L` chunk, or an `ALPH` chunk whose compression bits are
 * not 0, at its top level or inside an `ANMF` frame, as every lossless
 * WebP and a browser's or Hoard's own WebP with transparency do. Read from
 * the bytes, whatever the file's type says. A walk that misses one is
 * caught by the server's `unsupported_webp`, and the picture is then drawn
 * and sent once more (client/lib/imageCalls.ts).
 */
export async function webpUnread(file: Blob): Promise<boolean> {
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (head.length < 12 || fourcc(head, 0) !== "RIFF" || fourcc(head, 8) !== "WEBP") return false;
  const bytes = new Uint8Array(await file.arrayBuffer());
  return unreadChunks(bytes, 12, bytes.length);
}

/** How much smaller each drawing past 10 MiB is drawn again. */
const SHRINK = 0.75;
/** The smallest side a drawing shrinks to before the original is sent as it is, for the server to refuse. */
const SHRINK_FLOOR_PX = 64;

/** A picture the browser decoded, its size already upright. */
export type Decoded = { width: number; height: number; close(): void };

/** The browser's steps for a drawing, which the tests replace. */
export type Drawing<C> = {
  /** Whether the browser keeps a phone photo upright as it decodes it (`honorsImageOrientation()`). */
  upright(): Promise<boolean>;
  /** The picture, decoded upright, or null when the browser cannot decode it. */
  decode(file: Blob): Promise<Decoded | null>;
  /** The picture drawn at a size, or null when the browser gives no canvas. */
  draw(picture: Decoded, width: number, height: number): C | null;
  /** Whether any pixel of the drawing is not fully opaque. */
  transparent(canvas: C): boolean;
  encode(canvas: C, type: string): Promise<Blob | null>;
  /** Frees the drawing's pixels at once, since a phone may hold a decoded 12 MP photo as well. */
  free(canvas: C): void;
};

/**
 * The bytes to upload: a drawing at most `maxPx` on the long side when the
 * browser keeps phone photos upright while drawing them, otherwise the
 * original, which the server's `autoOrient()` turns the right way up. A
 * picture the server never decodes, an AVIF or a WebP `webpUnread()`
 * names, or any picture when `redraw` says so, is always drawn and the
 * drawing sent, an animated one as its first frame, and a drawing still
 * past 10 MiB is drawn again smaller until it fits. A picture the browser
 * cannot decode goes as it is, and the server decides.
 */
export async function prepareImageUpload<C>(file: Blob, drawing: Drawing<C>, opts: { maxPx?: number; redraw?: boolean } = {}): Promise<Blob> {
  const maxPx = opts.maxPx ?? IMAGE_FULL_PX;
  const redraw = opts.redraw === true || isAvif(file) || (await webpUnread(file));
  // The server never decodes such a picture, so it is drawn even where the browser may not keep a photo upright.
  if (!redraw && !(await drawing.upright())) return file;
  const picture = await drawing.decode(file);
  if (picture === null) return file;
  try {
    let size = fitWithin(picture.width, picture.height, maxPx) ?? (redraw ? { width: picture.width, height: picture.height } : null);
    if (size === null) return file;
    let transparent: boolean | null = null;
    for (;;) {
      const canvas = drawing.draw(picture, size.width, size.height);
      if (canvas === null) return file;
      let encoded: Blob | null;
      try {
        // A JPEG holds no transparency, so only another type's drawing is read for it, once.
        transparent ??= /^image\/jpe?g$/i.test(file.type) ? false : drawing.transparent(canvas);
        encoded = await drawing.encode(canvas, outputType(transparent));
      } finally {
        drawing.free(canvas);
      }
      if (encoded === null || encoded.size === 0) return file;
      if (encoded.size <= IMAGE_UPLOAD_MAX_BYTES) return redraw ? encoded : smaller(file, encoded);
      const next: { width: number; height: number } = { width: Math.round(size.width * SHRINK), height: Math.round(size.height * SHRINK) };
      if (Math.max(next.width, next.height) < SHRINK_FLOOR_PX) return file;
      size = { width: Math.max(1, next.width), height: Math.max(1, next.height) };
    }
  } finally {
    picture.close();
  }
}

/** The browser's own drawing steps, through a canvas. */
export const BROWSER_DRAWING: Drawing<HTMLCanvasElement> = {
  upright: honorsImageOrientation,
  async decode(file) {
    try {
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      // A format the browser cannot decode, as AVIF in an older browser: the server decides.
      return null;
    }
  },
  draw(picture, width, height) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(picture as ImageBitmap, 0, 0, width, height);
    return canvas;
  },
  transparent(canvas) {
    const ctx = canvas.getContext("2d");
    if (!ctx) return true;
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 3; i < data.length; i += 4) if (data[i]! < 255) return true;
    return false;
  },
  encode(canvas, type) {
    return new Promise((resolve) => canvas.toBlob(resolve, type, 0.9));
  },
  free(canvas) {
    canvas.width = 0;
    canvas.height = 0;
  },
};

function u16(n: number): number[] {
  return [(n >> 8) & 0xff, n & 0xff];
}

/** A marker segment: FF, the marker, then a length that counts itself and the payload. */
function segment(marker: number, payload: number[]): number[] {
  return [0xff, marker, ...u16(payload.length + 2), ...payload];
}

/** Big-endian TIFF with one IFD entry: Orientation (0x0112), SHORT, count 1, value 6. */
const EXIF_PAYLOAD = [
  ...[0x45, 0x78, 0x69, 0x66, 0x00, 0x00], // "Exif\0\0"
  ...[0x4d, 0x4d, 0x00, 0x2a], // "MM", TIFF magic 42
  ...[0x00, 0x00, 0x00, 0x08], // offset of IFD0
  ...u16(1), // one entry
  ...[0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00], // Orientation = 6
  ...[0x00, 0x00, 0x00, 0x00], // no next IFD
];

/**
 * The smallest Huffman table a decoder accepts for this image: one code of
 * length 2 for symbol 0. As a DC table, symbol 0 means "no change from the
 * last DC value". As an AC table, symbol 0 is end of block.
 */
function huffman(tableClassAndId: number): number[] {
  const counts = [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  return [tableClassAndId, ...counts, 0x00];
}

/**
 * A 2 x 1 pixel baseline JPEG tagged Orientation 6 ("rotate 90 degrees
 * clockwise"), written out byte by byte rather than drawn or generated, so
 * every byte is accounted for. A browser that honors the tag decodes it as
 * 1 x 2.
 */
export const ORIENTED_JPEG: Uint8Array = new Uint8Array([
  0xff, 0xd8, // SOI
  ...segment(0xe1, EXIF_PAYLOAD), // APP1 Exif
  ...segment(0xdb, [0x00, ...new Array<number>(64).fill(1)]), // DQT: table 0, every quantizer 1
  ...segment(0xc0, [8, ...u16(1), ...u16(2), 1, 1, 0x11, 0]), // SOF0: 8 bit, height 1, width 2, one gray component
  ...segment(0xc4, huffman(0x00)), // DHT: DC table 0
  ...segment(0xc4, huffman(0x10)), // DHT: AC table 0
  ...segment(0xda, [1, 1, 0x00, 0, 63, 0]), // SOS: component 1 uses tables 0 and 0, full spectrum
  // One 8 x 8 block: DC code 00 (no change, so mid gray), AC code 00 (end of
  // block), padded with 1 bits to a whole byte.
  0x0f,
  0xff, 0xd9, // EOI
]);

let honored: Promise<boolean> | undefined;

/**
 * Whether this browser honors EXIF orientation in `createImageBitmap(blob,
 * { imageOrientation: "from-image" })`. The drawing drops the tag, so a
 * browser that ignored it would upload a phone photo sideways. Where the
 * check fails, the original goes up instead and the server's
 * `autoOrient()` turns it. Kept once found, since the browser does not
 * change while the page lives.
 */
export function honorsImageOrientation(): Promise<boolean> {
  honored ??= probe();
  return honored;
}

async function probe(): Promise<boolean> {
  if (typeof createImageBitmap !== "function" || typeof Blob !== "function") return false;
  try {
    const blob = new Blob([ORIENTED_JPEG as BlobPart], { type: "image/jpeg" });
    const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
    const ok = bitmap.width === 1 && bitmap.height === 2;
    bitmap.close();
    return ok;
  } catch {
    return false;
  }
}

/** The picture a `data:` address holds, of the four types or AVIF, as bytes, or null for any other or one that does not decode (section 5.6). */
export function dataImage(address: string): Blob | null {
  const parts = /^data:(image\/(?:jpeg|png|webp|gif|avif));base64,([A-Za-z0-9+/=\s]*)$/i.exec(address);
  if (!parts) return null;
  let binary: string;
  try {
    binary = atob(parts[2]!.replace(/\s+/g, ""));
  } catch {
    return null;
  }
  if (binary.length === 0) return null;
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: parts[1]!.toLowerCase() });
}
