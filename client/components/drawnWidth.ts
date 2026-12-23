import { weight } from "../lib/theme.ts";

let pen: CanvasRenderingContext2D | null = null;

/**
 * How wide `text` is drawn in the app's letters, to tell which of some
 * names takes the most room: twelve letters i are narrower than four
 * letters W.
 */
export function drawnWidth(text: string): number {
  if (pen === null) {
    pen = document.createElement("canvas").getContext("2d");
    if (pen === null) return text.length;
    // The weight of the button that names who gets a page. One size does, since only the order of the widths counts.
    pen.font = `${weight.bold} 16px ${getComputedStyle(document.body).fontFamily}`;
  }
  return pen.measureText(text).width;
}
