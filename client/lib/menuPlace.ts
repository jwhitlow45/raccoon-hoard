import type { LayoutBox } from "./scale.ts";

/** Where a menu at the cursor stands, as an inline style takes it: its left edge, its width, and its top under the cursor or its bottom over it. */
export type MenuPlace = { left: number; width: number; maxHeight: number } & ({ top: number } | { bottom: number });

/**
 * A menu at the cursor (docs/design/m3-pages.md, section 5.4): under the
 * cursor's line when its tallest fits there, else over it when it fits
 * there, between `top` and `bottom` of the window, the part that a phone's
 * keyboard leaves in view. A window with room for neither, as a phone held sideways at 130%,
 * takes the side with more, and the menu scrolls in what room there is.
 * All in the pixels the menu is laid out in (scale.ts).
 */
export function menuPlace(line: Pick<LayoutBox, "top" | "left" | "bottom">, view: { width: number; height: number; top: number; bottom: number }, size: { width: number; tallest: number; gap: number; margin: number }): MenuPlace {
  const { tallest, gap, margin } = size;
  const width = Math.min(size.width, view.width - 2 * margin);
  const left = Math.max(margin, Math.min(line.left, view.width - width - margin));
  const room = { under: view.bottom - line.bottom - gap, over: line.top - view.top - gap };
  const under = room.under >= tallest || (room.over < tallest && room.under >= room.over);
  const maxHeight = Math.max(0, Math.min(tallest, under ? room.under : room.over));
  return under ? { left, width, maxHeight, top: line.bottom + gap } : { left, width, maxHeight, bottom: view.height - line.top + gap };
}
