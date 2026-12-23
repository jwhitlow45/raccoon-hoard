import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ListCover, PageCover } from "#shared/pages.ts";
import { PAGE_TYPE_KEYS } from "#shared/pageTypes.ts";
import { avatarCorners, avatarImage, bodyPictures, headerFrame, headerImage, movePictureSizes, movePreviewSizes, offCenter, pressedPoint, previewAcross, previewBanner, widenOf } from "./coverView.ts";

/*
 * How a cover draws (docs/design/m4b-covers.md, section 5.3, and section
 * 12's Shapes and display row): the header's `srcset`, `sizes` and `alt`,
 * the lists' `alt=""`, each address with the previewed viewer, and each
 * frame's shape.
 */

const C = "6f1b8f0e-8d1c-4b7a-9a52-3c1f4e2d7a10";
const I = "0b6d2f0e-1d1c-4b7a-8a52-3c1f4e2d7a11";
const base = `/api/campaigns/${C}/images/${I}`;

const photo: PageCover = { id: I, width: 2_048, height: 1_536, phone: true, x: 0.5, y: 0.5, description: "Mira at the harbor" };
const tiny: PageCover = { id: I, width: 100, height: 100, phone: false, x: 0.5, y: 0.5, description: "" };

describe("the header's picture", () => {
  test("lists the small, phone and full files by their widths, the full file as src, and the description as alt", () => {
    const img = headerImage(C, photo, "person", true, null);
    assert.equal(img.src, `${base}/full`);
    assert.equal(img.srcSet, `${base}/small 213w, ${base}/phone 1024w, ${base}/full 2048w`);
    assert.equal(img.alt, "Mira at the harbor");
    assert.equal(img.width, 2_048);
    assert.equal(img.height, 1_536);
  });

  test("a picture with no phone file lists the small and the full ones, and a cover with no description is decorative", () => {
    assert.equal(headerImage(C, { ...tiny, width: 800, height: 600 }, "item", false, null).srcSet, `${base}/small 213w, ${base}/full 800w`);
    assert.equal(headerImage(C, tiny, "item", false, null).alt, "");
  });

  test("lists each width once: a smaller file as wide as a larger one gives way to it (COV2-OPUS-9)", () => {
    assert.equal(headerImage(C, tiny, "item", false, null).srcSet, `${base}/full 100w`, "a small picture's small file is its full file's size");
    assert.equal(headerImage(C, { ...tiny, width: 1, height: 2_048, phone: true }, "map", false, null).srcSet, `${base}/full 1w`, "a thin one's three files are each 1 px wide");
    assert.equal(headerImage(C, { ...tiny, width: 2_048, height: 1, phone: true }, "map", false, null).srcSet, `${base}/small 640w, ${base}/phone 1024w, ${base}/full 2048w`);
    assert.equal(headerImage(C, { ...tiny, width: 150, height: 1_200, phone: true }, "map", false, null).srcSet, `${base}/small 80w, ${base}/phone 128w, ${base}/full 150w`);
    for (const [width, height] of [[1, 2_048], [160, 160], [161, 3], [2_048, 2_048], [700, 2_048], [1, 1]] as const) {
      const widths = headerImage(C, { ...tiny, width, height, phone: Math.max(width, height) > 1_024 }, "map", false, null).srcSet.split(", ").map((e) => e.split(" ")[1]);
      assert.equal(new Set(widths).size, widths.length, `${width} × ${height}: ${widths.join(", ")}`);
    }
  });

  test("sizes gives the width it is drawn at: a portrait's side widened by the crop, under 768 px and from it", () => {
    // A 4:3 picture in a square frame draws 4/3 as wide as the frame.
    assert.equal(headerImage(C, photo, "character", false, null).sizes, "(max-width: 767px) 96px, 149px");
    assert.equal(headerImage(C, { ...photo, width: 1_000, height: 2_000 }, "creature", true, null).sizes, "(max-width: 767px) 72px, 112px", "an upright picture fills the frame's width");
  });

  test("a banner's sizes follow the column's width, widened by the crop, and a whole picture's the column's", () => {
    const banner = headerImage(C, { ...photo, width: 2_048, height: 256 }, "place", true, null);
    assert.equal(widenOf({ width: 2_048, height: 256 }, 4), 2);
    assert.match(banner.sizes, /^\(max-width: 639px\) calc\(\(100vw - 32px\) \* 2\), .* 1360px$/);
    assert.match(headerImage(C, photo, "map", true, null).sizes, /\* 1\), .* 680px$/);
    assert.equal(headerImage(C, photo, "map", true, null).objectPosition, null, "a map shows whole, so it has no position");
  });

  test("Move's preview of the header asks for the width it draws at, widened by the crop as the header's own is (COV2-OPUS-10)", () => {
    assert.equal(movePreviewSizes(photo, "person", false), "96px", "a 4:3 picture in a 72 px circle draws 96 px wide");
    assert.equal(movePreviewSizes(photo, "item", true), "149px");
    assert.equal(movePreviewSizes({ width: 2_048, height: 256 }, "place", true), "400px", "an 8:1 picture in a 4:1 banner 200 px across draws 400 px wide");
    assert.equal(movePreviewSizes({ width: 1_000, height: 2_000 }, "place", false), "200px", "an upright picture fills the banner's width");
    assert.equal(movePreviewSizes({ width: 2_048, height: 256 }, "map", true), "160px", "a map's picture shows whole");
  });

  test("each address carries the previewed viewer while the tab previews", () => {
    const img = headerImage(C, photo, "person", true, "party");
    for (const part of [img.src, ...img.srcSet.split(", ").map((s) => s.split(" ")[0]!)]) assert.ok(part.endsWith("?preview=party"), part);
    assert.equal(avatarImage(C, photo, "party").src, `${base}/small?preview=party`);
    assert.equal(previewBanner(C, photo, "party").src, `${base}/phone?preview=party`);
  });
});

describe("the avatars", () => {
  const cover: ListCover = { id: I, width: 2_048, height: 512, x: 0.1, y: 0.1 };

  test("draw the small file with alt=\"\", centered on the point through coverPosition()", () => {
    assert.deepEqual(avatarImage(C, cover, null), { src: `${base}/small`, alt: "", objectPosition: "0% 50%" });
    assert.deepEqual(avatarImage(C, { ...cover, x: 0.7 }, null).objectPosition, "76.67% 50%", "(1,433.6 - 256) of 1,536 px to spare");
  });

  test("are round for the three portrait types and have 6 px corners for the rest", () => {
    const round = PAGE_TYPE_KEYS.filter((t) => avatarCorners(t) === "50%");
    assert.deepEqual(round.sort(), ["character", "creature", "person"]);
    for (const t of PAGE_TYPE_KEYS) if (!round.includes(t)) assert.equal(avatarCorners(t), "6px");
  });

  test("a preview card puts a banner's, a Map's and a Handout's cover across its top from the phone file, or the full one when it has none", () => {
    assert.deepEqual(PAGE_TYPE_KEYS.filter(previewAcross).sort(), ["faction", "handout", "lore", "map", "place", "quest", "session"]);
    assert.equal(previewBanner(C, { ...cover, width: 900, height: 300 }, null).src, `${base}/full`);
  });
});

describe("the header's frames", () => {
  test("a portrait and a square are 72 px under 768 px and 112 px from it, a banner 3:1 then 4:1, and a map whole", () => {
    assert.deepEqual(headerFrame("person", false), { kind: "side", side: 72, aspect: 1 });
    assert.deepEqual(headerFrame("item", true), { kind: "side", side: 112, aspect: 1 });
    assert.deepEqual(headerFrame("session", false), { kind: "across", aspect: 3 });
    assert.deepEqual(headerFrame("faction", true), { kind: "across", aspect: 4 });
    assert.deepEqual(headerFrame("handout", true), { kind: "whole" });
  });

  test("Move says a point sits off center where its frame shows it more than 1% of the frame from the middle, as where the picture stops at its edge", () => {
    const wide = { width: 2_000, height: 500 };
    assert.equal(offCenter({ ...wide, x: 0.5, y: 0.5 }, 1), false);
    assert.equal(offCenter({ ...wide, x: 0.3, y: 0.5 }, 1), false, "a wide picture centers a point across");
    assert.equal(offCenter({ ...wide, x: 0.05, y: 0.5 }, 1), true, "but not one at its edge");
    assert.equal(offCenter({ ...wide, x: 0.5, y: 0.2 }, 1), true, "nor down, where it cannot move");
  });
});

describe("Move's whole picture", () => {
  test("asks for a file as wide as it draws: the sheet's width until its own width at 360 px tall, and at most the dialog's 598 px", () => {
    // 4:3 draws 480 px wide at 360 px tall, a 3:4 portrait 270, and 4:1 wider than any sheet.
    assert.equal(movePictureSizes({ width: 2_048, height: 1_536 }), "(max-width: 511px) calc(100vw - 32px), 480px");
    assert.equal(movePictureSizes({ width: 1_536, height: 2_048 }), "(max-width: 301px) calc(100vw - 32px), 270px");
    assert.equal(movePictureSizes({ width: 1_440, height: 720 }), "(max-width: 751px) calc(100vw - 32px), (max-width: 1023px) 720px, 598px");
    assert.equal(movePictureSizes({ width: 4_000, height: 1_000 }), "(max-width: 1023px) calc(100vw - 32px), 598px");
    assert.equal(movePictureSizes({ width: 1, height: 2_048 }), "(max-width: 32px) calc(100vw - 32px), 1px", "a picture under a pixel wide asks for no less than 1 px");
  });

  test("a press puts the point at its share of the drawn picture, and a side drawn under 1 px keeps its old share (COV2-OPUS-13)", () => {
    const old = { x: 0.37, y: 0.61 };
    assert.deepEqual(pressedPoint({ left: 10, top: 20, width: 200, height: 100 }, { x: 60, y: 95 }, old), { x: 0.25, y: 0.75 });
    // 2,048 × 1 drawn 350 px wide is 0.17 px tall, where any press would put the point at its top or bottom.
    assert.deepEqual(pressedPoint({ left: 0, top: 50, width: 350, height: 0.17 }, { x: 175, y: 49 }, old), { x: 0.5, y: 0.61 });
    assert.deepEqual(pressedPoint({ left: 0, top: 0, width: 0.17, height: 350 }, { x: 3, y: 70 }, old), { x: 0.37, y: 0.2 });
    assert.deepEqual(pressedPoint({ left: 0, top: 0, width: 1, height: 1 }, { x: 0.5, y: 0.25 }, old), { x: 0.5, y: 0.25 }, "a side of 1 px takes the press");
  });
});

describe("Or use one from this page", () => {
  test("offers each image of the body once, in the body's order, with its node's description, and none the page has no facts for", () => {
    const a = { id: "a", width: 10, height: 10, phone: false };
    const b = { id: "b", width: 20, height: 10, phone: false };
    const body = {
      type: "doc",
      content: [
        { type: "image", attrs: { asset: "b", alt: "The gate" } },
        { type: "paragraph", content: [{ type: "text", text: "x" }] },
        { type: "bulletList", content: [{ type: "listItem", content: [{ type: "image", attrs: { asset: "a", alt: "" } }] }] },
        { type: "image", attrs: { asset: "b", alt: "Again" } },
        { type: "image", attrs: { asset: "missing", alt: "Gone" } },
      ],
    };
    assert.deepEqual(bodyPictures(body, [a, b]), [
      { ...b, alt: "The gate" },
      { ...a, alt: "" },
    ]);
  });
});
