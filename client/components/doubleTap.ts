import { DoubleTap } from "../lib/doubleTap.ts";

const taps = new DoubleTap();

/** The finger, the pen or the mouse of a press. A click made with none says so by its `detail`, and holds no place. */
const placeOf = (e: MouseEvent) => (e.type === "click" && e.detail === 0 ? null : { x: e.clientX, y: e.clientY });

function hearPress(e: MouseEvent): void {
  if (!e.isTrusted) return;
  const at = placeOf(e);
  if (taps.refuses(at, e.timeStamp)) {
    // The first events of a press go with its click, or it would put the focus, and a phone's keyboard, in a field there.
    e.preventDefault();
    e.stopPropagation();
  } else if (e.type === "click") taps.pressed(at);
}

// At the window and as the file loads, before any control hears the press. A test loads it with no window.
if (typeof window !== "undefined") for (const type of ["pointerdown", "mousedown", "click"] as const) window.addEventListener(type, hearPress, true);

/**
 * For a moment after what a press asked for has come up on the page, or
 * gone from it, a second tap in the same place does nothing: a button that
 * deletes may stand there now. Called as the page changes, before it is
 * drawn. A change that no press here brought is `guardPage()`'s, which
 * takes every press, or `useGuardAsTaken()`'s, which takes every one by a
 * finger or the mouse (client/components/rowsInPlace.ts).
 *
 * The press is the last one that made a click. What does as it says before
 * its click, as a line of the `/` menu, hands over its own event, `by`
 * (WORDS-OPUS-8). Noting each press as it begins would take the click of
 * one under way elsewhere as an answer comes.
 */
export function guardDoubleTap(by?: MouseEvent): void {
  taps.answered(performance.now(), by && placeOf(by));
}
