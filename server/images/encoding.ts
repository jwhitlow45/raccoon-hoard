import type { ImageFormat } from "./recognize.ts";

/*
 * Each image is held to the limit of its encoding, read from its header
 * before a pixel is decoded (docs/design/m4b-images.md, section 5.4,
 * D-261208-112, D-261208-136, Appendix A). The probes found that one limit
 * of 100 million pixels let a progressive JPEG or an interlaced PNG of a
 * few MB take a decoder to 0.7 to 1 GiB, and a very wide PNG or GIF spend
 * memory by its stored width, so a progressive JPEG and an interlaced PNG,
 * which the decoder holds whole, are bounded by that whole copy as well,
 * and PNG and GIF by their longest side.
 */

/**
 * The pixels each format may hold, counted on the canvas. GIF's was 50
 * million until commit 2's probe on Linux, where a GIF of 50 MP peaked at
 * 455 MiB, past the 450 every passing input stays under, and 40 million
 * peaked at 393 to 438 MiB.
 */
export const PIXEL_LIMITS: Readonly<Record<ImageFormat, number>> = { jpeg: 100_000_000, png: 100_000_000, gif: 40_000_000, webp: 32_000_000 };

/**
 * The longest side a PNG or a GIF may have. WebP's own format holds at most
 * 16,383 px a side. The design's 16,384 measured past 450 MiB on Linux
 * (518 MiB for a 16-bit RGBA PNG of 100 MP 16,384 wide), and 12,288 too
 * (461 MiB for an interlaced 16-bit RGBA PNG), so commit 2 lowered it to
 * 10,240, where the widest peaked at 439 MiB.
 */
export const LONGEST_SIDE = 10_240;

/** The most a progressive JPEG's coefficients or an interlaced PNG's whole copy may take. */
export const WHOLE_COPY_BYTES = 200 * 1_048_576;

/** The most frames a GIF or an animated WebP may hold, the same cap as every repeated structure. */
export const FRAME_LIMIT = 4_096;

/** What the limits read of a header: sharp's `metadata()`, with the PNG walk's own facts for a PNG. */
export type Header = {
  format: string | undefined;
  width: number | undefined;
  height: number | undefined;
  /** The height of one frame of an animated image, which is the canvas's. */
  pageHeight?: number | undefined;
  pages?: number | undefined;
  channels: number | undefined;
  /** `uchar`, `ushort` and so on. */
  depth: string | undefined;
  hasAlpha: boolean | undefined;
  isProgressive: boolean | undefined;
  chromaSubsampling?: string | undefined;
  /** For a PNG, from its walk: whether its `IHDR` says palette (3), and whether it is interlaced. */
  png?: { colorType: number; interlaced: boolean; bitDepth: number };
};

export type Verdict = { ok: true; pixels: number } | { ok: false; code: "image_too_big" | "bad_image" };

/**
 * A JPEG's samples a pixel as its decoder keeps them: 1 for grey, 1.5 for
 * 4:2:0, 2 for 4:2:2 and 4:4:0, 2.5 for YCCK at 4:2:0, 3 for 4:4:4, and 4
 * for CMYK or any sampling the header does not name.
 */
export function jpegSamples(channels: number, sampling: string | undefined): number {
  if (channels === 1) return 1;
  if (channels === 3) {
    if (sampling === "4:2:0") return 1.5;
    if (sampling === "4:2:2" || sampling === "4:4:0") return 2;
    if (sampling === "4:4:4") return 3;
    return 4;
  }
  return sampling === "4:2:0:4" ? 2.5 : 4;
}

/**
 * Whether a header passes its encoding's limits: the format the bytes said,
 * its size, its channels, its longest side, its frames and, for a
 * progressive JPEG or an interlaced PNG, the whole copy.
 */
export function checkHeader(recognized: ImageFormat, h: Header): Verdict {
  if (h.format !== recognized) return { ok: false, code: "bad_image" };
  const width = h.width ?? 0;
  const height = h.pageHeight ?? h.height ?? 0;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return { ok: false, code: "bad_image" };
  const pixels = width * height;
  if (pixels > PIXEL_LIMITS[recognized]) return { ok: false, code: "image_too_big" };
  if ((recognized === "png" || recognized === "gif") && Math.max(width, height) > LONGEST_SIDE) return { ok: false, code: "image_too_big" };
  if ((h.pages ?? 1) > FRAME_LIMIT) return { ok: false, code: "bad_image" };
  if (recognized === "jpeg") {
    const channels = h.channels ?? 0;
    if (channels !== 1 && channels !== 3 && channels !== 4) return { ok: false, code: "bad_image" };
    if (h.isProgressive && pixels * 2 * jpegSamples(channels, h.chromaSubsampling) > WHOLE_COPY_BYTES) return { ok: false, code: "image_too_big" };
  }
  if (recognized === "png" && (h.isProgressive || h.png?.interlaced)) {
    // A palette opens to the 3 or 4 channels its colors hold.
    const palette = h.png?.colorType === 3;
    const channels = palette ? (h.hasAlpha ? 4 : 3) : (h.channels ?? 4);
    const sample = h.depth === "ushort" || h.png?.bitDepth === 16 ? 2 : 1;
    if (pixels * channels * sample > WHOLE_COPY_BYTES) return { ok: false, code: "image_too_big" };
  }
  return { ok: true, pixels };
}
