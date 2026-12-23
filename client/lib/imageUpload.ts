import { IMAGE_FETCH_URL_MAX, IMAGE_FULL_PX, IMAGE_UPLOAD_MAX_BYTES } from "#shared/images.ts";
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
 * `checkImageFile()`, `checkImageUrl()` and `prepareImageUpload()` from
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
 * An address typed or pasted into **Paste a picture's address**, trimmed, as
 * the server fetches it (section 5.5): a whole `https:` address of at most
 * 2,048 characters, as typed and as the browser writes it. Everything else
 * the server checks again, with words of its own (`bad_url`). Hoard's copy
 * says an address where RaccoonVTT says a link, and names no protocol
 * apart, since an address that is not `https:` is not whole for Hoard.
 */
export function checkImageUrl(raw: string): string {
  const text = raw.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new PickError(IMAGE_WORDS.addressWhole);
  }
  if (url.protocol !== "https:") throw new PickError(IMAGE_WORDS.addressWhole);
  if (text.length > IMAGE_FETCH_URL_MAX || url.href.length > IMAGE_FETCH_URL_MAX) throw new PickError(IMAGE_WORDS.addressLong);
  return url.href;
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

function u32le(bytes: Uint8Array, at: number): number {
  return (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16)) + bytes[at + 3]! * 0x1000000;
}

/** The RIFF chunk at `at`: its FourCC, where its data starts, its size, and where the next chunk starts, padded to an even length. Null when its header runs past `end`. */
function chunkAt(bytes: Uint8Array, at: number, end: number): { type: string; data: number; size: number; next: number } | null {
  if (at + 8 > end) return null;
  const size = u32le(bytes, at + 4);
  return { type: fourcc(bytes, at), data: at + 8, size, next: at + 8 + size + (size & 1) };
}

/**
 * Whether the server reads an `ANMF` frame whose own chunks run from
 * `start` to `end`, its padded end: the shape libwebp's encoder writes, at
 * most one raw `ALPH`, then one lossy `VP8 ` bitstream ending at the
 * frame's end. The server refuses every other shape, a lossless bitstream,
 * a chunk after the bitstream or a frame in the frame among them
 * (D-261211-20, D-261211-21), so the browser draws such a file. Only this
 * one level is read, as the server reads it, so no nesting reaches the
 * call stack (M4B3-FABLE-12).
 */
function frameRead(bytes: Uint8Array, start: number, end: number): boolean {
  let chunk = chunkAt(bytes, start, end);
  if (chunk === null) return false;
  if (chunk.type === "ALPH") {
    if (chunk.size === 0 || chunk.data >= bytes.length || (bytes[chunk.data]! & 0x03) !== 0) return false;
    chunk = chunkAt(bytes, chunk.next, end);
    if (chunk === null) return false;
  }
  return chunk.type === "VP8 " && chunk.next === end;
}

/** Whether the chunks from `start` to `end` hold a `VP8L` chunk, an `ALPH` chunk whose compression is not 0, or a frame the server does not read. */
function unreadChunks(bytes: Uint8Array, start: number, end: number): boolean {
  for (let at = start; ; ) {
    const chunk = chunkAt(bytes, at, end);
    if (chunk === null) return false;
    const stop = Math.min(end, chunk.data + chunk.size);
    if (chunk.type === "VP8L") return true;
    // ALPH's first byte ends in its two compression bits: 0 is raw, 1 is the lossless bitstream VP8L's decoder reads.
    if (chunk.type === "ALPH" && chunk.data < stop && (bytes[chunk.data]! & 0x03) !== 0) return true;
    // A frame's 16 bytes of position, size, duration and flags come before its own chunks.
    if (chunk.type === "ANMF" && (chunk.size < 16 || chunk.next > end || !frameRead(bytes, chunk.data + 16, chunk.next))) return true;
    at = chunk.next;
  }
}

/**
 * Whether a file is a WebP the server never decodes (D-261211-13,
 * D-261211-20): one holding a `VP8L` chunk, or an `ALPH` chunk whose
 * compression bits are not 0, at its top level, or a frame outside the
 * encoder's shape, a lossless one among them, as every lossless WebP and
 * a browser's or Hoard's own WebP with transparency are. Read from the
 * bytes, whatever the file's type says. A walk that misses one is caught
 * by the server's `unsupported_webp`, and the picture is then drawn and
 * sent once more (client/lib/imageCalls.ts).
 */
export async function webpUnread(file: Blob): Promise<boolean> {
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (head.length < 12 || fourcc(head, 0) !== "RIFF" || fourcc(head, 8) !== "WEBP") return false;
  const bytes = new Uint8Array(await file.arrayBuffer());
  return unreadChunks(bytes, 12, bytes.length);
}

/** How many frames a GIF holds, counted by a walk of its blocks and stopping at 2, which is all `animated()` asks. */
function gifFrames(bytes: Uint8Array): number {
  let at = 13;
  // A color table's flag and size are in the descriptor's packed byte: 3 bytes for each of 2^(n + 1) colors.
  const table = (packed: number) => (packed & 0x80 ? 3 * 2 ** ((packed & 0x07) + 1) : 0);
  at += table(bytes[10] ?? 0);
  const subBlocks = (): boolean => {
    while (at < bytes.length) {
      const length = bytes[at++]!;
      if (length === 0) return true;
      at += length;
    }
    return false;
  };
  let frames = 0;
  while (at < bytes.length && frames < 2) {
    const kind = bytes[at++];
    if (kind === 0x21) {
      at++;
      if (!subBlocks()) break;
    } else if (kind === 0x2c) {
      frames++;
      if (at + 9 > bytes.length) break;
      at += 9 + table(bytes[at + 8]!) + 1;
      if (!subBlocks()) break;
    } else break;
  }
  return frames;
}

/** How many first bytes name a picture's format for `animated()`: an AVIF's `ftyp` brand starts at byte 8. */
const ANIMATION_HEAD_BYTES = 16;

/** Whether a picture's first bytes name a format that can animate: GIF, PNG, WebP, or a box format such as AVIF. */
function mayAnimate(head: Uint8Array): boolean {
  if (head.length >= 4 && fourcc(head, 0) === "GIF8") return true;
  if (head.length >= 8 && head[0] === 0x89 && fourcc(head, 1) === "PNG\r") return true;
  if (head.length >= 12 && fourcc(head, 0) === "RIFF" && fourcc(head, 8) === "WEBP") return true;
  return head.length >= 8 && fourcc(head, 4) === "ftyp";
}

/**
 * Whether a picture is animated, read from its bytes: a GIF of more than
 * one frame, a PNG with `acTL` before its pixels, a WebP whose `VP8X`
 * flags animation or that holds a frame, or an AVIF image sequence. The
 * browser draws only the first frame, so a drawing of one is a still, and
 * the editor says so as the server does (M4B3-FABLE-14).
 */
export async function animated(file: Blob): Promise<boolean> {
  // A phone's JPEG, drawn down, is the common case: its first bytes say it cannot animate, so the rest is never read.
  if (!mayAnimate(new Uint8Array(await file.slice(0, ANIMATION_HEAD_BYTES).arrayBuffer()))) return false;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length >= 13 && fourcc(bytes, 0) === "GIF8") return gifFrames(bytes) > 1;
  if (bytes.length >= 8 && bytes[0] === 0x89 && fourcc(bytes, 1) === "PNG\r") {
    for (let at = 8; at + 8 <= bytes.length; ) {
      const type = fourcc(bytes, at + 4);
      if (type === "acTL") return true;
      if (type === "IDAT") return false;
      at += 12 + ((bytes[at]! << 24) >>> 0) + (bytes[at + 1]! << 16) + (bytes[at + 2]! << 8) + bytes[at + 3]!;
    }
    return false;
  }
  if (bytes.length >= 12 && fourcc(bytes, 0) === "RIFF" && fourcc(bytes, 8) === "WEBP") {
    for (let at = 12; ; ) {
      const chunk = chunkAt(bytes, at, bytes.length);
      if (chunk === null) return false;
      if (chunk.type === "ANMF" || (chunk.type === "VP8X" && chunk.data < bytes.length && (bytes[chunk.data]! & 0x02) !== 0)) return true;
      at = chunk.next;
    }
  }
  // An AVIF image sequence names the brand `avis` in its first `ftyp` box.
  if (bytes.length >= 16 && fourcc(bytes, 4) === "ftyp") {
    const end = Math.min(bytes.length, ((bytes[0]! << 24) >>> 0) + (bytes[1]! << 16) + (bytes[2]! << 8) + bytes[3]!);
    for (let at = 8; at + 4 <= end; at += 4) if (fourcc(bytes, at) === "avis") return true;
  }
  return false;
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
