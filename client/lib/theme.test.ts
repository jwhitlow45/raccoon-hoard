import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HOME, PAGE_TYPES } from "./sections.ts";
import { audience, color } from "./theme.ts";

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

describe("the theme's contrast (WCAG 2.2 AA)", () => {
  test("text, muted text and links read at 4.5:1 on every ground", () => {
    for (const [name, ground] of Object.entries(GROUNDS)) {
      for (const [fg, value] of Object.entries({ text: color.text, textMuted: color.textMuted, link: color.link })) {
        assert.ok(contrast(value, ground) >= 4.5, `${fg} on ${name}: ${contrast(value, ground).toFixed(2)}`);
      }
    }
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
});
