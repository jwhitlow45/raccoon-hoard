import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { IMAGE_UPLOAD_MAX_BYTES } from "#shared/images.ts";
import { countJpeg, gifWalkPasses, JPEG_SCAN_CAP, jpegCountsPass, STRUCTURE_CAP, walkGif, walkWebp, webpWalkPasses, type JpegCounts } from "./structures.ts";
import { alphGroupsWebp, animatedWebp, animatedWebpWith, anmfGroupsWebp, encodedAnimatedWebp, flat, gifWithBlocks, handJpeg, noise, ODD_FRAMES, oddFrameWebp, progressiveJpeg, riff, stillWebp, vp8lGroupsWebp, webpImageChunks, webpWithChunks, withPairs, withSegments } from "./testing.ts";

/*
 * The counts of repeated structures (docs/design/m4b-images.md, section
 * 5.4, section 12's Recognition and decoding row, D-261208-145, OPUS-15,
 * FABLE-45): JPEG segments by their byte pairs over the whole file, GIF
 * frames and extensions by a walk of their blocks, and WebP chunks and
 * frames by a walk of the top-level chunks and the bytes `ANMF`.
 */

const dir = mkdtempSync(join(tmpdir(), "hoard-structures-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

async function withFile<T>(bytes: Buffer, fn: (file: Awaited<ReturnType<typeof open>>, size: number) => Promise<T>): Promise<T> {
  const path = join(dir, `f${n++}`);
  writeFileSync(path, bytes);
  const file = await open(path, "r");
  try {
    return await fn(file, bytes.length);
  } finally {
    await file.close();
  }
}

const jpegCounts = (bytes: Buffer) => withFile(bytes, (f) => countJpeg(f));
const none: JpegCounts = { app: 0, com: 0, dqt: 0, dht: 0, sos: 0 };

describe("JPEG segments, counted as their markers' byte pairs", () => {
  test("each kind counts its own pairs, and a plain JPEG's are few", async () => {
    const plain = await jpegCounts(await flat(64, 64).jpeg().toBuffer());
    assert.ok(plain.sos === 1 && plain.dqt >= 1 && plain.dht >= 1, JSON.stringify(plain));
    assert.deepEqual(await jpegCounts(Buffer.from([0xff, 0xe0, 0xff, 0xef, 0xff, 0xfe, 0xff, 0xdb, 0xff, 0xc4, 0xff, 0xda, 0xff, 0xda])), { app: 2, com: 1, dqt: 1, dht: 1, sos: 2 });
  });

  test("restart markers, stuffed bytes and fill bytes count nothing, and FF FF before a marker counts it once", async () => {
    const pairs = [0xd0, 0xd1, 0xd7, 0x00, 0xd8, 0xd9, 0xc0, 0xdd].flatMap((m) => [0xff, m]);
    assert.deepEqual(await jpegCounts(Buffer.from(pairs)), none);
    assert.deepEqual(await jpegCounts(Buffer.from([0xff, 0xff, 0xff, 0xe1])), { ...none, app: 1 });
    // A JPEG with a restart interval of one block holds 65,535 restart markers and passes.
    const restarts = await jpegCounts(handJpeg({ widthBlocks: 256, heightBlocks: 256, restart: true }));
    assert.equal(restarts.sos, 1);
    assert.ok(jpegCountsPass(restarts));
  });

  test("a pair split across the walk's reads still counts once, at every boundary", async () => {
    const chunk = 64 * 1_024;
    for (const offset of [chunk - 1, chunk, 2 * chunk - 1, 3 * chunk - 2]) {
      const bytes = Buffer.alloc(4 * chunk, 0x11);
      bytes[offset] = 0xff;
      bytes[offset + 1] = 0xda;
      assert.deepEqual(await jpegCounts(bytes), { ...none, sos: 1 }, `at ${offset}`);
    }
  });

  test("the count does not stop at the first FF D9, so a thumbnail's or appended data's pairs count (FABLE-45)", async () => {
    const thumb = await flat(16, 16).jpeg().toBuffer();
    const both = await jpegCounts(Buffer.concat([thumb, thumb]));
    const one = await jpegCounts(thumb);
    assert.equal(both.sos, 2 * one.sos);
  });

  test("a JPEG with several MiB of appended data, as a motion photo carries, passes every cap (FSEC-24)", async () => {
    const photo = await noise(640, 480).jpeg().toBuffer();
    for (let seed = 0; seed < 3; seed++) {
      const counts = await jpegCounts(Buffer.concat([photo, randomBytes(9 * 1_048_576)]));
      assert.ok(jpegCountsPass(counts), JSON.stringify(counts));
      // About 16 scan pairs a MiB by chance and about 256 APPn pairs a MiB, under their caps.
      assert.ok(counts.sos < 200 && counts.app < STRUCTURE_CAP, JSON.stringify(counts));
    }
    // A whole body of 10 MiB holds 160 scan pairs by chance, and the cap sits half again above that. The probe set it at
    // 256, where a progressive JPEG of 100 MP decoded in 6.0 to 10.4 seconds on Linux, against 12.4 to 19.8 at 512.
    assert.ok((IMAGE_UPLOAD_MAX_BYTES / 65_536) * 1.5 <= JPEG_SCAN_CAP);
    assert.equal(JPEG_SCAN_CAP, 256);
  });

  test("each kind past its cap fails, and at it passes", async () => {
    const base = await flat(16, 16).jpeg().toBuffer();
    const own = await jpegCounts(base);
    for (const [marker, kind] of [[0xe1, "app"], [0xe2, "app"], [0xfe, "com"], [0xdb, "dqt"], [0xc4, "dht"]] as const) {
      const at = STRUCTURE_CAP - own[kind];
      assert.ok(jpegCountsPass(await jpegCounts(withSegments(base, marker, at))), `${kind} at its cap`);
      assert.ok(!jpegCountsPass(await jpegCounts(withSegments(base, marker, at + 1))), `${kind} past its cap`);
    }
    assert.ok(jpegCountsPass(await jpegCounts(withPairs(base, 0xda, JPEG_SCAN_CAP - own.sos))), "scans at their cap");
    assert.ok(!jpegCountsPass(await jpegCounts(withPairs(base, 0xda, JPEG_SCAN_CAP - own.sos + 1))), "scans past their cap");
    assert.equal((await jpegCounts(progressiveJpeg(64, 64, JPEG_SCAN_CAP))).sos, JPEG_SCAN_CAP);
  });
});

describe("GIF frames and extensions, by a walk of the blocks", () => {
  test("frames and extensions count, never the bytes 0x21 and 0x2C in LZW data (OPUS-15)", async () => {
    const gif = await noise(300, 300).gif().toBuffer();
    assert.ok(gif.includes(0x21) && gif.includes(0x2c), "the noise's LZW data holds both bytes");
    const walk = await withFile(gif, (f) => walkGif(f));
    assert.ok(walk);
    assert.equal(walk.frames, 1);
    assert.ok(walk.extensions <= 2, `${walk.extensions} extensions`);
    assert.ok(walk.trailer);
  });

  test("a GIF of several MiB passes", async () => {
    const big = await noise(2_000, 2_000).gif().toBuffer();
    assert.ok(big.length > 2 * 1_048_576, `${big.length} bytes`);
    const walk = await withFile(big, (f) => walkGif(f));
    assert.ok(walk && gifWalkPasses(walk) && walk.frames === 1);
  });

  test("frames and extensions past their caps fail, and at them pass", async () => {
    const gif = await flat(8, 8).gif().toBuffer();
    const base = await withFile(gif, (f) => walkGif(f));
    assert.ok(base);
    const walk = (bytes: Buffer) => withFile(bytes, (f) => walkGif(f));
    const atFrames = await walk(gifWithBlocks(gif, { frames: STRUCTURE_CAP - base.frames }));
    assert.ok(atFrames && gifWalkPasses(atFrames) && atFrames.frames === STRUCTURE_CAP);
    const pastFrames = await walk(gifWithBlocks(gif, { frames: STRUCTURE_CAP - base.frames + 1 }));
    assert.ok(pastFrames && !gifWalkPasses(pastFrames));
    const atExt = await walk(gifWithBlocks(gif, { comments: STRUCTURE_CAP - base.extensions }));
    assert.ok(atExt && gifWalkPasses(atExt));
    const pastExt = await walk(gifWithBlocks(gif, { comments: STRUCTURE_CAP - base.extensions + 1 }));
    assert.ok(pastExt && !gifWalkPasses(pastExt));
  });

  test("a block of no kind fails, and a file that ends early answers what was walked", async () => {
    const gif = await flat(8, 8).gif().toBuffer();
    const bad = Buffer.concat([gif.subarray(0, gif.length - 1), Buffer.from([0x99]), Buffer.from([0x3b])]);
    assert.equal(await withFile(bad, (f) => walkGif(f)), null);
    const cut = await withFile(gif.subarray(0, gif.length - 4), (f) => walkGif(f));
    assert.ok(cut && !cut.trailer);
    assert.equal(await withFile(gif.subarray(0, 10), (f) => walkGif(f)), null);
  });
});

describe("WebP chunks and frames, by a walk of the top-level chunks", () => {
  test("every lossless bitstream is found: a VP8L chunk, an ALPH chunk not raw, and either inside any ANMF frame (D-261211-13)", async () => {
    const lossless = async (bytes: Buffer) => (await withFile(bytes, (f, size) => walkWebp(f, size)))?.lossless;
    for (const kind of ["lossless", "packedAlpha"] as const) {
      assert.equal(await lossless(await stillWebp(kind)), true, `a still ${kind}`);
      assert.equal(await lossless(await animatedWebp(2, 32, 32, kind)), true, `every frame ${kind}`);
      assert.equal(await lossless(await animatedWebpWith(kind)), true, `only the second frame ${kind}`);
    }
    for (const kind of ["lossy", "rawAlpha"] as const) {
      assert.equal(await lossless(await stillWebp(kind)), false, `a still ${kind}`);
      assert.equal(await lossless(await animatedWebpWith(kind)), false, `frames ${kind}`);
    }
    assert.equal(await lossless(await flat(16, 16).webp().toBuffer()), false, "sharp's own lossy file");
    // The reviews' files: 65,536 Huffman groups in a VP8L chunk, an ALPH chunk and an ANMF frame.
    for (const file of [vp8lGroupsWebp("simple"), await alphGroupsWebp(), anmfGroupsWebp()]) assert.equal(await lossless(file), true);
    // An ALPH chunk of compression 2 or 3, which no encoder writes, or with no header byte at all.
    const [alph, vp8] = await webpImageChunks("rawAlpha");
    for (const header of [2, 3]) {
      const odd = Buffer.from(alph!);
      odd[8] = header;
      assert.equal(await lossless(riff([odd, vp8!])), true, `compression ${header}`);
    }
    const empty = Buffer.from("ALPH\0\0\0\0", "latin1");
    assert.equal(await lossless(riff([empty, vp8!])), true, "an ALPH chunk with no header");
  });

  test("a frame breaking the container's rules is refused, a frame nested in another among them, and unknown chunks after its bitstream are marked and counted (SEC-7, B2-FABLE-13)", async () => {
    const walk = (bytes: Buffer) => withFile(bytes, (f, size) => walkWebp(f, size));
    for (const shape of ODD_FRAMES) {
      if (shape === "junkAfter" || shape === "manyChunks" || shape === "stillThenFrames") continue;
      assert.equal(await walk(await oddFrameWebp(shape)), null, shape);
    }
    // Each frame keeps the rules, so the walk passes the still's two frames, which only the decoder's pages check refuses (B2-FABLE-15).
    assert.deepEqual(await walk(await oddFrameWebp("stillThenFrames")), { chunks: 5, frames: 2, anmfBytes: 2, lossless: false, unknownInFrame: false });
    assert.deepEqual(await walk(await oddFrameWebp("junkAfter")), { chunks: 4, frames: 1, anmfBytes: 1, lossless: false, unknownInFrame: true });
    // libwebp keeps each of a frame's 1,310,458 unknown chunks, so they meet the cap.
    const many = await walk(await oddFrameWebp("manyChunks"));
    assert.ok(many && !webpWalkPasses(many) && many.chunks === STRUCTURE_CAP + 1, JSON.stringify(many));
    // What libwebp's own encoder writes: each frame one VP8 chunk, and an ALPH before it in the test's own frames.
    assert.deepEqual(await walk(await encodedAnimatedWebp()), { chunks: 5, frames: 3, anmfBytes: 3, lossless: false, unknownInFrame: false }, "sharp's animated output");
    assert.deepEqual(await walk(await animatedWebp(2, 16, 16, "rawAlpha")), { chunks: 4, frames: 2, anmfBytes: 2, lossless: false, unknownInFrame: false }, "an ALPH before the bitstream");
  });

  test("a frame whose own chunks run past it is refused", async () => {
    const walk = (bytes: Buffer) => withFile(bytes, (f, size) => walkWebp(f, size));
    // A frame's bitstream, alone or after its ALPH, that claims more bytes than its frame holds.
    for (const good of [await animatedWebpWith("lossy"), await animatedWebp(1, 16, 16, "rawAlpha")]) {
      const broken = Buffer.from(good);
      const at = broken.lastIndexOf(Buffer.from("VP8 ", "latin1"));
      broken.writeUInt32LE(broken.readUInt32LE(at + 4) + 64, at + 4);
      assert.equal(await walk(broken), null);
    }
    // A frame of its header and 4 bytes, too few for a chunk's header.
    const frame = Buffer.concat([Buffer.from("ANMF", "latin1"), Buffer.from([20, 0, 0, 0]), Buffer.alloc(20)]);
    const one = await animatedWebp(1);
    const head = one.subarray(12, one.indexOf("ANMF", 12, "latin1"));
    assert.equal(await walk(riff([head, frame])), null);
  });

  test("an animated WebP's frames count, and at the cap pass, past it fail", async () => {
    const walk = (bytes: Buffer) => withFile(bytes, (f, size) => walkWebp(f, size));
    const three = await walk(await animatedWebp(3));
    assert.deepEqual(three, { chunks: 5, frames: 3, anmfBytes: 3, lossless: false, unknownInFrame: false });
    const atCap = await walk(await animatedWebp(STRUCTURE_CAP - 2));
    assert.ok(atCap && webpWalkPasses(atCap), JSON.stringify(atCap));
    const past = await walk(await animatedWebp(STRUCTURE_CAP + 1));
    assert.ok(past && !webpWalkPasses(past));
  });

  test("chunks past the cap fail, a chunk past the file's end is refused, and ANMF bytes anywhere count", async () => {
    const still = await flat(16, 16).webp().toBuffer();
    const walk = (bytes: Buffer) => withFile(bytes, (f, size) => walkWebp(f, size));
    const many = await walk(webpWithChunks(still, STRUCTURE_CAP));
    assert.ok(many && !webpWalkPasses(many));
    const fine = await walk(webpWithChunks(still, 10));
    assert.ok(fine && webpWalkPasses(fine));
    assert.equal(await walk(still.subarray(0, still.length - 6)), null);
    // ANMF bytes inside a chunk the walk does not open still count, which can only overcount.
    const hidden = webpWithChunks(Buffer.concat([still]), 0);
    const anmf = Buffer.alloc(4 * (STRUCTURE_CAP + 1)).fill(Buffer.from("ANMF", "latin1"));
    const stuffed = Buffer.concat([hidden.subarray(0, 12), Buffer.from("JUNK", "latin1"), Buffer.alloc(4), hidden.subarray(12)]);
    stuffed.writeUInt32LE(0, 16);
    const withAnmf = Buffer.concat([stuffed, Buffer.from("JUNK", "latin1"), Buffer.alloc(4), anmf]);
    withAnmf.writeUInt32LE(withAnmf.length - 8, 4);
    withAnmf.writeUInt32LE(anmf.length, stuffed.length + 4);
    const counted = await walk(withAnmf);
    assert.ok(counted && counted.anmfBytes === STRUCTURE_CAP + 1 && counted.frames === 0 && !webpWalkPasses(counted), JSON.stringify(counted));
  });
});
