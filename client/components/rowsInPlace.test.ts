import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { pressedOn } from "./rowsInPlace.ts";

/** An element as the page nests it, with no browser to ask. */
class Box {
  readonly name: string;
  readonly parent: Box | null;
  constructor(name: string, parent: Box | null) {
    this.name = name;
    this.parent = parent;
  }
  contains(other: Box | null): boolean {
    for (let box = other; box; box = box.parent) if (box === this) return true;
    return false;
  }
  closest(selector: string): Box | null {
    const names = selector.split(", ");
    for (let box: Box | null = this; box; box = box.parent) if (names.includes(box.name)) return box;
    return null;
  }
}

const on = (list: Box, target: Box) => pressedOn(list as unknown as Element, target as unknown as Element);

describe("whether a press landed on the list that hears it", () => {
  const body = new Box("body", null);
  const list = new Box("ul", body);
  const row = new Box("li", list);

  test("one on a row's button did", () => {
    assert.equal(on(list, new Box("button", row)), true);
    assert.equal(on(list, list), true);
  });

  test("one in a card that a row draws elsewhere on the page did not", () => {
    assert.equal(on(list, new Box("button", new Box("section", body))), false);
  });

  test("one in a dialog or a menu that stands in its row but is drawn over the page did not", () => {
    assert.equal(on(list, new Box("button", new Box("dialog", row))), false);
    assert.equal(on(list, new Box("button", new Box("[popover]", row))), false);
  });

  test("a list that stands in a dialog itself hears its own rows, and not the menu over them", () => {
    const inDialog = new Box("ul", new Box("dialog", body));
    const itsRow = new Box("li", inDialog);
    assert.equal(on(inDialog, new Box("button", itsRow)), true);
    assert.equal(on(inDialog, new Box("button", new Box("[popover]", itsRow))), false);
  });
});

test("where the finger pressed is known until a key is pressed, whether or not the key makes a click (MEMBERS-FIRST-OPUS-6)", async () => {
  const heard = new Map<string, Array<(e: unknown) => void>>();
  const globals = globalThis as { window?: unknown; location?: unknown };
  const had = globals.window;
  globals.location = { pathname: "/" };
  globals.window = { addEventListener: (type: string, hears: (e: unknown) => void) => void heard.set(type, [...(heard.get(type) ?? []), hears]) };
  try {
    const { pressedPlace } = (await import(`./rowsInPlace.ts?${"keys"}`)) as typeof import("./rowsInPlace.ts");
    const does = (type: string, e: object) => heard.get(type)?.forEach((hears) => hears({ type, isTrusted: true, timeStamp: 5_000, ...e }));
    const box = { top: 100, left: 16, right: 116, bottom: 144, width: 100, height: 44 };
    does("pointerdown", {});
    does("click", { target: { closest: () => ({ getBoundingClientRect: () => box }) }, detail: 1 });
    assert.deepEqual(pressedPlace(), box);
    does("keydown", { key: "Enter" });
    assert.equal(pressedPlace(), null);
  } finally {
    globals.window = had;
    delete globals.location;
  }
});
