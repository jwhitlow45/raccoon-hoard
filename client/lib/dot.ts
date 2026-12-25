/**
 * What joins two facts of a line, "Hidden Dec 5 · may remember". It breaks
 * before the dot and never after it, so a new line starts with the dot and
 * the fact it belongs to, and no line ends on one.
 */
export const DOT = " ·\u00a0";
