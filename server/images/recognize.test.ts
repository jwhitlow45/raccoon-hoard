import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ftypBrands, HEIF_BRANDS, recognize } from "./recognize.ts";
import { flat, ftypFile, handGif, NOT_IMAGES, PNG_SIGNATURE } from "./testing.ts";

/*
 * Recognition by the first bytes (docs/design/m4b-images.md, section 5.4,
 * section 12's Recognition and decoding row, D-261208-144): the four types
 * by their signatures whatever a file's name or sent type, AVIF and HEIC
 * by any brand of their first `ftyp` box, and nothing else.
 */

describe("recognition by the first bytes", () => {
  test("each of the four types, as sharp writes it, is recognized by its signature", async () => {
    assert.equal(recognize(await flat(8, 8).jpeg().toBuffer()), "jpeg");
    assert.equal(recognize(await flat(8, 8).png().toBuffer()), "png");
    assert.equal(recognize(await flat(8, 8).gif().toBuffer()), "gif");
    assert.equal(recognize(await flat(8, 8).webp().toBuffer()), "webp");
    assert.equal(recognize(handGif({ width: 2, height: 2 })), "gif");
    assert.equal(recognize(Buffer.from("GIF87a\0\0\0\0\0\0\0", "latin1")), "gif");
  });

  test("an AVIF sharp writes and an HEIC by any of its brands are named only to be refused", async () => {
    assert.equal(recognize(await flat(16, 16).avif().toBuffer()), "avif");
    for (const brand of HEIF_BRANDS) {
      assert.equal(recognize(ftypFile(brand, [])), "avif", `${brand} as the major brand`);
      assert.equal(recognize(ftypFile("isom", ["iso2", brand])), "avif", `${brand} among the compatible brands`);
    }
    // The review's case: a major brand of mif1 with avif among the compatible ones, and a HEIC phone photo's.
    assert.equal(recognize(ftypFile("mif1", ["avif", "miaf", "MA1B"])), "avif");
    assert.equal(recognize(ftypFile("heic", ["mif1", "heic", "miaf"])), "avif");
  });

  test("an ftyp box of no HEIF brand, a box that is no ftyp, and every other file are none of them", () => {
    assert.equal(recognize(ftypFile("isom", ["iso2", "mp41"])), null, "an MP4");
    const notFtyp = ftypFile("avif", []);
    notFtyp.write("moov", 4, "latin1");
    assert.equal(recognize(notFtyp), null);
    for (const [name, bytes] of Object.entries(NOT_IMAGES)) assert.equal(recognize(bytes), null, name);
    assert.equal(recognize(PNG_SIGNATURE.subarray(0, 7)), null, "a PNG signature cut short");
    assert.equal(recognize(Buffer.from([0xff, 0xd8])), null, "two bytes of a JPEG");
    assert.equal(recognize(Buffer.from("RIFF\0\0\0\0WAVE", "latin1")), null, "a RIFF that is no WebP");
  });

  test("the brands are read only as far as the box and the bytes reach", () => {
    const box = ftypFile("isom", ["iso2", "avif"]);
    assert.deepEqual(ftypBrands(box), ["isom", "iso2", "avif"]);
    // The box says it is 20 bytes, so the brand after it is the next box's, never this one's.
    box.writeUInt32BE(20, 0);
    assert.deepEqual(ftypBrands(box), ["isom", "iso2"]);
    assert.equal(recognize(box), null);
    assert.deepEqual(ftypBrands(box.subarray(0, 18)), ["isom"]);
    assert.equal(ftypBrands(box.subarray(0, 12)), null);
  });
});
