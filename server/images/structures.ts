import type { FileHandle } from "node:fs/promises";

/*
 * Every structure a format lets a file repeat is counted before decoding
 * (docs/design/m4b-images.md, section 5.4, D-261208-145): each review found
 * one more that took a decoder's memory or time, so each is counted and
 * capped, and past its cap the file answers `422 bad_image`.
 *
 * - JPEG: each kind of segment counted as its marker's byte pairs in the
 *   whole file, pairs entropy-coded data never holds, so a count can only
 *   overcount. Restart markers and stuffed bytes are never counted, and the
 *   count does not stop at the first `FF D9`, since an EXIF thumbnail has
 *   its own (FABLE-45).
 * - GIF: a walk of its blocks, counting frames and extension introducers,
 *   never the data sub-blocks of 255 bytes, since `0x21` is common in LZW
 *   data (OPUS-15). The child then refuses a file whose frame count
 *   disagrees with `metadata()`'s `pages`, so the walk and the decoder
 *   frame the file alike.
 * - WebP: a walk of its top-level chunks, counting them and `ANMF` frames,
 *   and the bytes `ANMF` counted anywhere in the file as well, which can
 *   only overcount, so a walker that frames the file differently from
 *   libwebp still meets the cap. The walk also finds every lossless
 *   bitstream, which the child refuses (D-261211-13): a lossless bitstream
 *   names up to 65,536 Huffman groups that libwebp allocates in one table,
 *   a repeated structure no count of chunks sees. Each frame is held to
 *   the container's rules for a frame, so every chunk libwebp's demuxer
 *   reads is one the walk reads and counts (SEC-7, B2-FABLE-13).
 * - PNG: its chunks, in the walk server/images/png.ts makes as it copies.
 *
 * Every walk reads through a fixed buffer, so a file of 10 MiB costs the
 * child no more memory than a small one.
 */

/** The most of each repeated structure a file may hold (D-261208-145). */
export const STRUCTURE_CAP = 4_096;

/**
 * The most JPEG scans (`SOS`) a file may hold. A scan's cost is a
 * progressive decode's time, which runs over every block of its component
 * whatever the scan holds, so the cap sits far below 4,096, set against
 * the 30-second kill by commit 2's probe (Appendix A): on Linux a grey
 * progressive JPEG of 100 MP took 6.0 to 10.4 seconds at 256 scans and
 * 12.4 to 19.8 at 512. It stays above the pairs that appear by chance in
 * appended data, 16 a MiB and so about 160 in a whole body of 10 MiB, so a
 * phone's motion photo with several MiB of video after its picture passes
 * (FABLE-45, FSEC-24).
 */
export const JPEG_SCAN_CAP = 256;

/** How much each walk reads at a time. */
const CHUNK = 64 * 1_024;

/** The marker pairs a JPEG's count reads, by kind. */
export type JpegCounts = { app: number; com: number; dqt: number; dht: number; sos: number };

/**
 * A JPEG's segments by kind, counted as their markers' byte pairs over the
 * whole file: `FF E0` to `FF EF` for APPn, `FF FE` for COM, `FF DB` for
 * DQT, `FF C4` for DHT and `FF DA` for SOS.
 */
export async function countJpeg(file: FileHandle): Promise<JpegCounts> {
  const counts: JpegCounts = { app: 0, com: 0, dqt: 0, dht: 0, sos: 0 };
  const buf = Buffer.allocUnsafe(CHUNK);
  let position = 0;
  // Whether the last byte of the previous read was FF, so a pair split across two reads still counts.
  let carried = false;
  for (;;) {
    const { bytesRead } = await file.read(buf, 0, CHUNK, position);
    if (bytesRead === 0) break;
    position += bytesRead;
    let i = 0;
    if (carried) {
      classify(counts, buf[0]!);
      // FF FF: the second FF opens the next pair.
    }
    for (;;) {
      const at = buf.indexOf(0xff, i);
      if (at < 0 || at >= bytesRead) {
        carried = false;
        break;
      }
      if (at === bytesRead - 1) {
        carried = true;
        break;
      }
      classify(counts, buf[at + 1]!);
      i = at + 1;
    }
  }
  return counts;
}

function classify(counts: JpegCounts, marker: number): void {
  if (marker >= 0xe0 && marker <= 0xef) counts.app++;
  else if (marker === 0xfe) counts.com++;
  else if (marker === 0xdb) counts.dqt++;
  else if (marker === 0xc4) counts.dht++;
  else if (marker === 0xda) counts.sos++;
}

/** Whether a JPEG's counts pass their caps. */
export function jpegCountsPass(counts: JpegCounts): boolean {
  return counts.app <= STRUCTURE_CAP && counts.com <= STRUCTURE_CAP && counts.dqt <= STRUCTURE_CAP && counts.dht <= STRUCTURE_CAP && counts.sos <= JPEG_SCAN_CAP;
}

/** A sequential reader over a file through one fixed buffer, for the walks. */
export class ByteReader {
  readonly #file: FileHandle;
  readonly #buf = Buffer.allocUnsafe(CHUNK);
  /** The file's offset of the buffer's first byte, and how many bytes it holds. */
  #start = 0;
  #length = 0;
  /** The next byte's offset in the file. */
  position = 0;

  constructor(file: FileHandle) {
    this.#file = file;
  }

  async #fill(): Promise<boolean> {
    if (this.position >= this.#start && this.position < this.#start + this.#length) return true;
    const { bytesRead } = await this.#file.read(this.#buf, 0, CHUNK, this.position);
    this.#start = this.position;
    this.#length = bytesRead;
    return bytesRead > 0;
  }

  /** The next byte, or null at the file's end. */
  async byte(): Promise<number | null> {
    if (!(await this.#fill())) return null;
    const b = this.#buf[this.position - this.#start]!;
    this.position++;
    return b;
  }

  /** The next `n` bytes, at most a buffer's worth, or null when the file ends first. */
  async bytes(n: number): Promise<Buffer | null> {
    if (n > CHUNK) throw new Error("a walk reads at most one buffer at a time");
    const out = Buffer.allocUnsafe(n);
    let got = 0;
    while (got < n) {
      if (!(await this.#fill())) return null;
      const from = this.position - this.#start;
      const take = Math.min(n - got, this.#length - from);
      this.#buf.copy(out, got, from, from + take);
      got += take;
      this.position += take;
    }
    return out;
  }

  skip(n: number): void {
    this.position += n;
  }
}

/** What a GIF's walk found: its frames, its extension introducers, and whether it reached the trailer. */
export type GifWalk = { frames: number; extensions: number; trailer: boolean };

/**
 * Walks a GIF's blocks after its header: the logical screen and its color
 * table, then extensions (`0x21`, a label and data sub-blocks), images
 * (`0x2C`, a descriptor, a local color table, the LZW code size and data
 * sub-blocks) and the trailer (`0x3B`). Each data sub-block is skipped by
 * its length byte, never read. Null for a block that is none of these, a
 * walk past a cap stops there with the count just past it, and a file that
 * ends early answers what was walked, which the frame count's check against
 * `metadata()` then holds to the decoder's reading.
 */
export async function walkGif(file: FileHandle): Promise<GifWalk | null> {
  const r = new ByteReader(file);
  const header = await r.bytes(13);
  if (!header) return null;
  const packed = header[10]!;
  if (packed & 0x80) r.skip(3 * 2 ** ((packed & 0x07) + 1));
  const walk: GifWalk = { frames: 0, extensions: 0, trailer: false };
  const subBlocks = async (): Promise<boolean> => {
    for (;;) {
      const length = await r.byte();
      if (length === null) return false;
      if (length === 0) return true;
      r.skip(length);
    }
  };
  for (;;) {
    const introducer = await r.byte();
    if (introducer === null) return walk;
    if (introducer === 0x3b) {
      walk.trailer = true;
      return walk;
    }
    if (introducer === 0x21) {
      if (++walk.extensions > STRUCTURE_CAP) return walk;
      if ((await r.byte()) === null || !(await subBlocks())) return walk;
    } else if (introducer === 0x2c) {
      if (++walk.frames > STRUCTURE_CAP) return walk;
      const descriptor = await r.bytes(9);
      if (!descriptor) return walk;
      const local = descriptor[8]!;
      if (local & 0x80) r.skip(3 * 2 ** ((local & 0x07) + 1));
      if ((await r.byte()) === null || !(await subBlocks())) return walk;
    } else {
      return null;
    }
  }
}

/** Whether a GIF's walk passes its caps. */
export function gifWalkPasses(walk: GifWalk): boolean {
  return walk.frames <= STRUCTURE_CAP && walk.extensions <= STRUCTURE_CAP;
}

/**
 * What a WebP's walk found: its top-level chunks, the `ANMF` frames among
 * them, the bytes `ANMF` anywhere in the file, whether any image in it, the
 * file's own or a frame's, carries a lossless bitstream, and whether any
 * frame holds chunks of unknown kinds after its bitstream. A frame's own
 * chunks after its bitstream count among the chunks, since libwebp's
 * demuxer keeps each as a chunk of the file (B2-FABLE-13).
 */
export type WebpWalk = { chunks: number; frames: number; anmfBytes: number; lossless: boolean; unknownInFrame: boolean };

/** The size of an `ANMF` frame's header, before its own chunks: position, size, duration and flags. */
const ANMF_HEADER = 16;

/** A chunk's type, its padded end, and the first byte of an `ALPH` chunk that has one. */
type SubChunk = { type: string; end: number; first: number | null };

/** The chunk at the reader's position, `none` at `end` itself, and null when its header or its payload runs past `end`. */
async function subChunk(r: ByteReader, end: number): Promise<SubChunk | "none" | null> {
  if (r.position === end) return "none";
  if (r.position + 8 > end) return null;
  const head = await r.bytes(8);
  if (!head) return null;
  const length = head.readUInt32LE(4);
  const chunkEnd = r.position + length + (length & 1);
  if (chunkEnd > end) return null;
  const type = head.toString("latin1", 0, 4);
  return { type, end: chunkEnd, first: type === "ALPH" && length > 0 ? await r.byte() : null };
}

/** The chunk kinds the WebP container defines. One after a frame's bitstream breaks its rules, a nested frame among them. */
const WEBP_CHUNKS = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP", "EXIF", "XMP "]);

/**
 * Walks an `ANMF` frame's own chunks after its header, up to `end`, the
 * frame chunk's padded end, into `walk`. False when the frame breaks the
 * container's rules, which answers `bad_image` as any malformed structure
 * does: a chunk before the bitstream other than one `ALPH`, no bitstream,
 * a chunk of a kind the container defines after the bitstream (a second
 * `ALPH` or bitstream, or a frame nested in this one), or a chunk past the
 * frame. Chunks of unknown kinds after the bitstream are allowed by the
 * container, and no encoder writes them in a frame but libwebp's webpmux
 * keeps them, so they mark the walk `unknownInFrame`, which answers
 * `unsupported_webp` and the editor redraws (D-261211-13). Each counts
 * among the walk's chunks, which stops it past the cap.
 *
 * The rules follow libwebp's demuxer, which takes a frame's chunks only
 * while they are a first `ALPH` and a first bitstream, and reads on from
 * the first other chunk as the top level, never skipping to the frame's
 * end. A frame nested in this one's payload, after an unknown chunk or
 * not, would otherwise reach libwebp as a frame the walk never read
 * (SEC-7), and the chunks after a bitstream would escape the cap
 * (B2-FABLE-13).
 */
async function walkFrame(r: ByteReader, end: number, walk: WebpWalk): Promise<boolean> {
  let image = await subChunk(r, end);
  if (image === null || image === "none") return false;
  if (image.type === "ALPH") {
    if (carriesLossless("ALPH", image.first)) walk.lossless = true;
    r.position = image.end;
    image = await subChunk(r, end);
    if (image === null || image === "none") return false;
  }
  if (image.type !== "VP8 " && image.type !== "VP8L") return false;
  if (carriesLossless(image.type, null)) walk.lossless = true;
  r.position = image.end;
  for (;;) {
    const extra = await subChunk(r, end);
    if (extra === "none") return true;
    if (extra === null || WEBP_CHUNKS.has(extra.type)) return false;
    walk.unknownInFrame = true;
    if (++walk.chunks > STRUCTURE_CAP) return true;
    r.position = extra.end;
  }
}

/**
 * Whether a chunk carries a lossless bitstream (D-261211-13): a `VP8L`
 * chunk, or an `ALPH` chunk whose compression, the low two bits of its
 * first byte, is anything but 0, raw. Compression 1 is a lossless
 * bitstream, and 2 and 3 are reserved, which libwebp refuses anyway.
 */
function carriesLossless(type: string, first: number | null): boolean {
  if (type === "VP8L") return true;
  return type === "ALPH" && (first === null || (first & 0x03) !== 0);
}

/**
 * Walks a WebP's top-level chunks after its 12-byte RIFF header, each a
 * FourCC, a little-endian size and its payload padded to an even length,
 * reading only the headers, and counts the bytes `ANMF` across the whole
 * file. Each `ALPH` chunk's first byte is read for its compression, and
 * each `ANMF` frame's own chunks are walked as `walkFrame()` holds them,
 * so a lossless bitstream inside a frame is found too. Null for a chunk
 * that runs past the file's end, the RIFF's size or its frame, which
 * libwebp refuses too, and for a frame that breaks the container's rules.
 * A walk past a cap stops there.
 */
export async function walkWebp(file: FileHandle, size: number): Promise<WebpWalk | null> {
  const r = new ByteReader(file);
  const header = await r.bytes(12);
  if (!header) return null;
  const end = Math.min(size, header.readUInt32LE(4) + 8);
  const walk: WebpWalk = { chunks: 0, frames: 0, anmfBytes: await countBytes(file, "ANMF"), lossless: false, unknownInFrame: false };
  while (r.position < end) {
    const chunk = await r.bytes(8);
    if (!chunk || r.position > end) return null;
    if (++walk.chunks > STRUCTURE_CAP) return walk;
    const type = chunk.toString("latin1", 0, 4);
    const length = chunk.readUInt32LE(4);
    const next = r.position + length + (length & 1);
    if (next > end + (length & 1)) return null;
    if (type === "ANMF") {
      if (++walk.frames > STRUCTURE_CAP) return walk;
      if (length < ANMF_HEADER) return null;
      r.skip(ANMF_HEADER);
      if (!(await walkFrame(r, next, walk))) return null;
      if (walk.chunks > STRUCTURE_CAP) return walk;
    } else if (carriesLossless(type, type === "ALPH" && length > 0 ? await r.byte() : null)) {
      walk.lossless = true;
    }
    r.position = next;
  }
  return walk;
}

/** Whether a WebP's walk passes its caps. */
export function webpWalkPasses(walk: WebpWalk): boolean {
  return walk.chunks <= STRUCTURE_CAP && walk.frames <= STRUCTURE_CAP && walk.anmfBytes <= STRUCTURE_CAP;
}

/** How many times four ASCII bytes appear in a file, overlaps aside, through the fixed buffer. */
async function countBytes(file: FileHandle, word: string): Promise<number> {
  const needle = Buffer.from(word, "latin1");
  const buf = Buffer.allocUnsafe(CHUNK + needle.length - 1);
  let kept = 0;
  let position = 0;
  let n = 0;
  for (;;) {
    const { bytesRead } = await file.read(buf, kept, CHUNK, position);
    if (bytesRead === 0) break;
    position += bytesRead;
    const filled = kept + bytesRead;
    for (let at = buf.indexOf(needle, 0); at >= 0 && at + needle.length <= filled; at = buf.indexOf(needle, at + needle.length)) n++;
    // The last few bytes go to the front, so a word split across two reads still counts, and none counts twice.
    kept = Math.min(needle.length - 1, filled);
    buf.copy(buf, 0, filled - kept, filled);
  }
  return n;
}
