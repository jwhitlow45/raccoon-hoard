import assert from "node:assert/strict";
import { describe, test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { IMAGE_FULL_PX, IMAGE_SIZES, IMAGE_SMALL_LONG_PX, IMAGE_SMALL_SHORT_PX, smallSize } from "./images.ts";

/* The small file's size (docs/design/m4b-covers.md, section 1, section 12's The small file row, FABLE-13). */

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
