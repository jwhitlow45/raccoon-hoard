import { randomBytes } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import sharp, { type Sharp } from "sharp";

/*
 * Images made by script for the tests and the probe
 * (docs/design/m4b-images.md, section 12, Appendix A): flat colors and
 * noise drawn by sharp, and the reviews' hostile files rebuilt byte by byte,
 * so no fixture is a binary the repository did not make and none is art.
 * A decoder's memory follows the header's sizes rather than the content,
 * so a flat color at a format's limit costs what any picture of that size
 * would.
 */

// JPEG, written by hand where sharp cannot: restart markers, many scans, and five components.

/** A JPEG marker segment: `FF xx`, its length and its payload. */
function segment(marker: number, payload: Uint8Array): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

/** Bits into bytes, most significant first, with a zero stuffed after each FF, as entropy-coded data needs. */
class BitWriter {
  #bytes: number[] = [];
  #acc = 0;
  #n = 0;

  write(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) {
      this.#acc = (this.#acc << 1) | ((value >> i) & 1);
      if (++this.#n === 8) this.#flushByte();
    }
  }

  #flushByte(): void {
    this.#bytes.push(this.#acc);
    if (this.#acc === 0xff) this.#bytes.push(0);
    this.#acc = 0;
    this.#n = 0;
  }

  /** Pads the last byte with ones, as a scan's end or a restart needs, and hands the bytes over. */
  take(): Buffer {
    if (this.#n > 0) this.write((1 << (8 - this.#n)) - 1, 8 - this.#n);
    const out = Buffer.from(this.#bytes);
    this.#bytes = [];
    return out;
  }
}

/** A Huffman table segment's payload: its class and ID, the count of codes of each length, and the symbols. */
function dht(classAndId: number, counts: number[], symbols: number[]): Buffer {
  const lengths = Array.from({ length: 16 }, (_, i) => counts[i] ?? 0);
  return segment(0xc4, Buffer.from([classAndId, ...lengths, ...symbols]));
}

const DQT_ONES = segment(0xdb, Buffer.from([0x00, ...new Array<number>(64).fill(1)]));
/** A DC table of one code, `0`, for a difference of category 0, and an AC table of one code, `0`, for EOB. */
const DC_ONLY = dht(0x00, [1], [0x00]);
const AC_EOB = dht(0x10, [1], [0x00]);

/**
 * A flat baseline JPEG of `components` components, each sampled 1 × 1, of
 * `widthBlocks` × `heightBlocks` blocks of 8 px, every block coded as a DC
 * difference of 0 and an EOB, and with `restart` a restart marker after
 * every MCU, so a JPEG with a restart interval of one block (section 12).
 */
export function handJpeg(opts: { widthBlocks: number; heightBlocks: number; components?: number; restart?: boolean }): Buffer {
  const nf = opts.components ?? 1;
  const sof = Buffer.alloc(6 + 3 * nf);
  sof[0] = 8;
  sof.writeUInt16BE(opts.heightBlocks * 8, 1);
  sof.writeUInt16BE(opts.widthBlocks * 8, 3);
  sof[5] = nf;
  for (let c = 0; c < nf; c++) sof.set([c + 1, 0x11, 0], 6 + 3 * c);
  const sos = Buffer.alloc(4 + 2 * nf);
  sos[0] = nf;
  for (let c = 0; c < nf; c++) sos.set([c + 1, 0x00], 1 + 2 * c);
  sos.set([0, 63, 0], 1 + 2 * nf);
  const mcus = opts.widthBlocks * opts.heightBlocks;
  const data: Buffer[] = [];
  const bits = new BitWriter();
  for (let m = 0; m < mcus; m++) {
    // Each component's block: DC category 0, then EOB.
    for (let c = 0; c < nf; c++) bits.write(0, 2);
    if (opts.restart && m < mcus - 1) {
      data.push(bits.take(), Buffer.from([0xff, 0xd0 + (m % 8)]));
    }
  }
  data.push(bits.take());
  const dri = opts.restart ? [segment(0xdd, Buffer.from([0, 1]))] : [];
  return Buffer.concat([Buffer.from([0xff, 0xd8]), DQT_ONES, segment(0xc0, sof), DC_ONLY, AC_EOB, ...dri, segment(0xda, sos), ...data, Buffer.from([0xff, 0xd9])]);
}

/**
 * A flat grey progressive JPEG of `width` × `height` with `scans` scans:
 * one DC scan, then for each AC coefficient a first scan at the lowest
 * bit and its 13 refinements, each an EOB run over every block, so each
 * scan costs a decoder a pass over every block and almost no bytes. A
 * grey image holds the most blocks one component may have, so its scans
 * are the slowest a file can ask for (section 5.4, the scan cap).
 */
export function progressiveJpeg(width: number, height: number, scans: number): Buffer {
  const blocks = Math.ceil(width / 8) * Math.ceil(height / 8);
  const sof = Buffer.alloc(9);
  sof[0] = 8;
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof.set([1, 1, 0x11, 0], 5);
  // EOB runs: symbol n << 4 is a run of 2^n to 2^(n+1) - 1 blocks, coded here as n in 4 bits.
  const eobSymbols = Array.from({ length: 15 }, (_, n) => n << 4);
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8]), DQT_ONES, segment(0xc2, sof), DC_ONLY, dht(0x10, [0, 0, 0, 15], eobSymbols)];
  const scan = (ss: number, se: number, ah: number, al: number, body: (bits: BitWriter) => void) => {
    parts.push(segment(0xda, Buffer.from([1, 1, 0x00, ss, se, (ah << 4) | al])));
    const bits = new BitWriter();
    body(bits);
    parts.push(bits.take());
  };
  scan(0, 0, 0, 0, (bits) => {
    for (let b = 0; b < blocks; b++) bits.write(0, 1);
  });
  const eobRuns = (bits: BitWriter) => {
    for (let left = blocks; left > 0; ) {
      const run = Math.min(left, 32_767);
      const n = Math.floor(Math.log2(run));
      bits.write(n, 4);
      bits.write(run - 2 ** n, n);
      left -= run;
    }
  };
  let made = 1;
  for (let k = 1; k <= 63 && made < scans; k++) {
    for (let al = 13; al >= 0 && made < scans; al--, made++) scan(k, k, al === 13 ? 0 : al + 1, al, eobRuns);
  }
  if (made < scans) throw new Error(`a grey progressive JPEG holds at most ${made} scans`);
  parts.push(Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

/**
 * A flat grey lossless JPEG (SOF3) of `width` × `height`: predictor 1,
 * every difference 0, one bit a sample, which libjpeg-turbo reads without
 * shrinking it as it loads (Appendix A).
 */
export function losslessJpeg(width: number, height: number): Buffer {
  const sof = Buffer.alloc(9);
  sof[0] = 8;
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof.set([1, 1, 0x11, 0], 5);
  const bits = new BitWriter();
  for (let n = 0; n < width * height; n++) bits.write(0, 1);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xc3, sof), DC_ONLY, segment(0xda, Buffer.from([1, 1, 0x00, 1, 0, 0])), bits.take(), Buffer.from([0xff, 0xd9])]);
}

/**
 * An ICC profile of an RGB display whose `A2B0` is a lut16 of `grid`
 * points a side, which lcms reads whole, so a profile's cost follows its
 * content rather than any count (section 5.4, a hostile ICC profile).
 */
export function iccProfile(grid: number): Buffer {
  const lutEntries = 2;
  const clut = grid ** 3 * 3;
  const lut = Buffer.alloc(52 + 3 * lutEntries * 2 + clut * 2 + 3 * lutEntries * 2);
  lut.write("mft2", 0, "latin1");
  lut.set([3, 3, grid, 0], 8);
  // An identity matrix, in s15Fixed16.
  for (const i of [0, 4, 8]) lut.writeInt32BE(0x10000, 12 + 4 * i);
  lut.writeUInt16BE(lutEntries, 48);
  lut.writeUInt16BE(lutEntries, 50);
  let at = 52;
  for (let c = 0; c < 3; c++) {
    lut.writeUInt16BE(0, at);
    lut.writeUInt16BE(0xffff, at + 2);
    at += 4;
  }
  for (let i = 0; i < clut; i++, at += 2) lut.writeUInt16BE((i * 2_654_435_761) >>> 16, at);
  for (let c = 0; c < 3; c++) {
    lut.writeUInt16BE(0, at);
    lut.writeUInt16BE(0xffff, at + 2);
    at += 4;
  }
  const wtpt = Buffer.alloc(20);
  wtpt.write("XYZ ", 0, "latin1");
  wtpt.writeInt32BE(Math.round(0.9642 * 0x10000), 8);
  wtpt.writeInt32BE(0x10000, 12);
  wtpt.writeInt32BE(Math.round(0.8249 * 0x10000), 16);
  const tags: Array<[string, Buffer]> = [
    ["wtpt", wtpt],
    ["A2B0", lut],
  ];
  const tableSize = 4 + 12 * tags.length;
  let offset = 128 + tableSize;
  const table = Buffer.alloc(tableSize);
  table.writeUInt32BE(tags.length, 0);
  const bodies: Buffer[] = [];
  tags.forEach(([sig, body], i) => {
    table.write(sig, 4 + 12 * i, "latin1");
    table.writeUInt32BE(offset, 8 + 12 * i);
    table.writeUInt32BE(body.length, 12 + 12 * i);
    const padded = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4)]);
    bodies.push(padded);
    offset += padded.length;
  });
  const header = Buffer.alloc(128);
  header.writeUInt32BE(offset, 0);
  header.writeUInt32BE(0x02100000, 8);
  header.write("mntrRGB Lab ", 12, "latin1");
  header.write("acsp", 36, "latin1");
  header.writeInt32BE(Math.round(0.9642 * 0x10000), 68);
  header.writeInt32BE(0x10000, 72);
  header.writeInt32BE(Math.round(0.8249 * 0x10000), 76);
  return Buffer.concat([header, table, ...bodies]);
}

/** A JPEG with an ICC profile in APP2 segments of at most 65,519 bytes each, as the ICC spec splits one. */
export function jpegWithIcc(jpeg: Buffer, profile: Buffer): Buffer {
  const parts: Buffer[] = [];
  const per = 65_519;
  const count = Math.ceil(profile.length / per);
  for (let i = 0; i < count; i++) {
    parts.push(segment(0xe2, Buffer.concat([Buffer.from("ICC_PROFILE\0", "latin1"), Buffer.from([i + 1, count]), profile.subarray(i * per, (i + 1) * per)])));
  }
  return Buffer.concat([jpeg.subarray(0, 2), ...parts, jpeg.subarray(2)]);
}

/** A still lossy WebP turned extended, with an ICC profile in its `ICCP` chunk. */
export function webpWithIcc(webp: Buffer, width: number, height: number, profile: Buffer): Buffer {
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x20; // An ICC profile.
  vp8x.writeUIntLE(width - 1, 4, 3);
  vp8x.writeUIntLE(height - 1, 7, 3);
  const image = riffChunks(webp).filter((c) => c.type === "VP8 " || c.type === "VP8L");
  return riff([riffChunk("VP8X", vp8x), riffChunk("ICCP", profile), ...image.map((c) => riffChunk(c.type, c.data))]);
}

/** `count` empty segments of `marker` (an APPn, COM, DQT or DHT pair) right after a JPEG's SOI. */
export function withSegments(jpeg: Buffer, marker: number, count: number): Buffer {
  const one = Buffer.from([0xff, marker, 0x00, 0x02]);
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.alloc(one.length * count).fill(one), jpeg.subarray(2)]);
}

/**
 * A JPEG whose APP15 segments hold `pairs` byte pairs `FF xx` in their
 * payloads, which a parser skips but the count reads, as an EXIF thumbnail
 * or appended data can hold them by chance.
 */
export function withPairs(jpeg: Buffer, marker: number, pairs: number): Buffer {
  const segments: Buffer[] = [];
  for (let left = pairs; left > 0; ) {
    const n = Math.min(left, 16_000);
    segments.push(segment(0xef, Buffer.alloc(2 * n).fill(Buffer.from([0xff, marker]))));
    left -= n;
  }
  return Buffer.concat([jpeg.subarray(0, 2), ...segments, jpeg.subarray(2)]);
}

// PNG, chunk by chunk.

/** One PNG chunk with its CRC. */
export function chunk(type: string, data: Uint8Array = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG's chunks, signature aside, each `{type, data}` as it stands. */
export function pngChunks(png: Buffer): Array<{ type: string; data: Buffer }> {
  const out: Array<{ type: string; data: Buffer }> = [];
  for (let at = 8; at + 12 <= png.length; ) {
    const length = png.readUInt32BE(at);
    out.push({ type: png.toString("latin1", at + 4, at + 8), data: png.subarray(at + 8, at + 8 + length) });
    at += 12 + length;
  }
  return out;
}

/** A PNG made of its chunks, in order. */
export function pngOf(chunks: ReadonlyArray<{ type: string; data: Uint8Array }>): Buffer {
  return Buffer.concat([PNG_SIGNATURE, ...chunks.map((c) => chunk(c.type, c.data))]);
}

/** A PNG with chunks put in before its first `IDAT`, or after its last. */
export function pngWith(png: Buffer, extra: ReadonlyArray<{ type: string; data: Uint8Array }>, where: "before" | "after" = "before"): Buffer {
  const chunks = pngChunks(png);
  const at = where === "before" ? chunks.findIndex((c) => c.type === "IDAT") : chunks.findLastIndex((c) => c.type === "IDAT") + 1;
  return pngOf([...chunks.slice(0, at), ...extra, ...chunks.slice(at)]);
}

/** A `zTXt` chunk whose text inflates to `inflated` bytes. */
export function ztxt(inflated: number): { type: string; data: Buffer } {
  return { type: "zTXt", data: Buffer.concat([Buffer.from("Comment\0\0", "latin1"), deflateSync(Buffer.alloc(inflated, 0x41), { level: 9 })]) };
}

/** An `iCCP` chunk whose profile inflates to `inflated` bytes. */
export function iccp(inflated: number): { type: string; data: Buffer } {
  return { type: "iCCP", data: Buffer.concat([Buffer.from("Profile\0\0", "latin1"), deflateSync(randomish(inflated), { level: 9 })]) };
}

/** Bytes that compress, unlike noise, but are no single run, for a profile that still inflates. */
function randomish(n: number): Buffer {
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) out[i] = (i * 7) & 0xff;
  return out;
}

/** A TIFF block holding one EXIF orientation tag, as an `eXIf` chunk or a JPEG's APP1 holds it, padded to `size` bytes. */
export function exifOrientation(orientation: number, size = 26): Buffer {
  const tiff = Buffer.alloc(Math.max(26, size));
  tiff.write("MM\0*", 0, "latin1");
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x0112, 10);
  tiff.writeUInt16BE(3, 12);
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(orientation, 18);
  return tiff;
}

/** An `IHDR` chunk's data. */
export function ihdr(width: number, height: number, bitDepth = 8, colorType = 2, interlace = 0): Buffer {
  const out = Buffer.alloc(13);
  out.writeUInt32BE(width, 0);
  out.writeUInt32BE(height, 4);
  out.set([bitDepth, colorType, 0, 0, interlace], 8);
  return out;
}

/** An `acTL` chunk's data: `frames` frames, looped forever. */
export function actl(frames: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeUInt32BE(frames, 0);
  return out;
}

// GIF, block by block.

/** A GIF's header, its logical screen of `width` × `height` and a color table of `colors`, red and blue by default. */
function gifHead(width: number, height: number, colors: ReadonlyArray<[number, number, number]> = [[255, 0, 0], [0, 0, 255]]): Buffer {
  const head = Buffer.alloc(13);
  head.write("GIF89a", 0, "latin1");
  head.writeUInt16LE(width, 6);
  head.writeUInt16LE(height, 8);
  head[10] = 0x80; // A global table of 2 colors.
  return Buffer.concat([head, Buffer.from(colors.flat())]);
}

/**
 * One frame of `width` × `height` of one color index: an image descriptor
 * and LZW data of a clear code, one code per pixel and the end code, at
 * the least code size, 3 bits, which holds for frames of up to two colors.
 */
function gifFrame(width: number, height: number, index: number): Buffer {
  const descriptor = Buffer.alloc(10);
  descriptor[0] = 0x2c;
  descriptor.writeUInt16LE(width, 5);
  descriptor.writeUInt16LE(height, 7);
  // Codes of 3 bits never grow past it with a clear code after every 2 pixels.
  const codes: number[] = [];
  for (let p = 0; p < width * height; p++) {
    if (p % 2 === 0) codes.push(4);
    codes.push(index);
  }
  codes.push(5);
  const bytes: number[] = [];
  let acc = 0;
  let n = 0;
  for (const c of codes) {
    acc |= c << n;
    n += 3;
    while (n >= 8) {
      bytes.push(acc & 0xff);
      acc >>= 8;
      n -= 8;
    }
  }
  if (n > 0) bytes.push(acc & 0xff);
  const blocks: number[] = [];
  for (let i = 0; i < bytes.length; i += 255) {
    const part = bytes.slice(i, i + 255);
    blocks.push(part.length, ...part);
  }
  return Buffer.concat([descriptor, Buffer.from([2, ...blocks, 0])]);
}

/**
 * A GIF of a first frame filling its `width` × `height` screen in color 0,
 * with `second` a second frame in color 1, before its trailer. Its LZW
 * data takes about 5 bits a pixel, so it is for small screens: a GIF at a
 * format's limit comes from sharp, with `gifWithBlocks()` adding to it.
 */
export function handGif(opts: { width: number; height: number; second?: boolean }): Buffer {
  const parts: Buffer[] = [gifHead(opts.width, opts.height), gifFrame(opts.width, opts.height, 0)];
  if (opts.second) parts.push(gifFrame(opts.width, opts.height, 1));
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

/** A GIF with `frames` frames of 1 × 1 in color 1 and `comments` comment extensions put in before its trailer, its last byte. */
export function gifWithBlocks(gif: Buffer, opts: { frames?: number; comments?: number }): Buffer {
  if (gif[gif.length - 1] !== 0x3b) throw new Error("a GIF ends with its trailer");
  const frame = gifFrame(1, 1, 1);
  const comment = Buffer.from([0x21, 0xfe, 0x01, 0x41, 0x00]);
  return Buffer.concat([
    gif.subarray(0, gif.length - 1),
    Buffer.alloc(frame.length * (opts.frames ?? 0)).fill(frame),
    Buffer.alloc(comment.length * (opts.comments ?? 0)).fill(comment),
    Buffer.from([0x3b]),
  ]);
}

// WebP, chunk by chunk.

function riffChunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.write(type, 0, "latin1");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

/** A RIFF WebP file of `chunks`, whole chunks with their headers. */
export function riff(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), ...chunks]);
  const head = Buffer.alloc(8);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

/**
 * The kinds of picture a WebP still or frame can carry: lossy, lossless
 * (`VP8L`), lossy with raw alpha (`ALPH` compression 0), and lossy with
 * alpha compressed as a lossless bitstream (`ALPH` compression 1), as every
 * encoder writes it by default. The server decodes the first and the third
 * alone (D-261211-13).
 */
export type WebpKind = "lossy" | "lossless" | "rawAlpha" | "packedAlpha";

/** A picture's chunks of one kind, `width` × `height`: an `ALPH` chunk first for the two alpha kinds, then its bitstream. */
export async function webpImageChunks(kind: WebpKind, width = 16, height = 16): Promise<Buffer[]> {
  const color = { r: 20, g: 120, b: 200 };
  if (kind === "lossless") {
    const vp8l = riffChunks(await flat(width, height, { color }).webp({ lossless: true }).toBuffer()).find((c) => c.type === "VP8L");
    if (!vp8l) throw new Error("sharp wrote no VP8L chunk");
    return [riffChunk("VP8L", vp8l.data)];
  }
  if (kind === "packedAlpha") {
    const chunks = riffChunks(await flat(width, height, { channels: 4, color: { ...color, alpha: 0.5 } }).webp().toBuffer());
    const alph = chunks.find((c) => c.type === "ALPH");
    const vp8 = chunks.find((c) => c.type === "VP8 ");
    if (!alph || !vp8 || (alph.data[0]! & 0x03) !== 1) throw new Error("sharp wrote no ALPH chunk of compression 1");
    return [riffChunk("ALPH", alph.data), riffChunk("VP8 ", vp8.data)];
  }
  const vp8 = riffChunks(await flat(width, height, { color }).webp().toBuffer()).find((c) => c.type === "VP8 ");
  if (!vp8) throw new Error("sharp wrote no VP8 chunk");
  if (kind === "lossy") return [riffChunk("VP8 ", vp8.data)];
  // Raw alpha: a header byte of no filter and no compression, then one byte a pixel.
  return [riffChunk("ALPH", Buffer.concat([Buffer.from([0]), Buffer.alloc(width * height, 128)])), riffChunk("VP8 ", vp8.data)];
}

/** The extended format's `VP8X` chunk: animation and alpha flags, and the canvas. */
function vp8x(width: number, height: number, flags: { animation?: boolean; alpha?: boolean }): Buffer {
  const data = Buffer.alloc(10);
  data[0] = (flags.animation ? 0x02 : 0) | (flags.alpha ? 0x10 : 0);
  data.writeUIntLE(width - 1, 4, 3);
  data.writeUIntLE(height - 1, 7, 3);
  return riffChunk("VP8X", data);
}

const hasAlpha = (kind: WebpKind) => kind === "rawAlpha" || kind === "packedAlpha";

/** A still WebP of one kind, `width` × `height`, in the extended format when it has alpha. */
export async function stillWebp(kind: WebpKind, width = 16, height = 16): Promise<Buffer> {
  const chunks = await webpImageChunks(kind, width, height);
  return riff(hasAlpha(kind) ? [vp8x(width, height, { alpha: true }), ...chunks] : chunks);
}

/** An `ANMF` frame's 16-byte header: a frame of `width` × `height` at the canvas's corner, shown 100 ms. */
function anmfHeader(width: number, height: number): Buffer {
  const header = Buffer.alloc(16);
  header.writeUIntLE(width - 1, 6, 3);
  header.writeUIntLE(height - 1, 9, 3);
  header.writeUIntLE(100, 12, 3);
  return header;
}

/** An `ANMF` frame of 16 × 16 at the canvas's corner, holding `chunks`. */
function anmf(chunks: Buffer[], width = 16, height = 16): Buffer {
  return riffChunk("ANMF", Buffer.concat([anmfHeader(width, height), ...chunks]));
}

/**
 * An animated WebP of `frames` frames of 16 × 16 on a `width` × `height`
 * canvas, each the same frame of one kind, lossy unless asked.
 */
export async function animatedWebp(frames: number, width = 16, height = 16, kind: WebpKind = "lossy"): Promise<Buffer> {
  const frame = anmf(await webpImageChunks(kind));
  return riff([vp8x(width, height, { animation: true, alpha: hasAlpha(kind) }), riffChunk("ANIM", Buffer.alloc(6)), Buffer.alloc(frame.length * frames).fill(frame)]);
}

/** An animated WebP whose first frame is lossy and whose second carries `kind`, so only a walk into every frame finds it. */
export async function animatedWebpWith(kind: WebpKind): Promise<Buffer> {
  return riff([vp8x(16, 16, { animation: true, alpha: hasAlpha(kind) }), riffChunk("ANIM", Buffer.alloc(6)), anmf(await webpImageChunks("lossy")), anmf(await webpImageChunks(kind))]);
}

// The reviews' lossless bitstreams of many Huffman groups (D-261211-13), made by the same steps as
// hoard-m4b-build2's SEC-1 script: a meta Huffman image naming 65,536 groups of five codes each.

/** Bits written least significant first, and Huffman codes most significant first, as VP8L reads them. */
class VP8LBits {
  #buf = Buffer.alloc(1 << 16);
  #at = 0;
  #bit(b: number): void {
    if (this.#at >> 3 >= this.#buf.length) this.#buf = Buffer.concat([this.#buf, Buffer.alloc(this.#buf.length)]);
    if (b) this.#buf[this.#at >> 3]! |= 1 << (this.#at & 7);
    this.#at++;
  }
  write(value: number, n: number): void {
    for (let i = 0; i < n; i++) this.#bit((value >> i) & 1);
  }
  code(code: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) this.#bit((code >> i) & 1);
  }
  bytes(): Buffer {
    return Buffer.from(this.#buf.subarray(0, (this.#at + 7) >> 3));
  }
}

const CODE_LENGTH_ORDER = [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

/** A simple code of one symbol: 4 bits, and a root table of 256 entries in libwebp. */
function oneSymbol(w: VP8LBits): void {
  w.write(1, 1);
  w.write(0, 1);
  w.write(0, 1);
  w.write(0, 1);
}

/** A normal code giving every symbol of `alphabet` length 8. */
function allEight(w: VP8LBits, alphabet: number): void {
  w.write(0, 1);
  w.write(9 - 4, 4);
  for (let i = 0; i < 9; i++) w.write(CODE_LENGTH_ORDER[i] === 16 ? 1 : 0, 3);
  if (alphabet === 256) w.write(0, 1);
  else {
    w.write(1, 1);
    w.write(2, 3);
    w.write(43 - 2, 6);
  }
  for (let i = 0; i < 42; i++) w.write(3, 2);
  w.write(1, 2);
}

/** A green code of 280 zeros then 2,048 color-cache symbols of length 11, a second-level table each. */
function longGreen(w: VP8LBits): void {
  w.write(0, 1);
  w.write(15 - 4, 4);
  const lengths: Record<number, number> = { 16: 1, 18: 2, 11: 2 };
  for (let i = 0; i < 15; i++) w.write(lengths[CODE_LENGTH_ORDER[i]!] ?? 0, 3);
  w.write(0, 1);
  const symbol = (s: number) => (s === 16 ? w.code(0b0, 1) : s === 11 ? w.code(0b10, 2) : w.code(0b11, 2));
  for (const run of [138, 131, 11]) {
    symbol(18);
    w.write(run - 11, 7);
  }
  symbol(11);
  let left = 2_047;
  while (left > 0) {
    let r = left >= 9 || left === 6 ? 6 : left <= 6 ? left : 3;
    if (left - r === 1 || left - r === 2) r = left - 3 >= 3 ? left - 3 : r;
    symbol(16);
    w.write(r - 3, 2);
    left -= r;
  }
}

/** The groups' part of a VP8L stream after its header: no transform, the color cache, the meta image and the groups. */
function huffmanGroups(w: VP8LBits, mode: "simple" | "long"): void {
  w.write(0, 1);
  if (mode === "long") {
    w.write(1, 1);
    w.write(11, 4);
  } else w.write(0, 1);
  w.write(1, 1);
  w.write(0, 3);
  // The meta image, 256 × 256, with one group of its own naming each of 65,536 groups once.
  w.write(0, 1);
  allEight(w, 280);
  allEight(w, 256);
  oneSymbol(w);
  oneSymbol(w);
  oneSymbol(w);
  for (let i = 0; i < 65_536; i++) {
    w.code(i & 0xff, 8);
    w.code(i >> 8, 8);
  }
  for (let g = 0; g < 65_536; g++) {
    if (mode === "long") longGreen(w);
    else oneSymbol(w);
    for (let c = 0; c < 4; c++) oneSymbol(w);
  }
}

/** A lossless WebP of 1,024 × 1,024 whose bitstream names 65,536 Huffman groups: 295 KB simple, 9.3 MB long. */
export function vp8lGroupsWebp(mode: "simple" | "long"): Buffer {
  const w = new VP8LBits();
  w.write(0x2f, 8);
  w.write(1_023, 14);
  w.write(1_023, 14);
  w.write(0, 1);
  w.write(0, 3);
  huffmanGroups(w, mode);
  return riff([riffChunk("VP8L", Buffer.concat([w.bytes(), Buffer.alloc(64)]))]);
}

/** The same 65,536 groups of one-symbol codes as a lossy WebP's alpha, an `ALPH` chunk of compression 1. */
export async function alphGroupsWebp(): Promise<Buffer> {
  const w = new VP8LBits();
  huffmanGroups(w, "simple");
  const vp8 = riffChunks(await flat(1_024, 1_024).webp().toBuffer()).find((c) => c.type === "VP8 ");
  if (!vp8) throw new Error("sharp wrote no VP8 chunk");
  return riff([vp8x(1_024, 1_024, { alpha: true }), riffChunk("ALPH", Buffer.concat([Buffer.from([1]), w.bytes(), Buffer.alloc(64)])), riffChunk("VP8 ", vp8.data)]);
}

/** The simple groups' stream inside each of two `ANMF` frames of 1,024 × 1,024. */
export function anmfGroupsWebp(): Buffer {
  const stream = riffChunks(vp8lGroupsWebp("simple"))[0]!;
  const frame = anmf([riffChunk("VP8L", stream.data)], 1_024, 1_024);
  return riff([vp8x(1_024, 1_024, { animation: true }), riffChunk("ANIM", Buffer.alloc(6)), frame, frame]);
}

/**
 * The frames libwebp's encoder never writes, each the one frame of an
 * animated WebP (SEC-7). libwebp's demuxer takes a frame's chunks only
 * while they are a first `ALPH` and a first bitstream and reads on from
 * any other chunk as the top level, so the first two hide a frame of
 * 1,024 × 1,024 whose bitstream holds SEC-1's 65,536 Huffman groups:
 * - `nested`: that frame straight after the outer frame's header.
 * - `nestedAfterJunk`: the same after an empty unknown chunk, as the
 *   review's probe built it.
 * - `pictureThenNested`: a lossy frame of 16 × 16 whose bitstream a
 *   second lossy frame follows inside it, which libwebp reads as two
 *   pages where the walk counts one frame (B2-OPUS-4).
 * The rest are lossy frames of 16 × 16 with one thing too many or too
 * few: an unknown chunk before or after the bitstream, bytes after it, a
 * second `ALPH` or a second bitstream, an `ALPH` with no bitstream, or
 * the header alone, and `manyChunks`, the bitstream and then 1,310,458
 * empty unknown chunks to fill 10 MiB, which libwebp reads and keeps one
 * by one (B2-FABLE-13). Only `junkAfter`, a bitstream then one unknown
 * chunk, keeps the container's rules. And `stillThenFrames`, whose frames
 * each keep the rules: a still by its flags, `VP8X` without the animation
 * bit, its lossy picture, then `ANIM` and two lossy frames, which the walk
 * passes as 2 frames and libwebp reads past as 1 page, so only the pages
 * check after `metadata()` refuses it (B2-FABLE-15).
 */
export type OddFrame =
  | "nested"
  | "nestedAfterJunk"
  | "pictureThenNested"
  | "junkBefore"
  | "junkAfter"
  | "trailing"
  | "twoAlph"
  | "twoBitstreams"
  | "alphOnly"
  | "headerOnly"
  | "manyChunks"
  | "stillThenFrames";

/** The kinds of `OddFrame`, for a test to run through. */
export const ODD_FRAMES: readonly OddFrame[] = ["nested", "nestedAfterJunk", "pictureThenNested", "junkBefore", "junkAfter", "trailing", "twoAlph", "twoBitstreams", "alphOnly", "headerOnly", "manyChunks", "stillThenFrames"];

/** An animated WebP whose one frame has the odd `shape` above, or for `stillThenFrames` the still and its two frames. */
export async function oddFrameWebp(shape: OddFrame): Promise<Buffer> {
  const junk = riffChunk("JUNK", Buffer.alloc(0));
  if (shape === "stillThenFrames") {
    const [picture] = await webpImageChunks("lossy");
    const frame = anmf([picture!]);
    return riff([vp8x(16, 16, {}), picture!, riffChunk("ANIM", Buffer.alloc(6)), frame, frame]);
  }
  if (shape === "nested" || shape === "nestedAfterJunk") {
    const groups = riffChunks(vp8lGroupsWebp("simple"))[0]!;
    const inner = anmf([riffChunk("VP8L", groups.data)], 1_024, 1_024);
    const outer = riffChunk("ANMF", Buffer.concat([anmfHeader(1_024, 1_024), ...(shape === "nested" ? [] : [junk]), inner]));
    return riff([vp8x(1_024, 1_024, { animation: true }), riffChunk("ANIM", Buffer.alloc(6)), outer]);
  }
  const [alph, vp8] = await webpImageChunks("rawAlpha");
  const frames: Record<Exclude<OddFrame, "nested" | "nestedAfterJunk" | "stillThenFrames">, Buffer[]> = {
    pictureThenNested: [vp8!, anmf([vp8!])],
    junkBefore: [junk, vp8!],
    junkAfter: [vp8!, junk],
    trailing: [vp8!, Buffer.alloc(4)],
    twoAlph: [alph!, alph!, vp8!],
    twoBitstreams: [vp8!, vp8!],
    alphOnly: [alph!],
    headerOnly: [],
    manyChunks: [vp8!, Buffer.alloc(1_310_458 * 8).fill(junk)],
  };
  return riff([vp8x(16, 16, { animation: true, alpha: shape === "twoAlph" || shape === "alphOnly" }), riffChunk("ANIM", Buffer.alloc(6)), anmf(frames[shape])]);
}

/**
 * An animated WebP as libwebp's own encoder writes it, through sharp: three
 * opaque frames of 64 × 48, lossy. It loads its frames from buffers, so a
 * test makes it before the decoder's settings block sharp's loaders.
 */
export async function encodedAnimatedWebp(): Promise<Buffer> {
  const frames = [await flat(64, 48, { color: { r: 200, g: 30, b: 30 } }).png().toBuffer(), await flat(64, 48, { color: { r: 30, g: 30, b: 200 } }).png().toBuffer(), await noise(64, 48).png().toBuffer()];
  return sharp(frames, { join: { animated: true } })
    .webp()
    .toBuffer();
}

/** A WebP's top-level chunks. */
export function riffChunks(webp: Buffer): Array<{ type: string; data: Buffer }> {
  const out: Array<{ type: string; data: Buffer }> = [];
  for (let at = 12; at + 8 <= webp.length; ) {
    const length = webp.readUInt32LE(at + 4);
    out.push({ type: webp.toString("latin1", at, at + 4), data: webp.subarray(at + 8, at + 8 + length) });
    at += 8 + length + (length & 1);
  }
  return out;
}

/** A still WebP with `extra` unknown chunks after its image, which libwebp skips. */
export function webpWithChunks(webp: Buffer, extra: number): Buffer {
  const one = riffChunk("JUNK", Buffer.alloc(2));
  return riff([...riffChunks(webp).map((c) => riffChunk(c.type, c.data)), Buffer.alloc(one.length * extra).fill(one)]);
}

// AVIF and HEIC, and what is no image.

/** An ISO-BMFF file whose first box is an `ftyp` of `major` and `compatible` brands, followed by `rest`. */
export function ftypFile(major: string, compatible: readonly string[], rest: Uint8Array = randomBytes(64)): Buffer {
  const box = Buffer.alloc(16 + 4 * compatible.length);
  box.writeUInt32BE(box.length, 0);
  box.write("ftyp", 4, "latin1");
  box.write(major, 8, "latin1");
  compatible.forEach((b, i) => box.write(b, 16 + 4 * i, "latin1"));
  return Buffer.concat([box, rest]);
}

/** Files that are no image of the four types, each by its own first bytes. */
export const NOT_IMAGES: Readonly<Record<string, Buffer>> = {
  svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>'),
  svgWithXml: Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'),
  html: Buffer.from("<!doctype html><html><body><img src=x onerror=alert(1)></body></html>"),
  pdf: Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n"),
  tiff: Buffer.concat([Buffer.from("II*\0", "latin1"), Buffer.alloc(64)]),
  bmp: Buffer.concat([Buffer.from("BM", "latin1"), Buffer.alloc(64)]),
  text: Buffer.from("just some text"),
  empty: Buffer.alloc(0),
};

/** A flat image of `width` × `height` drawn by sharp, in a color of the caller's. */
export function flat(width: number, height: number, opts: { channels?: 3 | 4; color?: { r: number; g: number; b: number; alpha?: number } } = {}): Sharp {
  return sharp({ create: { width, height, channels: opts.channels ?? 3, background: opts.color ?? { r: 180, g: 60, b: 30, alpha: 1 } } });
}

/** Noise of `width` × `height`, blurred a little as the probes' photos were, which compresses worse than a real photo. */
export function noise(width: number, height: number, channels: 3 | 4 = 3): Sharp {
  return sharp({ create: { width, height, channels, background: "#000", noise: { type: "gaussian", mean: 128, sigma: 40 } } }).blur(0.6);
}
