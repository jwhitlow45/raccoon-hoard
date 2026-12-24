/**
 * How far the page scrolls as a step opens past the window's edge
 * (docs/design/ux-pass.md, section 6). No DOM here, so it is tested with
 * plain numbers.
 */

/** A box in the pixels it is laid out in (scale.ts). */
export type Box = { top: number; bottom: number; left: number; right: number };

/** What stays free under the step, and between the finger and the nearest control. */
const EDGE = 16;
const APART = 4;

/**
 * The pixels to scroll by. The step stands under `opener`, so scrolling it
 * into view could bring one of its `controls` under the finger that just
 * opened it. This stops as near to all of the step as leaves that spot
 * free, and never sends the spot past the step's end, where something else
 * of the page begins. `room` is how much further the page can scroll.
 */
export function stepScroll({ opener, step, controls, view, room }: { opener: Box; step: Box; controls: readonly Box[]; view: { top: number; bottom: number }; room: number }): number {
  const whole = Math.min(step.bottom + EDGE - view.bottom, step.top - view.top);
  if (whole <= 0) return 0;
  const most = Math.max(0, Math.min(room, step.bottom - opener.bottom));
  const beside = controls.filter((c) => c.left < opener.right + APART && c.right > opener.left - APART);
  const free = (by: number) => by >= 0 && by <= most && beside.every((c) => c.bottom - by <= opener.top - APART || c.top - by >= opener.bottom + APART);
  // Nothing of the step is under the opener before it scrolls, so there is always one that is free.
  const stops = [Math.min(whole, most), 0, ...beside.flatMap((c) => [c.bottom - opener.top + APART, c.top - opener.bottom - APART])].filter(free);
  return stops.reduce((best, by) => (Math.abs(by - whole) < Math.abs(best - whole) ? by : best), 0);
}
