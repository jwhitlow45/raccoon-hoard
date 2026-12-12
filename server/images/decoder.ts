import { readFileSync, writeFileSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { getPriority, setPriority } from "node:os";
import sharp from "sharp";
import { IMAGE_FULL_PX, IMAGE_PHONE_PX, smallSize } from "#shared/images.ts";
import { checkHeader, PIXEL_LIMITS } from "./encoding.ts";
import { copyPng } from "./png.ts";
import { RECOGNITION_BYTES, recognize, type ImageFormat } from "./recognize.ts";
import { countJpeg, gifWalkPasses, jpegCountsPass, walkGif, walkWebp, webpWalkPasses } from "./structures.ts";

/*
 * The decoder child (docs/design/m4b-images.md, section 5.4, D-261208-111):
 * started by server/images/decode.ts with an empty environment, it takes
 * one job at a time over IPC, a file in `tmp/`, recognizes it by its first
 * bytes, counts the structures its format lets it repeat, copies a PNG
 * without its other chunks, reads the header and holds it to its
 * encoding's limit, then writes the full file, the phone file and the small
 * file in `tmp/` and answers what it wrote. A crash, a runaway decode's memory or its time
 * ends here, never in the server, and sharp's threads no longer share the
 * server's pool with argon2. It is no sandbox against code a decoder flaw
 * might run: it is the same user in the same container.
 *
 * `configureSharp()`, the loader list and `processImage()`'s steps are
 * copied from raccoon-vtt's server/assets/process.ts at commit
 * 282963d130ec, without `HeifFile` (D-261208-139), with recognition by
 * first bytes in place of `sniffImage()`, the PNG copy, the header read
 * first, the encoding limits, `timeout()` and three sizes, the small one
 * made from the phone file this job just wrote, or the full one, never from
 * the original (docs/design/m4b-covers.md, section 1, D-261211-105).
 */

/**
 * libvips decodes dozens of formats, several with a long history of
 * parser bugs. Every loader is blocked and only the four formats Hoard
 * takes are let back in, each only as a file on disk, so no other parser
 * ever runs. `HeifFile` stays blocked, so no AVIF or HEIC is decoded
 * whatever reaches it (D-261208-139).
 */
const ALLOWED_LOADERS = ["VipsForeignLoadJpegFile", "VipsForeignLoadPngFile", "VipsForeignLoadWebpFile", "VipsForeignLoadNsgifFile"];

let configured = false;

/** Process-wide sharp settings. Safe to call more than once. */
export function configureSharp(): void {
  if (configured) return;
  configured = true;
  sharp.block({ operation: ["VipsForeignLoad"] });
  sharp.unblock({ operation: ALLOWED_LOADERS });
  // One libvips thread and no operation cache: the child runs one job at a time.
  sharp.concurrency(1);
  sharp.cache(false);
}

/** The WebP quality of every file (D-261208-114, D-261211-104). */
export const WEBP_QUALITY = 82;

/** sharp's own bound on a pipeline, under the parent's 30-second kill. */
export const SHARP_TIMEOUT_SECONDS = 25;

/** The niceness the child sets on itself, so a decode of many seconds never slows the server's requests (section 5.4). */
export const DECODER_NICENESS = 10;

/** A job: the file to read, and where the PNG copy and the three outputs go, each a name in the instance's `tmp/`. */
export type DecodeRequest = { id: number; input: string; copy: string; full: string; phone: string; small: string };

/** What the child answers the parent. */
export type DecodeReply =
  | { id: number; ok: true; format: ImageFormat; width: number; height: number; fullBytes: number; phoneBytes: number | null; smallBytes: number; still: boolean }
  | { id: number; ok: false; code: DecodeCode };

/** The refusals a job answers. `busy` is sharp's own timeout, which answers as the parent's kill does. */
export type DecodeCode = "unsupported_type" | "unsupported_avif" | "unsupported_webp" | "image_too_big" | "bad_image" | "busy";

/** The child's own state, answered to a probe so the tests can check it (section 12, The decoder). */
export type ProbeReply = { probe: true; env: string[]; niceness: number; oomScoreAdj: string | null; maxRssKiB: number };

class Refused extends Error {
  readonly code: DecodeCode;
  constructor(code: DecodeCode) {
    super(code);
    this.code = code;
  }
}

/**
 * One job, start to end. The copy is deleted however it ends, and the
 * outputs whenever it fails. `timeoutSeconds` is sharp's own bound, which
 * only a test shortens, to reach it with an input of a few seconds.
 */
export async function decodeFile(job: Omit<DecodeRequest, "id">, timeoutSeconds = SHARP_TIMEOUT_SECONDS): Promise<Omit<Extract<DecodeReply, { ok: true }>, "id">> {
  configureSharp();
  try {
    return await run(job, timeoutSeconds);
  } catch (err) {
    await Promise.all([job.full, job.phone, job.small].map((p) => unlink(p).catch(() => undefined)));
    if (err instanceof Refused) throw err;
    throw new Refused(/timeout/i.test(err instanceof Error ? err.message : "") ? "busy" : "bad_image");
  } finally {
    await unlink(job.copy).catch(() => undefined);
  }
}

async function run(job: Omit<DecodeRequest, "id">, timeoutSeconds: number): Promise<Omit<Extract<DecodeReply, { ok: true }>, "id">> {
  const file = await open(job.input, "r");
  let source = job.input;
  let format: ImageFormat;
  let png: { colorType: number; interlaced: boolean; bitDepth: number } | undefined;
  let pngFrames = 1;
  let gifFrames = 0;
  let webpFrames = 0;
  try {
    const { size } = await file.stat();
    const head = Buffer.alloc(Math.min(RECOGNITION_BYTES, size));
    await file.read(head, 0, head.length, 0);
    const recognized = recognize(head);
    if (recognized === "avif") throw new Refused("unsupported_avif");
    if (recognized === null) throw new Refused("unsupported_type");
    format = recognized;
    if (format === "jpeg" && !jpegCountsPass(await countJpeg(file))) throw new Refused("bad_image");
    if (format === "gif") {
      const walk = await walkGif(file);
      if (!walk || !gifWalkPasses(walk)) throw new Refused("bad_image");
      gifFrames = walk.frames;
    }
    if (format === "webp") {
      const walk = await walkWebp(file, size);
      if (!walk || !webpWalkPasses(walk)) throw new Refused("bad_image");
      // A lossless bitstream, the file's own, an ALPH chunk's or a frame's, is never decoded, nor a frame with
      // chunks of unknown kinds after its bitstream, which the container allows (D-261211-13, SEC-7).
      if (walk.lossless || walk.unknownInFrame) throw new Refused("unsupported_webp");
      webpFrames = walk.frames;
    }
    if (format === "png") {
      const copy = await open(job.copy, "wx", 0o600);
      try {
        const facts = await copyPng(file, size, copy);
        if ("refused" in facts) throw new Refused("bad_image");
        png = { colorType: facts.colorType, interlaced: facts.interlaced, bitDepth: facts.bitDepth };
        pngFrames = facts.frames;
      } finally {
        await copy.close();
      }
      source = job.copy;
    }
  } finally {
    await file.close();
  }

  const input = { failOn: "warning" as const, limitInputPixels: PIXEL_LIMITS[format] };
  // The header alone, which the limits below read, so a header past them answers `image_too_big` rather than sharp's own refusal.
  const meta = await sharp(source, { ...input, limitInputPixels: false }).metadata();
  const verdict = checkHeader(format, { ...meta, png });
  if (!verdict.ok) throw new Refused(verdict.code);
  const pages = meta.pages ?? 1;
  // The walk and the decoder must frame a GIF alike, or the count capped something other than what nsgif reads (OPUS-15).
  if (format === "gif" && pages !== gifFrames) throw new Refused("bad_image");
  // And an animated WebP's: each frame the walk passed holds a picture, so libwebp's pages are its frames (B2-OPUS-4).
  if (format === "webp" && webpFrames > 0 && pages !== webpFrames) throw new Refused("bad_image");

  const encode = (side: number, path: string) =>
    sharp(source, input)
      .timeout({ seconds: timeoutSeconds })
      .autoOrient()
      .resize({ width: side, height: side, fit: "inside", withoutEnlargement: true })
      .webp({ quality: WEBP_QUALITY })
      .toFile(path);
  const full = await encode(IMAGE_FULL_PX, job.full);
  const phone = Math.max(full.width, full.height) > IMAGE_PHONE_PX ? await encode(IMAGE_PHONE_PX, job.phone) : null;
  // The small file comes from the server's own WebP this job just wrote, upright and at most 1,024 px, so the hostile
  // file meets no third decode, at exactly the size smallSize() gives the header's srcset (D-261211-105).
  const size = smallSize(full.width, full.height);
  const small = await sharp(phone ? job.phone : job.full, { failOn: "warning" })
    .timeout({ seconds: timeoutSeconds })
    .resize({ width: size.width, height: size.height, fit: "fill" })
    .webp({ quality: WEBP_QUALITY })
    .toFile(job.small);
  return {
    ok: true,
    format,
    width: full.width,
    height: full.height,
    fullBytes: full.size,
    phoneBytes: phone?.size ?? null,
    smallBytes: small.size,
    still: pages > 1 || pngFrames > 1,
  };
}

/** The child's own setup, before its first job: the lower priority, and on Linux the first place in line for the kernel's OOM killer. */
function settle(): void {
  try {
    setPriority(DECODER_NICENESS);
  } catch {
    // A platform that refuses leaves the child at the server's priority, which only slows requests during a decode.
  }
  if (process.platform === "linux") {
    try {
      // Raising one's own score needs no privilege, so the kernel ends the decoder rather than the server near the container's limit.
      writeFileSync("/proc/self/oom_score_adj", "1000");
    } catch {
      // Left as it is, the container's limit still binds the two together.
    }
  }
}

function oomScoreAdj(): string | null {
  if (process.platform !== "linux") return null;
  try {
    return readFileSync("/proc/self/oom_score_adj", "utf8").trim();
  } catch {
    return null;
  }
}

/**
 * The child's peak resident size. On Linux, `VmHWM` of its own memory
 * since its start: `getrusage()` there keeps the parent's peak from
 * before the exec, which would count the server's memory as the child's.
 */
function peakKiB(): number {
  if (process.platform === "linux") {
    try {
      const hwm = /^VmHWM:\s+(\d+) kB$/m.exec(readFileSync("/proc/self/status", "utf8"));
      if (hwm) return Number(hwm[1]);
    } catch {
      // Read as below.
    }
  }
  return process.resourceUsage().maxRSS;
}

/** The child's loop: one message at a time, each answered once. */
function serve(): void {
  const send = process.send?.bind(process);
  if (!send) return;
  settle();
  configureSharp();
  process.on("message", (message: unknown) => {
    const m = message as Partial<DecodeRequest> & { probe?: boolean };
    if (m.probe === true) {
      send({ probe: true, env: Object.keys(process.env).sort(), niceness: getPriority(), oomScoreAdj: oomScoreAdj(), maxRssKiB: peakKiB() } satisfies ProbeReply);
      return;
    }
    if (typeof m.id !== "number" || typeof m.input !== "string" || typeof m.copy !== "string" || typeof m.full !== "string" || typeof m.phone !== "string" || typeof m.small !== "string") return;
    const id = m.id;
    decodeFile({ input: m.input, copy: m.copy, full: m.full, phone: m.phone, small: m.small }).then(
      (done) => send({ id, ...done } satisfies DecodeReply),
      (err: unknown) => send({ id, ok: false, code: err instanceof Refused ? err.code : "bad_image" } satisfies DecodeReply),
    );
  });
  // The parent ends the child by closing the channel or by a signal. Either way nothing is left to answer.
  process.on("disconnect", () => process.exit(0));
  send({ ready: true });
}

// The module runs as the child only when started with a channel to its parent. Imported by a test, it only exports.
if (process.send && import.meta.main) serve();
