/*
 * The phone's index follows a finger that pulls it back toward the left
 * edge, and closes when let go far or fast enough (components/MenuSheet.tsx).
 * The rules are here, without a DOM, so they are tested on plain numbers
 * (sheetSwipe.test.ts).
 */

/** How far a finger moves before the move counts as a pull or a scroll, so a tap with a little wobble stays a tap. */
export const SWIPE_SLOP = 10;
/** A pull let go past this share of the sheet's width closes it. */
export const CLOSE_SHARE = 0.35;
/** A pull let go at this speed or faster closes it, in pixels a millisecond, as a flick does, however short. */
export const FLICK_SPEED = 0.5;
/** A flick shorter than this is a wobble, not a flick. */
const FLICK_LEAST = 24;

/** What a finger's move is, once it is past the slop: a pull of the sheet toward the left, a scroll of its list, or still nothing. */
export function swipeIntent(dx: number, dy: number): "pull" | "scroll" | null {
  if (Math.abs(dx) < SWIPE_SLOP && Math.abs(dy) < SWIPE_SLOP) return null;
  // Toward the right there is nowhere to pull: the sheet is already all the way out, so the move is the list's.
  return dx < 0 && Math.abs(dx) > Math.abs(dy) ? "pull" : "scroll";
}

/** How far the sheet stands left of its place while pulled: with the finger, never right of where it opened. */
export function pullOffset(dx: number): number {
  return Math.min(0, dx);
}

/** Whether a pull let go `dx` from where it started, `ms` after it started, closes a sheet `width` wide, or springs back. */
export function pullCloses(dx: number, ms: number, width: number): boolean {
  const pulled = -pullOffset(dx);
  if (pulled >= width * CLOSE_SHARE) return true;
  return pulled >= FLICK_LEAST && ms > 0 && pulled / ms >= FLICK_SPEED;
}

/** How long after a pull's finger lifts the click it can still make may come. */
export const LIFT_CLICK_MS = 1000;

/** What `liftsClick` reads of a click: `detail` 0 for Enter or Space, and the pointer, which some browsers do not name. */
export type SheetClick = { detail: number; pointerType?: string; timeStamp: number };

/**
 * Whether `click` is the one a pull's lift made on whatever was under the
 * finger, which is not a tap on it: a finger's, a pen's, or an unnamed
 * pointer's, soon after a pull let go at `liftedAt`. A keyboard's, a
 * mouse's or a screen reader's click always acts, and so does any click
 * once a new press has begun, which clears `liftedAt`.
 */
export function liftsClick(click: SheetClick, liftedAt: number | null): boolean {
  if (liftedAt === null || click.detail === 0) return false;
  if (click.pointerType !== undefined && click.pointerType !== "touch" && click.pointerType !== "pen") return false;
  return click.timeStamp - liftedAt <= LIFT_CLICK_MS;
}
