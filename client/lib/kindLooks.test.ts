import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ALL_KIND_STATES, audienceLooks, besideBox, CHECK, CHECK_ROOM, GAPS, KIND_SIZES, KIND_STATES, kindLooks, kindParts, reasonLook, type KindColors, type KindLook, type KindName, type KindState, type StateLook } from "./kindLooks.ts";

/*
 * Two palettes of the test's own, a dark and a light one, each with the
 * grounds its controls stand on. An app checks its own colors with a test of
 * its own.
 */
type Palette = { grounds: Record<string, string>; colors: KindColors };
const PALETTES: Record<string, Palette> = {
  dark: {
    grounds: { page: "#16161a", card: "#1f1f25", raised: "#2a2a32" },
    colors: {
      ground: "#16161a",
      fill: "#2a2a32",
      patch: "rgba(241, 239, 233, 0.09)",
      edge: "#76747f",
      words: "#f1efe9",
      wordsQuiet: "#a7a5ad",
      link: "#f7df00",
      off: { words: "#7c7a84", edge: "#3a3a44" },
      accent: { fill: "#f7df00", words: "#1a1206", tint: "rgba(247, 223, 0, 0.14)" },
      danger: { words: "#f87171", edge: "#e5484d", tint: "rgba(229, 72, 77, 0.12)" },
      audiences: { private: { edge: "#96782f", words: "#ffe8a3" }, party: { edge: "#76747f", words: "#f1efe9" }, chosen: { edge: "#4a7fc4", words: "#9cc4ff", line: "dashed" } },
    },
  },
  light: {
    grounds: { page: "#f3f1ec", card: "#fcfbf8", raised: "#e9e7e1" },
    colors: {
      ground: "#f3f1ec",
      fill: "#e9e7e1",
      patch: "rgba(27, 26, 31, 0.08)",
      edge: "#7a7781",
      words: "#1b1a1f",
      wordsQuiet: "#55535c",
      link: "#675c00",
      off: { words: "#7b7882", edge: "#d3d0c8" },
      accent: { fill: "#675c00", words: "#ffffff", tint: "rgba(103, 92, 0, 0.14)" },
      danger: { words: "#b4232a", edge: "#d1343a", tint: "rgba(209, 52, 58, 0.1)" },
    },
  },
};

type Rgb = [number, number, number];

function parse(color: string): { rgb: Rgb; alpha: number } {
  if (color === "transparent") return { rgb: [0, 0, 0], alpha: 0 };
  const rgba = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(color);
  if (rgba) return { rgb: [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])], alpha: Number(rgba[4]) };
  const n = Number.parseInt(color.slice(1), 16);
  assert.match(color, /^#[0-9a-f]{6}$/, color);
  return { rgb: [(n >> 16) & 255, (n >> 8) & 255, n & 255], alpha: 1 };
}

/** A color as it shows on a solid one. */
function over(color: string, ground: string): string {
  const top = parse(color);
  const under = parse(ground).rgb;
  return `#${top.rgb.map((v, i) => Math.round(v * top.alpha + under[i]! * (1 - top.alpha)).toString(16).padStart(2, "0")).join("")}`;
}

/** WCAG relative luminance: a color's lightness alone, as a gray picture would show it. */
function luminance(hex: string): number {
  const [r, g, b] = parse(hex).rgb.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const NAMES = Object.keys(KIND_STATES) as KindName[];
/** The kinds a box outlines. The rest are told by their words and a sign. */
const BOXED: readonly KindName[] = ["main", "act", "remove", "open", "chooseApart", "pick", "turnOnBar", "type"];
/** The kinds that stay chosen while they cannot change. */
const KEEPS: readonly KindName[] = NAMES.filter((name) => (KIND_STATES[name] as readonly KindState[]).includes("offChosen"));

/** The kinds whose own sign tells the lasting state, since they have no edge: the arrow turns, the knob moves, or the line's words take the accent beside a check of its own. */
const SIGN_SAYS_IT: readonly KindName[] = ["openLine", "goLine", "turnOn", "turnOnWords"];

/** Runs `check` for every kind on every ground of both palettes. */
function everywhere(check: (look: KindLook, at: { name: KindName; ground: string; where: string }) => void) {
  for (const [scheme, { grounds, colors }] of Object.entries(PALETTES)) {
    const looks = kindLooks(colors);
    for (const [place, ground] of Object.entries(grounds)) for (const name of NAMES) check(looks[name], { name, ground, where: `${scheme}, ${name} on the ${place}` });
  }
}

/** The states a kind draws of its own, off apart, which has its own checks. */
const ownStates = (name: KindName): KindState[] => (["rest", "hover", "pressed", "focus", ...KIND_STATES[name]] as KindState[]).filter((state) => state !== "offChosen");

describe("every kind", () => {
  test("has every state, each with every color set", () => {
    for (const [name, look] of Object.entries(kindLooks(PALETTES.dark!.colors))) {
      for (const state of ALL_KIND_STATES) for (const key of ["backgroundColor", "borderColor", "color", "outlineColor"] as const) assert.equal(typeof look[state][key], "string", `${name} ${state} ${key}`);
    }
  });

  test("keeps its size in every state: a state sets colors, a line inside the edge and the ring, never a length of the box", () => {
    const free = new Set(["backgroundColor", "borderColor", "color", "outlineColor", "boxShadow", "outlineWidth", "outlineStyle", "outlineOffset"]);
    for (const [name, look] of Object.entries(kindLooks(PALETTES.dark!.colors))) {
      for (const state of ALL_KIND_STATES) {
        for (const key of Object.keys(look[state])) assert.ok(free.has(key), `${name} ${state} sets ${key}`);
      }
      // A field is as wide as its form gives it, and a link in a sentence as high as its line.
      if (name !== "goLink") assert.ok(look.box.minHeight >= 44, `${name} can be tapped`);
      if (name !== "goLink" && name !== "type") assert.ok(look.box.minWidth >= 44, `${name} can be tapped`);
    }
  });

  test("reads: its words at 4.5:1 in every state it has, on its own fill over any ground", () => {
    everywhere((look, at) => {
      for (const state of ownStates(at.name)) {
        const s = look[state];
        const ratio = contrast(s.color, over(s.backgroundColor, at.ground));
        assert.ok(ratio >= 4.5, `${at.where}, ${state}: ${ratio.toFixed(2)}`);
      }
    });
  });

  test("shows its edge at 3:1 where a box is its sign, or its fill does", () => {
    everywhere((look, at) => {
      if (!BOXED.includes(at.name)) return;
      for (const state of ownStates(at.name)) {
        const s = look[state];
        const ratio = Math.max(contrast(over(s.borderColor, at.ground), at.ground), contrast(over(s.backgroundColor, at.ground), at.ground));
        assert.ok(ratio >= 3, `${at.where}, ${state}: ${ratio.toFixed(2)}`);
      }
    });
  });

  test("shows its ring at 3:1 on the ground around it, and on its own edge where that is the accent", () => {
    everywhere((look, at) => {
      const s = look.focus;
      assert.deepEqual([s.outlineWidth, s.outlineStyle], [2, "solid"], at.where);
      assert.ok(contrast(s.outlineColor, at.ground) >= 3, `${at.where}: ${contrast(s.outlineColor, at.ground).toFixed(2)}`);
      const accent = colorsOf(at.where).accent.fill;
      for (const state of ALL_KIND_STATES) if (look[state].borderColor === accent) assert.notEqual(look[state].outlineColor, accent, `${at.where}, ${state}: the ring would lie on the accent`);
    });
  });

  test("off reads apart from rest without color, and its words still read at 3:1", () => {
    everywhere((look, at) => {
      const { rest, off } = look;
      const words = contrast(off.color, over(off.backgroundColor, at.ground));
      assert.ok(words >= 3, `${at.where}: ${words.toFixed(2)}`);
      const gray = (s: StateLook) => ({ fill: over(s.backgroundColor, at.ground), edge: over(s.borderColor, at.ground), words: s.color });
      const [a, b] = [gray(rest), gray(off)];
      // Lightness alone, as a gray picture or an eye that sees no hue has it.
      const apart = Math.max(contrast(a.fill, b.fill), contrast(a.edge, b.edge), contrast(a.words, b.words));
      // Red words with no box are the closest: 1.51 on light and 1.53 on dark.
      assert.ok(apart >= 1.5, `${at.where}: ${apart.toFixed(2)}`);
      assert.notEqual(off.backgroundColor, colorsOf(at.where).accent.fill, `${at.where}: off has no color`);
      assert.equal(off.boxShadow, undefined, `${at.where}: off has no second pixel`);
      assert.ok(contrast(reasonLook(colorsOf(at.where)).color, at.ground) >= 4.5, `${at.where}: the words that say why`);
    });
  });

  test("chosen, open or on reads apart from rest without color: an edge or a line of 3:1 that rest has not", () => {
    everywhere((look, at) => {
      if (!(KIND_STATES[at.name] as readonly KindState[]).includes("chosen") || SIGN_SAYS_IT.includes(at.name)) return;
      const { rest, chosen } = look;
      const line = chosen.boxShadow ? /(#[0-9a-f]{6})$/.exec(chosen.boxShadow)?.[1] : chosen.borderColor;
      assert.ok(line, at.where);
      assert.ok(chosen.boxShadow !== rest.boxShadow || contrast(over(chosen.borderColor, at.ground), over(rest.borderColor, at.ground)) >= 3, at.where);
      assert.ok(contrast(line, at.ground) >= 3, `${at.where}: ${contrast(line, at.ground).toFixed(2)}`);
    });
  });

  test("what stays chosen while it cannot change still says so, without the accent", () => {
    everywhere((look, at) => {
      if (!KEEPS.includes(at.name)) return;
      const { off, offChosen } = look;
      if (SIGN_SAYS_IT.includes(at.name)) return assert.deepEqual(offChosen, off, `${at.where}: its switch says it`);
      assert.ok(contrast(over(offChosen.borderColor, at.ground), at.ground) >= 3, at.where);
      assert.ok(contrast(over(offChosen.borderColor, at.ground), over(off.borderColor, at.ground)) >= 1.6, at.where);
      assert.notEqual(offChosen.borderColor, colorsOf(at.where).accent.fill, at.where);
    });
  });

  test("has one weight in every state, strong but for what is read or typed", () => {
    const READ: readonly KindName[] = ["type", "actLine", "removeLine"];
    const looks = kindLooks(PALETTES.dark!.colors);
    for (const name of NAMES) assert.equal(looks[name].box.fontWeight, name === "goLink" ? undefined : READ.includes(name) ? 400 : 600, name);
  });
});

function colorsOf(where: string): KindColors {
  return PALETTES[where.split(",")[0]!]!.colors;
}

describe("what each kind must not look like", () => {
  const { colors } = PALETTES.dark!;
  const looks = kindLooks(colors);

  test("the solid accent is Main's alone", () => {
    for (const name of NAMES) for (const state of ALL_KIND_STATES) if (name !== "main") assert.notEqual(looks[name][state].backgroundColor, colors.accent.fill, `${name} ${state}`);
  });

  test("an open menu is not on: it never wears the accent, and its edge says it is open", () => {
    const worn = Object.entries(looks.open.chosen).filter(([key]) => key !== "outlineColor").map(([, value]) => value);
    assert.ok(!worn.includes(colors.accent.fill) && !worn.includes(colors.accent.tint));
    assert.ok(contrast(looks.open.chosen.borderColor, looks.open.rest.borderColor) >= 3);
  });
});

describe("the forms of a kind", () => {
  const looks = kindLooks(PALETTES.dark!.colors);

  test("an icon, a menu line and words alone keep the words' color of their kind, off and armed too, and have no box at rest", () => {
    for (const [name, forms] of [["act", ["actQuiet", "actIcon", "actLine"]], ["remove", ["removeQuiet", "removeIcon", "removeLine"]], ["leave", ["leaveIcon"]], ["open", ["openIcon"]]] as [KindName, KindName[]][]) {
      for (const form of forms) {
        for (const state of ALL_KIND_STATES) assert.equal(looks[form][state].color, looks[name][state].color, `${form} ${state}`);
        assert.deepEqual([looks[form].rest.backgroundColor, looks[form].rest.borderColor], ["transparent", "transparent"], form);
        assert.deepEqual(looks[form].armed, form.startsWith("remove") ? looks.remove.armed : looks[form].rest, form);
      }
    }
  });

  test("every box has the same corner, but for a pill's round ends and what is as wide as its line", () => {
    for (const name of NAMES) {
      const { borderRadius, borderWidth } = looks[name].box;
      if (name === "pick") assert.equal(borderRadius, 999);
      else if (name === "view") assert.equal(borderRadius, 0, "a line lies under the shown one");
      else if (borderWidth > 0) assert.equal(borderRadius, KIND_SIZES.corner, name);
    }
  });

  test("a pill with its check in is as wide as without, and has as much room at its edges as every box", () => {
    const { pick, act } = looks;
    assert.equal(pick.box.paddingInline - CHECK_ROOM, act.box.paddingInline);
    assert.equal(2 * CHECK_ROOM, CHECK.size + CHECK.gap, "the check and its gap take what both sides give");
  });

  test("a box that lights is clear at rest, where one that acts is filled, and has the edge of a box", () => {
    for (const name of ["chooseApart", "pick", "turnOnBar"] as const) {
      assert.equal(looks[name].rest.backgroundColor, "transparent", name);
      assert.equal(looks[name].rest.borderColor, looks.act.rest.borderColor, name);
    }
    assert.notEqual(looks.act.rest.backgroundColor, "transparent");
  });

  test("an icon that turns on is as bright at rest as one that acts, so it stands well apart from off", () => {
    for (const { colors } of Object.values(PALETTES)) {
      const { turnOnIcon, actIcon } = kindLooks(colors);
      assert.equal(turnOnIcon.rest.color, actIcon.rest.color);
      assert.ok(contrast(turnOnIcon.rest.color, turnOnIcon.off.color) >= 3);
    }
  });
});

describe("the parts of a kind", () => {
  test("a frame, a switch, a tick box and a circle have an edge of 3:1, and each its sign inside", () => {
    for (const [scheme, { grounds, colors }] of Object.entries(PALETTES)) {
      const { frame, wrong, track, tick, circle } = kindParts(colors);
      for (const [place, ground] of Object.entries(grounds)) {
        for (const [name, part] of Object.entries({ frame, wrong, "switch off": track.rest, "switch on": track.chosen, "tick box": tick.rest, "ticked box": tick.chosen, circle: circle.rest, "picked circle": circle.chosen })) {
          const ratio = contrast(part.borderColor, ground);
          assert.ok(ratio >= 3, `${scheme}, ${name} on the ${place}: ${ratio.toFixed(2)}`);
        }
      }
      for (const [state, part] of Object.entries(track)) assert.ok(contrast(part.knob, part.backgroundColor) >= 3, `${scheme}, the knob, ${state}`);
      assert.ok(contrast(tick.chosen.check, tick.chosen.backgroundColor) >= 4.5, `${scheme}, the check`);
      assert.ok(contrast(circle.chosen.dot, circle.chosen.backgroundColor) >= 3, `${scheme}, the dot`);
    }
  });
});

describe("who can see a thing", () => {
  const { colors, grounds } = PALETTES.dark!;
  const looks = audienceLooks({ ...colors, audiences: colors.audiences! });

  test("is an Open in the audience's own color, with the same box and the same open edge", () => {
    const open = kindLooks(colors).open;
    for (const [name, look] of Object.entries(looks)) {
      assert.deepEqual(look.box, { ...open.box, borderStyle: name === "chosen" ? "dashed" : "solid" }, `${name}: the line is the app's to choose, and nothing else`);
      assert.equal(look.chosen.borderColor, open.chosen.borderColor, name);
      for (const ground of Object.values(grounds)) {
        assert.ok(contrast(look.rest.borderColor, ground) >= 3, `${name}'s edge on ${ground}: ${contrast(look.rest.borderColor, ground).toFixed(2)}`);
        assert.ok(contrast(look.rest.color, look.rest.backgroundColor) >= 4.5, name);
      }
    }
  });
});

test("no control but the audience's has a dashed edge", () => {
  for (const [name, look] of Object.entries(kindLooks(PALETTES.dark!.colors))) assert.equal(look.box.borderStyle, "solid", name);
});

describe("sizes", () => {
  test("come in as an argument, each part on its own, and reach every kind", () => {
    const usual = kindLooks(PALETTES.dark!.colors);
    const roomy = kindLooks(PALETTES.dark!.colors, { side: 16, letters: 16 });
    for (const name of NAMES) {
      const { fontSize, paddingInline, ...rest } = roomy[name].box;
      const { fontSize: _, paddingInline: side, ...before } = usual[name].box;
      assert.equal(fontSize, name === "goLink" ? undefined : 16, name);
      assert.equal(paddingInline, side === 0 || usual[name].hang > 0 ? side : side + 4, `${name}: words without a box reach by the hang`);
      assert.deepEqual(rest, before, `${name}: nothing else moves`);
    }
  });

  test("what hangs stands on the edge to the pixel, whatever a box has at its sides", () => {
    for (const own of [{}, { side: 16, hang: 12 }, { side: 12, hang: 16, sign: 16, height: 48 }]) {
      const looks = kindLooks(PALETTES.dark!.colors, own);
      const sizes = { ...KIND_SIZES, ...own };
      const hanging = NAMES.filter((name) => looks[name].hang > 0);
      assert.deepEqual(hanging, ["actQuiet", "actIcon", "removeQuiet", "removeIcon", "leave", "leaveIcon", "add", "openIcon", "go", "turnOnWords"]);
      for (const name of hanging) {
        const { box, hang } = looks[name];
        const inside = name.endsWith("Icon") ? (box.minWidth - sizes.sign) / 2 : box.paddingInline + box.borderWidth;
        assert.equal(inside, hang, `${name}, ${JSON.stringify(own)}`);
      }
    }
  });

  test("the room beside a box comes from the hang", () => {
    assert.equal(besideBox(), KIND_SIZES.hang + KIND_SIZES.between);
    assert.equal(besideBox({ hang: 12, between: 8 }), 20);
  });

  test("the gap steps", () => {
    assert.deepEqual(GAPS, { label: 4, group: 8, groups: 16, sections: 24, dense: 4 });
  });
});
