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
 * The pixels to scroll by, and the empty room that the page needs for it:
 * `under` the step, and at its own `end`. The step stands under what opened it, so scrolling it into
 * view could bring one of its `controls` under the `finger` that did. This
 * goes on past all of the step until they stand over that spot, or where
 * the question's first line would go out of sight stops short of it.
 *
 * What asks before it deletes is often the last thing on its page, which
 * then has no more to scroll, or something else would come to where the
 * finger is. What holds the rest away from the finger stands under the
 * step. What the page needs only to scroll stands after its last card,
 * where it is no hole in the step's own. `room` is how much further the
 * page can scroll as it is, and `back` how far up.
 */
export function stepScroll({ finger, step, controls, view, room, back }: { finger: Box; step: Box; controls: readonly Box[]; view: { top: number; bottom: number }; room: number; back: number }): { by: number; under: number; end: number } {
  const whole = Math.max(0, Math.min(step.bottom + EDGE - view.bottom, step.top - view.top));
  const most = Math.max(0, step.top - view.top);
  const beside = controls.filter((c) => c.left < finger.right + APART && c.right > finger.left - APART);
  const free = (by: number) => by >= -back && by <= most && beside.every((c) => c.bottom - by <= finger.top - APART || c.top - by >= finger.bottom + APART);
  const stops = [whole, 0, ...beside.flatMap((c) => [c.bottom - finger.top + APART, c.top - finger.bottom - APART])].filter(free);
  const hidden = (by: number, edge: number) => controls.filter((c) => c.bottom + edge - by > view.bottom || c.top - by < view.top).length;
  // One in view with less room under it than the edge's looks cut off, so of the stops that show as many the roomier wins.
  const by = stops.sort((a, b) => hidden(a, 0) - hidden(b, 0) || hidden(a, EDGE) - hidden(b, EDGE) || Math.abs(a - whole) - Math.abs(b - whole))[0] ?? 0;
  // What stands after the step comes no further up than under the finger, where the step reached that far.
  const past = finger.bottom <= step.bottom ? finger.bottom - (step.bottom - by) : 0;
  const under = past > 0 ? past + APART : 0;
  return { by, under, end: Math.max(0, by - room - under) };
}
