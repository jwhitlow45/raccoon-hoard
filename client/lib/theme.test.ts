import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { contrast, over } from "./contrastTesting.ts";
import { kinds, parts } from "./kinds.ts";
import { HOME, PAGE_TYPES } from "./sections.ts";
import { audience, color, lineHeight } from "./theme.ts";

const GROUNDS = { bg: color.bg, surface: color.surface, surfaceRaised: color.surfaceRaised };

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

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
    for (const [name, ground] of Object.entries(GROUNDS)) assert.ok(contrast(color.dangerText, over(color.dangerTint, ground)) >= 4.5, `dangerText on the tint over ${name}: ${contrast(color.dangerText, over(color.dangerTint, ground)).toFixed(2)}`);
  });

  test("a reader's box shows its edge at 3:1 on the page, a card and a table's header, still dimmer than the box a tap changes", () => {
    const css = read("../body.css");
    const colorIn = (rule: string, property: string) => css.match(new RegExp(`${rule.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{[^}]*${property}: [^;]*(#[0-9a-f]{6});`))![1]!;
    const reads = colorIn('[data-reads] ul[data-type="taskList"] li[data-checked] > label::after', "border");
    const taps = colorIn(':is(.hoard-editor, .hoard-body) ul[data-type="taskList"] li > label::after', "border");
    const header = colorIn(":is(.hoard-editor, .hoard-body) th", "background");
    for (const [name, ground] of Object.entries({ page: color.bg, card: color.surface, header })) {
      assert.ok(contrast(reads, ground) >= 3, `on the ${name}: ${contrast(reads, ground).toFixed(2)}`);
      assert.ok(contrast(reads, ground) < contrast(taps, ground), `dimmer on the ${name}`);
    }
  });

  test("a checklist's box in the text being written looks as the tick box of a form does", () => {
    const css = read("../body.css");
    const box = ':is(.hoard-editor, .hoard-body) ul[data-type="taskList"] li';
    const rule = (selector: string) => css.slice(css.indexOf(`${selector} {`)).split("}")[0]!;
    const [rest, ticked, check] = [rule(`${box} > label::after`), rule(`${box}[data-checked="true"] > label::after`), rule(`${box}[data-checked="true"] > label::before`)];
    const { rest: open, chosen } = parts.tick;
    // The box and the check of `TickBox` have their lines where they are drawn.
    const form = read("../components/OnOff.tsx");
    const inForm = (what: RegExp) => form.match(what)![1]!;
    assert.match(rest, new RegExp(`border: ${inForm(/const mark: .*borderWidth: ([\d.]+)/)}px solid ${open.borderColor};`));
    assert.match(ticked, new RegExp(`border-color: ${chosen.borderColor};\\s+background: ${chosen.backgroundColor};`));
    assert.match(check, new RegExp(`background: ${chosen.check};`));
    assert.ok(check.includes(`stroke-width='${inForm(/strokeWidth=\{([\d.]+)\}/)}'`), "the check's line");
    assert.ok(check.includes(`d='${inForm(/<path d="([^"]+)"/)}'`), "the check's shape");
  });

  test("ink reads on crest yellow, the primary button", () => {
    assert.ok(contrast(color.ink, color.crest) >= 4.5);
  });

  test("each audience's words read on every ground they stand on, and its box shows its edge there at 3:1", () => {
    for (const [name, look] of Object.entries(audience)) {
      for (const [ground, fill] of Object.entries(GROUNDS)) {
        assert.ok(contrast(look.text, fill) >= 4.5, `${name}'s words on ${ground}: ${contrast(look.text, fill).toFixed(2)}`);
        assert.ok(contrast(look.edge, fill) >= 3, `${name}'s edge on ${ground}: ${contrast(look.edge, fill).toFixed(2)}`);
      }
    }
  });

  test("each type's mark stands out from the index's ground at 3:1, and no two types share one", () => {
    for (const section of [HOME, ...PAGE_TYPES]) {
      for (const [name, ground] of Object.entries(GROUNDS)) assert.ok(contrast(section.mark, ground) >= 3, `${section.label} on ${name}: ${contrast(section.mark, ground).toFixed(2)}`);
    }
    const marks = PAGE_TYPES.map((s) => s.mark);
    assert.equal(new Set(marks).size, marks.length);
  });

  test("a mark's color stands out at 3:1 as a line of its icon too, where a plain screen splits the line over two pixels", () => {
    // Lucide's 2 px line is 1.33 px wide at 16 px, so each of the two pixels takes two thirds of the color at the worst.
    for (const section of [HOME, ...PAGE_TYPES]) {
      const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(section.mark.slice(i, i + 2), 16));
      for (const [name, ground] of Object.entries(GROUNDS)) {
        const line = contrast(over(`rgba(${r}, ${g}, ${b}, ${2 / 3})`, ground), ground);
        assert.ok(line >= 3, `${section.label} on ${name}: ${line.toFixed(2)}`);
      }
    }
  });

  test("a field's outline stands out at 3:1 from the page, a card and a raised card (WCAG 1.4.11)", () => {
    const outline = kinds.type.rest.borderColor;
    for (const [name, ground] of Object.entries(GROUNDS)) assert.ok(contrast(outline, ground) >= 3, `field outline on ${name}: ${contrast(outline, ground).toFixed(2)}`);
  });

  test("a field's placeholder reads at 4.5:1 on the field's own fill", () => {
    const placeholder = read("../globals.css").match(/::placeholder \{\s*color: (#[0-9a-f]{6});/i)?.[1];
    assert.ok(placeholder, "globals.css colors ::placeholder as #rrggbb");
    const fill = kinds.type.rest.backgroundColor;
    assert.ok(contrast(placeholder, fill) >= 4.5, `placeholder on the field: ${contrast(placeholder, fill).toFixed(2)}`);
  });
});

test("a line that sets no height of its own is as tall as the theme says", () => {
  assert.match(read("../globals.css"), new RegExp(`\\n  line-height: ${lineHeight}px;\\n`));
});
