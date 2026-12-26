import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { LOOK_SCALES } from "#shared/accounts.ts";
import { applyLook } from "./look.ts";
import { inLayout, layoutBox, layoutEdges, layoutFrom, safeArea, screenHeight, screenWidth, steadyHeight } from "./scale.ts";
import { fieldLetters, FLOOR_PROPERTY } from "./theme.ts";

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
  const css = readFileSync(path.join(CLIENT, "globals.css"), "utf8");
  const [, media, floor] = new RegExp(`@media \\(([^)]+)\\) \\{\\s*:root \\{\\s*${FLOOR_PROPERTY}: ([\\d.]+)px;`).exec(css) ?? [];
  assert.equal(media, "any-pointer: coarse", "a finger beside a trackpad counts too");
  assert.equal(css.split(`${FLOOR_PROPERTY}:`).length, 2, "and it is set nowhere else");
  // As a browser works it out, in single floats: divided for the style, multiplied by the zoom.
  for (const scale of LOOK_SCALES) assert.ok(Math.fround(Math.fround(Number(floor) / Math.fround(scale / 100)) * Math.fround(scale / 100)) >= 16.05, `${scale}%`);
});

const CLIENT = fileURLToPath(new URL("..", import.meta.url));

/** The names the browser and the editor's libraries measure by in the screen's pixels: an element's or a line's rectangle, the pointer, and the window. */
const MEASURED = /\bgetBoundingClientRect\b|\bgetClientRects\b|\b(?:boundingC|c)lientRect\b|\bcoordsAtPos\b|\b(?:client|page|offset|screen)[XY]\b|\bvisualViewport\b|\bdocumentElement\.client(?:Width|Height)\b/;

/**
 * What measures the window, the pointer or a rectangle without the scale:
 * by CSS, by the window's size, or by an element's own.
 */
const RAW: ReadonlyArray<{ what: string; found: RegExp }> = [
  { what: "a share of the window as a CSS length", found: /(?:\d|\})[dsl]?v(?:w|h|min|max|i|b)\b/ },
  { what: "a safe area", found: /env\(/ },
  { what: "the window's width in a media query", found: /\((?:width|height) [<>]=? ?(?:\d+(?:\.\d+)?px|\$\{)|\((?:min|max)-(?:width|height):/ },
  { what: "the window's size", found: /\binner(?:Width|Height)\b/ },
  { what: "a rectangle, the pointer's place or the window's size in the screen's pixels", found: MEASURED },
  { what: "a container's units, which Safari scales twice", found: /\bcontainerType\b|\d\s?cq(?:w|h|i|b|min|max)\b/ },
  { what: "a part of the app drawn outside its root", found: /createPortal\([\s\S]*?document\.body,?\s*\)/ },
];

/**
 * Each use that may stand all the same, by its file and its own words: what
 * divides by the scale there and then, and the few whose number never
 * becomes a length inside the root. An entry allows one use, so a second in
 * the same words needs one of its own, and one whose use is gone allows
 * nothing.
 */
const MAY: Readonly<Record<string, ReadonlyArray<{ why: string; uses: readonly string[] }>>> = {
  "lib/scale.ts": [
    {
      why: "divides them",
      uses: ["{ width: inLayout(innerWidth), height: inLayout(innerHeight) }", "const seen = window.visualViewport;", "inLayout(seen?.height ?? innerHeight)", "calc(${percent}vw / var(", "calc(${percent}dvh / var(", "calc(${percent}vh / var(", "calc(env(safe-area-inset-${side}, 0px) / var("],
    },
    { why: "scales it", uses: ["(width >= ${Math.round(px * scale * 100) / 100}px)"] },
    { why: "hears it and reads nothing", uses: ["[window.visualViewport, \"resize\"]", "[window.visualViewport, \"scroll\"]"] },
  ],
  "lib/look.ts": [{ why: "measures whether this browser scales at all", uses: ["probe.getBoundingClientRect().width"] }],
  "lib/imageAddress.ts": [{ why: "an image's `sizes`, a hint for the browser's choice of file", uses: ["`(max-width: 800px) 100vw, ${"] }],
  "lib/coverView.ts": [
    {
      why: "an image's `sizes`",
      uses: [
        "`(max-width: 639px) calc((100vw - 32px) * ${k}), (max-width: 1023px) calc((100vw - 328px) * ${k}), (max-width: ${layout.textWidth + 639}px) calc((100vw - 640px) * ${k}), ${",
        "`(max-width: ${COVER_WIDE_FROM - 1}px) ${",
        "`(max-width: 1023px) calc(100vw - 32px), ${",
        "`(max-width: ${natural + 31}px) calc(100vw - 32px)`",
        "`${narrow}, (max-width: 1023px) ${",
      ],
    },
  ],
  "turnstileFrame.ts": [{ why: "the check's own frame, which the page around it scales", uses: ["widgetSize(document.documentElement.clientWidth)"] }],
  "components/AccountMenu.tsx": [
    { why: "divided as it is placed", uses: ["const box = button.current?.getBoundingClientRect();", "inLayout(document.documentElement.clientWidth - box.right)"] },
    { why: "whether the width changed", uses: ["let width = window.innerWidth;", "if (window.innerWidth === width) return;", "width = window.innerWidth;"] },
    { why: "in the root, and in the body only where there is none", uses: ["document.getElementById(\"root\") ?? document.body,"] },
  ],
  "components/AskStep.tsx": [{ why: "divided there", uses: ["const seen = window.visualViewport;", "inLayout(seen?.height ?? window.innerHeight)", "inLayout(document.documentElement.scrollHeight - window.innerHeight - window.scrollY)"] }],
  "components/doubleTap.ts": [{ why: "how far apart a finger's two taps land, which is no farther where the page is drawn larger", uses: ["{ x: e.clientX, y: e.clientY }"] }],
  "components/rowsInPlace.ts": [{ why: "divided there", uses: ["[inLayout(e.clientX), inLayout(e.clientY)]"] }],
  "components/CoverSheet.tsx": [
    {
      why: "whether a press landed on the backdrop, all of it on the screen",
      uses: ["clientX: number; clientY: number", "const box = e.currentTarget.getBoundingClientRect();", "e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom"],
    },
    { why: "a point as a share of the picture", uses: ["const box = drawn.current?.getBoundingClientRect();", "pressedPoint(box, { x: e.clientX, y: e.clientY }, picked)"] },
  ],
  "components/LookSettings.tsx": [{ why: "how far the page scrolls, which the window counts", uses: ["window.scrollBy(0, control.getBoundingClientRect().top - top)", "top: control.getBoundingClientRect().top"] }],
  "components/MenuSheet.tsx": [
    {
      why: "a pull, and its share of the sheet",
      uses: ["pullCloses(p.dx, e.timeStamp - p.at, e.currentTarget.getBoundingClientRect().width)", "x: e.clientX, y: e.clientY", "const dx = e.clientX - p.x;", "swipeIntent(dx, e.clientY - p.y)", "pullOffset(dx) / dialog.getBoundingClientRect().width"],
    },
  ],
  "editor/AddImage.tsx": [
    { why: "whether a press landed on the backdrop, all of it on the screen", uses: ["const box = e.currentTarget.getBoundingClientRect();", "e.clientY < box.top || e.clientY > box.bottom || e.clientX < box.left || e.clientX > box.right"] },
  ],
  "editor/FormattingBar.tsx": [
    {
      why: "the keyboard's height and what it leaves in view, which divide where they are drawn",
      uses: [
        "typeof visualViewport === \"undefined\" ? null : visualViewport",
        "typeof visualViewport === \"undefined\" ? null : visualViewport",
        "typeof visualViewport === \"undefined\" ? null : visualViewport",
        "const vv = visualViewport;",
        "Math.round(innerHeight - (vv.height + vv.offsetTop))",
        "Math.round(innerHeight - vv.height)",
        "Math.floor(vv?.height ?? innerHeight)",
      ],
    },
    { why: "what it covers, as the editor counts it, and how far the page scrolls", uses: ["const height = el.getBoundingClientRect().height;", "hangs.current?.getBoundingClientRect().height", "editor.view.dom.getBoundingClientRect().top"] },
  ],
  "editor/pageLinks.ts": [
    { why: "where the menu of pages opens, which divides as it is placed", uses: ["line: () => props.clientRect?.() ?? null"] },
    {
      why: "the link's edges, which the preview's card divides as it is placed",
      uses: ["const at = () => element.getBoundingClientRect();", "previews.enter(pageId, link.getBoundingClientRect())", "previews.enter(pageId, link.getBoundingClientRect(), true)"],
    },
  ],
  "editor/useClickBelow.ts": [
    {
      why: "whether a click landed under the text, all of it on the screen",
      uses: ["const box = text.getBoundingClientRect();", "return e.clientY > box.bottom && e.clientX >= box.left && e.clientX <= box.right;"],
    },
  ],
  "editor/slash.ts": [{ why: "where the menu of blocks opens, which divides as it is placed", uses: ["line: () => props.clientRect?.() ?? null"] }],
  "editor/plugins.ts": [
    { why: "the editor finds what is there on the screen", uses: ["view.posAtCoords({ left: event.clientX, top: event.clientY })", "view.posAtCoords({ left: event.clientX, top: event.clientY })"] },
  ],
};

/** The uses in one file's code that nothing allows, each with its line. A comment's words don't count, nor does a rectangle handed straight to `layoutBox()`. */
function pastTheScale(file: string, source: string): string[] {
  let code = source.replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, "").replace(/\blayoutBox\([\w.]+\.getBoundingClientRect\(\)\)/g, "");
  for (const use of (MAY[file] ?? []).flatMap((e) => e.uses)) code = code.replace(use, () => "");
  return RAW.flatMap(({ what, found }) =>
    Array.from(code.matchAll(new RegExp(found, "g")), (m) => {
      const line = code.slice(code.lastIndexOf("\n", m.index) + 1, code.indexOf("\n", m.index + m[0].length) >>> 0).trim();
      return `${file}: ${what}: ${line}`;
    }),
  );
}

test("nothing in the app measures the window, the pointer or a rectangle past the scale", () => {
  const files = readdirSync(CLIENT, { recursive: true, encoding: "utf8" }).filter((f) => /\.(?:tsx?|css)$/.test(f) && !f.includes(".test."));
  assert.ok(files.length > 100, "the scan found the client");
  assert.deepEqual(
    files.flatMap((f) => pastTheScale(f.split(path.sep).join("/"), readFileSync(path.join(CLIENT, f), "utf8"))),
    [],
  );
});

test("each name for a rectangle or the pointer's place is caught, and a layout's own numbers are not", () => {
  for (const use of [
    "el.getBoundingClientRect().top",
    "range.getClientRects()[0]",
    "props.clientRect?.()",
    "entry.boundingClientRect.width",
    "view.coordsAtPos(at).left",
    ...["client", "page", "offset", "screen"].flatMap((from) => [`e.${from}X`, `e.${from}Y`]),
    "visualViewport.height",
    "document.documentElement.clientWidth",
  ]) {
    assert.equal(pastTheScale("components/Home.tsx", `const at = ${use};\n`).length, 1, use);
  }
  assert.deepEqual(pastTheScale("components/Home.tsx", "const wide = el.clientWidth + el.offsetWidth + el.scrollTop;\n"), []);
});

test("an exception allows its one use, and neither a second beside it nor the same words elsewhere", () => {
  const use = "const box = e.currentTarget.getBoundingClientRect();";
  assert.deepEqual(pastTheScale("editor/AddImage.tsx", `${use}\n`), []);
  assert.equal(pastTheScale("editor/AddImage.tsx", `${use}\n${use}\n`).length, 1);
  assert.equal(pastTheScale("editor/AddImage.tsx", `${use}\nconst left = e.currentTarget.getBoundingClientRect().left;\n`).length, 1);
  assert.equal(pastTheScale("components/Home.tsx", `${use}\n`).length, 1);
  assert.deepEqual(pastTheScale("editor/AddImage.tsx", ""), [], "one that is gone fails nothing");
  assert.deepEqual(pastTheScale("components/Home.tsx", "const a = 1; // not visualViewport\n/* nor 100vw */\n"), [], "nor does a comment");
  assert.deepEqual(pastTheScale("components/Home.tsx", "const at = layoutBox(el.getBoundingClientRect());\n"), [], "nor what scale.ts divides");
});
