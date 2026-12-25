import { spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { Decoder, startDecoder, type StartChild } from "./decode.ts";
import { ImageError } from "./errors.ts";
import { countJpeg, JPEG_SCAN_CAP, STRUCTURE_CAP, walkGif } from "./structures.ts";
import * as t from "./testing.ts";

/*
 * The pipeline's probe (docs/design/m4b-images.md, Appendix A, and
 * D-261208-143, D-261208-145): every input of the design's tables that is
 * not an AVIF, one past each limit, the reviews' hostile files, and each
 * counted structure repeated to its cap and to the file's 10 MiB, and the
 * lossless bitstreams the server refuses since D-261211-13, each in
 * a fresh decoder child, one at a time, recording what it answered, its
 * time and the child's peak resident size. Run on Linux in a container of
 * the app's own image, as Appendix A's commit 2 rows record:
 *
 *   node server/images/probe.ts                    every input, no RLIMIT_DATA
 *   node server/images/probe.ts --data-limit 640   every input under 640 MiB of RLIMIT_DATA
 *   node server/images/probe.ts --search           the least RLIMIT_DATA, in MiB, each passing input needs
 *   node server/images/probe.ts --only 'png'       the inputs whose names match
 *   node server/images/probe.ts --make-growth-inputs /in       the growth run's inputs, made into /in
 *   node server/images/probe.ts --growth 200 --inputs /in     200 ordinary uploads of them, a child each, with each child's peak
 *   node server/images/probe.ts --growth 200 --inputs /in --kept   the same through one kept child, its size at rest and peak
 *
 * The growth run's inputs are made beforehand, in a container of their
 * own, so the container's peak in the run is the decodes' alone.
 *
 * Each line it prints is one input as JSON. Inputs are made by script, flat
 * colors where a decoder's memory follows the header rather than the
 * content, and noise for the photos, which compresses worse than a photo.
 */

const MIB = 1_048_576;

type Input = { name: string; make: () => Promise<Buffer> };

const jpeg = (w: number, h: number, o: { progressive?: boolean; sub?: "4:2:0" | "4:4:4"; cmyk?: boolean; grey?: boolean } = {}) => async () => {
  let s = t.flat(w, h);
  if (o.grey) s = s.toColourspace("b-w");
  if (o.cmyk) s = s.toColourspace("cmyk");
  // Huffman optimisation holds every coefficient while it encodes, which a baseline at 100 MP has no memory for here.
  return s.jpeg({ progressive: o.progressive ?? false, chromaSubsampling: o.sub ?? "4:2:0", optimiseCoding: o.progressive ?? false }).toBuffer();
};
const png = (w: number, h: number, o: { alpha?: boolean; bits16?: boolean; interlaced?: boolean; grey?: boolean; palette?: boolean } = {}) => async () => {
  let s = t.flat(w, h, { channels: o.alpha ? 4 : 3, color: { r: 180, g: 60, b: 30, alpha: 0.5 } });
  if (o.grey) s = s.toColourspace("b-w");
  if (o.bits16) s = s.toColourspace(o.alpha ? "rgb16" : "rgb16");
  return s.png({ progressive: o.interlaced ?? false, palette: o.palette ?? false, compressionLevel: 9 }).toBuffer();
};
const gif = (w: number, h: number) => async () => t.flat(w, h).gif().toBuffer();
const webp = (w: number, h: number, o: { alpha?: boolean; lossless?: boolean } = {}) => async () =>
  t
    .flat(w, h, { channels: o.alpha ? 4 : 3, color: { r: 180, g: 60, b: 30, alpha: 0.5 } })
    .webp({ lossless: o.lossless ?? false })
    .toBuffer();
const withExif = (make: () => Promise<Buffer>, orientation: number) => async () => sharp(await make()).withMetadata({ orientation }).toBuffer();

/** A GIF whose logical screen and first frame say `height` rows, its data unchanged. */
function sized(gif: Buffer, height: number): Buffer {
  const out = Buffer.from(gif);
  out.writeUInt16LE(height, 8);
  const frame = out.indexOf(0x2c, 13);
  out.writeUInt16LE(height, frame + 7);
  return out;
}

/** A WebP made extended, with a VP8X canvas of `width` x `height` over its own frame. */
function canvas(webp: Buffer, width: number, height: number): Buffer {
  const chunks = t.riffChunks(webp);
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x10; // Alpha.
  vp8x.writeUIntLE(width - 1, 4, 3);
  vp8x.writeUIntLE(height - 1, 7, 3);
  const riff = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, "latin1");
    head.writeUInt32LE(data.length, 4);
    return Buffer.concat([head, data, Buffer.alloc(data.length & 1)]);
  };
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), riff("VP8X", vp8x), ...chunks.filter((c) => c.type !== "VP8X").map((c) => riff(c.type, c.data))]);
  const head = Buffer.alloc(8);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

/** A GIF of `frames` frames on a `w` × `h` canvas: the first filling it, the rest 1 × 1. */
const animatedGif = (w: number, h: number, frames: number) => async () => t.gifWithBlocks(await gif(w, h)(), { frames: frames - 1 });

/** Every input, in Appendix A's order. */
export const INPUTS: Input[] = [
  // Round 0.
  { name: "r0 12 MP JPEG photo 4032x3024", make: async () => t.noise(4032, 3024).jpeg({ quality: 90 }).toBuffer() },
  { name: "r0 48 MP JPEG photo 8064x6048", make: async () => t.noise(8064, 6048).jpeg({ quality: 85 }).toBuffer() },
  { name: "r0 48 MP JPEG photo with EXIF orientation 6", make: withExif(async () => t.noise(8064, 6048).jpeg({ quality: 85 }).toBuffer(), 6) },
  { name: "r0 3 MP PNG photo", make: async () => t.noise(2000, 1500).png().toBuffer() },
  // Refused by its header, so a flat color stands in for the photo, whose noise the probe's container has no memory to encode.
  { name: "r0 48 MP WebP (past WebP's limit)", make: webp(8064, 6048) },
  { name: "r0 100 MP PNG of one color 10000x10000", make: png(10_000, 10_000) },
  { name: "r0 100 MP PNG of one color with EXIF orientation 6", make: withExif(png(10_000, 10_000), 6) },
  { name: "r0 100 MP PNG of one color with transparency", make: png(10_000, 10_000, { alpha: true }) },
  // Refused by its header: a GIF at its limit whose screen and frame now say 10,000 x 10,000, which sharp has no memory to encode here.
  { name: "r0 100 MP GIF of one color (past GIF's limit, its header rewritten)", make: async () => sized(await gif(10_000, 5_000)(), 10_000) },
  // sharp writes a WebP's transparency as a lossless bitstream, refused since D-261211-13 before its header is read.
  { name: "r0 100 MP WebP of one color with transparency (past WebP's limit, its canvas rewritten)", make: async () => canvas(await webp(8_000, 4_000, { alpha: true })(), 10_000, 10_000) },
  { name: "r0 36 MP WebP of one color with transparency (past WebP's limit)", make: webp(6_000, 6_000, { alpha: true }) },
  { name: "r0 PNG one row past 100 MP 10000x10001", make: png(10_000, 10_001) },
  { name: "r0 PNG whose header claims 60000x60000", make: async () => t.pngOf([{ type: "IHDR", data: t.ihdr(60_000, 60_000) }, ...t.pngChunks(await png(4, 4)()).slice(1)]) },
  { name: "r0 12 MP JPEG photo cut in half", make: async () => (await t.noise(4032, 3024).jpeg({ quality: 90 }).toBuffer()).subarray(0, 1_500_000) },
  { name: "r0 GIF of 100 frames 400x400", make: animatedGif(400, 400, 100) },
  // Round 1, each at its encoding's limit, and one past it.
  { name: "r1 baseline JPEG 4:2:0 100 MP", make: jpeg(10_000, 10_000) },
  { name: "r1 baseline JPEG 4:4:4 100 MP", make: jpeg(10_000, 10_000, { sub: "4:4:4" }) },
  { name: "r1 baseline CMYK JPEG 100 MP", make: jpeg(10_000, 10_000, { cmyk: true }) },
  { name: "r1 baseline JPEG one row past 100 MP", make: jpeg(10_000, 10_001) },
  { name: "r1 progressive JPEG 4:2:0 69.9 MP 8360x8360", make: jpeg(8_360, 8_360, { progressive: true }) },
  { name: "r1 progressive JPEG 4:2:0 past its copy 8370x8370", make: jpeg(8_370, 8_370, { progressive: true }) },
  { name: "r1 progressive JPEG 4:4:4 34.9 MP 5912x5912", make: jpeg(5_912, 5_912, { progressive: true, sub: "4:4:4" }) },
  { name: "r1 progressive JPEG 4:4:4 past its copy 5920x5920", make: jpeg(5_920, 5_920, { progressive: true, sub: "4:4:4" }) },
  { name: "r1 progressive grey JPEG 100 MP", make: jpeg(10_000, 10_000, { progressive: true, grey: true }) },
  { name: "r1 progressive CMYK JPEG 26.2 MP 5120x5120", make: jpeg(5_120, 5_120, { progressive: true, cmyk: true }) },
  { name: "r1 progressive CMYK JPEG past its copy 5130x5130", make: jpeg(5_130, 5_130, { progressive: true, cmyk: true }) },
  { name: "r1 PNG 8-bit RGB 100 MP", make: png(10_000, 10_000) },
  { name: "r1 PNG 8-bit RGBA 100 MP", make: png(10_000, 10_000, { alpha: true }) },
  { name: "r1 PNG 16-bit RGB 100 MP", make: png(10_000, 10_000, { bits16: true }) },
  { name: "r1 PNG 16-bit RGBA 100 MP", make: png(10_000, 10_000, { bits16: true, alpha: true }) },
  { name: "r1 interlaced PNG 8-bit grey 100 MP", make: png(10_000, 10_000, { interlaced: true, grey: true }) },
  { name: "r1 interlaced PNG 8-bit RGB 69.9 MP 8360x8360", make: png(8_360, 8_360, { interlaced: true }) },
  { name: "r1 interlaced PNG palette 69.9 MP 8360x8360", make: png(8_360, 8_360, { interlaced: true, palette: true }) },
  { name: "r1 interlaced PNG 8-bit RGBA 52.4 MP 7240x7240", make: png(7_240, 7_240, { interlaced: true, alpha: true }) },
  { name: "r1 interlaced PNG 8-bit RGBA past its copy 7250x7250", make: png(7_250, 7_250, { interlaced: true, alpha: true }) },
  { name: "r1 interlaced PNG 16-bit RGB 34.9 MP 5912x5912", make: png(5_912, 5_912, { interlaced: true, bits16: true }) },
  { name: "r1 interlaced PNG 16-bit RGBA 26.2 MP 5120x5120", make: png(5_120, 5_120, { interlaced: true, bits16: true, alpha: true }) },
  { name: "r1 GIF 50 MP 10000x5000 (past GIF's limit since commit 2)", make: gif(10_000, 5_000) },
  { name: "r1 animated GIF 3 frames on a 50 MP canvas (past GIF's limit since commit 2)", make: animatedGif(10_000, 5_000, 3) },
  { name: "c2 GIF 40 MP 10000x4000", make: gif(10_000, 4_000) },
  { name: "c2 GIF one row past 40 MP 10000x4001", make: gif(10_000, 4_001) },
  { name: "c2 animated GIF 3 frames on a 40 MP canvas", make: animatedGif(10_000, 4_000, 3) },
  { name: "r1 WebP lossy 32 MP 8000x4000", make: webp(8_000, 4_000) },
  { name: "r1 WebP lossy with alpha 32 MP (its alpha a lossless bitstream)", make: webp(8_000, 4_000, { alpha: true }) },
  { name: "r1 WebP lossless with alpha 32 MP", make: webp(8_000, 4_000, { alpha: true, lossless: true }) },
  { name: "r1 WebP one row past 32 MP 8000x4001", make: webp(8_000, 4_001) },
  { name: "r1 animated WebP 3 frames on a 32 MP canvas", make: async () => t.animatedWebp(3, 8_000, 4_000) },
  // Round 3.
  { name: "r3 16x16 PNG with 10 zTXt before IDAT, each inflating to 7.9 MB", make: async () => t.pngWith(await png(16, 16)(), Array.from({ length: 10 }, () => t.ztxt(7_900_000))) },
  { name: "r3 16x16 PNG with 60 zTXt before IDAT, each inflating to 7.9 MB", make: async () => t.pngWith(await png(16, 16)(), Array.from({ length: 60 }, () => t.ztxt(7_900_000))) },
  { name: "r3 16x16 PNG with 20 zTXt after IDAT", make: async () => t.pngWith(await png(16, 16)(), Array.from({ length: 20 }, () => t.ztxt(7_900_000)), "after") },
  { name: "r3 16x16 PNG with 20 zTXt of 9 MB before IDAT", make: async () => t.pngWith(await png(16, 16)(), Array.from({ length: 20 }, () => t.ztxt(9_000_000))) },
  { name: "r3 16x16 PNG with one 60 MB zTXt before IDAT", make: async () => t.pngWith(await png(16, 16)(), [t.ztxt(60_000_000)]) },
  { name: "r3 PNG 16-bit RGBA 100 MP 16384x6103 (past the longest side since commit 2)", make: png(16_384, 6_103, { bits16: true, alpha: true }) },
  { name: "r3 PNG 16-bit RGBA 100 MP 25000x4000 (past the longest side)", make: png(25_000, 4_000, { bits16: true, alpha: true }) },
  { name: "r3 interlaced PNG 16-bit RGBA 26.2 MP 16384x1600 (past the longest side since commit 2)", make: png(16_384, 1_600, { interlaced: true, bits16: true, alpha: true }) },
  { name: "r3 interlaced PNG 16-bit RGBA 131000x200 (past the longest side)", make: png(131_000, 200, { interlaced: true, bits16: true, alpha: true }) },
  { name: "r3 GIF 50 MP 16384x3051 (past both limits since commit 2)", make: gif(16_384, 3_051) },
  { name: "r3 GIF 16385x1 (past the longest side)", make: gif(16_385, 1) },
  { name: "r3 PNG 16-bit RGBA 1000x100000 with EXIF orientation 6 (past the longest side)", make: withExif(png(1_000, 100_000, { bits16: true, alpha: true }), 6) },
  { name: "r3 WebP with alpha 16383x1953", make: webp(16_383, 1_953, { alpha: true }) },
  { name: "r3 baseline JPEG 4:4:4 65500x1526", make: jpeg(65_500, 1_526, { sub: "4:4:4" }) },
  { name: "r3 progressive JPEG 4:4:4 65500x532", make: jpeg(65_500, 532, { progressive: true, sub: "4:4:4" }) },
  { name: "r3 progressive JPEG of 4 components 5120x5120", make: jpeg(5_120, 5_120, { progressive: true, cmyk: true }) },
  { name: "r3 JPEG of 5 components (refused)", make: async () => t.handJpeg({ widthBlocks: 640, heightBlocks: 640, components: 5 }) },
  { name: "r3 JPEG of 2 components (refused)", make: async () => t.handJpeg({ widthBlocks: 64, heightBlocks: 64, components: 2 }) },
  { name: "r3 JPEG of 6 components (refused)", make: async () => t.handJpeg({ widthBlocks: 64, heightBlocks: 64, components: 6 }) },
  // Round 4's six inputs.
  { name: "r4 16x16 JPEG with 100,000 empty APP1", make: async () => t.withSegments(await jpeg(16, 16)(), 0xe1, 100_000) },
  { name: "r4 16x16 JPEG with 2,600,000 empty APP1", make: async () => t.withSegments(await jpeg(16, 16)(), 0xe1, 2_600_000) },
  { name: "r4 progressive CMYK JPEG 5120x5120 with 2,500,000 empty APP1", make: async () => t.withSegments(await jpeg(5_120, 5_120, { progressive: true, cmyk: true })(), 0xe1, 2_500_000) },
  { name: "r4 GIF 16384x3051 with 454,428 more frames", make: async () => t.gifWithBlocks(await gif(16_384, 3_051)(), { frames: 454_428 }) },
  { name: "r4 interlaced PNG 16-bit RGBA 16384x1600 with an iCCP inflating to 7.9 MB", make: async () => t.pngWith(await png(16_384, 1_600, { interlaced: true, bits16: true, alpha: true })(), [t.iccp(7_900_000)]) },
  { name: "r4 animated WebP of 95,000 frames 16x16", make: async () => t.animatedWebp(95_000) },
  // Commit 2's own: each repeated structure at its cap, and to the file's 10 MiB.
  { name: "c2 progressive CMYK JPEG 5120x5120 with APP1 to the cap", make: async () => toCap(await jpeg(5_120, 5_120, { progressive: true, cmyk: true })(), 0xe1) },
  { name: "c2 progressive CMYK JPEG 5120x5120 with APP2 to the cap", make: async () => toCap(await jpeg(5_120, 5_120, { progressive: true, cmyk: true })(), 0xe2) },
  { name: "c2 progressive CMYK JPEG 5120x5120 with COM to the cap", make: async () => toCap(await jpeg(5_120, 5_120, { progressive: true, cmyk: true })(), 0xfe) },
  { name: "c2 progressive CMYK JPEG 5120x5120 with DQT to the cap", make: async () => toCap(await jpeg(5_120, 5_120, { progressive: true, cmyk: true })(), 0xdb) },
  { name: "c2 progressive CMYK JPEG 5120x5120 with DHT to the cap", make: async () => toCap(await jpeg(5_120, 5_120, { progressive: true, cmyk: true })(), 0xc4) },
  { name: "c2 16x16 JPEG with COM to 10 MiB", make: async () => t.withSegments(await jpeg(16, 16)(), 0xfe, 2_600_000) },
  { name: "c2 16x16 JPEG with empty DQT to 10 MiB", make: async () => t.withSegments(await jpeg(16, 16)(), 0xdb, 2_600_000) },
  { name: "c2 16x16 JPEG with empty DHT to 10 MiB", make: async () => t.withSegments(await jpeg(16, 16)(), 0xc4, 2_600_000) },
  { name: `c2 progressive grey JPEG 100 MP of ${JPEG_SCAN_CAP} scans`, make: async () => t.progressiveJpeg(10_000, 10_000, JPEG_SCAN_CAP) },
  { name: `c2 progressive grey JPEG 100 MP of ${JPEG_SCAN_CAP + 1} scans (refused)`, make: async () => t.progressiveJpeg(10_000, 10_000, JPEG_SCAN_CAP + 1) },
  { name: "c2 16x16 JPEG with SOS pairs to 10 MiB (refused)", make: async () => t.withPairs(await jpeg(16, 16)(), 0xda, 5_000_000) },
  { name: "c2 12 MP JPEG photo with 8 MiB appended, a motion photo", make: async () => Buffer.concat([await t.noise(4032, 3024).jpeg({ quality: 70 }).toBuffer(), randomBytes(8 * MIB)]).subarray(0, 10 * MIB) },
  { name: "c2 JPEG with a restart interval of one block 2048x2048", make: async () => t.handJpeg({ widthBlocks: 256, heightBlocks: 256, restart: true }) },
  { name: "c2 lossless JPEG (SOF3) 1000x1000", make: async () => t.losslessJpeg(1_000, 1_000) },
  { name: "c2 lossless grey JPEG (SOF3) 77 MP 8800x8800", make: async () => t.losslessJpeg(8_800, 8_800) },
  // Where GIF's pixels and the longest side must sit for every input at them to stay under 450 MiB, then each at 10,240.
  { name: "c2 GIF 45 MP 16384x2746 with 4095 more frames", make: async () => t.gifWithBlocks(await gif(16_384, 2_746)(), { frames: STRUCTURE_CAP - 1 }) },
  { name: "c2 GIF 40 MP 16384x2441 with 4095 more frames", make: async () => t.gifWithBlocks(await gif(16_384, 2_441)(), { frames: STRUCTURE_CAP - 1 }) },
  { name: "c2 GIF 40 MP 12288x3255 with 4095 more frames", make: async () => t.gifWithBlocks(await gif(12_288, 3_255)(), { frames: STRUCTURE_CAP - 1 }) },
  { name: "c2 interlaced PNG 16-bit RGBA 26.2 MP 12288x2133", make: png(12_288, 2_133, { interlaced: true, bits16: true, alpha: true }) },
  { name: "c2 interlaced PNG 16-bit RGBA 26.2 MP 10240x2560", make: png(10_240, 2_560, { interlaced: true, bits16: true, alpha: true }) },
  { name: "c2 interlaced PNG 8-bit RGBA 52.4 MP 12288x4266", make: png(12_288, 4_266, { interlaced: true, alpha: true }) },
  { name: "c2 PNG 16-bit RGBA 100 MP 12288x8138", make: png(12_288, 8_138, { bits16: true, alpha: true }) },
  { name: "c2 PNG 16-bit RGBA 100 MP 10240x9765", make: png(10_240, 9_765, { bits16: true, alpha: true }) },
  { name: "c2 PNG 8-bit RGBA 100 MP 10240x9765", make: png(10_240, 9_765, { alpha: true }) },
  { name: "c2 PNG 16-bit RGBA 10241x1 (past the longest side)", make: png(10_241, 1, { bits16: true, alpha: true }) },
  { name: "c2 interlaced PNG 8-bit RGB 69.9 MP 10240x6826", make: png(10_240, 6_826, { interlaced: true }) },
  { name: "c2 interlaced PNG palette 69.9 MP 10240x6826", make: png(10_240, 6_826, { interlaced: true, palette: true }) },
  { name: "c2 interlaced PNG 8-bit RGBA 52.4 MP 10240x5120", make: png(10_240, 5_120, { interlaced: true, alpha: true }) },
  { name: "c2 interlaced PNG 16-bit RGB 34.9 MP 10240x3410", make: png(10_240, 3_410, { interlaced: true, bits16: true }) },
  { name: "c2 interlaced PNG 16-bit RGBA 10240x2560 with an iCCP inflating to 7.9 MB", make: async () => t.pngWith(await png(10_240, 2_560, { interlaced: true, bits16: true, alpha: true })(), [t.iccp(7_900_000)]) },
  { name: "c2 PNG 16-bit RGBA 10240x9765 with dropped chunks to the cap", make: async () => pngToCap(await png(10_240, 9_765, { bits16: true, alpha: true })()) },
  { name: "c2 GIF 40 MP 10240x3906 with 4095 more frames", make: async () => t.gifWithBlocks(await gif(10_240, 3_906)(), { frames: STRUCTURE_CAP - 1 }) },
  { name: "c2 GIF 40 MP 10240x3906 with comment extensions to the cap", make: async () => gifToCap(await gif(10_240, 3_906)()) },
  { name: "c2 GIF 10241x1 (past the longest side)", make: gif(10_241, 1) },
  { name: `c2 GIF 16384x3051 with ${STRUCTURE_CAP - 1} more frames`, make: async () => t.gifWithBlocks(await gif(16_384, 3_051)(), { frames: STRUCTURE_CAP - 1 }) },
  { name: `c2 GIF 16384x3051 with ${STRUCTURE_CAP} comment extensions`, make: async () => t.gifWithBlocks(await gif(16_384, 3_051)(), { comments: STRUCTURE_CAP }) },
  { name: "c2 GIF with comment extensions to 10 MiB", make: async () => t.gifWithBlocks(await gif(16, 16)(), { comments: 2_000_000 }) },
  { name: "c2 GIF of noise 2000x2000, several MiB of LZW", make: async () => t.noise(2_000, 2_000).gif().toBuffer() },
  { name: `c2 PNG 16-bit RGBA 16384x6103 with ${STRUCTURE_CAP - 4} dropped chunks`, make: async () => t.pngWith(await png(16_384, 6_103, { bits16: true, alpha: true })(), Array.from({ length: STRUCTURE_CAP - 4 }, () => ({ type: "tEXt", data: Buffer.from("k\0v") }))) },
  { name: "c2 PNG with chunks to 10 MiB", make: async () => t.pngWith(await png(16, 16)(), Array.from({ length: 700_000 }, () => ({ type: "tEXt", data: Buffer.from("k\0v") }))) },
  { name: `c2 animated WebP of ${STRUCTURE_CAP - 3} frames on a 32 MP canvas`, make: async () => t.animatedWebp(STRUCTURE_CAP - 3, 8_000, 4_000) },
  // Commit 2's review, round 1 (D-261211-13): SEC-1's lossless bitstreams of 65,536 Huffman groups, each refused before
  // a pixel is decoded, a lossless frame among lossy ones, and the alpha the server still decodes, raw, at its most.
  { name: "b2 SEC-1 lossless WebP 1024x1024 of 65,536 Huffman groups, simple codes", make: async () => t.vp8lGroupsWebp("simple") },
  { name: "b2 SEC-1 lossless WebP 1024x1024 of 65,536 Huffman groups, long codes", make: async () => t.vp8lGroupsWebp("long") },
  { name: "b2 SEC-1 lossy WebP 1024x1024 whose ALPH holds 65,536 Huffman groups", make: async () => t.alphGroupsWebp() },
  { name: "b2 SEC-1 animated WebP of two 1024x1024 frames of 65,536 Huffman groups", make: async () => t.anmfGroupsWebp() },
  { name: "b2 animated WebP of two 16x16 frames, the second lossless", make: async () => t.animatedWebpWith("lossless") },
  { name: "b2 lossy WebP with raw alpha 9.7 MP 3240x3000", make: async () => t.stillWebp("rawAlpha", 3_240, 3_000) },
  // Round 2 (SEC-7, B2-FABLE-13): SEC-1's simple groups in a frame nested inside another frame's payload, which
  // libwebp's demuxer reads as a frame of its own, and a frame's unknown chunks, which it keeps one by one. The frame
  // rule now refuses each.
  { name: "b2r2 animated WebP, a frame of SEC-1's groups nested in another frame", make: async () => t.oddFrameWebp("nested") },
  { name: "b2r2 animated WebP, a frame of SEC-1's groups nested in another frame after an empty JUNK", make: async () => t.oddFrameWebp("nestedAfterJunk") },
  { name: "b2r2 animated WebP, a frame of a lossy picture and 1,310,458 empty unknown chunks", make: async () => t.oddFrameWebp("manyChunks") },
  { name: "c2 WebP with chunks to 10 MiB", make: async () => t.webpWithChunks(await webp(16, 16)(), 1_000_000) },
  { name: "c2 PNG with the review's iCCP of 7.9 MB dropped, 16x16", make: async () => t.pngWith(await png(16, 16)(), [t.iccp(7_900_000)]) },
  { name: "c2 PNG with sharp's CMYK profile as iCCP", make: async () => sharp(await png(64, 64)()).withIccProfile("cmyk").png().toBuffer() },
  { name: "c2 PNG with sharp's P3 profile as iCCP", make: async () => sharp(await png(64, 64)()).withIccProfile("p3").png().toBuffer() },
  { name: "c2 12 MP JPEG with a hostile ICC profile of a 9 MB CLUT", make: async () => t.jpegWithIcc(await t.flat(4_032, 3_024).jpeg().toBuffer(), t.iccProfile(114)) },
  { name: "c2 12 MP WebP with a hostile ICC profile of a 9 MB CLUT", make: async () => t.webpWithIcc(await webp(4_032, 3_024)(), 4_032, 3_024, t.iccProfile(114)) },
];

/** A JPEG with empty segments of `marker` added until its kind's count reaches the cap. */
async function toCap(jpegBytes: Buffer, marker: number): Promise<Buffer> {
  const kind = marker >= 0xe0 && marker <= 0xef ? "app" : marker === 0xfe ? "com" : marker === 0xdb ? "dqt" : "dht";
  const dir = await mkdtemp(join(tmpdir(), "hoard-cap-"));
  try {
    await writeFile(join(dir, "j"), jpegBytes);
    const file = await open(join(dir, "j"), "r");
    const own = (await countJpeg(file))[kind];
    await file.close();
    return t.withSegments(jpegBytes, marker, STRUCTURE_CAP - own);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A PNG with dropped `tEXt` chunks added until its chunks, its own `IDAT`s among them, reach the cap. */
function pngToCap(pngBytes: Buffer): Buffer {
  const own = t.pngChunks(pngBytes).length;
  return t.pngWith(pngBytes, Array.from({ length: STRUCTURE_CAP - own }, () => ({ type: "tEXt", data: Buffer.from("k\0v") })));
}

/** A GIF with comment extensions added until its extensions reach the cap. */
async function gifToCap(gifBytes: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "hoard-cap-"));
  try {
    await writeFile(join(dir, "g"), gifBytes);
    const file = await open(join(dir, "g"), "r");
    const own = (await walkGif(file))?.extensions ?? 0;
    await file.close();
    return t.gifWithBlocks(gifBytes, { comments: STRUCTURE_CAP - own });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Ordinary uploads up to 4b's limits for the growth run (D-261225-4): phone photos, screenshots, scans and
 * maps, each format at sizes people send and at its pixel limit, made from blurred noise where a photo's content sets
 * the decoder's work and flat where the header does. Each stays under the upload's 10 MiB.
 */
const GROWTH_INPUTS: Input[] = [
  { name: "JPEG photo 12 MP 4032x3024", make: async () => t.noise(4_032, 3_024).blur(2).jpeg({ quality: 85 }).toBuffer() },
  { name: "JPEG photo 8 MP 3264x2448 progressive", make: async () => t.noise(3_264, 2_448).blur(2).jpeg({ quality: 85, progressive: true }).toBuffer() },
  { name: "JPEG photo 2 MP 1920x1080", make: async () => t.noise(1_920, 1_080).blur(1.5).jpeg({ quality: 80 }).toBuffer() },
  { name: "JPEG scan 24 MP 6000x4000 grey", make: jpeg(6_000, 4_000, { grey: true }) },
  { name: "JPEG map 100 MP 10000x10000", make: jpeg(10_000, 10_000) },
  { name: "JPEG map 64 MP 8000x8000 progressive, near its whole copy's limit", make: jpeg(8_000, 8_000, { progressive: true }) },
  { name: "PNG screenshot 2560x1440 RGBA", make: async () => t.noise(2_560, 1_440, 4).blur(3).png({ compressionLevel: 9 }).toBuffer() },
  { name: "PNG screenshot 1170x2532 RGB", make: async () => t.noise(1_170, 2_532).blur(3).png({ compressionLevel: 9 }).toBuffer() },
  { name: "PNG map 8-bit RGB 100 MP 10240x9765", make: png(10_240, 9_765) },
  { name: "PNG map 8-bit RGBA 52.4 MP 10240x5120 interlaced", make: png(10_240, 5_120, { interlaced: true, alpha: true }) },
  { name: "PNG 16-bit RGBA 26.2 MP 10240x2560 interlaced, at its whole copy's limit", make: png(10_240, 2_560, { interlaced: true, bits16: true, alpha: true }) },
  { name: "PNG palette 4096x4096", make: png(4_096, 4_096, { palette: true }) },
  { name: "GIF 40 MP 10240x3906", make: gif(10_240, 3_906) },
  { name: "GIF of noise 2000x2000", make: async () => t.noise(2_000, 2_000).gif().toBuffer() },
  { name: "GIF of 60 frames on 1000x1000", make: animatedGif(1_000, 1_000, 60) },
  { name: "WebP photo 12 MP 4032x3024", make: async () => t.noise(4_032, 3_024).blur(2).webp({ quality: 80 }).toBuffer() },
  { name: "WebP 32 MP 8000x4000", make: webp(8_000, 4_000) },
  { name: "WebP of 40 frames on a 2000x2000 canvas", make: async () => t.animatedWebp(40, 2_000, 2_000) },
];

/**
 * A child's resident size now and at its peak, in MiB, from Linux's own record of the process. Read without a wait,
 * so a read at a child's reply comes before the decoder ends it.
 */
function residentOf(pid: number): { restMiB: number; peakMiB: number } | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const kib = (field: string) => Number(new RegExp(`^${field}:\\s+(\\d+) kB$`, "m").exec(status)?.[1] ?? Number.NaN);
    return { restMiB: Math.round(kib("VmRSS") / 1_024), peakMiB: Math.round(kib("VmHWM") / 1_024) };
  } catch {
    return null;
  }
}

/** The container's memory now and at its peak, in MiB, from its cgroup, or null off a cgroup v2 container. */
async function containerMemory(): Promise<{ currentMiB: number; peakMiB: number | null; anonMiB: number } | null> {
  try {
    const current = Number(await readFile("/sys/fs/cgroup/memory.current", "utf8"));
    const peak = await readFile("/sys/fs/cgroup/memory.peak", "utf8").then(Number, () => null);
    const anon = Number(/^anon (\d+)$/m.exec(await readFile("/sys/fs/cgroup/memory.stat", "utf8"))?.[1] ?? Number.NaN);
    return { currentMiB: Math.round(current / MIB), peakMiB: peak === null ? null : Math.round(peak / MIB), anonMiB: Math.round(anon / MIB) };
  } catch {
    return null;
  }
}

/** Makes the growth run's inputs into `into`, each in a process of its own, for a run in another container. */
async function makeGrowthInputs(into: string): Promise<void> {
  await mkdir(into, { recursive: true });
  for (const [i, input] of GROWTH_INPUTS.entries()) {
    const path = join(into, `input-${i}`);
    const made = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--make-growth", String(i), path], { stdio: "inherit" });
    if (made.status !== 0) throw new Error(`${input.name} not made: exit ${made.status} ${made.signal ?? ""}`);
    const bytes = (await readFile(path)).length;
    if (bytes > 10 * MIB) throw new Error(`${input.name} is ${bytes} bytes, past the upload's 10 MiB`);
  }
}

/**
 * The growth run: `jobs` uploads of GROWTH_INPUTS, made beforehand into `from`, in a seeded order through one decoder
 * as the server runs it, a child a job, or with `kept` through one child kept between jobs, as milestone 4b kept it
 * for 5 minutes. Each line has the child's own peak, read at its reply before it is ended, the kept child's size at
 * rest after its job, the container's memory and how many children ran.
 */
async function growth(jobs: number, seed: number, kept: boolean, from: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "hoard-growth-"));
  let pid = 0;
  const start: StartChild = () => {
    const child = startDecoder();
    pid = (child as ChildProcess).pid ?? 0;
    return child;
  };
  const decoder = new Decoder({ start, keepChild: kept });
  try {
    const inputs: Array<{ name: string; path: string; bytes: number }> = [];
    for (const [i, input] of GROWTH_INPUTS.entries()) {
      const path = join(from, `input-${i}`);
      inputs.push({ name: input.name, path, bytes: (await readFile(path)).length });
    }
    await decoder.probe();
    const first = pid;
    process.stdout.write(`${JSON.stringify({ job: 0, name: "the child at rest, started", ...residentOf(pid), container: await containerMemory() })}\n`);
    let state = seed >>> 0 || 1;
    const next = () => {
      // xorshift32, so a run's order is the same on every machine.
      state ^= state << 13;
      state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state;
    };
    const children = new Set([first]);
    for (let job = 1; job <= jobs; job++) {
      const input = inputs[next() % inputs.length]!;
      const started = performance.now();
      let result: string;
      let atReply: { restMiB: number; peakMiB: number } | null = null;
      try {
        const d = await decoder.decode(input.path, dir, undefined, undefined, () => (atReply = residentOf(pid)));
        result = `${d.format} ${d.width}x${d.height}`;
        for (const f of [d.full, d.phone, d.small]) if (f) await rm(f.path, { force: true });
      } catch (err) {
        result = err instanceof ImageError ? `refused ${err.code}` : `failed ${String(err)}`;
      }
      const ms = Math.round(performance.now() - started);
      children.add(pid);
      const child = { childPeakMiB: (atReply as { peakMiB: number } | null)?.peakMiB ?? null, ...(kept ? { restMiB: residentOf(pid)?.restMiB ?? null } : {}) };
      process.stdout.write(`${JSON.stringify({ job, name: input.name, bytes: input.bytes, result, ms, children: children.size, ...child, container: await containerMemory() })}\n`);
    }
  } finally {
    await decoder.close();
    await rm(dir, { recursive: true, force: true });
  }
}

/** One run of one input in a fresh child: what it answered, its time and the child's peak. */
async function runOnce(input: string, dir: string, start: StartChild): Promise<{ result: string; ms: number; peakMiB: number | null }> {
  // Kept past its job, so the probe below reads this child's peak, not a new one's.
  const decoder = new Decoder({ start, keepChild: true });
  // The child starts and settles first, so the time is the decode's alone and the peak the child's own. Under too
  // small an RLIMIT_DATA it never starts.
  const ready = await decoder.probe().then(
    () => true,
    () => false,
  );
  if (!ready) {
    await decoder.close();
    return { result: "failed to start", ms: 0, peakMiB: null };
  }
  const started = performance.now();
  let result: string;
  try {
    const d = await decoder.decode(input, dir);
    result = `${d.format} ${d.width}x${d.height}${d.phone ? " +phone" : ""}${d.still ? " still" : ""}`;
    await rm(d.full.path, { force: true });
    if (d.phone) await rm(d.phone.path, { force: true });
  } catch (err) {
    result = err instanceof ImageError ? `refused ${err.code}` : `failed ${String(err)}`;
  }
  const ms = performance.now() - started;
  let peakMiB: number | null = null;
  // A child that ended has no peak to answer, and a probe would start a fresh one and answer its own.
  if (decoder.childAlive) peakMiB = (await decoder.probe()).maxRssKiB / 1_024;
  await decoder.close();
  return { result, ms, peakMiB };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const option = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const only = option("--only");
  const limitMiB = option("--data-limit");
  const search = args.includes("--search");
  const times = Number(option("--times") ?? "1");
  if (args.includes("--node-floor")) {
    // The least RLIMIT_DATA, to 8 MiB, under which node starts with sharp loaded and answers.
    let lo = 0;
    let hi = 1_024;
    while (hi - lo > 8) {
      const mid = Math.floor((lo + hi) / 2 / 8) * 8;
      const decoder = new Decoder({ start: () => startDecoder(mid * MIB) });
      const ok = await decoder.probe().then(
        () => true,
        () => false,
      );
      await decoder.close();
      if (ok) hi = mid;
      else lo = mid;
    }
    process.stdout.write(`${JSON.stringify({ name: "node with sharp loaded, at rest", leastDataMiB: hi })}\n`);
    return;
  }
  const makeGrowth = option("--make-growth");
  if (makeGrowth !== undefined) {
    await writeFile(args[args.indexOf("--make-growth") + 2]!, await GROWTH_INPUTS[Number(makeGrowth)]!.make());
    return;
  }
  const growthInputs = option("--make-growth-inputs");
  if (growthInputs !== undefined) {
    await makeGrowthInputs(growthInputs);
    return;
  }
  const growthJobs = option("--growth");
  if (growthJobs !== undefined) {
    const from = option("--inputs");
    if (from === undefined) throw new Error("--growth reads its inputs from --inputs, made by --make-growth-inputs in a container of its own");
    await growth(Number(growthJobs), Number(option("--seed") ?? "20261225"), args.includes("--kept"), from);
    return;
  }
  const make = option("--make");
  if (make !== undefined) {
    // One input made in a process of its own, which exits before the decode, so no input's making counts in a decode's memory.
    await writeFile(args[args.indexOf("--make") + 2]!, await INPUTS[Number(make)]!.make());
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "hoard-probe-"));
  const plain: StartChild = () => startDecoder(limitMiB === undefined ? null : Number(limitMiB) * MIB);
  try {
    for (const [i, input] of INPUTS.entries()) {
      if (only !== undefined && !new RegExp(only).test(input.name)) continue;
      const path = join(dir, "input");
      const made = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--make", String(i), path], { stdio: "inherit" });
      if (made.status !== 0) {
        process.stdout.write(`${JSON.stringify({ name: input.name, result: `not made: exit ${made.status} ${made.signal ?? ""}` })}\n`);
        continue;
      }
      const bytes = await readFile(path);
      const all: Array<Awaited<ReturnType<typeof runOnce>>> = [];
      for (let k = 0; k < times; k++) all.push(await runOnce(path, dir, plain));
      // The median of the runs, as Appendix A's tables give it, with the highest beside it.
      const peaks = all.map((r) => r.peakMiB ?? 0).sort((a, b) => a - b);
      const mss = all.map((r) => r.ms).sort((a, b) => a - b);
      const run = { ...all[0]!, ms: mss[Math.floor(mss.length / 2)]!, peakMiB: all[0]!.peakMiB === null ? null : peaks[Math.floor(peaks.length / 2)]! };
      const line: Record<string, unknown> = {
        name: input.name,
        bytes: bytes.length,
        ...run,
        ms: Math.round(run.ms),
        peakMiB: run.peakMiB === null ? null : Math.round(run.peakMiB),
        ...(times > 1 ? { highestMiB: Math.round(peaks.at(-1)!), runs: times } : {}),
        dataLimitMiB: limitMiB ?? null,
      };
      if (search && !run.result.startsWith("refused") && !run.result.startsWith("failed")) {
        // The least RLIMIT_DATA, to 8 MiB, under which it answers the same.
        let lo = 32;
        let hi = 2_048;
        while (hi - lo > 8) {
          const mid = Math.floor((lo + hi) / 2 / 8) * 8;
          const tried = await runOnce(path, dir, () => startDecoder(mid * MIB));
          if (tried.result === run.result) hi = mid;
          else lo = mid;
        }
        line.leastDataMiB = hi;
      }
      process.stdout.write(`${JSON.stringify(line)}\n`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
