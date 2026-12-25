import { lookNow } from "../lib/look.ts";
import { weight } from "../lib/theme.ts";

let pen: CanvasRenderingContext2D | null = null;
let family = "";
/** Whether `family` is the easy-read font, or null before its first use. */
let easyFont: boolean | null = null;

/**
 * How wide `text` is drawn in the app's letters, to tell which of some
 * names takes the most room, since twelve letters i are narrower than four
 * letters W, or how much one asks for. `size` and `heavy` are the letters'
 * own, and by themselves those of the button that names who gets a page.
 */
export function drawnWidth(text: string, { size = 16, heavy = weight.bold }: { size?: number; heavy?: number } = {}): number {
  pen ??= document.createElement("canvas").getContext("2d");
  if (pen === null) return text.length;
  if (easyFont !== lookNow().easyFont) {
    easyFont = lookNow().easyFont;
    family = getComputedStyle(document.body).fontFamily;
  }
  pen.font = `${heavy} ${size}px ${family}`;
  return pen.measureText(text).width;
}
