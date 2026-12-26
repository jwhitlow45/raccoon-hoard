import { space, touch } from "./theme.ts";

/** A button of a row as it stands with no more room between them than they need: where it begins in the row, and its width. */
type Placed = { at: number; wide: number };

/**
 * What the row's end leaves of the button it falls in, in px: `SHOWN` in
 * view, and `HIDDEN` past it. A target's 20 px icon stands 12 px in, so 12
 * to 14 px of it show, enough to tell which it is, and never all of it,
 * which would look like the row's last.
 */
const SHOWN = touch / 2 + 2;
const HIDDEN = 18;
/** The room between the buttons grows by half pixels, since each of up to five adds as much to how far the last stands. */
const STEP = 0.5;

/**
 * How much further apart the buttons of a row must stand, in px, so that
 * the row's end, `width` from its start, falls inside one of them with
 * at least `SHOWN` px of it before the end and `HIDDEN` past it. None where
 * all of them fit, or where the end falls inside a wide one already.
 */
export function cutInside(buttons: readonly Placed[], width: number): number {
  const last = buttons.at(-1);
  if (last === undefined || last.at + last.wide + space(1) <= width) return 0;
  const ways = buttons.flatMap(({ at, wide }, before) => {
    const [least, most] = [Math.max(0, width + HIDDEN - at - wide), width - SHOWN - at];
    // The first stands where the row begins, whatever is between the others.
    return before === 0 || least > most ? [] : [least / before];
  });
  return ways.length === 0 ? 0 : Math.ceil(Math.min(...ways) / STEP) * STEP;
}
