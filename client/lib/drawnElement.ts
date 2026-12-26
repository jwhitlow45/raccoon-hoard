import type { drawn } from "./kinds.ts";

/** The one number of a look that is no length. */
const BARE = "fontWeight";

/**
 * Gives an element that React doesn't draw, such as one in the editor's
 * text, what `drawn()` gives a component: the look of its kind and the marks
 * that globals.css reads. The styles go in one by one, as React's do, since
 * the site's `style-src` refuses a whole `style` attribute.
 */
export function drawElement(el: Pick<HTMLElement, "setAttribute" | "style">, { style, ...marks }: ReturnType<typeof drawn>): void {
  for (const [name, value] of Object.entries(marks)) if (value !== undefined) el.setAttribute(name, value);
  for (const [name, value] of Object.entries(style)) {
    if (value === undefined) continue;
    const property = name.startsWith("--") ? name : name.replace(/^Webkit|[A-Z]/g, (at) => `-${at.toLowerCase()}`);
    el.style.setProperty(property, typeof value === "number" && name !== BARE ? `${value}px` : String(value));
  }
}
