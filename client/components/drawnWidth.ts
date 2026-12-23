import { lookNow } from "../lib/look.ts";
import { weight } from "../lib/theme.ts";

let pen: CanvasRenderingContext2D | null = null;
/** Whether `pen` draws in the easy-read font, or null before its first use. */
let easyFont: boolean | null = null;

/**
 * How wide `text` is drawn in the app's letters, to tell which of some
 * names takes the most room: twelve letters i are narrower than four
 * letters W.
 */
export function drawnWidth(text: string): number {
  pen ??= document.createElement("canvas").getContext("2d");
  if (pen === null) return text.length;
  if (easyFont !== lookNow().easyFont) {
    easyFont = lookNow().easyFont;
    // The weight of the button that names who gets a page. One size does, since only the order of the widths counts.
    pen.font = `${weight.bold} 16px ${getComputedStyle(document.body).fontFamily}`;
  }
  return pen.measureText(text).width;
}
