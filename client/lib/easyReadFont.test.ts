import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { describe, test } from "node:test";
import { EASY_READ_COMMIT, EASY_READ_FAMILY, EASY_READ_FILES, EASY_READ_LICENSE, EASY_READ_STACK, EASY_READ_WEIGHTS } from "./easyReadFont.ts";
import { INTER_UNICODE_RANGE } from "./interFont.ts";
import { EASY_FONT_ATTRIBUTE } from "./look.ts";
import { font } from "./theme.ts";

const root = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const css = read("client/globals.css").replace(/\/\*[\s\S]*?\*\//g, "");

describe("the easy-read font", () => {
  test("globals.css has a roman and an italic face of it, for the characters Inter's files keep and the weights its own have", () => {
    const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => m[1]!).filter((face) => face.includes(EASY_READ_FAMILY));
    assert.equal(faces.length, 2);
    for (const [style, file] of [["normal", EASY_READ_FILES.roman], ["italic", EASY_READ_FILES.italic]] as const) {
      const face = faces.find((f) => f.includes(`font-style: ${style};`));
      assert.ok(face, style);
      for (const line of [`font-family: "${EASY_READ_FAMILY}";`, `font-weight: ${EASY_READ_WEIGHTS};`, "font-display: swap;", `src: url("${file}") format("woff2");`, `unicode-range: ${INTER_UNICODE_RANGE.join(", ")};`]) assert.ok(face.includes(line), `${style}: ${line}`);
    }
  });

  test("the mark on the document swaps it in before Inter, and nothing else names it", () => {
    assert.ok(css.includes(`[${EASY_FONT_ATTRIBUTE}] body {\n  font-family: ${EASY_READ_STACK};\n}`));
    assert.equal(EASY_READ_STACK, `"${EASY_READ_FAMILY}", ${font.body}`);
    assert.equal(css.split(EASY_READ_FAMILY).length - 1, 3, "its two faces and the one rule");
  });

  test("each file ships named for its hash, within half of Inter's budget, and no page preloads it", () => {
    for (const file of Object.values(EASY_READ_FILES)) {
      const url = new URL(`public${file}`, root);
      const hash = createHash("sha256").update(readFileSync(url)).digest("hex");
      assert.ok(file.endsWith(`-${hash.slice(0, 8)}.woff2`), `${file} holds ${hash.slice(0, 8)}`);
      assert.ok(statSync(url).size <= 60 * 1024, `${file} is ${statSync(url).size} bytes`);
      assert.ok(!read("client/index.html").includes(file), file);
    }
  });

  test("CREDITS.md credits the commit the files come from, file by file, with the license that ships beside them, whole", () => {
    const credits = read("CREDITS.md");
    const start = credits.indexOf("## Easy-read font");
    assert.ok(start > 0, "CREDITS.md has an Easy-read font section");
    const section = credits.slice(start, credits.indexOf("\n## ", start));
    assert.ok(section.includes(`\`${EASY_READ_COMMIT}\``));
    for (const file of [...Object.values(EASY_READ_FILES), EASY_READ_LICENSE]) assert.ok(section.includes(`\`public${file}\``), file);
    const license = read(`public${EASY_READ_LICENSE}`);
    assert.match(license, /SIL Open Font License, Version 1\.1/);
    // The license lets a changed copy keep the font's name only while it reserves none.
    assert.match(license, /^Copyright .*atkinson-hyperlegible-next\)\s*$/m);
    assert.doesNotMatch(license.split("\n")[0]!, /Reserved Font Name/i);
    assert.ok(section.includes(license.trimEnd()));
  });
});
