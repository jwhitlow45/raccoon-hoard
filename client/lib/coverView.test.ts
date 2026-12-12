import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ListCover, PageCover } from "#shared/pages.ts";
import { PAGE_TYPE_KEYS } from "#shared/pageTypes.ts";
import { avatarCorners, avatarImage, bodyPictures, headerFrame, headerImage, offCenter, previewAcross, previewBanner, widenOf } from "./coverView.ts";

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
    const img = headerImage(C, tiny, "item", false, null);
    assert.equal(img.srcSet, `${base}/small 100w, ${base}/full 100w`);
    assert.equal(img.alt, "");
  });

  test("sizes gives the width it is drawn at: a portrait's side widened by the crop, under 768 px and from it", () => {
    // A 4:3 picture in a square frame draws 4/3 as wide as the frame.
    assert.equal(headerImage(C, photo, "character", false, null).sizes, "(max-width: 767px) 96px, 149px");
    assert.equal(headerImage(C, { ...photo, width: 1_000, height: 2_000 }, "creature", true, null).sizes, "(max-width: 767px) 72px, 112px", "an upright picture fills the frame's width");
  });

  test("a banner's sizes follow the column's width, widened by the crop, and a whole picture's the column's", () => {
    const banner = headerImage(C, { ...photo, width: 2_048, height: 256 }, "place", true, null);
    assert.equal(widenOf({ width: 2_048, height: 256 }, 4), 2);
    assert.match(banner.sizes, /^\(max-width: 639px\) calc\(\(100vw - 32px\) \* 2\), .* 1520px$/);
    assert.match(headerImage(C, photo, "map", true, null).sizes, /\* 1\), .* 760px$/);
    assert.equal(headerImage(C, photo, "map", true, null).objectPosition, null, "a map shows whole, so it has no position");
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

  test("Move says a point sits off center only where the picture stops at its edge first", () => {
    const wide = { width: 2_000, height: 500 };
    assert.equal(offCenter({ ...wide, x: 0.5, y: 0.5 }, 1), false);
    assert.equal(offCenter({ ...wide, x: 0.3, y: 0.5 }, 1), false, "a wide picture centers a point across");
    assert.equal(offCenter({ ...wide, x: 0.05, y: 0.5 }, 1), true, "but not one at its edge");
    assert.equal(offCenter({ ...wide, x: 0.5, y: 0.2 }, 1), true, "nor down, where it cannot move");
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
