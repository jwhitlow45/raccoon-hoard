import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { z } from "zod";
import { assetImage, boxEdge, iconImage, iconKey, imageRef, modelRef } from "./image.ts";
import { ICON_KEY_RE, MODEL_SHAPE } from "./imageBounds.ts";

const ok = (schema: z.ZodType, value: unknown) => assert.equal(schema.safeParse(value).success, true, `takes ${JSON.stringify(value)}`);
const refused = (schema: z.ZodType, value: unknown) => assert.equal(schema.safeParse(value).success, false, `refuses ${JSON.stringify(value)}`);

const box = [10, 20, 90, 80];
const model = { assetId: "sheet-1", side: 1, anchorY: 0.9, boxes: Array.from({ length: 8 }, () => box) };
const asset = { assetId: "asset-1", crop: { cx: 0, cy: 0, zoom: 1 } };
const icon = { icon: "lorc/goblin-head", color: "#336699" };

describe("the model frame's stored shape", () => {
  test("is RaccoonVTT's four model keys", () => {
    assert.deepEqual({ ...MODEL_SHAPE }, { frames: 8, minSide: 0.25, maxSide: 4, boxMax: 100 });
  });

  test("a box edge is a whole hundredth from 0 to boxMax", () => {
    ok(boxEdge, 0);
    ok(boxEdge, 100);
    refused(boxEdge, -1);
    refused(boxEdge, 101);
    refused(boxEdge, 50.5);
  });
});

describe("modelRef", () => {
  test("takes a whole model", () => ok(modelRef, model));

  test("a frame's side runs from minSide to maxSide", () => {
    ok(modelRef, { ...model, side: 0.25 });
    ok(modelRef, { ...model, side: 4 });
    refused(modelRef, { ...model, side: 0.249 });
    refused(modelRef, { ...model, side: 4.001 });
  });

  test("the anchor runs from 0 to 1", () => {
    ok(modelRef, { ...model, anchorY: 0 });
    ok(modelRef, { ...model, anchorY: 1 });
    refused(modelRef, { ...model, anchorY: -0.01 });
    refused(modelRef, { ...model, anchorY: 1.01 });
  });

  test("holds exactly 8 boxes, each with its corners in order", () => {
    refused(modelRef, { ...model, boxes: model.boxes.slice(1) });
    refused(modelRef, { ...model, boxes: [...model.boxes, box] });
    refused(modelRef, { ...model, boxes: [[50, 20, 50, 80], ...model.boxes.slice(1)] });
    refused(modelRef, { ...model, boxes: [[10, 80, 90, 20], ...model.boxes.slice(1)] });
  });

  test("is strict", () => refused(modelRef, { ...model, extra: 1 }));
});

describe("an image's asset id", () => {
  test("holds 1 to 64 characters, at the top and in a model", () => {
    for (const assetId of ["a", "a".repeat(64)]) {
      ok(assetImage, { ...asset, assetId });
      ok(assetImage, { ...asset, model: { ...model, assetId } });
    }
    for (const assetId of ["", "a".repeat(65)]) {
      refused(assetImage, { ...asset, assetId });
      refused(assetImage, { ...asset, model: { ...model, assetId } });
    }
  });

  test("counts an astral character as one, as zod 4.6.7 counts code points", () => {
    ok(assetImage, { ...asset, assetId: "\u{1F99D}".repeat(64) });
    ok(assetImage, { ...asset, model: { ...model, assetId: "\u{1F99D}".repeat(64) } });
    refused(assetImage, { ...asset, assetId: "\u{1F99D}".repeat(65) });
    refused(assetImage, { ...asset, model: { ...model, assetId: "\u{1F99D}".repeat(65) } });
  });

  test("refuses a lone surrogate and U+0000, at the top and in a model", () => {
    for (const assetId of ["a\ud800", "\udc00b", "a\u0000b"]) {
      refused(assetImage, { ...asset, assetId });
      refused(assetImage, { ...asset, model: { ...model, assetId } });
      refused(imageRef, { ...asset, assetId });
      refused(imageRef, { ...icon, model: { ...model, assetId } });
    }
  });

  test("takes every other character, since a stored id may hold one", () => {
    for (const assetId of ["a\u0001b", "a\nb", "😀"]) {
      ok(assetImage, { ...asset, assetId });
      ok(assetImage, { ...asset, model: { ...model, assetId } });
    }
  });
});

describe("assetImage", () => {
  test("the crop's center runs from -1 to 1 and its zoom from 0.1 to 10", () => {
    for (const crop of [{ cx: -1, cy: 1, zoom: 0.1 }, { cx: 1, cy: -1, zoom: 10 }]) ok(assetImage, { ...asset, crop });
    for (const crop of [{ cx: -1.01, cy: 0, zoom: 1 }, { cx: 0, cy: 1.01, zoom: 1 }, { cx: 0, cy: 0, zoom: 0.09 }, { cx: 0, cy: 0, zoom: 10.01 }]) {
      refused(assetImage, { ...asset, crop });
    }
  });

  test("is strict, the crop too", () => {
    refused(assetImage, { ...asset, extra: 1 });
    refused(assetImage, { ...asset, crop: { ...asset.crop, extra: 1 } });
  });
});

describe("iconKey and iconImage", () => {
  test("a key is two slugs of up to 40 and 60 characters", () => {
    ok(iconKey, `${"a".repeat(40)}/${"b".repeat(60)}`);
    refused(iconKey, `${"a".repeat(41)}/b`);
    refused(iconKey, `a/${"b".repeat(61)}`);
    for (const key of ["a/", "/b", "a/b/c", "../b", "A/b", "a b/c", "a\\b"]) refused(iconKey, key);
    assert.equal(ICON_KEY_RE.test("lorc/goblin-head"), true);
  });

  test("the disk's color is six or eight hex digits", () => {
    ok(iconImage, icon);
    ok(iconImage, { ...icon, color: "#336699cc" });
    refused(iconImage, { ...icon, color: "#3369" });
    refused(iconImage, { ...icon, color: "#336699c" });
    refused(iconImage, { ...icon, color: "336699" });
  });

  test("may carry a model, and is strict", () => {
    ok(iconImage, { ...icon, model });
    refused(iconImage, { ...icon, extra: 1 });
  });
});

describe("imageRef", () => {
  test("is an upload or an icon, never both or neither", () => {
    ok(imageRef, asset);
    ok(imageRef, icon);
    ok(imageRef, { ...asset, model });
    refused(imageRef, { ...asset, ...icon });
    refused(imageRef, {});
  });
});
