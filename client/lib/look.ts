import { useSyncExternalStore } from "react";
import { z } from "zod";
import { DEFAULT_LOOK, LookBody, type Look } from "#shared/accounts.ts";
import { signInMark } from "./device.ts";
import { SCALE_PROPERTY } from "./theme.ts";

/*
 * The look this device draws the app in (docs/design/m6-players.md, section
 * 5.12): the interface's size and the easy-read font. The account keeps it
 * and its answer brings it, and this device keeps the last look it drew in
 * `localStorage`, so the first paint and the screens before sign-in draw in
 * it too. The scale's own arithmetic is scale.ts's.
 *
 * What it keeps also tells the device's other tabs under which sign-in and
 * when the look came to be, so none of them takes another account's look
 * for its own, or an older choice for the newest (D-261223-616).
 */

/** Where this device keeps the look it last drew. Absent for the look every account starts with after a sign-out or an account's deletion here. */
export const LOOK_KEY = "hoard.look";

/** When a look came to be: `chosenAt`, when somebody chose it on this device, and `knownAt`, the last moment the account was known to have it, absent until it does. */
export type LookTimes = { readonly chosenAt?: number; readonly knownAt?: number };

/** A look as a tab of this device kept it, with the mark of the sign-in it was kept under (deviceStore.ts's epoch), which names nobody, or null for none. */
export type KeptLook = { readonly look: Look; readonly signIn: string | null; readonly times: LookTimes };

const KeptShape = LookBody.extend({ signIn: z.string().optional(), chosenAt: z.number().optional(), knownAt: z.number().optional() });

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
  /** The mark of the sign-in this tab is on, or null while it is on none or can't tell. */
  signIn: () => string | null;
};

let screen: LookScreen | null = null;
let look: Look = DEFAULT_LOOK;
let times: LookTimes = {};
/** The mark of the sign-in whose look is drawn, or null for none. */
let drawnUnder: string | null = null;
const listeners = new Set<() => void>();

/** What a kept text holds, or for one that holds no look, the look every account starts with, of no sign-in. */
export function lookKept(text: string | null): KeptLook {
  try {
    const kept = KeptShape.parse(JSON.parse(text ?? "null"));
    return {
      look: { scale: kept.scale, easyFont: kept.easyFont },
      signIn: kept.signIn ?? null,
      times: { ...(kept.chosenAt === undefined ? {} : { chosenAt: kept.chosenAt }), ...(kept.knownAt === undefined ? {} : { knownAt: kept.knownAt }) },
    };
  } catch {
    return { look: DEFAULT_LOOK, signIn: null, times: {} };
  }
}

/** The look a kept text holds, whoever kept it. */
export function lookFrom(text: string | null): Look {
  return lookKept(text).look;
}

export function sameLook(a: Look, b: Look): boolean {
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

/** Draws `next` on every screen of this tab, and keeps nothing on the device. `its` says when it came to be, and `under` which sign-in it is of, this tab's own unless told. */
export function drawLook(next: Look, its: LookTimes, under: string | null = screen?.signIn() ?? null): void {
  times = its;
  drawnUnder = under;
  if (!sameLook(next, look)) draw(next);
}

function latest({ chosenAt = 0, knownAt = 0 }: LookTimes): number {
  return Math.max(chosenAt, knownAt);
}

/** Now, or just after the last moment this tab's look tells of, for a device whose clock was set back. */
export function lookMoment(): number {
  return Math.max(Date.now(), latest(times) + 1);
}

/**
 * Draws `next`, which another tab of this tab's sign-in kept or the
 * account answered, unless the look here is newer, and answers whether it
 * did. Of two choices the later one is newer, though the older was heard of
 * or saved after it. A choice and a look read from the account go by when
 * the account was last known to have each, since a read begun before a save
 * landed, or in the same millisecond, may have missed it.
 */
export function drawNewer(next: Look, its: LookTimes): boolean {
  const older = its.chosenAt !== undefined && times.chosenAt !== undefined ? its.chosenAt < times.chosenAt : latest(its) <= latest(times);
  if (!older) drawLook(next, its);
  return !older;
}

/** This page as the look draws on it, with the app in `root`. */
export function pageScreen(root: HTMLElement): LookScreen {
  let storage: Storage | null = null;
  try {
    storage = localStorage;
  } catch {
    // Reading `localStorage` throws where the browser blocks the page's data.
  }
  return { root, page: document.documentElement, storage, scales: zoomsTruly(document), signIn: signInMark };
}

/** What this device keeps now, which another tab may have kept. */
function keptHere(): KeptLook {
  let kept: string | null = null;
  try {
    kept = screen?.storage?.getItem(LOOK_KEY) ?? null;
  } catch {
    // A browser that keeps no storage draws the usual look until the account answers.
  }
  return lookKept(kept);
}

/** Draws this device's kept look, before the app's first paint. */
export function startLook(on: LookScreen): void {
  screen = on;
  const found = keptHere();
  times = found.times;
  drawnUnder = found.signIn;
  draw(found.look);
}

/** Whether another tab kept this under the sign-in this tab is on. */
export function ofThisSignIn({ signIn }: KeptLook): boolean {
  return signIn !== null && signIn === screen?.signIn();
}

/** The look another tab of this sign-in chose since the one drawn here, or null. Read from the device, which has it before this tab hears of it. */
export function chosenSince(): KeptLook | null {
  const kept = keptHere();
  return ofThisSignIn(kept) && (kept.times.chosenAt ?? 0) > (times.chosenAt ?? 0) ? kept : null;
}

/** Draws `next` at once, on every screen of this tab, and keeps it for this device's other tabs and its next visit. Unless `its` says otherwise the account has it now. */
export function applyLook(next: Look, its: LookTimes = { knownAt: lookMoment() }): void {
  drawLook(next, its);
  keepLook();
}

/**
 * Draws and keeps the look the account answered to a read begun at
 * `askedAt` (`lookMoment()`), unless another tab told of a newer one
 * meanwhile, which the answer may have missed. Answers false when the two
 * differ, so the account is to be read again. The tab is on its sign-in by
 * then, and one of another sign-in, heard before that, counts for nothing.
 */
export function readLook(next: Look, askedAt: number): boolean {
  if (drawnUnder !== (screen?.signIn() ?? null)) times = {};
  const drawn = drawNewer(next, { knownAt: askedAt });
  if (drawn) keepLook();
  return drawn || sameLook(next, look);
}

/** The account has the look drawn here since now. Kept once more, so a tab that read the account meanwhile draws it too. */
export function lookSaved(): void {
  times = { ...times, knownAt: lookMoment() };
  keepLook();
}

/**
 * Keeps the look now drawn on this device. Also after a sign-out or an
 * account's deletion here, whose `Clear-Site-Data` takes the kept look with
 * everything else, so the screens after it stay as large as they were
 * (D-261222-223). It names no one, and after either of them it says no more
 * than the look, not when the device's last person was here.
 */
export function keepLook(): void {
  if (screen === null) return;
  const signIn = screen.signIn();
  try {
    if (signIn !== null) screen.storage?.setItem(LOOK_KEY, JSON.stringify({ ...look, signIn, ...times }));
    else if (sameLook(look, DEFAULT_LOOK)) screen.storage?.removeItem(LOOK_KEY);
    else screen.storage?.setItem(LOOK_KEY, JSON.stringify(look));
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
  // The same where nothing is drawn, as in the tests of the parts.
  return useSyncExternalStore(onLook, lookNow, lookNow);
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
