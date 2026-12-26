import { createElement, type ReactElement } from "react";
import type { StatusMark } from "#shared/pageTypes.ts";

/*
 * The Status marks' icons (docs/design/m3-pages.md, section 5.8), Lucide's
 * `skull`, `shield-off` and `circle-question-mark` from version 0.525.0 as
 * Icon.tsx credits them, kept here as data so three drawings share one set
 * of paths: Icon.tsx's, the read-only body's (bodyElements.ts, which loads
 * without JSX) and the editor's own views of links, which ProseMirror
 * keeps outside React.
 */

/** One element of an icon: its tag and its attributes, as Lucide's file has them. */
export type Shape =
  | readonly ["path", { d: string }]
  | readonly ["circle", { cx: string; cy: string; r: string }]
  | readonly ["line", { x1: string; x2: string; y1: string; y2: string }]
  | readonly ["polyline", { points: string }]
  | readonly ["rect", { width: string; height: string; x: string; y: string; rx: string }];

export const MARK_SHAPES: Readonly<Record<StatusMark, readonly Shape[]>> = {
  dead: [
    ["path", { d: "m12.5 17-.5-1-.5 1h1z" }],
    ["path", { d: "M15 22a1 1 0 0 0 1-1v-1a2 2 0 0 0 1.56-3.25 8 8 0 1 0-11.12 0A2 2 0 0 0 8 20v1a1 1 0 0 0 1 1z" }],
    ["circle", { cx: "15", cy: "12", r: "1" }],
    ["circle", { cx: "9", cy: "12", r: "1" }],
  ],
  destroyed: [
    ["path", { d: "m2 2 20 20" }],
    ["path", { d: "M5 5a1 1 0 0 0-1 1v7c0 5 3.5 7.5 7.67 8.94a1 1 0 0 0 .67.01c2.35-.82 4.48-1.97 5.9-3.71" }],
    ["path", { d: "M9.309 3.652A12.252 12.252 0 0 0 11.24 2.28a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1v7a9.784 9.784 0 0 1-.08 1.264" }],
  ],
  missing: [
    ["circle", { cx: "12", cy: "12", r: "10" }],
    ["path", { d: "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" }],
    ["path", { d: "M12 17h.01" }],
  ],
};

/** The icon's own attributes, as Icon.tsx draws every icon. */
const SVG_ATTRS = { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" } as const;

/** An icon as a React element, drawn as Icon.tsx draws every icon, in the color of the text around it or in one of its own, and `down` by so many of its 24 units. */
export function iconElement(shapes: readonly Shape[], size: number, color?: string, down = 0): ReactElement {
  return createElement(
    "svg",
    { width: size, height: size, viewBox: `0 ${-down} 24 24`, fill: "none", stroke: color ?? "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", "data-own-color": color === undefined ? undefined : "", style: { flex: "0 0 auto" } },
    shapes.map(([tag, attrs], i) => createElement(tag, { key: i, ...attrs })),
  );
}

/** A Status mark's icon as a React element. */
export function markIconElement(mark: StatusMark, size: number): ReactElement {
  return iconElement(MARK_SHAPES[mark], size);
}

const SVG = "http://www.w3.org/2000/svg";

/** A Status mark's icon as an element of the page, for the editor's views of links. */
export function markIconNode(mark: StatusMark, size: number): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  for (const [key, value] of Object.entries(SVG_ATTRS)) svg.setAttribute(key, value);
  svg.style.flex = "0 0 auto";
  for (const [tag, attrs] of MARK_SHAPES[mark]) {
    const element = document.createElementNS(SVG, tag);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
    svg.append(element);
  }
  return svg;
}
