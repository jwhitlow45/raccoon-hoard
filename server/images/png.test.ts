import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { copyPng, EXIF_MAX_BYTES, ICCP_MAX_INFLATED, type PngFacts } from "./png.ts";
import { STRUCTURE_CAP } from "./structures.ts";
import { actl, chunk, exifOrientation, flat, iccp, ihdr, PNG_SIGNATURE, pngChunks, pngOf, pngWith, ztxt } from "./testing.ts";

/*
 * The PNG copy (docs/design/m4b-images.md, section 5.4, section 12's
 * Recognition and decoding row): only the chunks a picture needs, one
 * `iCCP` that inflates to at most 1 MiB, one `eXIf` of at most 64 KiB, at
 * most 4,096 chunks, `IHDR` first and no chunk past the file's end.
 */

const dir = mkdtempSync(join(tmpdir(), "hoard-png-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

async function copied(bytes: Buffer): Promise<{ facts: PngFacts | { refused: string }; copy: Buffer }> {
  const src = join(dir, `src${n}`);
  const dest = join(dir, `dest${n++}`);
  writeFileSync(src, bytes);
  const s = await open(src, "r");
  const d = await open(dest, "wx");
  try {
    return { facts: await copyPng(s, bytes.length, d), copy: (await d.close(), readFileSync(dest)) };
  } finally {
    await s.close();
    await d.close().catch(() => undefined);
  }
}

const types = (png: Buffer) => pngChunks(png).map((c) => c.type);
const base = await flat(16, 16).png().toBuffer();

describe("the PNG copy", () => {
  test("a plain PNG copies whole, chunk for chunk, with its facts", async () => {
    const { facts, copy } = await copied(base);
    assert.ok(!("refused" in facts));
    assert.equal(facts.width, 16);
    assert.equal(facts.height, 16);
    assert.equal(facts.frames, 1);
    assert.deepEqual(types(copy), types(base).filter((t) => t !== "pHYs"));
  });

  test("text chunks before and after IDAT, and APNG's frames, stay out wherever they stood", async () => {
    const hostile = pngWith(pngWith(base, Array.from({ length: 60 }, () => ztxt(100_000))), [ztxt(100_000), { type: "iTXt", data: Buffer.from("k\0\0\0\0v") }, { type: "tEXt", data: Buffer.from("k\0v") }], "after");
    const { facts, copy } = await copied(pngWith(hostile, [{ type: "acTL", data: actl(2) }, { type: "fcTL", data: Buffer.alloc(26) }]));
    assert.ok(!("refused" in facts));
    assert.equal(facts.frames, 2, "acTL's frame count");
    assert.deepEqual(new Set(types(copy)), new Set(["IHDR", "acTL", "IDAT", "IEND"]));
    assert.ok(copy.length < 1_000, `the copy holds ${copy.length} bytes`);
    const fdat = pngWith(base, [{ type: "fdAT", data: Buffer.alloc(8) }], "after");
    assert.ok(!types((await copied(fdat)).copy).includes("fdAT"));
  });

  test("one iCCP is kept when it inflates to at most 1 MiB, dropped past it, and a second is dropped", async () => {
    const small = await copied(pngWith(base, [iccp(3_000)]));
    assert.ok(types(small.copy).includes("iCCP"));
    const atCap = await copied(pngWith(base, [iccp(ICCP_MAX_INFLATED)]));
    assert.ok(types(atCap.copy).includes("iCCP"), "a profile of exactly 1 MiB stays");
    const past = await copied(pngWith(base, [iccp(ICCP_MAX_INFLATED + 1)]));
    assert.ok(!types(past.copy).includes("iCCP"), "one past it goes");
    const review = await copied(pngWith(base, [iccp(7_900_000)]));
    assert.ok(!types(review.copy).includes("iCCP"), "the review's profile of 7.9 MB goes");
    const two = await copied(pngWith(base, [iccp(3_000), iccp(3_000)]));
    assert.equal(types(two.copy).filter((t) => t === "iCCP").length, 1);
    const broken = await copied(pngWith(base, [{ type: "iCCP", data: Buffer.from("P\0\0not zlib at all") }]));
    assert.ok(!types(broken.copy).includes("iCCP"), "one that does not inflate goes");
  });

  test("one eXIf of at most 64 KiB is kept, and a second or a larger one dropped", async () => {
    const one = await copied(pngWith(base, [{ type: "eXIf", data: exifOrientation(6) }]));
    assert.ok(types(one.copy).includes("eXIf"));
    const atCap = await copied(pngWith(base, [{ type: "eXIf", data: exifOrientation(6, EXIF_MAX_BYTES) }]));
    assert.ok(types(atCap.copy).includes("eXIf"));
    const big = await copied(pngWith(base, [{ type: "eXIf", data: exifOrientation(6, EXIF_MAX_BYTES + 1) }]));
    assert.ok(!types(big.copy).includes("eXIf"));
    const two = await copied(pngWith(base, [{ type: "eXIf", data: exifOrientation(6) }, { type: "eXIf", data: exifOrientation(3) }]));
    const kept = pngChunks(two.copy).filter((c) => c.type === "eXIf");
    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.data.readUInt16BE(18), 6, "the first is the one kept");
  });

  test("past 4,096 chunks, without IHDR first, with a chunk past the end, without IEND or no PNG at all, it is refused", async () => {
    const at = await copied(pngWith(base, Array.from({ length: STRUCTURE_CAP - types(base).length }, () => ({ type: "tEXt", data: Buffer.from("k\0v") }))));
    assert.ok(!("refused" in at.facts), "4,096 chunks pass");
    const past = await copied(pngWith(base, Array.from({ length: STRUCTURE_CAP - types(base).length + 1 }, () => ({ type: "tEXt", data: Buffer.from("k\0v") }))));
    assert.deepEqual(past.facts, { refused: "too_many" });
    const chunks = pngChunks(base);
    assert.deepEqual((await copied(pngOf([chunks[1]!, chunks[0]!, ...chunks.slice(2)]))).facts, { refused: "ihdr" });
    assert.deepEqual((await copied(pngOf([{ type: "IHDR", data: Buffer.alloc(12) }, ...chunks.slice(1)]))).facts, { refused: "ihdr" });
    assert.deepEqual((await copied(pngOf([chunks[0]!, chunks[0]!, ...chunks.slice(1)]))).facts, { refused: "ihdr" }, "a second IHDR");
    const longChunk = Buffer.concat([PNG_SIGNATURE, chunk("IHDR", ihdr(16, 16)), chunk("tEXt", Buffer.from("k\0v")).subarray(0, 8), Buffer.alloc(40)]);
    longChunk.writeUInt32BE(1_000_000, 8 + 25);
    assert.deepEqual((await copied(longChunk)).facts, { refused: "past_end" });
    assert.deepEqual((await copied(base.subarray(0, base.length - 12))).facts, { refused: "no_iend" });
    assert.deepEqual((await copied(Buffer.from("not a png at all, just text that is long enough"))).facts, { refused: "signature" });
    const badType = pngWith(base, [{ type: "a1!x", data: Buffer.alloc(1) }]);
    assert.deepEqual((await copied(badType)).facts, { refused: "chunk" });
  });

  test("the copy stops at IEND, so bytes after it never reach the decoder", async () => {
    const trailing = Buffer.concat([base, Buffer.from("<html><script>alert(1)</script></html>")]);
    const { facts, copy } = await copied(trailing);
    assert.ok(!("refused" in facts));
    assert.ok(!copy.includes(Buffer.from("<html>")));
    assert.equal(types(copy).at(-1), "IEND");
  });
});
