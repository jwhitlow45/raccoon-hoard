import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { createElement, type ComponentProps, type ReactElement } from "react";
import type { ListCover } from "#shared/pages.ts";
import { WORDS } from "#shared/words.ts";
import { color } from "../lib/theme.ts";
import { html, loadTsx, tags } from "./componentTesting.ts";

/*
 * The parts a control is drawn from (docs/design/ux-pass.md, section 6):
 * what each says to a screen reader and to the keyboard, its sign, and
 * where it stands. How a tap and a key work on them is in the e2e suites of
 * the places that use them.
 */

const here = (file: string) => new URL(file, import.meta.url);
const { Add, AddLine } = await loadTsx<typeof import("./Add.tsx")>(here("./Add.tsx"));
const { AskTwiceIcon } = await loadTsx<typeof import("./AskTwice.tsx")>(here("./AskTwice.tsx"));
const { AudienceBox, AudienceOpen } = await loadTsx<typeof import("./Audience.tsx")>(here("./Audience.tsx"));
const { Button, ButtonLink, Spinner } = await loadTsx<typeof import("./Button.tsx")>(here("./Button.tsx"));
const { Choose } = await loadTsx<typeof import("./Choose.tsx")>(here("./Choose.tsx"));
const { fieldLook, selectLook } = await loadTsx<typeof import("./Field.tsx")>(here("./Field.tsx"));
const { FootOn } = await loadTsx<typeof import("./Foot.tsx")>(here("./Foot.tsx"));
const { NewPasswordField } = await loadTsx<typeof import("./Form.tsx")>(here("./Form.tsx"));
const { GoRow } = await loadTsx<typeof import("./GoRow.tsx")>(here("./GoRow.tsx"));
const { HeldRoom } = await loadTsx<typeof import("./HeldRoom.tsx")>(here("./HeldRoom.tsx"));
const { IconButton } = await loadTsx<typeof import("./IconButton.tsx")>(here("./IconButton.tsx"));
const { Header } = await loadTsx<typeof import("./Header.tsx")>(here("./Header.tsx"));
const { Circle, Switch, TickBox } = await loadTsx<typeof import("./OnOff.tsx")>(here("./OnOff.tsx"));
const { OpenButton, ShowMore } = await loadTsx<typeof import("./OpenButton.tsx")>(here("./OpenButton.tsx"));
const { MarkedName } = await loadTsx<typeof import("./MarkedName.tsx")>(here("./MarkedName.tsx"));
const { PageEntry } = await loadTsx<typeof import("./PageEntry.tsx")>(here("./PageEntry.tsx"));

/** A part of each sign's drawing (Icon.tsx). */
const PLUS = "M5 12h14";
const DOWN = "m6 9 6 6 6-6";
const UP = "m18 15-6-6-6 6";
const RIGHT = "m9 18 6-6-6-6";
const BIN = "M3 6h18";
const CROSS = "M18 6 6 18";

describe("Add", () => {
  test("is a plus before quiet words, with no box, and its plus stands on the column's edge", () => {
    const markup = html(Add, { children: "Add a name" });
    const [button] = tags(markup, "button");
    assert.equal(button?.words, "Add a name");
    assert.equal(button.attributes.type, "button");
    assert.ok(markup.indexOf(PLUS) < markup.indexOf("Add a name"));
    assert.equal(button.style["border-color"], "transparent");
    assert.equal(button.style.color, color.textMuted);
    // The room inside the target, its clear edge, and the 3 px a plus is painted inside its own box.
    assert.deepEqual([button.style["padding-inline"], button.style["border-width"]], ["11px", "1px"]);
    assert.equal(button.style["margin-left"], "-15px");
  });

  test("two on a line leave 4 px between what a finger hits", () => {
    const line = tags(html(AddLine, { under: "words", children: null }), "div")[0]!;
    assert.equal(Number.parseInt(line.style["column-gap"]!, 10) - 15, 4);
    assert.equal(line.style["margin-top"], "-12px");
    assert.equal(tags(html(AddLine, { under: "control", children: null }), "div")[0]!.style["margin-top"], "0", "it keeps off a control above it");
  });
});

describe("OpenButton", () => {
  test("says whether it is open and what it opens, and turns its arrow", () => {
    const shut = html(OpenButton, { open: false, controls: "menu", children: "Wren" });
    const [button] = tags(shut, "button");
    assert.equal(button?.attributes["aria-expanded"], "false");
    assert.equal(button.attributes["aria-controls"], "menu");
    assert.ok(shut.indexOf(DOWN) > shut.indexOf("Wren") && !shut.includes(UP), "an arrow down after the words");
    const open = html(OpenButton, { open: true, controls: "menu", children: "Wren" });
    assert.equal(tags(open, "button")[0]!.attributes["aria-expanded"], "true");
    assert.ok(open.includes(UP) && !open.includes(DOWN));
  });

  test("open is not on: a light edge and nothing yellow", () => {
    const { style } = tags(html(OpenButton, { open: true, children: "Wren" }), "button")[0]!;
    assert.equal(style["border-color"], color.text);
    for (const part of ["background-color", "border-color", "color", "box-shadow"]) assert.ok(!style[part]!.includes(color.crest), part);
  });

  test("words alone keep their letters on the column's edge", () => {
    const { style } = tags(html(OpenButton, { open: false, words: true, children: "Show more" }), "button")[0]!;
    assert.equal(style["margin-left"], "-12px");
    assert.equal(style["border-color"], "transparent");
  });

  test("off keeps the keyboard's focus", () => {
    const { attributes, style } = tags(html(OpenButton, { open: false, disabled: true, children: "Wren" }), "button")[0]!;
    assert.equal(attributes["aria-disabled"], "true");
    assert.ok(!("disabled" in attributes));
    assert.equal(style.color, color.textDisabled);
  });

  test("every box has the same bright arrow, whatever its words' color, and a quieter one stands only among words without a box (MEMBERS-FIRST-FABLE-13)", () => {
    const arrow = (markup: string) => /data-arrow="down" style="([^"]*)"/.exec(markup)![1]!.split(";").find((rule) => rule.startsWith("color:"));
    const bright = `color:${color.text}`;
    assert.equal(arrow(html(OpenButton, { open: false, children: "For players: The Ferrywarden" })), bright);
    for (const kind of ["only", "party", "chosen"] as const) assert.equal(arrow(html(AudienceBox, { kind, open: false, children: "Only you" })), bright, kind);
    assert.equal(arrow(html(OpenButton, { open: false, words: true, children: "Earlier changes" })), `color:${color.textMuted}`);
    assert.equal(arrow(html(AudienceOpen, { kind: "only", open: false, children: "Only you" })), "color:inherit", "a label's is in its audience's color");
    assert.equal(arrow(html(OpenButton, { open: false, disabled: true, children: "Wren" })), "color:inherit", "as dim as its words");
  });

  test("words that take a second line start under the first, before their arrow (MEMBERS-FIRST-FABLE-5)", () => {
    for (const markup of [html(AudienceOpen, { kind: "chosen", open: false, children: "Shared with Tamsin" }), html(AudienceBox, { kind: "party", open: false, children: "The party sees this page" }), html(OpenButton, { open: false, words: true, children: "Earlier changes" })]) assert.match(markup, /<span data-words="" style="[^"]*text-align:start/);
  });
});

describe("Choose", () => {
  const choices = [{ value: "name", label: "Name" }, { value: "changed", label: "Last changed" }];
  const order = (value: string) => html(Choose, { value, choices, onPick: () => {}, label: "Order" });

  test("is a radio group with one tab stop, on the picked one", () => {
    const markup = order("changed");
    assert.match(markup, /^<div role="radiogroup" aria-label="Order"/);
    const radios = tags(markup, "button");
    assert.deepEqual(radios.map((r) => [r.attributes.role, r.words, r.attributes["aria-checked"], r.attributes.tabindex]), [["radio", "Name", "false", "-1"], ["radio", "Last changed", "true", "0"]]);
  });

  test("the picked one has a ring as well as its color, and every choice the same weight", () => {
    const [name, changed] = tags(order("name"), "button");
    assert.match(name!.style["box-shadow"]!, /inset/);
    assert.equal(name!.style["border-color"], color.crest);
    assert.equal(changed!.style["border-color"], "transparent");
    assert.equal(name!.style["font-weight"], changed!.style["font-weight"]);
  });

  test("a value none of them has leaves the first as the tab stop", () => {
    assert.deepEqual(tags(order("other"), "button").map((r) => [r.attributes["aria-checked"], r.attributes.tabindex]), [["false", "0"], ["false", "-1"]]);
  });
});

describe("IconButton", () => {
  test("has its words as its name, 44 px to tap, and its drawing on the column's edge", () => {
    const markup = html(IconButton, { icon: "trash-2", label: "Remove Ash from Other names", kind: "remove" });
    const [button] = tags(markup, "button");
    assert.equal(button?.attributes["aria-label"], "Remove Ash from Other names");
    assert.ok(markup.includes(BIN));
    assert.equal(button.style.width, "44px");
    assert.equal(button.style["min-height"], "44px");
    // 13 px of target beside the drawing, and the 2.25 px a bin is painted inside its own square.
    assert.equal(button.style["margin-right"], "-15.25px");
    assert.equal(button.style.color, color.dangerText);
    assert.equal(button.style["border-color"], "transparent");
    assert.equal(tags(html(IconButton, { icon: "close", label: "Close", hangs: false }), "button")[0]!.style["margin-right"], "0");
  });
});

describe("AskTwice", () => {
  test("a bin alone names what it removes and from where", () => {
    const markup = html(AskTwiceIcon, { label: "Remove Ash from Other names", of: "Ash", onAct: () => {} });
    const [button] = tags(markup, "button");
    assert.equal(button?.attributes["aria-label"], "Remove Ash from Other names");
    assert.equal(button.words, "");
    assert.equal(button.style.color, color.dangerText);
    assert.ok(markup.includes(BIN));
    assert.match(markup, /<span role="status"[^>]*><\/span>/, "the live region is there before it speaks");
  });

  test("a page that a field only names has a cross and nothing red, since the page itself stays", () => {
    const markup = html(AskTwiceIcon, { label: "Remove Tide Wardens from Factions", of: "Tide Wardens", staysOn: true, onAct: () => {} });
    const [button] = tags(markup, "button");
    assert.equal(button?.attributes["aria-label"], "Remove Tide Wardens from Factions");
    assert.ok(markup.includes(CROSS) && !markup.includes(BIN));
    assert.equal(button.style.color, color.text);
    const question = html(IconButton, { icon: "close", label: "Remove Tide Wardens from Factions", kind: "leave", asks: "Remove?" });
    assert.ok(!question.includes(CROSS), "a cross beside a question reads as No");
    const [asking] = tags(question, "button");
    assert.equal(asking?.words, "Remove?");
    assert.equal(asking.attributes["data-kind"], "leaveIcon", "an Act's words would wrap into the icon's 44 px in a small layout");
    assert.equal(asking.style["border-color"], color.controlBorder);
    assert.equal(asking.style.color, color.text);
  });
});

describe("an IconButton that asks", () => {
  test("shows its question after its bin and keeps its name", () => {
    const markup = html(IconButton, { icon: "trash-2", label: "Remove Ash from Other names", kind: "remove", asks: "Remove?" });
    const [button] = tags(markup, "button");
    assert.equal(button?.words, "Remove?");
    assert.equal(button.attributes["aria-label"], "Remove Ash from Other names");
    assert.ok(markup.indexOf(BIN) !== -1 && markup.indexOf(BIN) < markup.indexOf("Remove?</span>"));
  });
});

describe("MarkedName", () => {
  test("a whole name has its mark after its last word, which takes no room from its other lines, and a cut one beside it", () => {
    const named = { title: "Old Marrow", mark: "missing" } as const;
    assert.match(html(MarkedName, { ...named, whole: true }), /data-words=""[^>]*><span[^>]*><span[^>]*>Old Marrow<\/span><span[^>]*data-ends-name=""[^>]*><svg/);
    assert.match(html(MarkedName, named), /data-words=""[^>]*>Old Marrow<\/span><svg/);
    for (const markup of [html(MarkedName, named), html(MarkedName, { ...named, whole: true })]) assert.match(markup, /aria-hidden="true" data-words=""/, "a screen reader hears the words alone");
  });
});

describe("GoRow", () => {
  test("is one link with an arrow right at its end", () => {
    const markup = html(GoRow, { href: "/c/1", children: "Lanterns of Vel" });
    const [link] = tags(markup, "a");
    assert.equal(link?.attributes.href, "/c/1");
    assert.equal(link.words, "Lanterns of Vel");
    assert.ok(markup.indexOf(RIGHT) > markup.indexOf("Lanterns of Vel"));
    assert.equal(link.style["text-decoration-line"], "none");
  });
});

describe("Foot", () => {
  const foot = (props: { phone?: boolean; column?: boolean; over?: boolean; oneLine?: boolean; far?: string }) => {
    const markup = html(FootOn, { phone: false, column: false, ...props, leave: createElement("i", null, "Cancel"), children: createElement("b", null, "Save") });
    return { markup, order: [...markup.matchAll(/<(?:i|b)>(\w+)</g)].map((m) => m[1]), line: tags(markup, "div")[0]!.style };
  };

  test("in the page it ends at the left with the main step first", () => {
    const { order, line, markup } = foot({});
    assert.deepEqual(order, ["Save", "Cancel"]);
    assert.equal(line["justify-content"], "flex-start");
    // On one line 8 px between the two targets, and under each other their left edges on one line.
    assert.match(markup, /column-gap:20px;row-gap:8px.*Save.*margin-inline:-12px[^>]*><i>Cancel/);
  });

  test("over the page it ends at the right with the main step last", () => {
    const { order, line, markup } = foot({ over: true });
    assert.deepEqual(order, ["Cancel", "Save"]);
    assert.equal(line["justify-content"], "flex-end");
    // On one line 8 px between the two targets.
    assert.equal(line["column-gap"], "20px");
    assert.match(markup, /margin-right:-12px[^>]*><i>Cancel/);
  });

  test("at the right the way out goes under a main step that takes the line, and the word that it worked under both", () => {
    for (const props of [{ over: true }, { column: true }, { over: true, phone: true, column: true }]) assert.equal(foot(props).line["flex-wrap"], "wrap-reverse");
    const said = html(FootOn, { phone: true, column: true, said: { word: "Saved", shown: true }, leave: createElement("i", null, "Cancel"), children: createElement("b", null, "Save") });
    assert.match(said, /order:-1[^>]*>Saved/);
    // Alone, on one line in any case, or with a red button that must stay under them, the lines go down.
    for (const props of [{}, { over: true, oneLine: true }, { over: true, far: "Delete" }]) assert.equal(foot(props).line["flex-wrap"], "wrap");
  });

  test("a narrow column of the page ends at the right too, with the main step last", () => {
    const { order, line } = foot({ column: true });
    assert.deepEqual(order, ["Cancel", "Save"]);
    assert.equal(line["justify-content"], "flex-end");
  });

  test("in a narrow column, and over a phone's page, the main step fills what the way out leaves, whose letters stand on the edge", () => {
    for (const props of [{ over: true, phone: true, column: true }, { phone: true, column: true }, { column: true }, { over: true, oneLine: true, phone: true, column: true }]) {
      const { markup } = foot(props);
      assert.match(markup, /margin-left:-12px[^>]*><i>Cancel/);
      assert.match(markup, /<span data-main-fills=""[^>]*justify-content:flex-end/);
    }
    // A dialog over a laptop's page is as narrow, and its button stays as wide as its words, as in a wide form and on a
    // phone held sideways.
    for (const props of [{ over: true }, { over: true, column: true }, { over: true, phone: true }, { over: true, oneLine: true }, { over: true, oneLine: true, column: true }, { phone: true }, {}]) assert.doesNotMatch(foot(props).markup, /data-main-fills/);
    // Without a way out nothing says which end, and what isn't a main step starts where the words do.
    const alone = html(FootOn, { phone: true, column: true, children: createElement("b", null, "Restore") });
    assert.match(alone, /data-main-fills=""[^>]*justify-content:flex-start/);
  });

  test("only the main step fills a narrow column, and a second one the line it has to itself, never a red button", async () => {
    const css = await readFile(here("../globals.css"), "utf8");
    const fills = [...css.matchAll(/([^{}]*data-main-fills[^{}]*)\{([^}]*)\}/g)].map((m) => [m[1]!.replace(/\/\*[\s\S]*?\*\//g, "").trim(), m[2]!.trim()]);
    assert.deepEqual(fills, [
      ['[data-main-fills]:has(> [data-kind="main"])', "flex: 1 1 auto;"],
      // Beside a second step it takes the room that is left, all but a thousandth.
      ['[data-main-fills] > [data-kind="main"]', "flex: 1000 1 auto !important;"],
      ['[data-main-fills] > [data-kind="main"] ~ [data-kind="act"]', "flex: 1 1 auto !important;"],
      // What takes something away then goes to a line of its own, or it would stand right beside the widened step.
      ['[data-main-fills]:has(> [data-kind="main"]) ~ [data-far]', "flex: 1 0 100%;"],
    ]);
    assert.match(foot({ column: true, far: "Delete" }).markup, /<span data-main-fills="".*<\/span><span data-far=""[^>]*justify-content:flex-end[^>]*>Delete/);
  });

  test("where the main step's words change, the way out keeps the other end of the line, however wide it is", () => {
    const { order, line, markup } = foot({ over: true, oneLine: true });
    assert.deepEqual(order, ["Cancel", "Save"]);
    assert.equal(line["justify-content"], "flex-end");
    assert.match(markup, /margin-left:-12px[^>]*><i>Cancel.*justify-content:flex-end[^>]*flex:1 1 0/);
    // Never nearer than that on a laptop. On a phone it fills what the way out leaves, where a thumb is.
    for (const column of [false, true]) assert.equal(foot({ over: true, oneLine: true, column }).line["column-gap"], "100px");
    assert.equal(foot({ over: true, oneLine: true, phone: true, column: true }).line["column-gap"], "8px");
  });

  test("a way out alone has its letters on the edge the others would stand on", () => {
    const alone = (over: boolean, phone: boolean) => html(FootOn, { phone, column: false, over, leave: createElement("i", null, "Done") });
    for (const phone of [false, true]) {
      assert.match(alone(true, phone), /justify-content:flex-end.*margin-right:-12px/);
      assert.match(alone(false, phone), /justify-content:flex-start.*margin-left:-12px/);
    }
  });

  test("what takes something away stands at the other end", () => {
    assert.match(foot({ far: "Delete" }).markup, /margin-left:auto[^>]*>Delete/);
  });
});

describe("a field and a list to pick from", () => {
  // On a select for a field too, since `tags()` reads no element without an end tag, as an input is.
  const drawn = (look: ReturnType<typeof fieldLook>) => tags(html(() => createElement("select", look), {}), "select")[0]!;

  test("answer a mouse on their edge alone, and keep a red one that says the value cannot be", () => {
    for (const look of [fieldLook(), selectLook()]) {
      const { attributes, style } = drawn(look);
      assert.deepEqual([attributes["data-kind"], attributes["data-at-rest"]], ["type", ""]);
      assert.deepEqual([style["border-color"], style["--kind-hover-edge"]], [color.controlBorder, color.textMuted]);
      assert.equal(style["--kind-hover-fill"], style["background-color"]);
    }
    const wrong = drawn(fieldLook({ wrong: true })).style;
    assert.deepEqual([wrong["border-color"], wrong["--kind-hover-edge"], wrong["--kind-press-edge"]], [color.dangerText, color.dangerText, color.dangerText]);
  });

  test("a list that is off has its arrow in the color of its words, and the browser dims neither", () => {
    const stroke = (words: string) => encodeURIComponent(`stroke="${words}"`);
    const { attributes, style } = drawn(selectLook({ off: true }));
    assert.deepEqual([attributes["data-off"], attributes["data-at-rest"], style.color, style.opacity], ["", undefined, color.textDisabled, "1"]);
    // From the whole attribute: `style` ends each rule at a semicolon, as the one in the address's own quotes.
    assert.ok(attributes.style?.includes(stroke(color.textDisabled)));
    assert.ok(drawn(selectLook()).attributes.style?.includes(stroke(color.text)));
  });
});

describe("a box, a switch and a circle", () => {
  const noop = () => {};
  /** The browser's own control, which is an empty element, and the marks drawn for it. */
  const drawn = (markup: string) => ({ control: /<input ([^>]*)>/.exec(markup)![1]!, marks: markup.slice(0, markup.indexOf("<input ")) });

  test("each lies whole under the browser's own control, which has no look and says what it is", () => {
    for (const [markup, says] of [
      [html(TickBox, { checked: true, onChange: noop }), 'type="checkbox"'],
      [html(Switch, { checked: true, onChange: noop }), 'role="switch"'],
      [html(Circle, { name: "who", checked: true, onChange: noop }), 'type="radio"'],
    ] as const) {
      const { control, marks } = drawn(markup);
      assert.ok(control.includes(says) && control.includes('checked=""'), says);
      assert.match(control, /appearance:none;.*position:absolute;inset:0;width:100%;height:100%;.*background:transparent/, says);
      assert.match(marks, /aria-hidden="true"/, says);
      assert.ok(marks.includes(`border-color:${color.crest}`), `${says} is yellow once it is on`);
    }
  });

  test("off, each has the bright edge of a field and no sign inside but the switch's knob, at its start", () => {
    for (const markup of [html(TickBox, { checked: false, onChange: noop }), html(Switch, { checked: false, onChange: noop }), html(Circle, { name: "who", checked: false, onChange: noop })]) {
      const { marks } = drawn(markup);
      assert.ok(marks.includes(`border-color:${color.controlBorder}`) && marks.includes(`background-color:${color.bg}`), marks);
      assert.doesNotMatch(marks, new RegExp(`<svg|${color.crest}|flex-end`));
    }
  });
});

describe("HeldRoom", () => {
  test("keeps the room of all the words that can stand there, and only the ones that do are on the page", () => {
    const markup = html(HeldRoom, { room: ["Players read.", "Viewers read what the party reads."], children: "DMs run the campaign." });
    assert.equal(markup.match(/grid-area:1 \/ 1/g)?.length, 3, "all on one spot");
    assert.equal(markup.match(/aria-hidden="true" style="[^"]*visibility:hidden/g)?.length, 2);
    assert.equal(markup.replace(/<[^>]*>/g, ""), "DMs run the campaign.");
  });
});

describe("NewPasswordField", () => {
  test("fills in from a flat patch, and has the room of the longest suggestion before one is made", () => {
    const markup = html(NewPasswordField, { id: "password", label: "Password", value: "", onChange: () => {} });
    const { style } = tags(markup, "button")[0]!;
    assert.equal(style["border-color"], "transparent", "no edge: a tap sends nothing");
    assert.equal(style["background-color"], color.patch);
    const held = [...markup.matchAll(/<span data-room="([^"]*)"/g)].map((m) => m[1]).join("");
    assert.match(held, /^Your password: [a-z]+(-[a-z]+){4}$/);
    const widest = Math.max(...WORDS.map((word) => word.length));
    assert.ok(held.slice("Your password: ".length).split("-").every((word) => word.length === widest), held);
    assert.ok(markup.includes("Five words that are easy to read and type."));
    assert.match(markup, /<span role="status"><\/span>/, "the live region is there before it speaks");
  });
});

describe("Button", () => {
  const drawnButton = (props: Record<string, unknown>) => tags(html(Button, { children: "Save", ...props }), "button")[0]!;

  test("wears a sign before its words, which adds nothing to its name", () => {
    const markup = html(Button, { sign: "trash-2", children: "Revoke" });
    assert.ok(markup.indexOf(BIN) > 0 && markup.indexOf(BIN) < markup.indexOf("Revoke"));
    assert.match(markup, /<svg[^>]*aria-hidden="true"/);
    assert.ok(!html(Button, { children: "Revoke" }).includes("<svg"));
  });

  test("has one edge that is seen, and only the main step is yellow", () => {
    assert.equal(drawnButton({}).style["border-color"], color.controlBorder);
    assert.equal(drawnButton({ kind: "remove" }).style["border-color"], color.controlBorder);
    assert.equal(drawnButton({ kind: "main" }).style["background-color"], color.crest);
  });

  test("a way out has no box and is no smaller to tap", () => {
    const { style } = drawnButton({ kind: "leave" });
    assert.deepEqual([style["background-color"], style["border-color"], style.color], ["transparent", "transparent", color.text]);
    assert.equal(style["min-height"], "44px");
  });

  test("off has no color, says so to a screen reader and keeps the keyboard's focus", () => {
    for (const kind of ["main", "act", "remove"]) {
      const { attributes, style } = drawnButton({ kind, disabled: true, "aria-describedby": "why" });
      assert.deepEqual([style["background-color"], style["border-color"], style.color, style.cursor], [color.surfaceRaised, color.border, color.textDisabled, "default"], kind);
      assert.equal(attributes["aria-disabled"], "true", kind);
      assert.equal(attributes["aria-describedby"], "why", kind);
      assert.ok(!("disabled" in attributes), `${kind}: a disabled button would lose the focus, and its description with it`);
    }
  });

  test("a busy button takes no second tap, but for one whose work may stop unheard", () => {
    const pressed = (props: Partial<ComponentProps<typeof Button>>) => {
      let taps = 0;
      const made = Button({ children: "Sign in with Example ID", "aria-busy": true, ...props, onClick: () => void taps++ }) as ReactElement<{ onClick(e: unknown): void }>;
      made.props.onClick({ preventDefault() {} });
      return taps;
    };
    assert.deepEqual([pressed({}), pressed({ mayStop: true }), pressed({ mayStop: true, disabled: true })], [0, 1, 0]);
  });

  test("busy keeps its look and gets a spinner before its words, with a sign and without", () => {
    const rest = drawnButton({ kind: "main" }).style;
    const busy = drawnButton({ kind: "main", "aria-busy": true });
    for (const part of ["background-color", "border-color", "color", "padding-inline", "min-height"]) assert.equal(busy.style[part], rest[part], part);
    for (const props of [{}, { sign: "log-out" as const }]) {
      const markup = html(Button, { ...props, "aria-busy": true, children: "Sign out" });
      assert.ok(markup.indexOf("data-hoard-spinner") > 0 && markup.indexOf("data-hoard-spinner") < markup.indexOf("Sign out"));
      assert.ok(!html(Button, { ...props, children: "Sign out" }).includes("data-hoard-spinner"));
    }
  });

  test("a spinner's still mark, for whoever asked for less motion, is a circle of eight solid dots from large to small", () => {
    const markup = html(Spinner, { size: 16 });
    const dots = [...markup.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g)].map((m) => m.slice(1).map(Number) as [number, number, number]);
    assert.equal(dots.length, 8);
    for (const [cx, cy] of dots) assert.ok(Math.abs(Math.hypot(cx - 12, cy - 12) - 9) < 0.01, `${cx}, ${cy} is on the circle`);
    assert.deepEqual(dots.map(([, , r]) => r), dots.map(([, , r]) => r).toSorted((a, b) => b - a));
    assert.ok(markup.includes('fill="currentColor"') && !markup.includes("opacity"));
  });

  test("two quick taps send one request, whoever forgets to check, and the second one doesn't send its form either", () => {
    let [sent, stopped, busy] = [0, 0, false];
    for (const part of [Button, ShowMore]) {
      [sent, stopped, busy] = [0, 0, false];
      const tap = () => {
        const send = () => {
          sent++;
          busy = true;
        };
        const drawn = (part === Button ? Button({ "aria-busy": busy || undefined, onClick: send }) : ShowMore({ busy, onClick: send })) as { props: { onClick: (e: unknown) => void } };
        drawn.props.onClick({ preventDefault: () => stopped++ });
      };
      tap();
      tap();
      assert.deepEqual([sent, stopped], [1, 1], part.name);
    }
  });

  test("armed has a red edge as well as red words", () => {
    assert.equal(drawnButton({ kind: "remove", armed: true }).style["border-color"], color.danger);
  });

  test("a link drawn as one has the same look and is still a link", () => {
    const [link] = tags(html(ButtonLink, { href: "/campaigns/new", kind: "main", children: "New campaign" }), "a");
    assert.equal(link?.attributes.href, "/campaigns/new");
    for (const part of ["background-color", "border-color", "color", "padding-inline", "min-height"]) assert.equal(link.style[part], drawnButton({ kind: "main" }).style[part], part);
    assert.equal(link.style["text-decoration-line"], "none");
  });
});

describe("ShowMore", () => {
  test("is words with an arrow down, on the edge its rows' words stand on, and says nothing of open or shut", () => {
    const markup = html(ShowMore, { edge: 36, onClick: () => {} });
    const [button] = tags(markup, "button");
    assert.equal(button?.words, "Show more");
    assert.ok(markup.includes(DOWN));
    assert.equal("aria-expanded" in button.attributes, false);
    assert.equal(button.style["margin-left"], "24px", "12 px of its target stand before its letters");
  });

  test("turns while the next part is on its way", () => {
    const markup = html(ShowMore, { busy: true, onClick: () => {} });
    assert.equal(tags(markup, "button")[0]?.attributes["aria-busy"], "true");
    assert.ok(markup.includes("data-hoard-spinner") && !markup.includes(DOWN));
  });
});

describe("a page in a list", () => {
  const entry = { campaignId: "c", pageId: "p", type: "person", cover: null, size: 28, title: "Sabine Korr", lines: "Held by the ferry" } as const;

  test("that goes somewhere ends in an arrow, as a card or as a line of one", () => {
    for (const go of ["row", "line"] as const) {
      const markup = html(PageEntry, { ...entry, go });
      const [link] = tags(markup, "a");
      assert.equal(link?.attributes.href, "/c/c/pages/p");
      assert.ok(markup.indexOf(RIGHT) > markup.indexOf("Held by the ferry"), "the arrow comes last");
      assert.equal(link.style["border-width"], go === "row" ? "1px" : "0");
      assert.equal(link.style["text-decoration-line"], "none", "a row is no underlined word");
    }
  });

  test("a mark with no line under its name stands in the row's middle, as the name does", () => {
    const mark = (lines: string | null) => tags(html(PageEntry, { campaignId: "c", pageId: "p", type: "person", cover: null, size: 28, go: "row", covers: false, lines, title: "Mira Vell" }), "span")[0]!.style;
    assert.equal(mark(null)["align-self"], "center");
    assert.deepEqual([mark("Location: Saltmere")["align-self"], mark("Location: Saltmere")["margin-top"]], ["flex-start", "2px"], "level with the name's own line of 20 px");
  });

  test("a mark in a cover's slot is level with the name alone, and a cover with the name and the line under it", () => {
    const top = (cover: ListCover | null) => tags(html(PageEntry, { ...entry, cover }), "span")[0]!.style["margin-top"];
    assert.equal(top(null), "-4px", "the middle of its 28 px stands 10 px down, in the middle of the name's 20");
    assert.equal(top({ id: "i", width: 100, height: 100, x: 0.5, y: 0.5 }), "6px", "20 px down, between the two lines");
  });

  test("keeps a cover's room for its mark only where another row has a cover", () => {
    const slot = (covers: boolean) => /data-cover-slot="" style="([^"]*)"/.exec(html(PageEntry, { ...entry, go: "row", covers }))![1]!;
    assert.match(slot(true), /width:28px/);
    assert.match(slot(false), /width:16px/);
  });
});

describe("the path at the top", () => {
  const crumbs = [{ words: "The Drowned Orchard", href: "/c/c" }, { words: "Lore", href: "/c/c/lore" }, { words: "Saltmere" }];
  const path = (narrow: boolean) => html(Header, { crumbs: narrow ? crumbs.slice(1) : crumbs, narrow, onMenu: null, account: null });

  test("goes back up by underlined links, and where you are goes nowhere", () => {
    const steps = tags(path(false), "a");
    assert.deepEqual(
      steps.map((step) => [step.words, step.attributes.href, step.style["text-decoration"], step.style.color]),
      [
        ["The Drowned Orchard", "/c/c", "underline", color.link],
        ["Lore", "/c/c/lore", "underline", color.link],
      ],
    );
    assert.equal(/<span[^>]*aria-current="page"[^>]*>([^<]*)</.exec(path(false))?.[1], "Saltmere");
  });

  test("a finger hits past a short word, and two steps leave 4 px between them", () => {
    const [campaign, section] = tags(path(false), "a").map((step) => step.style);
    // The line's 20 px with 12 px over and under it.
    assert.equal(campaign!["padding-block"], "12px");
    assert.deepEqual([section!["padding-left"], section!["padding-right"]], ["4px", "12px"]);
    assert.deepEqual([campaign!["min-width"], section!["min-width"]], ["44px", "44px"], "in every font");
    // The "/" and its room are 1em, of 14 px.
    assert.equal(14 - Number.parseInt(campaign!["padding-right"]!, 10) - Number.parseInt(section!["padding-left"]!, 10), 4);
  });

  test("on a phone the step before never gives up its room to the page's own name", () => {
    const [before, here] = tags(path(true), "li");
    assert.equal(before?.style["flex-shrink"], "0");
    assert.equal(here?.style["flex-shrink"], "1");
  });
});
