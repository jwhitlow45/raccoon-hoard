import assert from "node:assert/strict";
import { test } from "node:test";
import { hearPresses } from "./useAfterPress.ts";

/**
 * Which presses a field's name waits for, and what ends the wait. A wait
 * that nothing ends would keep the name off its list, and unsaved, until
 * the next press (WORDS-OPUS-3).
 */

function heardOf(...events: (string | [string, object])[]): boolean[] {
  const window = new EventTarget();
  const heard: boolean[] = [];
  const stop = hearPresses(window, (down) => heard.push(down));
  const send = (event: string | [string, object]) => {
    const [type, more] = typeof event === "string" ? [event, {}] : event;
    window.dispatchEvent(Object.assign(new Event(type), more));
  };
  events.forEach(send);
  stop();
  send(["mousedown", { button: 0, ctrlKey: false }]);
  return heard;
}

const MAIN: [string, object] = ["mousedown", { button: 0, ctrlKey: false }];

test("the main button's press begins a wait, and no other button's nor one with Ctrl, which opens the system's menu", () => {
  assert.deepEqual(heardOf(MAIN), [true]);
  assert.deepEqual(heardOf(["mousedown", { button: 2, ctrlKey: false }], ["mousedown", { button: 1, ctrlKey: false }], ["mousedown", { button: 0, ctrlKey: true }]), [false, false, false]);
});

test("the button coming up ends the wait, and so does all that takes the press away without that", () => {
  for (const end of ["mouseup", "dragend", "contextmenu", "pointercancel", "keydown", "blur"]) assert.deepEqual(heardOf(MAIN, end), [true, false], end);
});
