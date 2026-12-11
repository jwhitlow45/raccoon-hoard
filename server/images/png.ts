import type { FileHandle } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import { STRUCTURE_CAP } from "./structures.ts";

/*
 * A PNG is copied before it is read (docs/design/m4b-images.md, section
 * 5.4). libpng inflates a compressed text chunk while it reads the header,
 * so a 463 KB PNG of 60 `zTXt` chunks took `metadata()` to 2,112 MiB before
 * any limit applied. So the child walks the chunk headers, at most 4,096
 * and never past the file's end, with `IHDR` first, and writes a copy that
 * holds only the chunks a picture needs, chunk by chunk through a fixed
 * buffer: `IHDR`, `PLTE`, `tRNS`, `IDAT`, `IEND`, `gAMA`, `cHRM`, `sRGB`
 * and `acTL`, one `iCCP` the child inflates itself under a 1 MiB output
 * cap and drops past it, since its cost follows the inflated size, and one
 * `eXIf` of at most 64 KiB, stored raw, so a PNG's EXIF orientation still
 * applies. Every other chunk stays out wherever it stood, `zTXt`, `iTXt`
 * and `tEXt` among them, and `fcTL` and `fdAT`, since only the first frame
 * is read. Each chunk kept is copied whole, its CRC included, so libpng
 * still checks it.
 */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The chunks a copy keeps as they are. */
const KEPT: ReadonlySet<string> = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND", "gAMA", "cHRM", "sRGB", "acTL"]);

/** The most an `iCCP` profile may inflate to and stay in the copy. */
export const ICCP_MAX_INFLATED = 1_048_576;

/** The most an `eXIf` chunk may hold and stay in the copy. */
export const EXIF_MAX_BYTES = 64 * 1_024;

const BUFFER = 64 * 1_024;

/** What the walk read of a PNG: its header's facts, its frame count from `acTL`, and the chunks it kept and dropped. */
export type PngFacts = {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlaced: boolean;
  /** `acTL`'s frame count, 1 without one. */
  frames: number;
  chunks: number;
  kept: string[];
};

/** Why a PNG's walk refused it: each answers `422 bad_image`. */
export type PngRefusal = "signature" | "ihdr" | "chunk" | "past_end" | "too_many" | "no_iend";

/**
 * Walks `src`, of `size` bytes, and writes the copy to `dest`. Answers the
 * facts, or why the walk refused the file.
 */
export async function copyPng(src: FileHandle, size: number, dest: FileHandle): Promise<PngFacts | { refused: PngRefusal }> {
  const buf = Buffer.allocUnsafe(BUFFER);
  const head = Buffer.allocUnsafe(8);
  let read = 0;
  let written = 0;
  const readAt = async (into: Buffer, length: number, at: number): Promise<boolean> => (await src.read(into, 0, length, at)).bytesRead === length;
  const write = async (data: Buffer): Promise<void> => {
    await dest.write(data, 0, data.length, written);
    written += data.length;
  };

  if (size < SIGNATURE.length + 25 || !(await readAt(head, 8, 0)) || !head.equals(SIGNATURE)) return { refused: "signature" };
  await write(SIGNATURE);
  read = 8;

  const facts: PngFacts = { width: 0, height: 0, bitDepth: 0, colorType: 0, interlaced: false, frames: 1, chunks: 0, kept: [] };
  let iccp = false;
  let exif = false;
  for (;;) {
    if (read + 12 > size) return { refused: "no_iend" };
    if (!(await readAt(head, 8, read))) return { refused: "past_end" };
    const length = head.readUInt32BE(0);
    const type = head.toString("latin1", 4, 8);
    if (++facts.chunks > STRUCTURE_CAP) return { refused: "too_many" };
    if (length > 0x7fffffff || !/^[A-Za-z]{4}$/.test(type)) return { refused: "chunk" };
    const total = 12 + length;
    if (read + total > size) return { refused: "past_end" };
    if (facts.chunks === 1) {
      if (type !== "IHDR" || length !== 13) return { refused: "ihdr" };
      const ihdr = Buffer.allocUnsafe(13);
      if (!(await src.read(ihdr, 0, 13, read + 8)).bytesRead) return { refused: "past_end" };
      facts.width = ihdr.readUInt32BE(0);
      facts.height = ihdr.readUInt32BE(4);
      facts.bitDepth = ihdr[8]!;
      facts.colorType = ihdr[9]!;
      facts.interlaced = ihdr[12] === 1;
    } else if (type === "IHDR") {
      return { refused: "ihdr" };
    }

    let keep = KEPT.has(type);
    if (type === "acTL" && length >= 4) {
      const frames = Buffer.allocUnsafe(4);
      await src.read(frames, 0, 4, read + 8);
      facts.frames = frames.readUInt32BE(0);
    }
    if (type === "iCCP" && !iccp) {
      iccp = true;
      keep = await profileFits(src, read + 8, length);
    }
    if (type === "eXIf" && !exif) {
      exif = true;
      keep = length <= EXIF_MAX_BYTES;
    }
    if (keep) {
      facts.kept.push(type);
      for (let at = read; at < read + total; ) {
        const take = Math.min(BUFFER, read + total - at);
        const { bytesRead } = await src.read(buf, 0, take, at);
        if (bytesRead !== take) return { refused: "past_end" };
        await write(buf.subarray(0, take));
        at += take;
      }
    }
    read += total;
    if (type === "IEND") return facts;
  }
}

/**
 * Whether an `iCCP` chunk's profile inflates to at most 1 MiB: its name,
 * a null, the compression method, then the zlib stream. A chunk whose
 * compressed stream is past the cap already would inflate past it too, so
 * it is dropped unread, and one that does not inflate is dropped as well,
 * as libpng would refuse it.
 */
async function profileFits(src: FileHandle, at: number, length: number): Promise<boolean> {
  if (length > ICCP_MAX_INFLATED + 1_024 || length < 3) return false;
  const data = Buffer.allocUnsafe(length);
  if ((await src.read(data, 0, length, at)).bytesRead !== length) return false;
  const nul = data.indexOf(0);
  if (nul < 1 || nul > 79 || nul + 2 > length || data[nul + 1] !== 0) return false;
  try {
    inflateSync(data.subarray(nul + 2), { maxOutputLength: ICCP_MAX_INFLATED });
    return true;
  } catch {
    return false;
  }
}
