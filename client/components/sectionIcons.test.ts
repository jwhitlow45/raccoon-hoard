import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HOME, MEMBERS, PAGE_TYPES, SETTINGS, TRASH, WHO_KNOWS } from "../lib/sections.ts";
import { SECTION_SHAPES } from "./sectionIcons.ts";

/* The icons of the index's lines (docs/design/m3-pages.md, section 5.9, D-261225-40). */

const LINES = [HOME, ...PAGE_TYPES, MEMBERS, WHO_KNOWS, SETTINGS, TRASH];
const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

test("each page type and each of the campaign's own pages has an icon of its own", () => {
  assert.equal(PAGE_TYPES.length, 11);
  assert.deepEqual(LINES.map((line) => line.icon).sort(), Object.keys(SECTION_SHAPES).sort(), "every icon stands for one line, and every line has one");
  assert.equal(new Set(LINES.map((line) => JSON.stringify(SECTION_SHAPES[line.icon]))).size, LINES.length, "no two are drawn alike");
});

test("no icon of the index means something else in the app, but the bin", () => {
  const elsewhere = Array.from(read("./Icon.tsx").split("const PATHS")[1]!.matchAll(/^ {2}"?([a-z][a-z0-9-]*)"?: /gm), ([, name]) => name!);
  assert.ok(elsewhere.length > 30 && elsewhere.includes("book-open") && elsewhere.includes("user"), elsewhere.join(", "));
  assert.deepEqual(LINES.map((line) => line.icon as string).filter((icon) => elsewhere.includes(icon)), ["trash-2"]);
});

test("each icon of the index is credited by its name", () => {
  const icons = read("../../CREDITS.md").split("## Interface icons")[1]!.split("```")[0]!;
  assert.deepEqual(LINES.map((line) => line.icon).filter((icon) => !icons.includes(`\`${icon}\``)), []);
});
