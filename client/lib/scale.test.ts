import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { LOOK_SCALES } from "#shared/accounts.ts";
import { applyLook } from "./look.ts";
import { inLayout, layoutBox, layoutEdges, layoutFrom, safeArea, screenHeight, screenWidth, steadyHeight } from "./scale.ts";
import { besideLetters, fieldLetters, FLOOR_PROPERTY } from "./theme.ts";

/** Laying out inside a scaled root (docs/design/m6-players.md, section 5.12). */

test("what the browser measures divides by the scale, and at 100% stays as it is", () => {
  const rect = { top: 130, left: 26, right: 156, bottom: 182, width: 130, height: 52 };
  applyLook({ scale: 100, easyFont: false });
  assert.deepEqual(layoutBox(rect), rect);
  applyLook({ scale: 130, easyFont: false });
  assert.deepEqual(layoutBox(rect), { top: 100, left: 20, right: 120, bottom: 140, width: 100, height: 40 });
  assert.deepEqual(layoutEdges(rect), { top: 100, left: 20, bottom: 140 });
  assert.equal(inLayout(320), 320 / 1.3);
  applyLook({ scale: 100, easyFont: false });
});

test("a layout's width is a window as much wider as the scale", () => {
  assert.deepEqual(LOOK_SCALES.map((scale) => layoutFrom(640, scale / 100)), ["(width >= 544px)", "(width >= 640px)", "(width >= 736px)", "(width >= 832px)"]);
  assert.deepEqual(LOOK_SCALES.map((scale) => layoutFrom(1024, scale / 100)), ["(width >= 870.4px)", "(width >= 1024px)", "(width >= 1177.6px)", "(width >= 1331.2px)"]);
});

test("a share of the window and a safe area divide by the scale in CSS, so they draw as asked at every size", () => {
  assert.equal(screenWidth(88), "calc(88vw / var(--hoard-ui, 1))");
  assert.equal(screenHeight(100), "calc(100dvh / var(--hoard-ui, 1))");
  assert.equal(steadyHeight(45), "calc(45vh / var(--hoard-ui, 1))");
  assert.equal(safeArea("bottom"), "calc(env(safe-area-inset-bottom, 0px) / var(--hoard-ui, 1))");
});

test("a field's letters draw at 16 px or more at every size where a finger may tap, and as large as the rest elsewhere", () => {
  assert.equal(fieldLetters, "max(16px, calc(var(--hoard-field-floor, 0px) / var(--hoard-ui, 1)))");
  assert.equal(besideLetters(24), "max(24px, calc(var(--hoard-field-floor, 0px) * 1.5 / var(--hoard-ui, 1)))");
  const css = readFileSync(path.join(CLIENT, "globals.css"), "utf8");
  const [, media, floor] = new RegExp(`@media \\(([^)]+)\\) \\{\\s*:root \\{\\s*${FLOOR_PROPERTY}: ([\\d.]+)px;`).exec(css) ?? [];
  assert.equal(media, "any-pointer: coarse", "a finger beside a trackpad counts too");
  assert.equal(css.split(`${FLOOR_PROPERTY}:`).length, 2, "and it is set nowhere else");
  // As a browser works it out, in single floats: divided for the style, multiplied by the zoom.
  for (const scale of LOOK_SCALES) assert.ok(Math.fround(Math.fround(Number(floor) / Math.fround(scale / 100)) * Math.fround(scale / 100)) >= 16.05, `${scale}%`);
});

const CLIENT = fileURLToPath(new URL("..", import.meta.url));

/**
 * What measures the window without the scale, and where each may stand
 * all the same: scale.ts, which divides by it, and the few whose number
 * never becomes a length inside the root.
 */
const RAW: ReadonlyArray<{ what: string; found: RegExp; but: Readonly<Record<string, string>> }> = [
  {
    what: "a share of the window as a CSS length",
    found: /(?:\d|\})[dsl]?v(?:w|h|min|max|i|b)\b/,
    but: { "lib/scale.ts": "divides them", "lib/imageAddress.ts": "an image's `sizes`, a hint for the browser's choice of file", "lib/coverView.ts": "an image's `sizes`" },
  },
  { what: "a safe area", found: /env\(/, but: { "lib/scale.ts": "divides them" } },
  { what: "the window's width in a media query", found: /\((?:width|height) [<>]=? ?(?:\d+(?:\.\d+)?px|\$\{)|\((?:min|max)-(?:width|height):/, but: { "lib/scale.ts": "scales them", "lib/imageAddress.ts": "an image's `sizes`", "lib/coverView.ts": "an image's `sizes`" } },
  {
    what: "the window's size",
    found: /\binner(?:Width|Height)\b/,
    but: { "lib/scale.ts": "divides them", "components/AccountMenu.tsx": "whether the width changed", "editor/FormattingBar.tsx": "the keyboard's height, which divides where it is drawn" },
  },
  { what: "a container's units, which Safari scales twice", found: /\bcontainerType\b|\d\s?cq(?:w|h|i|b|min|max)\b/, but: {} },
  { what: "a part of the app drawn outside its root", found: /createPortal\([\s\S]*?document\.body,?\s*\)/, but: { "components/AccountMenu.tsx": "in the root, and in the body only where there is none" } },
];

test("nothing in the app measures the window past the scale", () => {
  const files = readdirSync(CLIENT, { recursive: true, encoding: "utf8" }).filter((f) => /\.(?:tsx?|css)$/.test(f) && !f.includes(".test."));
  assert.ok(files.length > 100, "the scan found the client");
  const read = new Map(files.map((f) => [f.split(path.sep).join("/"), readFileSync(path.join(CLIENT, f), "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "")]));
  for (const { what, found, but } of RAW) {
    const holding = [...read].filter(([, source]) => found.test(source)).map(([file]) => file);
    assert.deepEqual(holding.sort(), Object.keys(but).sort(), what);
  }
});
