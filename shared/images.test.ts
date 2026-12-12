import assert from "node:assert/strict";
import { describe, test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { coverPosition, cropSourceRect, IMAGE_FULL_PX, IMAGE_SIZES, IMAGE_SMALL_LONG_PX, IMAGE_SMALL_SHORT_PX, smallSize } from "./images.ts";

/*
 * The small file's size (docs/design/m4b-covers.md, section 1, section
 * 12's The small file row, FABLE-13), and where a frame draws a cover
 * (section 1, section 12's Shapes and display row).
 */

describe("the small file", () => {
  test("every image has three sizes, the small one among them", () => {
    assert.deepEqual(IMAGE_SIZES, ["full", "phone", "small"]);
  });

  test("the shorter side fits 160 px, then the whole fits 640 px on the longer side, never enlarged, in whole pixels", () => {
    assert.deepEqual(smallSize(2_048, 1_536), { width: 213, height: 160 }, "a 4:3 photo");
    assert.deepEqual(smallSize(1_536, 2_048), { width: 160, height: 213 }, "and upright");
    assert.deepEqual(smallSize(2_048, 1_152), { width: 284, height: 160 }, "16:9");
    assert.deepEqual(smallSize(2_048, 512), { width: 640, height: 160 }, "4:1 fits both bounds at once");
    assert.deepEqual(smallSize(2_048, 256), { width: 640, height: 80 }, "an 8:1 picture meets the longer side's bound");
    assert.deepEqual(smallSize(100, 100), { width: 100, height: 100 }, "never enlarged");
    assert.deepEqual(smallSize(160, 160), { width: 160, height: 160 });
    assert.deepEqual(smallSize(161, 161), { width: 160, height: 160 });
  });

  test("each side keeps at least 1 px, so a picture of 2,048 × 1 is 640 × 1 (FABLE-13)", () => {
    assert.deepEqual(smallSize(2_048, 1), { width: 640, height: 1 });
    assert.deepEqual(smallSize(1, 2_048), { width: 1, height: 640 });
    assert.deepEqual(smallSize(1, 1), { width: 1, height: 1 });
    assert.deepEqual(smallSize(2_048, 3), { width: 640, height: 1 });
  });

  test("for every size a full file may have, the small one keeps within both bounds, never grows, and keeps the picture's shape to a pixel", () => {
    holds(
      fc.property(fc.integer({ min: 1, max: IMAGE_FULL_PX }), fc.integer({ min: 1, max: IMAGE_FULL_PX }), (width, height) => {
        const small = smallSize(width, height);
        assert.ok(Number.isInteger(small.width) && Number.isInteger(small.height));
        assert.ok(small.width >= 1 && small.height >= 1);
        assert.ok(small.width <= width && small.height <= height, "never enlarged");
        assert.ok(Math.max(small.width, small.height) <= IMAGE_SMALL_LONG_PX);
        assert.ok(Math.min(small.width, small.height) <= IMAGE_SMALL_SHORT_PX);
        // Unchanged when it already fits, and otherwise one bound is met exactly.
        if (Math.min(width, height) <= IMAGE_SMALL_SHORT_PX && Math.max(width, height) <= IMAGE_SMALL_LONG_PX) assert.deepEqual(small, { width, height });
        else assert.ok(Math.min(small.width, small.height) === IMAGE_SMALL_SHORT_PX || Math.max(small.width, small.height) === IMAGE_SMALL_LONG_PX);
        // The scale is one, so each side is the other's at the picture's ratio, to a pixel's rounding, or 1 px.
        const scale = Math.max(small.width, small.height) / Math.max(width, height);
        assert.ok(Math.abs(small.width - width * scale) <= 1 && Math.abs(small.height - height * scale) <= 1);
      }),
      500,
    );
  });
});

/**
 * RaccoonVTT's `cropSourceRect()` as it stands at commit 282963d130ec in
 * `client/lib/tokenView.ts`, with its zoom, so the copy is held to it at
 * zoom 1.
 */
function raccoonVttCropSourceRect(image: { width: number; height: number }, crop: { cx: number; cy: number; zoom: number } | undefined, aspect = 1): { x: number; y: number; width: number; height: number } {
  const zoom = Math.min(20, Math.max(1, Number.isFinite(crop?.zoom) ? crop!.zoom : 1));
  let width = Math.min(image.width, image.height * aspect);
  let height = width / aspect;
  width /= zoom;
  height /= zoom;
  const cx = (Number.isFinite(crop?.cx) ? crop!.cx : 0.5) * image.width;
  const cy = (Number.isFinite(crop?.cy) ? crop!.cy : 0.5) * image.height;
  const x = Math.min(image.width - width, Math.max(0, cx - width / 2));
  const y = Math.min(image.height - height, Math.max(0, cy - height / 2));
  return { x, y, width, height };
}

/**
 * The part of a picture a browser shows in a frame `frameWidth` wide at
 * `aspect` with `object-fit: cover` and `object-position` at `position`,
 * by CSS's own rule: the picture scaled to cover the frame, then offset by
 * that share of what overflows. In the picture's pixels.
 */
function browserShows(image: { width: number; height: number }, frameWidth: number, aspect: number, position: { x: number; y: number }) {
  const frameHeight = frameWidth / aspect;
  const scale = Math.max(frameWidth / image.width, frameHeight / image.height);
  const left = (frameWidth - image.width * scale) * (position.x / 100);
  const top = (frameHeight - image.height * scale) * (position.y / 100);
  return { x: -left / scale, y: -top / scale, width: frameWidth / scale, height: frameHeight / scale, scale, left, top };
}

/** Where the point lands in a frame `frameWidth` wide, in the frame's CSS pixels. */
function lands(image: { width: number; height: number }, frameWidth: number, aspect: number, point: { x: number; y: number }) {
  const shown = browserShows(image, frameWidth, aspect, coverPosition(image, aspect, point));
  return { x: point.x * image.width * shown.scale + shown.left, y: point.y * image.height * shown.scale + shown.top };
}

const near = (a: number, b: number, why: string, within = 1e-6) => assert.ok(Math.abs(a - b) <= within, `${why}: ${a} is not ${b}`);

describe("where a frame draws a cover", () => {
  const side = fc.integer({ min: 1, max: IMAGE_FULL_PX });
  const fraction = fc.double({ min: 0, max: 1, noNaN: true });
  const aspect = fc.oneof(fc.constantFrom(1, 3, 4, 1 / 3), fc.double({ min: 0.2, max: 8, noNaN: true }));

  test("the copy of cropSourceRect() is RaccoonVTT's at zoom 1, for any picture, frame and point", () => {
    holds(
      fc.property(side, side, fraction, fraction, aspect, (width, height, cx, cy, a) => {
        assert.deepEqual(cropSourceRect({ width, height }, { cx, cy }, a), raccoonVttCropSourceRect({ width, height }, { cx, cy, zoom: 1 }, a));
      }),
      500,
    );
    assert.deepEqual(cropSourceRect({ width: 400, height: 200 }, undefined), raccoonVttCropSourceRect({ width: 400, height: 200 }, undefined), "no point is the middle");
    assert.deepEqual(cropSourceRect({ width: 400, height: 200 }, { cx: Number.NaN, cy: 0.2 }), raccoonVttCropSourceRect({ width: 400, height: 200 }, { cx: Number.NaN, cy: 0.2, zoom: 1 }));
  });

  test("coverPosition() makes the browser show exactly cropSourceRect()'s region at zoom 1, whatever the frame's width", () => {
    holds(
      fc.property(side, side, fraction, fraction, aspect, fc.integer({ min: 16, max: 1_600 }), (width, height, x, y, a, frameWidth) => {
        const image = { width, height };
        const position = coverPosition(image, a, { x, y });
        assert.ok(position.x >= 0 && position.x <= 100 && position.y >= 0 && position.y <= 100, "a percentage");
        const want = cropSourceRect(image, { cx: x, cy: y }, a);
        const got = browserShows(image, frameWidth, a, position);
        // To a thousandth of a pixel of the picture, since floats round.
        const within = 1e-3 * Math.max(1, width, height);
        near(got.width, want.width, "the region's width", within);
        near(got.height, want.height, "the region's height", within);
        near(got.x, want.x, "the region's left", within);
        near(got.y, want.y, "the region's top", within);
      }),
      1_000,
    );
  });

  test("a 2,048 × 512 picture with its point at (0.1, 0.1) lands at (16, 4) in a 40 px frame, inside the circle, where object-position: 10% 10% put it outside", () => {
    const image = { width: 2_048, height: 512 };
    const at = lands(image, 40, 1, { x: 0.1, y: 0.1 });
    near(at.x, 16, "across", 1e-9);
    near(at.y, 4, "down", 1e-9);
    assert.ok(Math.hypot(at.x - 20, at.y - 20) < 20, "inside a round portrait's circle");
    const naive = browserShows(image, 40, 1, { x: 10, y: 10 });
    const before = { x: 0.1 * image.width * naive.scale + naive.left, y: 0.1 * image.height * naive.scale + naive.top };
    near(before.x, 4, "the old rule's across", 1e-9);
    near(before.y, 4, "the old rule's down", 1e-9);
    assert.ok(Math.hypot(before.x - 20, before.y - 20) > 20, "outside the circle");
    const corner = lands(image, 40, 1, { x: 0.02, y: 0.02 });
    near(corner.x, 3.2, "a point very near the corner still sits near it", 1e-9);
    near(corner.y, 0.8, "and on the axis that cannot move it stays where it is", 1e-9);
  });

  test("a point at each corner pins the picture to that corner, and the middle centers it", () => {
    const image = { width: 1_000, height: 400 };
    // At 1 and 1:3 the 5:2 picture is wider than the frame and moves across alone, and at 4:1 it is taller and moves down alone.
    for (const a of [1, 4, 1 / 3]) {
      const at = (x: number, y: number) => (a === 4 ? { x: 50, y } : { x, y: 50 });
      assert.deepEqual(coverPosition(image, a, { x: 0, y: 0 }), at(0, 0), `top left at ${a}`);
      assert.deepEqual(coverPosition(image, a, { x: 1, y: 1 }), at(100, 100), `bottom right at ${a}`);
      assert.deepEqual(coverPosition(image, a, { x: 0, y: 1 }), at(0, 100), `bottom left at ${a}`);
      assert.deepEqual(coverPosition(image, a, { x: 1, y: 0 }), at(100, 0), `top right at ${a}`);
      assert.deepEqual(coverPosition(image, a, { x: 0.5, y: 0.5 }), { x: 50, y: 50 }, `the middle at ${a}`);
    }
    assert.deepEqual(coverPosition({ width: 900, height: 900 }, 3, { x: 1, y: 1 }), { x: 50, y: 100 }, "a square in a banner");
  });

  test("a picture wider than the frame moves across alone, a taller one down alone, and one of the frame's shape not at all", () => {
    const wide = coverPosition({ width: 2_000, height: 500 }, 1, { x: 0.3, y: 0.9 });
    assert.equal(wide.y, 50, "a wide picture fills the frame's height, so it cannot move down");
    near(wide.x, ((0.3 * 2_000 - 250) / 1_500) * 100, "and centers the point across");
    const tall = coverPosition({ width: 300, height: 900 }, 1, { x: 0.9, y: 0.4 });
    assert.equal(tall.x, 50, "a tall picture fills the frame's width");
    near(tall.y, ((0.4 * 900 - 150) / 600) * 100, "and centers the point down");
    assert.deepEqual(coverPosition({ width: 800, height: 200 }, 4, { x: 0.1, y: 0.9 }), { x: 50, y: 50 }, "a 4:1 picture in a 4:1 banner shows whole");
    assert.deepEqual(coverPosition({ width: 1_024, height: 768 }, 4 / 3, { x: 0.9, y: 0.1 }), { x: 50, y: 50 }, "and a 4:3 one in a 4:3 frame, whatever rounding leaves");
  });
});
