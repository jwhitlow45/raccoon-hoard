// From raccoon-vtt d2768be0258d client/lib/theme.test.ts, its tests of the
// palettes and the accent. `contrast` and `mix` come from client/lib/accent.ts
// there, which stays in RaccoonVTT, so the few lines they need are copied
// here. Paths in its comments are RaccoonVTT's.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ACCENT, PALETTES, SCHEMES, tokens, type Palette, type Scheme } from "./theme.ts";

function channels(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** `a` moved a fraction `t` of the way to `b`, in sRGB. */
function mix(a: string, b: string, t: number): string {
  const ca = channels(a);
  const cb = channels(b);
  return `#${ca.map((v, i) => Math.round(v + ((cb[i] ?? 0) - v) * t).toString(16).padStart(2, "0")).join("")}`;
}

/** WCAG relative luminance. */
function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio, 1 to 21. */
function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** An rgba token laid over a solid ground, as the eye sees it. */
function over(ground: string, rgba: string): string {
  const m = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(rgba);
  assert.ok(m, rgba);
  const hex = `#${[m[1], m[2], m[3]].map((v) => Number(v).toString(16).padStart(2, "0")).join("")}`;
  return mix(ground, hex, Number(m[4]));
}

/**
 * The grounds words and outlines sit on. On a light page the turn's tint
 * over a surface or a raised surface is the worst of them (docs/design/
 * design-v1-light-theme.md 6.1). In dark the tint lies on the turn's row,
 * whose words are text and the turn's own cream, so the three surfaces
 * hold the rest.
 */
function grounds(scheme: Scheme): Record<string, string> {
  const p = PALETTES[scheme];
  const solid = { bg: p.bg, surface: p.surface, surfaceRaised: p.surfaceRaised };
  return scheme === "light" ? { ...solid, "turn tint on surface": over(p.surface, p.turnTint), "turn tint on raised": over(p.surfaceRaised, p.turnTint) } : solid;
}

/** Colors that are words somewhere, at 4.5:1, and colors that only outline or mark, at 3:1. Dark's ally blue rings tokens and is never words. */
const WORDS: Record<Scheme, (keyof Palette)[]> = {
  dark: ["text", "textMuted", "accentSoft", "dangerText", "success", "warning"],
  light: ["text", "textMuted", "accentSoft", "dangerText", "success", "warning", "ally"],
};
const MARKS: Record<Scheme, (keyof Palette)[]> = {
  dark: ["textDisabled", "controlBorder", "danger", "neutral", "hostile", "ally"],
  light: ["textDisabled", "controlBorder", "danger", "neutral", "hostile", "markRing"],
};

describe("the visual system's tokens", () => {
  for (const scheme of SCHEMES) {
    const p = PALETTES[scheme];
    for (const [name, ground] of Object.entries(grounds(scheme))) {
      test(`${scheme}: a disabled label reads at 3:1 on ${name}, and dimmer than muted text`, () => {
        const disabled = contrast(p.textDisabled, ground);
        assert.ok(disabled >= 3, `textDisabled on ${name}: ${disabled.toFixed(2)}`);
        assert.ok(disabled < contrast(p.textMuted, ground), `textDisabled must read dimmer than textMuted on ${name}`);
      });

      test(`${scheme}: words read at 4.5:1 and outlines at 3:1 on ${name}`, () => {
        for (const key of WORDS[scheme]) assert.ok(contrast(p[key], ground) >= 4.5, `${key} ${p[key]} on ${name}: ${contrast(p[key], ground).toFixed(2)}`);
        for (const key of MARKS[scheme]) assert.ok(contrast(p[key], ground) >= 3, `${key} ${p[key]} on ${name}: ${contrast(p[key], ground).toFixed(2)}`);
      });
    }

    test(`${scheme}: text reads on the warning and danger notice fills`, () => {
      for (const fill of [p.warningFill, p.dangerFill]) assert.ok(contrast(p.text, fill) >= 4.5, `text on ${fill}`);
    });
  }

  test("the two palettes hold the same colors", () => {
    assert.deepEqual(Object.keys(PALETTES.light).sort(), Object.keys(PALETTES.dark).sort());
  });

  test("the accent is the crest yellow, its ink and its tint, the fallbacks RaccoonVTT's theme.color reads", () => {
    assert.deepEqual(ACCENT, { accent: "#f7df00", onAccent: "#1a1206", accentTint: "rgba(247, 223, 0, 0.14)" });
    assert.ok(contrast(ACCENT.onAccent, ACCENT.accent) >= 4.5);
    assert.equal(over(ACCENT.accent, ACCENT.accentTint), ACCENT.accent, "the tint is the accent's own color");
  });

  test("inputs keep 16 px text, or iOS zooms the page when one is focused", () => {
    assert.ok(tokens.font.input >= 16);
  });
});
