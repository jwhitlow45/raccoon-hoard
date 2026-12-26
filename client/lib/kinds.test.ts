import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { contrast, over } from "./contrastTesting.ts";
import { KIND_STATES, type KindLook, type KindName, type KindState } from "./kindLooks.ts";
import { type DrawnState, drawn, HANG, kinds, parts, stateOf } from "./kinds.ts";
import { color, touch } from "./theme.ts";

/*
 * The checks of kindLooks.test.ts on this app's own colors and grounds,
 * since that file knows palettes of its own only. A look that reads there
 * can still be too faint in the theme's colors.
 */

const GROUNDS = { "the page": color.bg, "a card": color.surface, "a raised card": color.surfaceRaised };
const NAMES = Object.keys(KIND_STATES) as KindName[];
/** The kinds a box tells apart from the ground, whose edge or fill has to be seen. */
const BOXED: readonly KindName[] = ["main", "act", "remove", "open", "chooseApart", "pick", "turnOnBar", "type"];
const has = (name: KindName, state: KindState) => (KIND_STATES[name] as readonly KindState[]).includes(state);
/** The states a kind draws of its own, off apart, which has its own checks. */
const own = (name: KindName) => (["rest", "hover", "pressed", "focus", ...KIND_STATES[name]] as KindState[]).filter((state) => state !== "offChosen");

function everywhere(check: (look: KindLook, name: KindName, ground: string, where: string) => void): void {
  for (const name of NAMES) for (const [place, ground] of Object.entries(GROUNDS)) check(kinds[name], name, ground, `${name} on ${place}`);
}

describe("every kind in the theme's colors", () => {
  test("reads: its words at 4.5:1 in every state it has", () => {
    everywhere((look, name, ground, where) => {
      for (const state of own(name)) {
        const ratio = contrast(look[state].color, over(look[state].backgroundColor, ground));
        assert.ok(ratio >= 4.5, `${where}, ${state}: ${ratio.toFixed(2)}`);
      }
    });
  });

  test("shows its box at 3:1 where a box is its sign", () => {
    everywhere((look, name, ground, where) => {
      if (!BOXED.includes(name)) return;
      for (const state of own(name)) {
        const ratio = Math.max(contrast(over(look[state].borderColor, ground), ground), contrast(over(look[state].backgroundColor, ground), ground));
        assert.ok(ratio >= 3, `${where}, ${state}: ${ratio.toFixed(2)}`);
      }
    });
  });

  test("shows its ring at 3:1, and never yellow on yellow", () => {
    everywhere((look, _name, ground, where) => {
      assert.ok(contrast(look.focus.outlineColor, ground) >= 3, where);
      for (const state of ["rest", "chosen"] as const) if (look[state].borderColor === color.crest) assert.notEqual(look[state].outlineColor, color.crest, `${where}, ${state}`);
    });
  });

  test("off reads at 3:1, apart from rest without color, and wears neither yellow nor red", () => {
    everywhere((look, name, ground, where) => {
      const { off, rest } = look;
      assert.ok(contrast(off.color, over(off.backgroundColor, ground)) >= 3, where);
      const apart = Math.max(...(["backgroundColor", "borderColor", "color"] as const).map((part) => contrast(over(rest[part], ground), over(off[part], ground))));
      assert.ok(apart >= 1.5, `${where}: ${apart.toFixed(2)}`);
      for (const state of has(name, "offChosen") ? ([off, look.offChosen] as const) : [off]) {
        for (const part of [state.backgroundColor, state.borderColor, state.color]) assert.ok(![color.crest, color.danger, color.dangerText, color.dangerTint].includes(part as never), `${where} wears ${part} while off`);
      }
    });
  });

  test("chosen or open stands out from rest without color", () => {
    everywhere((look, name, ground, where) => {
      // A line's own sign says it: its arrow turns, its knob moves, or a check stands beside its words.
      if (!has(name, "chosen") || ["openLine", "goLine", "turnOn", "turnOnWords"].includes(name)) return;
      const line = look.chosen.boxShadow === undefined ? look.chosen.borderColor : /(#[0-9a-f]{6})$/.exec(look.chosen.boxShadow)?.[1];
      assert.ok(line !== undefined && contrast(line, ground) >= 3, where);
    });
  });

  test("a frame, a switch, a tick box and a circle have an edge of 3:1", () => {
    const { frame, tick, track, circle, wrong } = parts;
    for (const [place, ground] of Object.entries(GROUNDS)) for (const [name, part] of Object.entries({ frame, tick: tick.rest, ticked: tick.chosen, "switch off": track.rest, "switch on": track.chosen, circle: circle.rest, picked: circle.chosen, wrong })) assert.ok(contrast(part.borderColor, ground) >= 3, `${name} on ${place}`);
  });

  test("is 44 px to tap, but for a link in a sentence, and hangs only where it has no box", () => {
    for (const name of NAMES) {
      if (name !== "goLink") assert.ok(kinds[name].box.minHeight >= touch, name);
      assert.ok(kinds[name].hang === 0 || kinds[name].rest.borderColor === "transparent", name);
    }
    assert.equal(HANG, 12);
  });
});

describe("a look as an inline style", () => {
  const css = readFileSync(new URL("../globals.css", import.meta.url), "utf8");

  test("only a control at rest answers a pointer, with every value globals.css reads", () => {
    const read = [...css.matchAll(/var\((--kind-[a-z-]+)\)/g)].map((m) => m[1]!).sort();
    assert.equal(read.length, 6);
    for (const name of NAMES) {
      const rest = drawn(kinds[name]);
      assert.equal(rest["data-at-rest"], "", name);
      // An empty property would erase the control's own fill and edge.
      assert.deepEqual(Object.entries(rest.style).filter(([key, value]) => key.startsWith("--kind-") && value).map(([key]) => key).sort(), read, name);
      for (const state of ["off", "busy", "busyArmed", "busyChosen", "armed", "chosen", "offChosen"] as const) assert.equal(drawn(kinds[name], state)["data-at-rest"], undefined, `${name}, ${state}`);
    }
  });

  test("the look of a mouse over a control is for a mouse alone, since a touch screen keeps it after a tap", () => {
    const at = css.indexOf("[data-at-rest]:hover");
    assert.ok(at > 0 && css.lastIndexOf("@media (hover: hover) and (pointer: fine) {", at) > css.lastIndexOf("\n}\n", at));
    assert.equal(css.indexOf("[data-at-rest]:hover", at + 1), -1);
    for (const under of ["hover", "active"]) assert.ok(css.includes(`[data-at-rest]:${under}:not(:disabled) {`), `a disabled field shows nothing under ${under}`);
  });

  test("a control says its kind, and that it is picked or off, for forced colors, which take away the look that says so", () => {
    for (const name of NAMES) {
      const marks = (state: DrawnState) => {
        const { style: _style, "data-at-rest": _rest, ...said } = drawn(kinds[name], state);
        return said;
      };
      assert.deepEqual(marks("rest"), { "data-kind": name });
      assert.deepEqual(marks("busy"), { "data-kind": name });
      assert.deepEqual(marks("chosen"), { "data-kind": name, "data-chosen": "" });
      assert.deepEqual(marks("busyChosen"), { "data-kind": name, "data-chosen": "" });
      assert.deepEqual(marks("busyArmed"), { "data-kind": name });
      assert.deepEqual(marks("off"), { "data-kind": name, "data-off": "" });
      assert.deepEqual(marks("offChosen"), { "data-kind": name, "data-chosen": "", "data-off": "" });
    }
  });

  test("a place's own style lies over the look", () => {
    assert.equal(drawn(kinds.act, "rest", { minHeight: 50 }).style.minHeight, 50);
  });

  test("what is armed or chosen keeps its colors while it is busy", () => {
    const colors = (name: KindName, state: DrawnState) => {
      const { backgroundColor, borderColor, color: words, boxShadow, cursor } = drawn(kinds[name], state).style;
      return { colors: [backgroundColor, borderColor, words, boxShadow], cursor };
    };
    const kept: string[] = [];
    for (const [state, busy] of [
      ["armed", "busyArmed"],
      ["chosen", "busyChosen"],
    ] as const) {
      for (const name of NAMES.filter((n) => has(n, state) && has(n, "busy"))) {
        kept.push(`${name} ${state}`);
        assert.deepEqual(colors(name, busy).colors, colors(name, state).colors, `${name}, ${state}`);
        // The check or the switch beside its words says that one is on.
        if (!name.startsWith("turnOn") || name === "turnOnBar") assert.notDeepEqual(colors(name, busy).colors, colors(name, "busy").colors, `${name}, ${state}, stands out from one that is only busy`);
        assert.equal(colors(name, busy).cursor, "progress", `${name}, ${state}`);
      }
    }
    assert.deepEqual(kept, ["remove armed", "removeQuiet armed", "removeIcon armed", "removeLine armed", "goRow chosen", "goLine chosen", "turnOn chosen", "turnOnBar chosen", "turnOnWords chosen"]);
  });

  test("busy keeps its colors and comes before off, and off before armed", () => {
    assert.deepEqual(kinds.main.busy, kinds.main.rest);
    assert.equal(stateOf({ busy: true, off: true }), "busy");
    assert.equal(stateOf({ busy: true, armed: true }), "busyArmed");
    assert.equal(stateOf({ busy: true, chosen: true }), "busyChosen");
    assert.equal(stateOf({ off: true, armed: true }), "off");
    assert.equal(stateOf({ off: true, chosen: true }), "offChosen");
    assert.equal(stateOf({ armed: true }), "armed");
    assert.equal(stateOf({ chosen: true }), "chosen");
    assert.equal(stateOf({}), "rest");
  });
});
