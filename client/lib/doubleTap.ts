import { PRESS_AGAIN_MS } from "./pressAgain.ts";

/** How far from the first press the second tap of a double tap may land, in the window's pixels: about the width of a fingertip. */
export const DOUBLE_TAP_PX = 48;

type Point = { x: number; y: number };

/**
 * Which presses are the second tap of the one that has just brought
 * something in or taken something away. It lands where the first one did
 * and soon after the page changed there. A press elsewhere is meant for
 * what stands there, however quick it comes, and so is one with no place
 * at all, by a key, a switch or a screen reader. Times are on the page's
 * clock, as in `PressGuard` (client/lib/pressAgain.ts).
 */
export class DoubleTap {
  #last: Point | null = null;
  #held: { near: Point; from: number } | null = null;

  /** A press was made, at a place or without one. */
  pressed(at: Point | null): void {
    this.#last = at;
  }

  /** What a press asked for is on the page now: the press `at`, else the last one. */
  answered(now: number, at: Point | null = this.#last): void {
    this.#held = at === null ? null : { near: at, from: now };
  }

  /** Whether a press is the second tap of that one. */
  refuses(at: Point | null, made: number): boolean {
    const held = this.#held;
    return held !== null && at !== null && made - held.from < PRESS_AGAIN_MS && Math.hypot(at.x - held.near.x, at.y - held.near.y) <= DOUBLE_TAP_PX;
  }
}
