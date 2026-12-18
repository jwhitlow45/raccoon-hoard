import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import sharp from "sharp";
import { smallSize } from "#shared/images.ts";
import { configureSharp, decodeFile, WEBP_QUALITY, type DecodeCode } from "./decoder.ts";
import { LONGEST_SIDE } from "./encoding.ts";
import { JPEG_SCAN_CAP, STRUCTURE_CAP } from "./structures.ts";
import * as t from "./testing.ts";

/*
 * The decoder's work, in this process (docs/design/m4b-images.md, section
 * 5.4, section 12's Recognition and decoding row): each of the four types
 * recognized by its bytes and re-encoded, everything else refused with its
 * code before a pixel is decoded, the counts and the PNG copy applied, the
 * orientation turned and every byte that is no pixel gone, and the full,
 * phone and small files' sizes (docs/design/m4b-covers.md, section 12, The
 * small file). The child's own process is server/images/decode.test.ts's.
 */

// Made before any test configures sharp, whose settings then leave only the file loaders.
const encodedAnimated = await t.encodedAnimatedWebp();

const dir = mkdtempSync(join(tmpdir(), "hoard-decoder-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

/**
 * What a decode answered. Its files are read back by path, since the
 * decoder's sharp settings leave only the file loaders in this process, as
 * in the child.
 */
type Outcome =
  | { ok: true; format: string; width: number; height: number; phone: boolean; still: boolean; full: Buffer; fullPath: string; phonePath: string | null; smallPath: string; smallBytes: number; ms: number }
  | { ok: false; code: DecodeCode; ms: number };

const job = (name: string) => ({ input: join(dir, `in${name}`), copy: join(dir, `copy${name}`), full: join(dir, `full${name}`), phone: join(dir, `phone${name}`), small: join(dir, `small${name}`) });

async function decode(bytes: Buffer, timeoutSeconds?: number): Promise<Outcome> {
  const paths = job(String(n++));
  writeFileSync(paths.input, bytes);
  const started = performance.now();
  try {
    const done = await decodeFile(paths, timeoutSeconds);
    const ms = performance.now() - started;
    assert.ok(!existsSync(paths.copy), "the copy is deleted");
    assert.equal(statSync(paths.small).size, done.smallBytes, "every image has a small file, of the bytes the answer counts");
    // Setting aside tells a damaged file from its copy by this header (docker/backup-images.sh, whole_webp()).
    for (const p of [paths.full, done.phoneBytes === null ? null : paths.phone, paths.small]) {
      if (p === null) continue;
      const head = readFileSync(p).subarray(0, 12);
      assert.ok(head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP" && head.readUInt32LE(4) === statSync(p).size - 8, "every file is a WebP file whose header holds its length");
    }
    return {
      ok: true,
      format: done.format,
      width: done.width,
      height: done.height,
      phone: done.phoneBytes !== null,
      still: done.still,
      full: readFileSync(paths.full),
      fullPath: paths.full,
      phonePath: done.phoneBytes === null ? null : paths.phone,
      smallPath: paths.small,
      smallBytes: done.smallBytes,
      ms,
    };
  } catch (err) {
    const ms = performance.now() - started;
    for (const p of [paths.copy, paths.full, paths.phone, paths.small]) assert.ok(!existsSync(p), "a refusal leaves no file of its own");
    return { ok: false, code: (err as { code: DecodeCode }).code, ms };
  }
}

const refused = async (bytes: Buffer, code: DecodeCode, why: string, timeoutSeconds?: number) => {
  const out = await decode(bytes, timeoutSeconds);
  assert.ok(!out.ok, `${why}: refused`);
  assert.equal(out.code, code, why);
  return out;
};

describe("recognition and decoding", () => {
  test("a decode that fails after its full file is written deletes it, so a refusal leaves no output behind", async () => {
    const late = job("-late");
    writeFileSync(late.input, await t.flat(1_500, 1_000).jpeg().toBuffer());
    // The phone file's path is a folder, so its write fails once the full file is on disk.
    mkdirSync(late.phone);
    try {
      await assert.rejects(decodeFile(late), (err: unknown) => (err as { code?: unknown }).code === "bad_image");
      assert.ok(!existsSync(late.full), "the full file written before the failure is deleted");
      assert.ok(!existsSync(late.copy));
    } finally {
      rmSync(late.phone, { recursive: true, force: true });
    }
    // And the small file's, so its write fails once the full and phone files are on disk.
    const last = job("-last");
    writeFileSync(last.input, await t.flat(1_500, 1_000).jpeg().toBuffer());
    mkdirSync(last.small);
    try {
      await assert.rejects(decodeFile(last), (err: unknown) => (err as { code?: unknown }).code === "bad_image");
      assert.ok(!existsSync(last.full) && !existsSync(last.phone), "the full and phone files written before the failure are deleted");
    } finally {
      rmSync(last.small, { recursive: true, force: true });
    }
  });

  test("each of the four types passes, recognized by its bytes, re-encoded to WebP", async () => {
    for (const [format, make] of [
      ["jpeg", () => t.flat(40, 30).jpeg().toBuffer()],
      ["png", () => t.flat(40, 30).png().toBuffer()],
      ["gif", () => t.flat(40, 30).gif().toBuffer()],
      ["webp", () => t.flat(40, 30).webp().toBuffer()],
    ] as const) {
      const out = await decode(await make());
      assert.ok(out.ok, format);
      assert.equal(out.format, format);
      assert.deepEqual([out.width, out.height, out.phone, out.still], [40, 30, false, false]);
      const meta = await sharp(out.fullPath).metadata();
      assert.equal(meta.format, "webp");
    }
  });

  test("SVG, HTML, PDF, TIFF, BMP and text are unsupported types, and AVIF and HEIC by any brand are named before any header is read", async () => {
    for (const [name, bytes] of Object.entries(t.NOT_IMAGES)) await refused(bytes, "unsupported_type", name);
    await refused(await t.flat(64, 64).avif().toBuffer(), "unsupported_avif", "an AVIF sharp wrote");
    await refused(t.ftypFile("mif1", ["avif", "miaf"]), "unsupported_avif", "major mif1, avif compatible");
    await refused(t.ftypFile("heic", ["mif1", "heic"]), "unsupported_avif", "a HEIC");
    // The reviews' crafted AVIFs lied in boxes after the ftyp box: a refusal by the brand reads none of them.
    for (const rest of [randomBytes(2_000), Buffer.concat([Buffer.from("....meta....ispe", "latin1"), randomBytes(900)])]) await refused(t.ftypFile("avif", ["mif1", "miaf"], rest), "unsupported_avif", "a crafted AVIF");
  });

  test("HeifFile stays blocked, so no AVIF is decoded whatever reaches sharp", async () => {
    configureSharp();
    await assert.rejects(sharp(await t.flat(32, 32).avif().toBuffer()).metadata());
    const avifPath = join(dir, "blocked.avif");
    writeFileSync(avifPath, await t.flat(32, 32).avif().toBuffer());
    await assert.rejects(sharp(avifPath).metadata(), /unsupported image format|blocked|not a known/i);
  });

  test("a JPEG named .png and sent as SVG is a JPEG, since only its bytes decide", async () => {
    const path = join(dir, "picture.png");
    writeFileSync(path, await t.flat(20, 10).jpeg().toBuffer());
    const done = await decodeFile({ input: path, copy: join(dir, "c-named"), full: join(dir, "f-named"), phone: join(dir, "p-named"), small: join(dir, "s-named") });
    assert.equal(done.format, "jpeg");
  });

  test("a polyglot is re-encoded to its pixels alone", async () => {
    const html = Buffer.from("<html><script>alert(1)</script></html>");
    for (const base of [await t.flat(32, 32).jpeg().toBuffer(), await t.flat(32, 32).gif().toBuffer()]) {
      const out = await decode(Buffer.concat([base, html]));
      assert.ok(out.ok);
      assert.ok(!out.full.includes(Buffer.from("<script>")));
    }
  });

  test("the reviews' repeated structures are refused by their counts before decoding, in milliseconds", async () => {
    const small = await t.flat(16, 16).jpeg().toBuffer();
    for (const out of [
      await refused(t.withSegments(small, 0xe1, 100_000), "bad_image", "100,000 empty APP1"),
      await refused(t.withSegments(small, 0xe2, STRUCTURE_CAP + 1), "bad_image", "APP2 past the cap"),
      await refused(t.withSegments(small, 0xfe, STRUCTURE_CAP + 1), "bad_image", "COM past the cap"),
      await refused(t.withSegments(small, 0xdb, STRUCTURE_CAP + 1), "bad_image", "DQT past the cap"),
      await refused(t.withSegments(small, 0xc4, STRUCTURE_CAP + 1), "bad_image", "DHT past the cap"),
      await refused(t.progressiveJpeg(64, 64, JPEG_SCAN_CAP + 1), "bad_image", "scans past the cap"),
      await refused(t.gifWithBlocks(await t.flat(64, 64).gif().toBuffer(), { frames: 454_428 }), "bad_image", "454,428 more frames"),
      await refused(t.gifWithBlocks(await t.flat(64, 64).gif().toBuffer(), { comments: STRUCTURE_CAP + 1 }), "bad_image", "extensions past the cap"),
      await refused(await t.animatedWebp(95_000), "bad_image", "95,000 frames"),
      await refused(t.pngWith(await t.flat(16, 16).png().toBuffer(), Array.from({ length: STRUCTURE_CAP }, () => ({ type: "tEXt", data: Buffer.from("k\0v") }))), "bad_image", "chunks past the cap"),
    ]) {
      assert.ok(out.ms < 2_000, `${out.ms} ms`);
    }
  });

  test("a WebP carrying a lossless bitstream anywhere is unsupported before a pixel is decoded, and a lossy WebP with raw alpha or none passes (D-261211-13)", async () => {
    for (const kind of ["lossless", "packedAlpha"] as const) {
      await refused(await t.stillWebp(kind), "unsupported_webp", `a still, ${kind}`);
      await refused(await t.animatedWebp(3, 16, 16, kind), "unsupported_webp", `every frame ${kind}`);
      await refused(await t.animatedWebpWith(kind), "unsupported_webp", `only the second frame ${kind}`);
    }
    // Decoded, these took the review's child to 469, 474, 469 and 969 MiB, against 110 for a plain lossy WebP, so only a
    // refusal before the decode ends in milliseconds.
    for (const [name, bytes] of [
      ["VP8L, simple codes", t.vp8lGroupsWebp("simple")],
      ["VP8L, long codes", t.vp8lGroupsWebp("long")],
      ["ALPH", await t.alphGroupsWebp()],
      ["ANMF", t.anmfGroupsWebp()],
    ] as const) {
      const out = await refused(bytes, "unsupported_webp", name);
      assert.ok(out.ms < 2_000, `${name}: ${out.ms} ms`);
    }
    for (const kind of ["lossy", "rawAlpha"] as const) {
      const still = await decode(await t.stillWebp(kind, 40, 30));
      assert.ok(still.ok && still.format === "webp" && still.width === 40 && !still.still, `a still, ${kind}`);
      assert.equal((await sharp(still.fullPath).metadata()).hasAlpha, kind === "rawAlpha", `${kind} keeps its alpha or has none`);
      const moving = await decode(await t.animatedWebp(3, 16, 16, kind));
      assert.ok(moving.ok && moving.still, `every frame ${kind}`);
    }
  });

  test("a JPEG with a restart interval of one block, one with several MiB appended, a GIF of several MiB and scans at their cap pass", async () => {
    const restart = await decode(t.handJpeg({ widthBlocks: 256, heightBlocks: 256, restart: true }));
    assert.ok(restart.ok && restart.width === 2_048 && restart.phone);
    const motion = await decode(Buffer.concat([await t.noise(320, 240).jpeg().toBuffer(), randomBytes(6 * 1_048_576)]));
    assert.ok(motion.ok, "a motion photo's appended video");
    const scans = await decode(t.progressiveJpeg(256, 256, JPEG_SCAN_CAP));
    assert.ok(scans.ok, "scans at their cap");
    const big = await decode(await t.noise(1_600, 1_600).gif().toBuffer());
    assert.ok(big.ok && big.width === 1_600);
  });

  test("a frame breaking the container's rules, a frame nested in another among them, is a bad image before a pixel is decoded, unknown chunks after its bitstream are unsupported, and libwebp's own animated output passes (SEC-7, B2-FABLE-13)", async () => {
    // Unwalked, the two nested frames decode SEC-1's groups: 469 MiB in the review's probe of the child.
    // `stillThenFrames` keeps the frame rule and the walk passes its 2 frames, so only the pages check after
    // metadata() refuses it, where libwebp reads 1 page (B2-FABLE-15).
    for (const shape of t.ODD_FRAMES) {
      const out = await refused(await t.oddFrameWebp(shape), shape === "junkAfter" ? "unsupported_webp" : "bad_image", shape);
      assert.ok(out.ms < 2_000, `${shape}: ${out.ms} ms`);
    }
    const encoded = await decode(encodedAnimated);
    assert.ok(encoded.ok && encoded.format === "webp" && encoded.width === 64 && encoded.still, "sharp's animated output");
    // A frame whose bitstream runs past it.
    const broken = Buffer.from(await t.animatedWebpWith("lossy"));
    const at = broken.lastIndexOf(Buffer.from("VP8 ", "latin1"));
    broken.writeUInt32LE(broken.readUInt32LE(at + 4) + 64, at + 4);
    await refused(broken, "bad_image", "a bitstream past its frame");
  });

  test("sharp's own timeout answers busy and leaves no file", async () => {
    // A grey progressive JPEG of 100 MP with scans at their cap. Its first pass decodes every scan, about 3 seconds on
    // the build machine, and the whole job took 6.0 to 10.4 seconds on Linux (Appendix A). Only a machine three times
    // as fast as the build machine would finish inside the bound (B2-FABLE-14).
    const out = await refused(t.progressiveJpeg(10_000, 10_000, JPEG_SCAN_CAP), "busy", "past sharp's bound of one second", 1);
    assert.ok(out.ms < 20_000, `${out.ms} ms`);
  });

  test("a JPEG of 1, 3 or 4 components passes and of 2, 5 or 6 is a bad image", async () => {
    for (const components of [1, 3, 4]) assert.ok((await decode(t.handJpeg({ widthBlocks: 4, heightBlocks: 4, components }))).ok, `${components}`);
    for (const components of [2, 5, 6]) await refused(t.handJpeg({ widthBlocks: 4, heightBlocks: 4, components }), "bad_image", `${components} components`);
  });

  test("a PNG and a GIF at 10,240 px on the longer side pass, and at 10,241 are too big, from the header", async () => {
    assert.equal(LONGEST_SIDE, 10_240);
    for (const format of ["png", "gif"] as const) {
      const at = await decode(await t.flat(LONGEST_SIDE, 1)[format]().toBuffer());
      assert.ok(at.ok && at.width === 2_048, `${format} at the side`);
      const past = await refused(await t.flat(LONGEST_SIDE + 1, 1)[format]().toBuffer(), "image_too_big", `${format} past the side`);
      assert.ok(past.ms < 1_000);
    }
  });

  test("a header claiming 60,000 by 60,000 is refused in milliseconds, and a truncated file is a bad image", async () => {
    const png = await t.flat(4, 4).png().toBuffer();
    const claim = await refused(t.pngOf([{ type: "IHDR", data: t.ihdr(60_000, 60_000) }, ...t.pngChunks(png).slice(1)]), "image_too_big", "60,000 by 60,000");
    assert.ok(claim.ms < 200, `${claim.ms} ms`);
    const jpeg = await t.noise(400, 300).jpeg().toBuffer();
    await refused(jpeg.subarray(0, jpeg.length >> 1), "bad_image", "a JPEG cut in half");
    await refused(png.subarray(0, png.length - 20), "bad_image", "a PNG cut short");
  });

  test("a PNG's text chunks before and after IDAT pass through the copy, and its kept eXIf turns it", async () => {
    const png = await t.flat(40, 20).png().toBuffer();
    for (const where of ["before", "after"] as const) {
      const out = await decode(t.pngWith(png, Array.from({ length: 60 }, () => t.ztxt(1_000_000)), where));
      assert.ok(out.ok && out.width === 40, where);
    }
    const turned = await decode(t.pngWith(png, [{ type: "eXIf", data: t.exifOrientation(6) }]));
    assert.ok(turned.ok);
    assert.deepEqual([turned.width, turned.height], [20, 40]);
    const big = await decode(t.pngWith(png, [{ type: "eXIf", data: t.exifOrientation(6, 70_000) }]));
    assert.ok(big.ok);
    assert.deepEqual([big.width, big.height], [40, 20], "an eXIf past 64 KiB is dropped, so nothing turns");
    const profile = await decode(t.pngWith(png, [t.iccp(2_000_000)]));
    assert.ok(profile.ok, "a profile past 1 MiB is dropped and the picture still reads");
  });

  test("an APNG's acTL and an animated GIF or WebP keep their first frame and say still", async () => {
    const apng = await decode(t.pngWith(await t.flat(30, 30).png().toBuffer(), [{ type: "acTL", data: t.actl(3) }]));
    assert.ok(apng.ok && apng.still);
    const gif = await decode(t.handGif({ width: 10, height: 10, second: true }));
    assert.ok(gif.ok && gif.still);
    const { data } = await sharp(gif.fullPath).raw().toBuffer({ resolveWithObject: true });
    assert.ok(data[0]! > 200 && data[2]! < 50, "the first frame is red, the second blue");
    const webp = await decode(await t.animatedWebp(3));
    assert.ok(webp.ok && webp.still);
    const one = await decode(t.handGif({ width: 10, height: 10 }));
    assert.ok(one.ok && !one.still);
  });

  test("EXIF orientation is applied, and the output holds no EXIF, GPS, XMP, ICC profile, comment or trailing bytes", async () => {
    const jpeg = await t
      .flat(60, 20)
      .withMetadata({ orientation: 6, exif: { IFD0: { Copyright: "canary-exif-owner", ImageDescription: "canary-exif-text" }, IFD3: { GPSLatitudeRef: "N" } } })
      .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><canary-xmp/></x:xmpmeta>')
      .withIccProfile("p3")
      .jpeg()
      .toBuffer();
    const withComment = Buffer.concat([t.withSegments(jpeg, 0xfe, 0).subarray(0, 2), Buffer.from([0xff, 0xfe, 0x00, 0x10]), Buffer.from("canary-comment", "latin1"), jpeg.subarray(2), Buffer.from("canary-trailer")]);
    const out = await decode(withComment);
    assert.ok(out.ok);
    assert.deepEqual([out.width, out.height], [20, 60], "turned upright");
    const meta = await sharp(out.fullPath).metadata();
    assert.equal(meta.exif, undefined);
    assert.equal(meta.xmp, undefined);
    assert.equal(meta.icc, undefined);
    for (const canary of ["canary-exif", "canary-xmp", "canary-comment", "canary-trailer", "GPS"]) assert.ok(!out.full.includes(Buffer.from(canary)), canary);
    assert.equal(out.full.readUInt32LE(4) + 8, out.full.length, "nothing after the RIFF");
  });

  test("the full file fits 2,048 px, and the phone file 1,024 px is made only past 1,024", async () => {
    const wide = await decode(await t.flat(4_000, 1_000).jpeg().toBuffer());
    assert.ok(wide.ok && wide.phone && wide.phonePath);
    assert.deepEqual([wide.width, wide.height], [2_048, 512]);
    const phone = await sharp(wide.phonePath).metadata();
    assert.deepEqual([phone.width, phone.height], [1_024, 256]);
    const at = await decode(await t.flat(1_024, 700).png().toBuffer());
    assert.ok(at.ok && !at.phone && at.width === 1_024);
    const past = await decode(await t.flat(1_025, 10).png().toBuffer());
    assert.ok(past.ok && past.phone);
    const small = await decode(await t.flat(30, 40).webp().toBuffer());
    assert.ok(small.ok && !small.phone && small.width === 30, "no enlargement");
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("copy")), [], "no copy is left");
  });

  test("the small file is smallSize() of the full file, made from the phone file, or the full one when there is none, never the original (D-261211-104, D-261211-105)", async () => {
    // Noise keeps the files' bytes apart: a small file made from another source than the one named differs in its bytes.
    for (const [width, height, phone] of [
      [2_400, 1_800, true],
      [3_000, 375, true],
      [1_000, 750, false],
      [100, 100, false],
      [2_048, 1, true],
      [1, 2_048, true],
    ] as const) {
      const out = await decode(await t.noise(width, height).png().toBuffer());
      assert.ok(out.ok && out.phone === phone, `${width} × ${height}`);
      const meta = await sharp(out.smallPath).metadata();
      const size = smallSize(out.width, out.height);
      assert.deepEqual([meta.format, meta.width, meta.height], ["webp", size.width, size.height], `${width} × ${height}`);
      const from = phone ? out.phonePath! : out.fullPath;
      const expected = await sharp(from).resize({ width: size.width, height: size.height, fit: "fill" }).webp({ quality: WEBP_QUALITY }).toBuffer();
      assert.ok(readFileSync(out.smallPath).equals(expected), `${width} × ${height}: made from the ${phone ? "phone" : "full"} file`);
    }
    const wide = await decode(await t.noise(4_032, 3_024).jpeg().toBuffer());
    assert.ok(wide.ok);
    assert.deepEqual([wide.width, wide.height], [2_048, 1_536]);
    const meta = await sharp(wide.smallPath).metadata();
    assert.deepEqual([meta.width, meta.height], [213, 160], "a 4:3 photo's small file");
  });
});
