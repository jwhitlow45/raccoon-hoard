import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkHeader, FRAME_LIMIT, jpegSamples, LONGEST_SIDE, PIXEL_LIMITS, WHOLE_COPY_BYTES, type Header } from "./encoding.ts";

/*
 * The encoding limits (docs/design/m4b-images.md, section 5.4, section
 * 7's Pixels row, D-261208-112): each format's pixels, a progressive JPEG's
 * coefficients and an interlaced PNG's whole copy at 200 MiB, the longest
 * side of PNG and GIF, a JPEG's channels and the frames, each at its limit
 * passing and one past it refused, from the header alone.
 */

const header = (h: Partial<Header>): Header => ({ format: "png", width: 1, height: 1, channels: 3, depth: "uchar", hasAlpha: false, isProgressive: false, ...h });
const MIB = 1_048_576;

describe("the encoding limits", () => {
  test("a header of another format than the bytes said, or no size, is a bad image", () => {
    assert.deepEqual(checkHeader("png", header({ format: "jpeg" })), { ok: false, code: "bad_image" });
    assert.deepEqual(checkHeader("png", header({ width: 0 })), { ok: false, code: "bad_image" });
    assert.deepEqual(checkHeader("png", header({ height: undefined })), { ok: false, code: "bad_image" });
  });

  test("each format's pixels at its limit pass and one row past refuse", () => {
    // GIF's 40 million is commit 2's, lowered from 50 by its probe on Linux (Appendix A).
    assert.deepEqual(PIXEL_LIMITS, { jpeg: 100_000_000, png: 100_000_000, gif: 40_000_000, webp: 32_000_000 });
    for (const [format, limit] of Object.entries(PIXEL_LIMITS) as Array<[Header["format"] & string, number]>) {
      // A square near the limit, within the longest side, with one row more.
      const width = format === "png" || format === "gif" ? LONGEST_SIDE : 10_000;
      const height = Math.floor(limit / width);
      const fmt = format as "jpeg" | "png" | "gif" | "webp";
      assert.ok(checkHeader(fmt, header({ format, width, height, channels: 3 })).ok, `${format} at ${width} x ${height}`);
      assert.deepEqual(checkHeader(fmt, header({ format, width, height: height + Math.ceil((limit - width * height + 1) / width) })), { ok: false, code: "image_too_big" }, `${format} past`);
    }
  });

  test("an animated image counts its canvas, however small its frames, and at most 4,096 frames", () => {
    assert.ok(checkHeader("webp", header({ format: "webp", width: 8_000, height: 12_000, pageHeight: 4_000, pages: 3 })).ok);
    assert.deepEqual(checkHeader("webp", header({ format: "webp", width: 8_000, height: 4_001 * 3, pageHeight: 4_001, pages: 3 })), { ok: false, code: "image_too_big" });
    assert.ok(checkHeader("gif", header({ format: "gif", width: 16, height: 16, pages: FRAME_LIMIT })).ok);
    assert.deepEqual(checkHeader("gif", header({ format: "gif", width: 16, height: 16, pages: FRAME_LIMIT + 1 })), { ok: false, code: "bad_image" });
  });

  test("PNG and GIF hold at most 10,240 px on the longer side, either way round, and WebP and JPEG have no such rule", () => {
    assert.equal(LONGEST_SIDE, 10_240);
    for (const format of ["png", "gif"] as const) {
      assert.ok(checkHeader(format, header({ format, width: LONGEST_SIDE, height: 1 })).ok);
      assert.ok(checkHeader(format, header({ format, width: 1, height: LONGEST_SIDE })).ok);
      assert.deepEqual(checkHeader(format, header({ format, width: LONGEST_SIDE + 1, height: 1 })), { ok: false, code: "image_too_big" });
      assert.deepEqual(checkHeader(format, header({ format, width: 1, height: LONGEST_SIDE + 1 })), { ok: false, code: "image_too_big" });
    }
    assert.ok(checkHeader("jpeg", header({ format: "jpeg", width: 65_500, height: 1_526 })).ok);
    assert.ok(checkHeader("webp", header({ format: "webp", width: 16_383, height: 1_953 })).ok);
  });

  test("a JPEG holds 1, 3 or 4 channels, and any other count is a bad image", () => {
    for (const channels of [1, 3, 4]) assert.ok(checkHeader("jpeg", header({ format: "jpeg", width: 64, height: 64, channels })).ok);
    for (const channels of [0, 2, 5, 6, undefined]) assert.deepEqual(checkHeader("jpeg", header({ format: "jpeg", width: 64, height: 64, channels })), { ok: false, code: "bad_image" }, `${channels}`);
  });

  test("a progressive JPEG's coefficients: 2 bytes a sample, its samples a pixel by its sampling, at most 200 MiB", () => {
    assert.equal(jpegSamples(1, undefined), 1);
    assert.equal(jpegSamples(3, "4:2:0"), 1.5);
    assert.equal(jpegSamples(3, "4:2:2"), 2);
    assert.equal(jpegSamples(3, "4:4:0"), 2);
    assert.equal(jpegSamples(3, "4:4:4"), 3);
    assert.equal(jpegSamples(3, undefined), 4);
    assert.equal(jpegSamples(4, "4:2:0:4"), 2.5);
    assert.equal(jpegSamples(4, "4:4:4:4"), 4);
    // The note's sizes: about 69.9 MP at 4:2:0, 34.9 at 4:4:4 and 26.2 for CMYK, each at its edge.
    for (const [side, channels, sampling] of [[8_360, 3, "4:2:0"], [5_912, 3, "4:4:4"], [5_120, 4, "4:4:4:4"], [10_000, 1, undefined]] as const) {
      const pass = header({ format: "jpeg", width: side, height: side, channels, chromaSubsampling: sampling, isProgressive: true });
      assert.ok(checkHeader("jpeg", pass).ok, `${side} ${sampling}`);
      assert.ok(side * side * 2 * jpegSamples(channels, sampling) <= WHOLE_COPY_BYTES);
    }
    for (const [side, channels, sampling] of [[8_370, 3, "4:2:0"], [5_920, 3, "4:4:4"], [5_130, 4, "4:4:4:4"]] as const) {
      assert.deepEqual(checkHeader("jpeg", header({ format: "jpeg", width: side, height: side, channels, chromaSubsampling: sampling, isProgressive: true })), { ok: false, code: "image_too_big" }, `${side}`);
      assert.ok(checkHeader("jpeg", header({ format: "jpeg", width: side, height: side, channels, chromaSubsampling: sampling, isProgressive: false })).ok, "baseline at the same size passes");
    }
  });

  test("an interlaced PNG's whole copy: its channels, a palette as the 3 or 4 it opens to, 2 bytes a sample at 16 bits", () => {
    const interlaced = (width: number, height: number, h: Partial<Header>) => checkHeader("png", header({ width, height, isProgressive: true, ...h }));
    assert.ok(interlaced(8_360, 8_360, { channels: 3 }).ok);
    assert.equal(interlaced(8_370, 8_370, { channels: 3 }).ok, false);
    assert.ok(interlaced(7_240, 7_240, { channels: 4 }).ok);
    assert.equal(interlaced(7_250, 7_250, { channels: 4 }).ok, false);
    assert.ok(interlaced(5_120, 5_120, { channels: 4, depth: "ushort" }).ok);
    assert.equal(interlaced(5_130, 5_130, { channels: 4, depth: "ushort" }).ok, false);
    assert.equal(interlaced(5_130, 5_130, { channels: 4, png: { colorType: 6, interlaced: true, bitDepth: 16 } }).ok, false, "16 bits by the walk's IHDR");
    // A palette whose colors hold transparency opens to 4 channels, so 7,250 px a side is past it, and 3 channels' 8,360 is not.
    assert.equal(interlaced(7_250, 7_250, { channels: 1, hasAlpha: true, png: { colorType: 3, interlaced: true, bitDepth: 8 } }).ok, false);
    assert.ok(interlaced(8_360, 8_360, { channels: 1, hasAlpha: false, png: { colorType: 3, interlaced: true, bitDepth: 8 } }).ok);
    assert.equal(checkHeader("png", header({ width: 8_370, height: 8_370, png: { colorType: 2, interlaced: true, bitDepth: 8 } })).ok, false, "interlaced by the walk alone");
    assert.ok(checkHeader("png", header({ width: 10_000, height: 10_000, channels: 4, depth: "ushort" })).ok, "a plain PNG of 100 MP");
    assert.equal(WHOLE_COPY_BYTES, 200 * MIB);
  });
});
