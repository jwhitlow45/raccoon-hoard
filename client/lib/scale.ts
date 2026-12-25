import { useCallback, useSyncExternalStore } from "react";
import { onLook, scaleNow } from "./look.ts";
import { SCALE_PROPERTY } from "./theme.ts";

/*
 * Laying out inside the app's root, which draws everything in it
 * `scaleNow()` times as large (docs/design/m6-players.md, section 5.12). A
 * browser measures the window, the pointer and every rectangle in the
 * screen's pixels, and an inline style counts in the root's own, so what
 * goes from one to the other divides by the scale here. CSS multiplies the
 * window's units, `dvh`, `vw` and the safe areas, by the zoom as it does
 * pixels, so those divide by it too. client/lib/scale.test.ts keeps the
 * raw forms out of the rest of the app.
 */

/** A length on the screen, in the root's own pixels. */
export function inLayout(px: number): number {
  return px / scaleNow();
}

/** A length in the root's own pixels, on the screen, as the window counts what it scrolls by. */
export function onScreen(px: number): number {
  return px * scaleNow();
}

/** A box as an inline style places one. */
export type LayoutBox = { readonly top: number; readonly left: number; readonly right: number; readonly bottom: number; readonly width: number; readonly height: number };

/** A rectangle the browser measured, in the root's own pixels. */
export function layoutBox(rect: LayoutBox): LayoutBox {
  return { top: inLayout(rect.top), left: inLayout(rect.left), right: inLayout(rect.right), bottom: inLayout(rect.bottom), width: inLayout(rect.width), height: inLayout(rect.height) };
}

/** The edges of a line of text or a link that a menu or a card stands beside, in the root's own pixels. */
export function layoutEdges(rect: Pick<LayoutBox, "top" | "left" | "bottom">): Pick<LayoutBox, "top" | "left" | "bottom"> {
  return { top: inLayout(rect.top), left: inLayout(rect.left), bottom: inLayout(rect.bottom) };
}

/** The window's size in the root's own pixels. */
export function layoutView(): { width: number; height: number } {
  return { width: inLayout(innerWidth), height: inLayout(innerHeight) };
}

/** The same, with the part of its height that is in view, from `top` to `bottom`: a phone's keyboard covers the rest. */
export function layoutSeen(): { width: number; height: number; top: number; bottom: number } {
  const seen = window.visualViewport;
  const top = inLayout(seen?.offsetTop ?? 0);
  return { ...layoutView(), top, bottom: top + inLayout(seen?.height ?? innerHeight) };
}

/** Calls back as the part of the window that is in view changes, as a phone's keyboard comes or goes or its page is panned, and as the page scrolls. Returns what stops that. */
export function onSeen(changed: () => void): () => void {
  const parts: [EventTarget | null, string][] = [[window.visualViewport, "resize"], [window.visualViewport, "scroll"], [window, "scroll"]];
  for (const [part, type] of parts) part?.addEventListener(type, changed);
  return () => {
    for (const [part, type] of parts) part?.removeEventListener(type, changed);
  };
}

/** `percent` of the window's width, for an inline style. */
export function screenWidth(percent: number): string {
  return `calc(${percent}vw / var(${SCALE_PROPERTY}, 1))`;
}

/** `percent` of the window's height as it is now, a phone's bars counted, for an inline style. */
export function screenHeight(percent: number): string {
  return `calc(${percent}dvh / var(${SCALE_PROPERTY}, 1))`;
}

/** `percent` of the window's height with a phone's bars away, for what must not change its size as they come and go. */
export function steadyHeight(percent: number): string {
  return `calc(${percent}vh / var(${SCALE_PROPERTY}, 1))`;
}

/** The room a phone's notch or home bar takes on one side, for an inline style. */
export function safeArea(side: "top" | "bottom"): string {
  return `calc(env(safe-area-inset-${side}, 0px) / var(${SCALE_PROPERTY}, 1))`;
}

/** The media query for a window that lays out at least `px` wide at `scale`. */
export function layoutFrom(px: number, scale: number): string {
  // Rounded to a hundredth, since 640 × 1.15 is not a whole number in floating point.
  return `(width >= ${Math.round(px * scale * 100) / 100}px)`;
}

/** The scale now, for a component that measures again when it changes. */
export function useScale(): number {
  return useSyncExternalStore(onLook, scaleNow, scaleNow);
}

/**
 * Whether the window lays out at least `px` wide, which at 130% takes a
 * window 1.3 times as wide. An inline style cannot hold a media query, so
 * the layout reads the query here and React restyles on a change.
 */
export function useLayoutFrom(px: number): boolean {
  const query = layoutFrom(px, useScale());
  const subscribe = useCallback(
    (onChange: () => void) => {
      const list = matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    [query],
  );
  // Where nothing is drawn, as in the tests of the parts, there is no window to be narrower.
  return useSyncExternalStore(subscribe, () => matchMedia(query).matches, () => true);
}
