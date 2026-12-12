import assert from "node:assert/strict";
import { describe, test } from "node:test";
import sharp from "sharp";
import { IMAGE_UPLOAD_MAX_BYTES, type ImageFacts } from "#shared/images.ts";
import { ApiError } from "./api.ts";
import { sendImage } from "./imageCalls.ts";
import { animated, checkImageFile, checkImageUrl, dataImage, fitWithin, outputType, PickError, prepareImageUpload, smaller, webpUnread, type Decoded, type Drawing } from "./imageUpload.ts";
import { IMAGE_WORDS } from "./imageWords.ts";

/*
 * The client's step before an upload (docs/design/m4b-images.md, section
 * 5.4, What the client does first, and section 12's Paste and drop row):
 * the checks before sending, the drawing down to 2,048 px with its type by
 * transparency, AVIF and the WebPs the server never decodes always drawn
 * (D-261211-13), a drawing past 10 MiB drawn smaller, and `data:` images
 * read as bytes. The browser's drawing steps are a fake here, which
 * records what was drawn and asked for.
 */

type Canvas = { width: number; height: number };

/** A fake browser: pictures of a given size, opaque or not, and an encoder that answers each type with a size. */
function browser(opts: { width: number; height: number; transparent?: boolean; decodes?: boolean; upright?: boolean; bytes?: (type: string, canvas: Canvas) => { type: string; size: number } }) {
  const drawn: Canvas[] = [];
  const asked: string[] = [];
  let readTransparency = 0;
  let open = 0;
  const drawing: Drawing<Canvas> = {
    upright: async () => opts.upright ?? true,
    decode: async () => {
      if (opts.decodes === false) return null;
      open++;
      const picture: Decoded = { width: opts.width, height: opts.height, close: () => open-- };
      return picture;
    },
    draw: (_picture, width, height) => {
      const canvas = { width, height };
      drawn.push(canvas);
      return canvas;
    },
    transparent: () => {
      readTransparency++;
      return opts.transparent ?? false;
    },
    encode: async (canvas, type) => {
      asked.push(type);
      const answer = opts.bytes?.(type, canvas) ?? { type, size: 1_000 };
      return new Blob([new Uint8Array(answer.size)], { type: answer.type });
    },
    free: () => undefined,
  };
  return { drawing, drawn, asked, readTransparency: () => readTransparency, open: () => open };
}

const file = (type: string, size = 5_000_000) => new Blob([new Uint8Array(size)], { type });

describe("before an upload", () => {
  test("a file that is no image or is SVG is refused with Appendix C's words before it is sent", () => {
    assert.throws(() => checkImageFile(file("image/svg+xml", 10)), new PickError(IMAGE_WORDS.svg));
    assert.throws(() => checkImageFile(file("text/html", 10)), new PickError(IMAGE_WORDS.notImage));
    assert.throws(() => checkImageFile(file("", 10)), new PickError(IMAGE_WORDS.notImage));
    for (const type of ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif", "image/heic"]) assert.doesNotThrow(() => checkImageFile(file(type, 10)), type);
  });

  test("a size past 2,048 px is fitted within it, keeping its shape and never enlarging", () => {
    assert.deepEqual(fitWithin(4000, 3000, 2048), { width: 2048, height: 1536 });
    assert.deepEqual(fitWithin(1000, 8000, 2048), { width: 256, height: 2048 });
    assert.equal(fitWithin(2048, 1000, 2048), null);
    assert.equal(fitWithin(0, 10, 2048), null);
    assert.equal(outputType(false), "image/jpeg");
    assert.equal(outputType(true), "image/png");
    assert.equal(smaller({ size: 5 }, { size: 4 }).size, 4);
    assert.equal(smaller({ size: 5 }, { size: 6 }).size, 5);
    assert.equal(smaller({ size: 5 }, null).size, 5);
  });

  test("a picture within 2,048 px goes as it is, and a larger one is drawn down, the smaller of drawing and original sent", async () => {
    const small = browser({ width: 2048, height: 1000 });
    const original = file("image/png");
    assert.equal(await prepareImageUpload(original, small.drawing), original);
    assert.equal(small.drawn.length, 0);
    assert.equal(small.open(), 0, "the decoded picture is closed");

    const large = browser({ width: 4000, height: 3000 });
    const sent = await prepareImageUpload(file("image/jpeg"), large.drawing);
    assert.deepEqual(large.drawn, [{ width: 2048, height: 1536 }]);
    assert.equal(sent.type, "image/jpeg");
    assert.equal(sent.size, 1_000);
    assert.equal(large.readTransparency(), 0, "a JPEG holds no transparency, so none is read");

    const bigger = browser({ width: 4000, height: 3000, bytes: (type) => ({ type, size: 6_000_000 }) });
    const kept = file("image/jpeg");
    assert.equal(await prepareImageUpload(kept, bigger.drawing), kept, "a drawing larger than its original is not sent");
  });

  test("an opaque drawing is a JPEG and a transparent one a PNG, never a WebP, whose transparency the server never decodes", async () => {
    const opaque = browser({ width: 3000, height: 2000, transparent: false });
    const photo = await prepareImageUpload(file("image/png", 8_000_000), opaque.drawing);
    assert.deepEqual(opaque.asked, ["image/jpeg"]);
    assert.equal(photo.type, "image/jpeg");
    assert.equal(opaque.readTransparency(), 1);

    const cutOut = browser({ width: 3000, height: 2000, transparent: true });
    const art = await prepareImageUpload(file("image/webp", 8_000_000), cutOut.drawing);
    assert.deepEqual(cutOut.asked, ["image/png"]);
    assert.equal(art.type, "image/png", "the PNG keeps the transparency");
  });

  test("every AVIF the browser decodes is drawn and its drawing sent, even when the original is smaller, and one it cannot decode goes as it is", async () => {
    const decodes = browser({ width: 800, height: 600, bytes: (type) => ({ type, size: 90_000 }) });
    const avif = file("image/avif", 20_000);
    const sent = await prepareImageUpload(avif, decodes.drawing);
    assert.deepEqual(decodes.drawn, [{ width: 800, height: 600 }]);
    assert.equal(sent.type, "image/jpeg");
    assert.equal(sent.size, 90_000, "the drawing, though larger than the original");

    const notUpright = browser({ width: 800, height: 600, upright: false });
    assert.equal((await prepareImageUpload(file("image/avif", 20_000), notUpright.drawing)).type, "image/jpeg", "drawn even where photos may not be kept upright");
    const png = file("image/png");
    assert.equal(await prepareImageUpload(png, browser({ width: 4000, height: 3000, upright: false }).drawing), png, "another type goes as it is there");

    const cannot = browser({ width: 800, height: 600, decodes: false });
    const undecoded = file("image/avif", 20_000);
    assert.equal(await prepareImageUpload(undecoded, cannot.drawing), undecoded, "the server then refuses it with words that ask for a JPEG or PNG");
  });

  test("a WebP the server never decodes is drawn and its drawing sent, whatever its size, and any other WebP as a PNG or JPEG is", async () => {
    const lossless = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#3a7" } }).webp({ lossless: true }).toBuffer();
    const unread = browser({ width: 40, height: 30, upright: false, bytes: (type) => ({ type, size: 90_000 }) });
    const sent = await prepareImageUpload(new Blob([lossless], { type: "image/webp" }), unread.drawing);
    assert.deepEqual(unread.drawn, [{ width: 40, height: 30 }], "drawn at its own size, even where photos may not be kept upright");
    assert.equal(sent.size, 90_000, "the drawing, though larger than the original");
    // Read from the bytes, so a lossless WebP sent as a PNG's type or none is drawn too.
    for (const type of ["image/png", ""]) assert.equal((await prepareImageUpload(new Blob([lossless], { type }), browser({ width: 40, height: 30 }).drawing)).size, 1_000, type);

    const lossy = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#3a7" } }).webp().toBuffer();
    const read = browser({ width: 40, height: 30 });
    const kept = new Blob([lossy], { type: "image/webp" });
    assert.equal(await prepareImageUpload(kept, read.drawing), kept, "a lossy opaque WebP goes as it is");
    assert.equal(read.drawn.length, 0);
  });

  test("a drawing still past 10 MiB is drawn again smaller until it fits", async () => {
    const noisy = browser({ width: 8000, height: 6000, bytes: (type, canvas) => ({ type, size: canvas.width * canvas.height * 4 }) });
    const sent = await prepareImageUpload(file("image/png", 12_000_000), noisy.drawing);
    assert.ok(sent.size <= IMAGE_UPLOAD_MAX_BYTES, `${sent.size}`);
    assert.deepEqual(noisy.drawn[0], { width: 2048, height: 1536 });
    assert.ok(noisy.drawn.length >= 2, "drawn more than once");
    for (let i = 1; i < noisy.drawn.length; i++) assert.ok(noisy.drawn[i]!.width < noisy.drawn[i - 1]!.width, "each drawing smaller than the last");
    assert.equal(noisy.open(), 0);
  });
});

/** A WebP of the chunks given, each padded to an even length as RIFF asks. */
function webp(...chunks: Uint8Array[]): Blob {
  const body = chunks.flatMap((c) => [...c]);
  const head = [..."RIFF"].map((c) => c.charCodeAt(0));
  const size = body.length + 4;
  return new Blob([new Uint8Array([...head, size & 0xff, (size >> 8) & 0xff, (size >> 16) & 0xff, size >>> 24, ...[..."WEBP"].map((c) => c.charCodeAt(0)), ...body])], { type: "image/webp" });
}

function chunk(type: string, data: number[] | Uint8Array): Uint8Array {
  const n = data.length;
  return new Uint8Array([...[...type].map((c) => c.charCodeAt(0)), n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24, ...data, ...(n % 2 === 1 ? [0] : [])]);
}

/** An animation frame: 16 bytes of position, a 16 × 16 size, 100 ms and flags, then its chunks. */
function frame(...chunks: Uint8Array[]): Uint8Array {
  return chunk("ANMF", [0, 0, 0, 0, 0, 0, 15, 0, 0, 15, 0, 0, 100, 0, 0, 0, ...chunks.flatMap((c) => [...c])]);
}

/**
 * `inner` in `depth` frames, each in the next, written once into one
 * buffer, since wrapping it a frame at a time copies all of it each time
 * (M4B3-ASTRA-07). `inner` is of even length, so no frame is padded.
 */
function nested(inner: Uint8Array, depth: number): Uint8Array {
  const head = frame();
  const out = new Uint8Array(depth * head.length + inner.length);
  const view = new DataView(out.buffer);
  for (let i = 0; i < depth; i++) {
    out.set(head, i * head.length);
    view.setUint32(i * head.length + 4, (depth - i) * head.length - 8 + inner.length, true);
  }
  out.set(inner, depth * head.length);
  return out;
}

describe("a WebP the server never decodes (D-261211-13)", () => {
  const vp8 = chunk("VP8 ", [1, 2, 3]);
  const vp8x = chunk("VP8X", new Array<number>(10).fill(0));

  test("is one holding VP8L, or ALPH whose compression bits are not 0, at the top level or in a frame", async () => {
    assert.equal(await webpUnread(webp(chunk("VP8L", [0x2f, 0, 0, 0]))), true, "a lossless still");
    assert.equal(await webpUnread(webp(vp8x, chunk("ALPH", [0x01, 9]), vp8)), true, "lossy with compressed transparency");
    assert.equal(await webpUnread(webp(vp8x, chunk("ALPH", [0x3d, 9]), vp8)), true, "compression 1 under the other bits");
    assert.equal(await webpUnread(webp(vp8x, chunk("ANIM", [0, 0, 0, 0, 0, 0]), frame(vp8), frame(chunk("VP8L", [0x2f])))), true, "a lossless frame after a lossy one");
    assert.equal(await webpUnread(webp(vp8x, chunk("ANIM", [0, 0, 0, 0, 0, 0]), frame(chunk("ALPH", [0x02]), vp8))), true, "a frame with compression bits 2");
    assert.equal(await webpUnread(webp(chunk("EXIF", [1, 2, 3]), chunk("VP8L", []))), true, "after an odd chunk's padding");

    assert.equal(await webpUnread(webp(vp8)), false, "a lossy still");
    assert.equal(await webpUnread(webp(vp8x, chunk("ALPH", [0x3c, 9]), vp8)), false, "raw transparency under the other bits");
    assert.equal(await webpUnread(webp(vp8x, chunk("ALPH", []), vp8)), false, "an empty ALPH, whose next chunk's first byte is not its own");
    assert.equal(await webpUnread(webp(vp8x, chunk("ANIM", [0, 0, 0, 0, 0, 0]), frame(chunk("ALPH", [0x00]), vp8), frame(vp8))), false, "lossy frames with raw transparency");
    // The four letters inside a chunk's data are no chunk.
    assert.equal(await webpUnread(webp(chunk("EXIF", [..."VP8L"].map((c) => c.charCodeAt(0))), vp8)), false, "VP8L inside EXIF");
    assert.equal(await webpUnread(webp(chunk("ICCP", [..."ALPH\x01\0\0\0\x01"].map((c) => c.charCodeAt(0))), vp8)), false, "ALPH inside ICCP");
  });

  test("is one whose frame is outside the encoder's shape, which the server refuses, read one level deep (D-261211-20, M4B3-FABLE-12)", async () => {
    const anim = chunk("ANIM", [0, 0, 0, 0, 0, 0]);
    assert.equal(await webpUnread(webp(vp8x, anim, frame(vp8), frame(chunk("ALPH", [0x00]), vp8))), false, "frames in the encoder's shape");
    assert.equal(await webpUnread(webp(vp8x, anim, frame(vp8, chunk("ZZZZ", [1])))), true, "an unknown chunk after the bitstream");
    assert.equal(await webpUnread(webp(vp8x, anim, frame(chunk("ALPH", [0x00])))), true, "no bitstream");
    assert.equal(await webpUnread(webp(vp8x, anim, frame(vp8, vp8))), true, "two bitstreams");
    assert.equal(await webpUnread(webp(vp8x, anim, frame(chunk("ALPH", [0x00]), chunk("ALPH", [0x00]), vp8))), true, "two ALPH");
    assert.equal(await webpUnread(webp(vp8x, anim, frame(chunk("EXIF", [1]), vp8))), true, "another chunk before the bitstream");
    assert.equal(await webpUnread(webp(vp8x, anim, frame(frame(vp8)))), true, "a frame in a frame");
    assert.equal(await webpUnread(webp(vp8x, anim, chunk("ANMF", [0, 0, 0]))), true, "a frame shorter than its header");
    // A frame nested 20,000 deep, which a walk into every frame would follow until the stack ran out.
    assert.deepEqual(nested(vp8, 3), frame(frame(frame(vp8))), "the nest is frames in frames");
    assert.equal(await webpUnread(webp(vp8x, anim, nested(vp8, 20_000))), true);
  });

  test("is told by its bytes, a cut file read as far as it goes, and nothing else is one", async () => {
    const cut = new Uint8Array(await webp(vp8x, chunk("VP8L", new Array<number>(50).fill(0))).arrayBuffer()).slice(0, 40);
    assert.equal(await webpUnread(new Blob([cut])), true, "a chunk past the end still names itself");
    assert.equal(await webpUnread(new Blob([new Uint8Array(await webp(vp8x, chunk("ALPH", [1])).arrayBuffer()).slice(0, 38)])), false, "an ALPH whose first byte is cut");
    assert.equal(await webpUnread(webp(chunk("VP8 ", new Array<number>(0x1_0000).fill(0)), chunk("VP8L", []))), true, "a chunk past 64 KiB is skipped by its length");
    const huge = new Uint8Array([..."VP8 "].map((c) => c.charCodeAt(0)).concat([0xff, 0xff, 0xff, 0xff]));
    assert.equal(await webpUnread(webp(huge, chunk("VP8L", []))), false, "a length past the file ends the walk");
    for (const other of [new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])]), new Blob([]), new Blob([new TextEncoder().encode("RIFF\0\0\0\0WAVEVP8L")])]) assert.equal(await webpUnread(other), false);
  });

  test("real encoders' WebPs: lossless and lossy with transparency are, lossy opaque is not", async () => {
    const make = (alpha: boolean) => sharp({ create: { width: 20, height: 10, channels: alpha ? 4 : 3, background: alpha ? { r: 10, g: 200, b: 90, alpha: 0.5 } : "#0c5" } });
    assert.equal(await webpUnread(new Blob([await make(false).webp({ lossless: true }).toBuffer()])), true);
    assert.equal(await webpUnread(new Blob([await make(true).webp({ lossless: true }).toBuffer()])), true);
    assert.equal(await webpUnread(new Blob([await make(true).webp().toBuffer()])), true, "libwebp compresses a lossy WebP's transparency");
    assert.equal(await webpUnread(new Blob([await make(false).webp().toBuffer()])), false);
  });
});

describe("an upload the server refuses as a WebP it never decodes", () => {
  const refused = new ApiError(422, "unsupported_webp", null);
  const facts: ImageFacts = { id: "00000000-0000-4000-8000-000000000001", width: 1, height: 1, phone: false, still: false };

  test("is drawn and sent once more when its bytes went as they were, and not again", async () => {
    const original = new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" });
    const drawn = new Blob([new Uint8Array([4])], { type: "image/png" });
    const asked: boolean[] = [];
    const sent: Blob[] = [];
    const prepare = async (picture: Blob, redraw: boolean) => {
      asked.push(redraw);
      return redraw ? drawn : picture;
    };
    const once = { upload: async (picture: Blob) => (sent.push(picture), sent.length === 1 ? Promise.reject(refused) : facts), fetch: null };
    assert.deepEqual(await sendImage({ kind: "file", file: original }, new AbortController().signal, once, prepare), facts);
    assert.deepEqual(asked, [false, true]);
    assert.deepEqual(sent, [original, drawn]);

    sent.length = 0;
    const always = { upload: async (picture: Blob) => (sent.push(picture), Promise.reject(refused)), fetch: null };
    await assert.rejects(sendImage({ kind: "file", file: original }, new AbortController().signal, always, prepare), refused);
    assert.deepEqual(sent, [original, drawn], "a drawing refused is not sent a third time");
  });

  test("is not sent again when what went was already a drawing, or the refusal is another", async () => {
    const original = new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" });
    const drawn = new Blob([new Uint8Array([4])], { type: "image/png" });
    const sent: Blob[] = [];
    const upload = async (picture: Blob) => (sent.push(picture), Promise.reject(refused));
    await assert.rejects(sendImage({ kind: "file", file: original }, new AbortController().signal, { upload, fetch: null }, async () => drawn), refused);
    assert.deepEqual(sent, [drawn]);

    sent.length = 0;
    const other = new ApiError(422, "unsupported_avif", null);
    await assert.rejects(sendImage({ kind: "file", file: original }, new AbortController().signal, { upload: async (p: Blob) => (sent.push(p), Promise.reject(other)), fetch: null }, async (p) => p), other);
    assert.deepEqual(sent, [original]);
  });

  test("is not sent twice as the same bytes when the browser cannot draw it (M4B3-FABLE-13)", async () => {
    const original = new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" });
    const sent: Blob[] = [];
    const upload = async (picture: Blob) => (sent.push(picture), Promise.reject(refused));
    // The browser cannot draw it, so a redraw answers the original.
    await assert.rejects(sendImage({ kind: "file", file: original }, new AbortController().signal, { upload, fetch: null }, async (p) => p), refused);
    assert.deepEqual(sent, [original]);
  });
});

describe("an animated picture", () => {
  const facts: ImageFacts = { id: "00000000-0000-4000-8000-000000000001", width: 1, height: 1, phone: false, still: false };
  /** A 1 × 1 GIF of `frames` frames, written out byte by byte: header, screen with a 2-color table, then each frame's descriptor and data. */
  const gif = (frames: number) => {
    const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00];
    return Buffer.from([...Buffer.from("GIF89a", "latin1"), 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255, ...[0x21, 0xfe, 3, 0x21, 0x2c, 0x3b, 0], ...Array.from({ length: frames }, () => frame).flat(), 0x3b]);
  };
  const animatedGif = async () => gif(2);

  test("is told by its bytes: a GIF of two frames, a PNG with acTL, a WebP with frames or VP8X's flag, an AVIF sequence", async () => {
    assert.equal(await animated(new Blob([gif(1)])), false, "a GIF of one frame");
    assert.equal(await animated(new Blob([await sharp({ create: { width: 8, height: 8, channels: 3, background: "#123" } }).gif().toBuffer()])), false, "a GIF sharp wrote");
    assert.equal(await animated(new Blob([await animatedGif()])), true, "a GIF of two frames");
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#123" } }).png().toBuffer();
    assert.equal(await animated(new Blob([png])), false, "a PNG");
    // An APNG's acTL comes after IHDR and before the first IDAT.
    const ihdrEnd = 8 + 12 + 13;
    const actl = Buffer.concat([Buffer.from([0, 0, 0, 8]), Buffer.from("acTL", "latin1"), Buffer.alloc(8), Buffer.alloc(4)]);
    assert.equal(await animated(new Blob([Buffer.concat([png.subarray(0, ihdrEnd), actl, png.subarray(ihdrEnd)])])), true, "an APNG");
    assert.equal(await animated(new Blob([Buffer.concat([png, actl])])), false, "acTL after the pixels names no animation");
    const vp8 = chunk("VP8 ", [1, 2, 3]);
    assert.equal(await animated(webp(vp8)), false, "a still WebP");
    assert.equal(await animated(webp(chunk("VP8X", [0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]), vp8)), true, "VP8X's animation flag");
    assert.equal(await animated(webp(chunk("VP8X", [0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0]), frame(vp8))), true, "a frame");
    const ftyp = (brands: string[]) => {
      const box = Buffer.alloc(16 + 4 * brands.length);
      box.writeUInt32BE(box.length, 0);
      box.write("ftyp", 4, "latin1");
      box.write("avif", 8, "latin1");
      brands.forEach((b, i) => box.write(b, 16 + 4 * i, "latin1"));
      return new Blob([box]);
    };
    assert.equal(await animated(ftyp(["mif1", "avis"])), true, "an AVIF sequence");
    assert.equal(await animated(ftyp(["mif1", "miaf"])), false, "an AVIF still");
    assert.equal(await animated(new Blob([])), false);
  });

  test("reads only a picture's first bytes when they name a format that cannot animate, as a phone's JPEG, and the whole of one that can (M4B3-FABLE-19)", async () => {
    /** A picture that counts how often it is read whole. A slice of it is a plain Blob, so its reads are not counted. */
    class Counted extends Blob {
      whole = 0;
      override async arrayBuffer(): Promise<ArrayBuffer> {
        this.whole++;
        return super.arrayBuffer();
      }
    }
    const jpeg = new Counted([await sharp({ create: { width: 64, height: 48, channels: 3, background: "#123" } }).jpeg().toBuffer()]);
    assert.equal(await animated(jpeg), false);
    assert.equal(jpeg.whole, 0, "a JPEG is never read whole");
    const moving = new Counted([await animatedGif()]);
    assert.equal(await animated(moving), true);
    assert.equal(moving.whole, 1, "a GIF is read whole to count its frames");
  });

  test("sent as a drawing answers as a still, as the server answers one it read, and one sent as it is keeps the server's answer", async () => {
    const gif = new Blob([await animatedGif()], { type: "image/gif" });
    const drawn = new Blob([new Uint8Array([1])], { type: "image/png" });
    const upload = async () => facts;
    assert.equal((await sendImage({ kind: "file", file: gif }, new AbortController().signal, { upload, fetch: null }, async () => drawn)).still, true);
    assert.equal((await sendImage({ kind: "file", file: gif }, new AbortController().signal, { upload, fetch: null }, async (p) => p)).still, false);
    const png = new Blob([await sharp({ create: { width: 4, height: 4, channels: 3, background: "#123" } }).png().toBuffer()], { type: "image/png" });
    assert.equal((await sendImage({ kind: "file", file: png }, new AbortController().signal, { upload, fetch: null }, async () => drawn)).still, false);
  });
});

describe("a pasted data: image", () => {
  test("is read as bytes of its type when it is one of the four or AVIF, and refused otherwise", async () => {
    const png = dataImage("data:image/png;base64,iVBORw0KGgo=");
    assert.ok(png);
    assert.equal(png.type, "image/png");
    assert.deepEqual([...new Uint8Array(await png.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(dataImage("data:IMAGE/AVIF;base64,AAAA")?.type, "image/avif");
    for (const address of ["data:image/svg+xml;base64,PHN2Zz4=", "data:text/html;base64,PGI+", "data:image/png,rawtext", "data:image/png;base64,***", "data:image/png;base64,", "https://example.com/a.png", "javascript:alert(1)", "blob:https://evil.example/x"]) {
      assert.equal(dataImage(address), null, address);
    }
  });
});

describe("an image's address", () => {
  const facts: ImageFacts = { id: "00000000-0000-4000-8000-000000000002", width: 1, height: 1, phone: false, still: false };
  test("is a whole https: address of at most 2,048 characters, as typed and as the browser writes it, trimmed, else refused with Appendix C's words before it is sent", () => {
    assert.equal(checkImageUrl("  https://pictures.example.com/harbor.png  "), "https://pictures.example.com/harbor.png");
    assert.equal(checkImageUrl("https://Pictures.Example.com/a b.png"), "https://pictures.example.com/a%20b.png");
    const refuses = (raw: string, words: string) => assert.throws(() => checkImageUrl(raw), (err: unknown) => err instanceof PickError && err.message === words, raw);
    for (const raw of ["", "pictures.example.com/harbor.png", "http://pictures.example.com/harbor.png", "ftp://pictures.example.com/a.png", "javascript:alert(1)", "data:image/png;base64,iVBORw0KGgo=", "blob:https://pictures.example.com/1", "//pictures.example.com/a.png"]) {
      refuses(raw, "Paste a whole address that starts with https://");
    }
    const long = `https://pictures.example.com/${"a".repeat(2_048)}`;
    refuses(long, "That address is too long.");
    const longest = `https://p.example.com/${"a".repeat(2_048 - "https://p.example.com/".length)}`;
    assert.equal(checkImageUrl(longest).length, 2_048, "2,048 characters pass");
    assert.equal(checkImageUrl(`\n  ${longest}  \t`), longest, "the space around an address is no part of its length");
    // Written longer by the browser than as typed: a space becomes %20.
    refuses(`https://p.example.com/${" x".repeat(700)}`, "That address is too long.");
    // Written shorter by the browser than as typed, as RaccoonVTT measures it: what was pasted counts too.
    refuses(`https://p.example.com/${"./".repeat(1_020)}a.png`, "That address is too long.");
  });

  test("is sent to the server's fetch as it is, never read or drawn on the device, nor sent again drawn after unsupported_webp", async () => {
    const address = "https://pictures.example.com/harbor.png";
    const asked: string[] = [];
    let prepared = 0;
    const prepare = async (p: Blob) => (prepared++, p);
    const fetches = { upload: () => Promise.reject(new Error("no upload")), fetch: async (url: string, signal: AbortSignal) => (asked.push(url), assert.ok(!signal.aborted), facts) };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new Error("the device requested the address"))) as typeof fetch;
    try {
      assert.deepEqual(await sendImage({ kind: "address", address }, new AbortController().signal, fetches, prepare), facts);
      const webp = new ApiError(422, "unsupported_webp", null);
      let tries = 0;
      await assert.rejects(sendImage({ kind: "address", address }, new AbortController().signal, { upload: fetches.upload, fetch: async () => (tries++, Promise.reject(webp)) }, prepare), webp);
      assert.equal(tries, 1);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(asked, [address]);
    assert.equal(prepared, 0, "nothing drawn");
    await assert.rejects(sendImage({ kind: "address", address }, new AbortController().signal, { upload: fetches.upload, fetch: null }, prepare), (err: unknown) => err instanceof PickError && err.message === "Adding images by address is turned off on this server. Download the image and upload it instead.");
  });
});
