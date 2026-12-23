import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { HOME, PAGE_TYPES } from "./sections.ts";
import { audience, color, lineHeight } from "./theme.ts";

/** WCAG 2's contrast ratio between two #rrggbb colors. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const GROUNDS = { bg: color.bg, surface: color.surface, surfaceRaised: color.surfaceRaised };

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

/**
 * The color token Field.tsx's fieldStyle names for a field's outline or
 * fill. Node cannot load a .tsx file, so this reads its source, which keeps
 * a switch back to a decorative token from passing on the tokens alone.
 */
function fieldColor(property: "border" | "background"): string {
  const source = read("../components/Field.tsx");
  const style = source.slice(source.indexOf("export const fieldStyle"));
  const name = style.match(property === "border" ? /borderColor: color\.(\w+)/ : /background: color\.(\w+)/)?.[1];
  assert.ok(name && name in color, `fieldStyle's ${property} is a theme color`);
  return color[name as keyof typeof color];
}

describe("the theme's contrast (WCAG 2.2 AA)", () => {
  test("text, muted text and links read at 4.5:1 on every ground", () => {
    for (const [name, ground] of Object.entries(GROUNDS)) {
      for (const [fg, value] of Object.entries({ text: color.text, textMuted: color.textMuted, link: color.link })) {
        assert.ok(contrast(value, ground) >= 4.5, `${fg} on ${name}: ${contrast(value, ground).toFixed(2)}`);
      }
    }
  });

  test("red words, a field's error among them, read at 4.5:1 on every ground", () => {
    for (const [name, ground] of Object.entries(GROUNDS)) assert.ok(contrast(color.dangerText, ground) >= 4.5, `dangerText on ${name}: ${contrast(color.dangerText, ground).toFixed(2)}`);
  });

  test("a destructive button's red label reads at 4.5:1 on its armed tint, over every ground", () => {
    const [r, g, b, a] = color.dangerTint.match(/[\d.]+/g)!.map(Number) as [number, number, number, number];
    const over = (ground: string) =>
      `#${[r, g, b]
        .map((c, i) => Math.round(c * a + Number.parseInt(ground.slice(1 + 2 * i, 3 + 2 * i), 16) * (1 - a)))
        .map((c) => c.toString(16).padStart(2, "0"))
        .join("")}`;
    for (const [name, ground] of Object.entries(GROUNDS)) assert.ok(contrast(color.dangerText, over(ground)) >= 4.5, `dangerText on the tint over ${name}: ${contrast(color.dangerText, over(ground)).toFixed(2)}`);
  });

  test("ink reads on crest yellow, the primary button", () => {
    assert.ok(contrast(color.ink, color.crest) >= 4.5);
  });

  test("each audience's words read on its own fill", () => {
    for (const [name, look] of Object.entries(audience)) assert.ok(contrast(look.text, look.fill) >= 4.5, `${name}: ${contrast(look.text, look.fill).toFixed(2)}`);
  });

  test("each type's mark stands out from the index's ground at 3:1, and no two types share one", () => {
    for (const section of [HOME, ...PAGE_TYPES]) {
      for (const [name, ground] of Object.entries(GROUNDS)) assert.ok(contrast(section.mark, ground) >= 3, `${section.label} on ${name}: ${contrast(section.mark, ground).toFixed(2)}`);
    }
    const marks = PAGE_TYPES.map((s) => s.mark);
    assert.equal(new Set(marks).size, marks.length);
  });

  test("a field's outline stands out at 3:1 from the page, a card and a raised card (WCAG 1.4.11)", () => {
    const outline = fieldColor("border");
    for (const [name, ground] of Object.entries(GROUNDS)) assert.ok(contrast(outline, ground) >= 3, `field outline on ${name}: ${contrast(outline, ground).toFixed(2)}`);
  });

  test("a field's placeholder reads at 4.5:1 on the field's own fill", () => {
    const placeholder = read("../globals.css").match(/::placeholder \{\s*color: (#[0-9a-f]{6});/i)?.[1];
    assert.ok(placeholder, "globals.css colors ::placeholder as #rrggbb");
    const fill = fieldColor("background");
    assert.ok(contrast(placeholder, fill) >= 4.5, `placeholder on the field: ${contrast(placeholder, fill).toFixed(2)}`);
  });
});

test("a line that sets no height of its own is as tall as the theme says", () => {
  assert.match(read("../globals.css"), new RegExp(`\\n  line-height: ${lineHeight}px;\\n`));
});
