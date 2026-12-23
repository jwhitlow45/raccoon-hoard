import assert from "node:assert/strict";
import { test } from "node:test";
import { pressEnterOnce } from "./heldKey.ts";

type Tag = "button" | "input" | "textarea" | "[contenteditable=true]";

/** What has the focus, as the guard asks about it. */
const control = (tag: Tag) => ({ matches: (selector: string) => selector.split(", ").includes(tag) }) as unknown as Element;

/** Enter as the window hears it from `target`: whether it was let through to the control there. */
function enter(host: EventTarget, target: Element | null, over: Partial<KeyboardEvent> = {}): boolean {
  const e = new Event("keydown", { cancelable: true, bubbles: true });
  let stopped = false;
  Object.defineProperty(e, "target", { value: target });
  Object.assign(e, { key: "Enter", repeat: false, ctrlKey: false, metaKey: false, isComposing: false, ...over, stopPropagation: () => (stopped = true) });
  host.dispatchEvent(e);
  assert.equal(e.defaultPrevented, stopped, "the browser and the page's own handlers are kept from it together");
  return !stopped;
}

function guarded(): EventTarget {
  const host = new EventTarget();
  pressEnterOnce(host);
  return host;
}

const held = { repeat: true };

test("a held Enter is one press on a button and in a field, and a second press is its own", () => {
  const host = guarded();
  for (const el of [control("button"), control("input")]) {
    for (let press = 0; press < 2; press++) {
      assert.equal(enter(host, el), true);
      for (let i = 0; i < 3; i++) assert.equal(enter(host, el, held), false, `press ${press}, repeat ${i}`);
    }
  }
  assert.equal(enter(host, null, held), false, "on the page itself");
});

test("a text of several lines keeps the repeats of an Enter that began in it, and none of one that opened it", () => {
  const host = guarded();
  for (const text of [control("textarea"), control("[contenteditable=true]")]) {
    enter(host, text);
    assert.equal(enter(host, text, held), true);
    assert.equal(enter(host, text, { ...held, metaKey: true }), false, "a shortcut types no line");
    enter(host, control("button"));
    assert.equal(enter(host, text, held), false);
  }
});

test("other keys repeat, and so does an Enter that picks a word being composed", () => {
  const host = guarded();
  for (const key of ["ArrowDown", " ", "Tab", "a"]) assert.equal(enter(host, control("button"), { key, ...held }), true, key);
  assert.equal(enter(host, control("input"), { ...held, isComposing: true }), true);
});
