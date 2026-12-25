import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

/** The guard as the page's own events reach it, in the order a browser sends them (WORDS-02). */

type Heard = { type: string; isTrusted: boolean; clientX: number; clientY: number; detail: number; timeStamp: number; preventDefault(): void; stopPropagation(): void };
const hears = new Map<string, (e: Heard) => void>();
Object.assign(globalThis, { window: { addEventListener: (type: string, hear: (e: Heard) => void, capture: boolean) => (assert.equal(capture, true), hears.set(type, hear)) } });
const { guardDoubleTap } = await import("./doubleTap.ts");

let now = 0;
performance.now = () => now;
// Long after the test before, whose guard is over.
beforeEach(() => (now += 10_000));

type Kind = "pointerdown" | "mousedown" | "click";
let stopped = 0;
const event = (type: Kind, [x, y]: readonly [number, number], detail = 1): Heard => ({ type, isTrusted: true, clientX: x, clientY: y, detail: type === "pointerdown" ? 0 : detail, timeStamp: performance.now(), preventDefault: () => stopped++, stopPropagation: () => stopped++ });

/** Sends one event to the window. Whether it goes on to the page. */
function sent(type: Kind, at: readonly [number, number], detail?: number): boolean {
  stopped = 0;
  hears.get(type)!(event(type, at, detail));
  return stopped === 0;
}

const pressed = (at: readonly [number, number]) => [sent("pointerdown", at), sent("mousedown", at), sent("click", at)];
const TEXT = [300, 700] as const;
const LINE = [340, 420] as const;

test("a line of the / menu, which does what it says at mousedown, takes the second tap with it and none where the text was clicked before", () => {
  assert.deepEqual(pressed(TEXT), [true, true, true]);
  assert.equal(sent("pointerdown", LINE), true);
  assert.equal(sent("mousedown", LINE), true);
  // The menu is gone before the click, which the browser then never sends.
  guardDoubleTap(event("mousedown", LINE) as unknown as MouseEvent);
  assert.deepEqual(pressed(LINE), [false, false, false], "the text lies there now");
  assert.deepEqual(pressed(TEXT), [true, true, true]);
});

test("a press under way elsewhere as the answer to the one before it comes keeps its own click (WORDS-OPUS-8)", () => {
  assert.deepEqual(pressed(TEXT), [true, true, true]);
  assert.equal(sent("pointerdown", LINE), true);
  assert.equal(sent("mousedown", LINE), true);
  guardDoubleTap();
  assert.equal(sent("click", LINE), true);
  assert.deepEqual(pressed(TEXT), [false, false, false]);
});

test("a click with no finger or mouse, whose events say where its control stands, takes the place away", () => {
  assert.deepEqual(pressed(TEXT), [true, true, true]);
  assert.equal(sent("click", TEXT, 0), true);
  guardDoubleTap();
  assert.deepEqual(pressed(TEXT), [true, true, true]);
});
