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
 * step, only where one of the controls `after` it would come there, since
 * it is a hole in the step's card. What the page needs only to scroll
 * stands after its last card. `room` is how much further the page can
 * scroll as it is, and `back` how far up.
 */
export function stepScroll({ finger, step, controls, after, view, room, back }: { finger: Box; step: Box; controls: readonly Box[]; after: readonly Box[]; view: { top: number; bottom: number }; room: number; back: number }): { by: number; under: number; end: number } {
  const whole = Math.max(0, Math.min(step.bottom + EDGE - view.bottom, step.top - view.top));
  const most = Math.max(0, step.top - view.top);
  const near = (c: Box) => c.left < finger.right + APART && c.right > finger.left - APART;
  const clear = (c: Box, by: number) => c.bottom - by <= finger.top - APART || c.top - by >= finger.bottom + APART;
  const beside = controls.filter(near);
  const free = (by: number) => by >= -back && by <= most && beside.every((c) => clear(c, by));
  const stops = [whole, 0, ...beside.flatMap((c) => [c.bottom - finger.top + APART, c.top - finger.bottom - APART])].filter(free);
  const hidden = (by: number, edge: number) => controls.filter((c) => c.bottom + edge - by > view.bottom || c.top - by < view.top).length;
  // One in view with less room under it than the edge's looks cut off, so of the stops that show as many the roomier wins.
  const by = stops.sort((a, b) => hidden(a, 0) - hidden(b, 0) || hidden(a, EDGE) - hidden(b, EDGE) || Math.abs(a - whole) - Math.abs(b - whole))[0] ?? 0;
  // A control that comes after the step goes no further up than under the finger, or all the way past it.
  const following = after.filter(near);
  const under = [0, ...following.map((c) => finger.bottom + APART - (c.top - by))].filter((down) => down >= 0 && following.every((c) => clear(c, by - down))).sort((a, b) => a - b)[0] ?? 0;
  return { by, under, end: Math.max(0, by - room - under) };
}
