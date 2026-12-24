import { useSyncExternalStore } from "react";
import { DEFAULT_LOOK, LookBody, type Look } from "#shared/accounts.ts";
import { SCALE_PROPERTY } from "./theme.ts";

/*
 * The look this device draws the app in (docs/design/m6-players.md, section
 * 5.12): the interface's size and the easy-read font. The account keeps it
 * and its answer brings it, and this device keeps the last look it drew in
 * `localStorage`, so the first paint and the screens before sign-in draw in
 * it too. The scale's own arithmetic is scale.ts's.
 */

/**
 * Where this device keeps the look it last drew. One somebody just chose
 * is marked `chosen` until the account has it, so another tab tells it from
 * a look that a tab read from the account (lookSave.ts). Absent for the
 * look every account starts with, unless it was chosen.
 */
export const LOOK_KEY = "hoard.look";

/** On the document's element while the easy-read font draws the app, for the rule in client/globals.css. */
export const EASY_FONT_ATTRIBUTE = "data-hoard-easy-font";

/** What the look is drawn on. main.tsx gives the page's own. */
export type LookScreen = {
  /** The app's root, which takes the size. */
  root: { readonly style: Pick<CSSStyleDeclaration, "setProperty" | "removeProperty"> };
  /** The document's element, which takes the font, so it reaches what hangs outside the root too. */
  page: Pick<Element, "toggleAttribute">;
  /** Null where the browser refuses the page any, as with its site data blocked. */
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  /** Whether the browser scales a page as the app counts on (`zoomsTruly()`). */
  scales: boolean;
};

let screen: LookScreen | null = null;
let look: Look = DEFAULT_LOOK;
const listeners = new Set<() => void>();

/** The look a kept text holds, or the one every account starts with for a text that holds none. */
export function lookFrom(text: string | null): Look {
  if (text === null) return DEFAULT_LOOK;
  try {
    return LookBody.safeParse(JSON.parse(text)).data ?? DEFAULT_LOOK;
  } catch {
    return DEFAULT_LOOK;
  }
}

/** What another tab of this device kept: the look, and whether somebody chose it there or that tab read it from the account. */
export function lookKept(text: string | null): { look: Look; chosen: boolean } {
  let chosen = false;
  try {
    chosen = text !== null && (JSON.parse(text) as { chosen?: unknown }).chosen === true;
  } catch {
    // Not a look this app kept, which `lookFrom()` takes for the usual one.
  }
  return { look: lookFrom(text), chosen };
}

function sameLook(a: Look, b: Look): boolean {
  return a.scale === b.scale && a.easyFont === b.easyFont;
}

function draw(next: Look): void {
  look = next;
  if (screen !== null) {
    const { root, page } = screen;
    const scale = scaleNow();
    // At 100% the root carries neither, so the page is exactly as it is without a size.
    if (scale === 1) {
      root.style.removeProperty("zoom");
      root.style.removeProperty(SCALE_PROPERTY);
    } else {
      root.style.setProperty("zoom", String(scale));
      root.style.setProperty(SCALE_PROPERTY, String(scale));
    }
    page.toggleAttribute(EASY_FONT_ATTRIBUTE, look.easyFont);
  }
  for (const listener of [...listeners]) listener();
}

/** Draws `next` on every screen of this tab, and keeps nothing. */
export function drawLook(next: Look): void {
  if (!sameLook(next, look)) draw(next);
}

/** This page as the look draws on it, with the app in `root`. */
export function pageScreen(root: HTMLElement): LookScreen {
  let storage: Storage | null = null;
  try {
    storage = localStorage;
  } catch {
    // Reading `localStorage` throws where the browser blocks the page's data.
  }
  return { root, page: document.documentElement, storage, scales: zoomsTruly(document) };
}

/** Draws this device's kept look, before the app's first paint. */
export function startLook(on: LookScreen): void {
  screen = on;
  let kept: string | null = null;
  try {
    kept = on.storage?.getItem(LOOK_KEY) ?? null;
  } catch {
    // A browser that keeps no storage draws the usual look until the account answers.
  }
  draw(lookFrom(kept));
}

/** Draws `next` at once, on every screen of this tab, and keeps it for this device's other tabs and its next visit. `chosen` says that somebody chose it just now. */
export function applyLook(next: Look, chosen = false): void {
  drawLook(next);
  keepLook(chosen);
}

/**
 * Keeps the look now drawn on this device. Also after a sign-out and an
 * account's deletion, whose `Clear-Site-Data` takes the kept look with
 * everything else, so the screens after them stay as large as they were
 * (D-261222-223). It names no one.
 */
export function keepLook(chosen = false): void {
  if (screen === null) return;
  try {
    if (!chosen && sameLook(look, DEFAULT_LOOK)) screen.storage?.removeItem(LOOK_KEY);
    else screen.storage?.setItem(LOOK_KEY, JSON.stringify(chosen ? { ...look, chosen } : look));
  } catch {
    // Storage that is full or refused costs the next visit its first paint alone.
  }
}

/** The look as chosen, whatever this browser can draw of it. */
export function lookNow(): Look {
  return look;
}

/** Whether this browser draws the interface's size. Where it cannot, the app stays at 100% and the account keeps its choice (D-261222-256). */
export function canScale(): boolean {
  return screen?.scales ?? true;
}

/** How many times as large as at 100% everything inside the app's root draws. */
export function scaleNow(): number {
  return canScale() ? look.scale / 100 : 1;
}

export function onLook(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLook(): Look {
  return useSyncExternalStore(onLook, lookNow);
}

/** How large the probe is, and how many times as large it is drawn. */
const PROBE = { side: 100, zoom: 1.3 } as const;

/**
 * Whether a zoomed element's rectangle is the one it is drawn in, as the
 * standard has it and as every menu, sheet and click here counts on. A
 * browser from before that, such as an older Safari, gives the size it had
 * before the zoom, and one that knows no `zoom` draws none (D-261222-256).
 */
export function zoomsTruly(page: Document): boolean {
  const probe = page.createElement("div");
  probe.style.cssText = `position: absolute; visibility: hidden; width: ${PROBE.side}px; height: ${PROBE.side}px`;
  probe.style.setProperty("zoom", String(PROBE.zoom));
  page.body.append(probe);
  const drawn = probe.getBoundingClientRect().width;
  probe.remove();
  return Math.abs(drawn - PROBE.side * PROBE.zoom) < 1;
}
