import type { LayoutBox } from "./scale.ts";

/** The line of the text that a menu stands at: where its character begins, and the line's top and bottom, on the screen. */
export type MenuLine = { left: number; top: number; bottom: number };

/** Where a menu at the cursor stands, as an inline style takes it: its left edge, its width, and its top under the cursor or its bottom over it. */
export type MenuPlace = { left: number; width: number; maxHeight: number } & ({ top: number } | { bottom: number });

/**
 * A menu at the cursor (docs/design/m3-pages.md, section 5.4): under the
 * cursor's line when its tallest fits there, else over it when it fits
 * there, between `top` and `bottom` of the window, the part that a phone's
 * keyboard leaves in view, and always `margin` off its top. A window with
 * room for neither, as a phone held sideways at 130%, takes the side with
 * more, and the menu scrolls in what room there is. Where the line itself
 * is out of view, as just after a keyboard came over it, the menu stands at
 * that end of the view.
 * All in the pixels the menu is laid out in (scale.ts).
 */
export function menuPlace(line: Pick<LayoutBox, "top" | "left" | "bottom">, view: { width: number; height: number; top: number; bottom: number }, size: { width: number; tallest: number; gap: number; margin: number }): MenuPlace {
  const { tallest, gap, margin } = size;
  const width = Math.min(size.width, view.width - 2 * margin);
  const left = Math.max(margin, Math.min(line.left, view.width - width - margin));
  const above = Math.min(line.top, view.bottom);
  const below = Math.max(line.bottom, view.top + margin - gap);
  const room = { under: view.bottom - below - gap, over: above - view.top - gap - margin };
  const under = room.under >= tallest || (room.over < tallest && room.under >= room.over);
  const maxHeight = Math.max(0, Math.min(tallest, under ? room.under : room.over));
  return under ? { left, width, maxHeight, top: below + gap } : { left, width, maxHeight, bottom: view.height - above + gap };
}
