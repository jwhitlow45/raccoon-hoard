import { space, touch } from "./theme.ts";

/** A button of a row as it stands with no more room between them than they need: where it begins in the row, and its width. */
type Placed = { at: number; wide: number };

/**
 * What the row's end leaves of the button it falls in, in px: half a target
 * shown, and `HIDDEN` px hidden. A target's 18 px icon stands 13 px in, so
 * half of it or more shows, enough to tell which it is under the fade, and
 * never all of it, which would look like the row's last.
 */
const SHOWN = touch / 2;
const HIDDEN = 18;

/**
 * How much further apart the buttons of a row must stand, in whole px, so
 * that the row's end, `width` from its start, falls inside one of them with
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
  return ways.length === 0 ? 0 : Math.ceil(Math.min(...ways));
}
