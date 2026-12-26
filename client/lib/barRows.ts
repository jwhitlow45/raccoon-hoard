import { touch } from "./theme.ts";

/** How narrow an icon of the bar may get beside a mouse before the row breaks, as low as the index's rows are there. A finger's keep a whole target. */
export const LEAST_ICON = 36;

/**
 * How the text bar's icons stand in `room` px. `wrap` is one row where all
 * of them fit it, each at least `least` px wide, and else two that the row's
 * end parts. `parted` is two where the whole first part fits one row, so
 * what writes stands over what is put in. `scroll` is one row that scrolls
 * sideways, where they would take three.
 *
 * `icons` counts them all, `first` those of the first part, and `style` is
 * the width of the text style's select, which stands in the first row. The
 * first part is longer than the second, so no row ends with an icon or two
 * on a line of their own.
 */
export function barRows(room: number, { icons, first, style, least }: { icons: number; first: number; style: number; least: number }): "wrap" | "parted" | "scroll" {
  // The browser measures in parts of a pixel, and a sum of them can miss by less than one.
  const fits = Math.floor((room - style) / least + 0.001);
  if (fits >= icons) return "wrap";
  if (fits >= first) return "parted";
  return icons - fits <= Math.floor(room / least + 0.001) ? "wrap" : "scroll";
}

/** The least width of an icon under a pointer of this kind. */
export const leastIcon = (finger: boolean): number => (finger ? touch : LEAST_ICON);
