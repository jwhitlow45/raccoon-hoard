import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { describe, test } from "node:test";
import { EASY_READ_FILES } from "./easyReadFont.ts";
import { INTER_FAMILY, INTER_FILES, INTER_UNICODE_RANGE, INTER_VERSION } from "./interFont.ts";
import { font } from "./theme.ts";

/** Copied from raccoon-vtt's client/lib/interFont.test.ts at commit d2768be0, with CREDITS.md in place of its About page. */

const root = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

/** Each @font-face rule in globals.css, as its descriptors. */
function fontFaces(css: string): Record<string, string>[] {
  return [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) =>
    Object.fromEntries(
      m[1]!
        .split(";")
        .map((d) => d.trim())
        .filter(Boolean)
        .map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim()]),
    ),
  );
}

describe("the interface font", () => {
  const faces = fontFaces(read("client/globals.css")).filter((f) => f["font-family"] === INTER_FAMILY);

  test("globals.css has a roman and an italic face of Inter, each the subset the files keep, swapping in when it loads", () => {
    assert.deepEqual(faces.map((f) => f["font-style"]).sort(), ["italic", "normal"]);
    for (const face of faces) {
      const file = face["font-style"] === "italic" ? INTER_FILES.italic : INTER_FILES.roman;
      assert.equal(face["font-family"], INTER_FAMILY);
      assert.equal(face["font-weight"], "100 900");
      assert.equal(face["font-display"], "swap");
      assert.equal(face.src, `url("${file}") format("woff2")`);
      assert.equal(face["unicode-range"], INTER_UNICODE_RANGE.join(", "));
    }
  });

  test("each file is named for its hash, since browsers keep it for good, and no other font ships but the easy-read one", () => {
    for (const file of Object.values(INTER_FILES)) {
      const hash = createHash("sha256").update(readFileSync(new URL(`public${file}`, root))).digest("hex");
      assert.ok(file.endsWith(`-${hash.slice(0, 8)}.woff2`), `${file} holds ${hash.slice(0, 8)}`);
    }
    const shipped = readdirSync(new URL("public/fonts/", root)).filter((name) => name.endsWith(".woff2"));
    assert.deepEqual(shipped.map((name) => `/fonts/${name}`).sort(), [...Object.values(INTER_FILES), ...Object.values(EASY_READ_FILES)].sort());
  });

  test("both files ship in public/, each within its 120 KB budget, with Inter's license beside them", () => {
    for (const file of Object.values(INTER_FILES)) {
      const size = statSync(new URL(`public${file}`, root)).size;
      assert.ok(size <= 120 * 1024, `${file} is ${size} bytes`);
    }
    assert.match(read("public/fonts/Inter-LICENSE.txt"), /SIL Open Font License, Version 1\.1/);
  });

  test("index.html preloads the roman file with crossorigin, so the preload is the copy the page uses", () => {
    const preloads = [...read("client/index.html").matchAll(/<link rel="preload"[^>]*>/g)].map((m) => m[0]);
    assert.equal(preloads.length, 1);
    assert.match(preloads[0]!, new RegExp(`href="${INTER_FILES.roman}"`));
    assert.match(preloads[0]!, /as="font"/);
    assert.match(preloads[0]!, /type="font\/woff2"/);
    assert.match(preloads[0]!, /\scrossorigin[\s/>]/);
  });

  test("CREDITS.md credits the release the files come from, file by file, with the license text", () => {
    const credits = read("CREDITS.md");
    const section = credits.slice(credits.indexOf("## Interface font"));
    assert.ok(section.startsWith("## Interface font"), "CREDITS.md has an Interface font section");
    assert.match(section, new RegExp(`release ${INTER_VERSION.replace(".", "\\.")}`));
    assert.match(section, /SIL OPEN FONT LICENSE Version 1\.1/);
    for (const file of [...Object.values(INTER_FILES), "/fonts/Inter-LICENSE.txt"]) assert.ok(section.includes(`\`public${file}\``), file);
  });

  test("the page and the theme name Inter first, with the system fonts after it for anything it lacks", () => {
    assert.ok(font.body.startsWith(`${INTER_FAMILY}, system-ui,`), font.body);
    assert.match(read("client/globals.css"), new RegExp(`font-family: ${font.body.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")};`));
  });

  test("buttons and form fields take the page's family over the browser's control font, and only the family", () => {
    const css = read("client/globals.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
      selectors: m[1]!.split(",").map((s) => s.trim()),
      declarations: m[2]!
        .split(";")
        .map((d) => d.trim())
        .filter(Boolean),
    }));
    const controls = rules.find((r) => ["button", "input", "select", "textarea"].every((tag) => r.selectors.includes(tag)));
    assert.ok(controls, "no rule in globals.css names button, input, select and textarea");
    assert.ok(controls.declarations.includes("font-family: inherit"), controls.declarations.join("; "));
    assert.ok(!controls.declarations.some((d) => /^font(-size)?\s*:/.test(d)), "each control keeps its own size, such as the 16 px inputs on phones");
  });
});
