/*
 * When the formatting bar's tooltips show, and where (D-261207-1): each
 * button shows its icon alone, and its name in a tooltip on hover, on
 * keyboard focus and on a long press, since a phone has no hover.
 *
 * Copied from RaccoonVTT's client/components/Tooltip.tsx at commit
 * 282963d130ec: TipStage, TipTimer and placeTip, with their timings. Left
 * out are its CSS zoom, since useTooltip.tsx hands these the sizes in the
 * app's own pixels (client/lib/scale.ts), and `addsWords`, since a bar
 * button's tip says its name and nothing more. `placeBeside` is Hoard's
 * own, for a phone's bar, whose tip must not cover the text being written
 * above or below it.
 */

/** Hover waits this long, so a pointer passing along the bar shows nothing. */
export const HOVER_MS = 500;
/** Keyboard focus waits less: the person is already on the button. */
export const FOCUS_MS = 150;
/** A held finger shows the name after this long. A tap shows nothing. */
export const PRESS_MS = 500;
/** A long press keeps the name up this long after the finger lifts, so it can be read. */
export const KEEP_MS = 1500;
const GAP = 6;
const MARGIN = 8;

export type TipEvent =
  | { t: "enter"; pointer: string }
  | { t: "leave"; pointer: string }
  | { t: "down"; pointer: string }
  | { t: "up" }
  | { t: "cancel" }
  | { t: "focus"; visible: boolean }
  | { t: "blur" }
  /** Any key but Escape, anywhere, while the tip is up. */
  | { t: "key" }
  | { t: "escape" }
  | { t: "scroll" };

/** What `takeClick` reads of a click: `detail` 0 for Enter or Space, and the pointer, which some browsers do not name. */
export type TipClick = { detail: number; pointerType?: string };

export type TipClock = { set(run: () => void, ms: number): unknown; clear(handle: unknown): void };

/**
 * The page's tips, of which one shows at a time: a tip that shows closes
 * the one up before it, so two quick long presses on neighboring buttons,
 * or keyboard focus on one and a hover on another, never show two names.
 */
export class TipStage {
  #up: TipTimer | null = null;

  shows(tip: TipTimer): void {
    const before = this.#up;
    this.#up = tip;
    if (before && before !== tip) before.close();
  }

  gone(tip: TipTimer): void {
    if (this.#up === tip) this.#up = null;
  }
}

/**
 * When a tip shows, without React or a DOM, so its rules are tested on a
 * fake clock (tooltip.test.ts). One timer at most is pending: a new event
 * that arms or closes replaces it.
 */
export class TipTimer {
  shown = false;
  #pending: unknown = null;
  /** A finger is on the button. */
  #pressing = false;
  /**
   * A held finger showed the name, so the click its lift makes is not a tap
   * (`takeClick`). Only while the name is up: a hold whose click never came
   * must not take a later one.
   */
  #pressShown = false;
  readonly #clock: TipClock;
  readonly #onChange: (shown: boolean) => void;
  readonly #stage: TipStage | undefined;

  constructor(clock: TipClock, onChange: (shown: boolean) => void, stage?: TipStage) {
    this.#clock = clock;
    this.#onChange = onChange;
    this.#stage = stage;
  }

  send(e: TipEvent): void {
    switch (e.t) {
      case "enter":
        if (e.pointer === "mouse") this.#after(HOVER_MS, true);
        return;
      case "leave":
        // A lifted finger or pen leaves the button at once (Pointer Events), which must not end the time a long press keeps its name up.
        if (e.pointer === "mouse") this.#set(false);
        return;
      case "down":
        this.#pressing = e.pointer === "touch";
        this.#pressShown = false;
        // A mouse press is a click on the button: its name is not in the way of it.
        if (e.pointer === "touch") this.#after(PRESS_MS, true);
        else this.#set(false);
        return;
      case "up":
        this.#pressing = false;
        if (this.shown) this.#after(KEEP_MS, false);
        else this.#cancel();
        return;
      case "cancel":
        this.#pressing = false;
        this.#pressShown = false;
        this.#set(false);
        return;
      case "focus":
        // Only keyboard focus: a mouse or a finger that focuses the button by pressing it is handled by its pointer.
        if (e.visible) {
          this.#pressShown = false;
          this.#after(FOCUS_MS, true);
        }
        return;
      case "key":
        // A key means the next click may be the keyboard's or a reader's, which is never the hold's.
        this.#pressShown = false;
        return;
      default:
        this.#set(false);
    }
  }

  /**
   * True once after a held finger showed the name: the click its lift
   * makes then belongs to learning the name, not to the button, so a long
   * press on Undo never undoes. A tap, or a press that ended first, is a
   * click as usual. So is a keyboard's click, and one whose pointer the
   * browser names as anything but a finger or a pen, such as a screen
   * reader's, which names none (""). Where the browser names no pointer at
   * all, the hold's flag alone decides, and it lasts only while the name
   * is up.
   */
  takeClick(click: TipClick): boolean {
    const held = this.#pressShown;
    this.#pressShown = false;
    if (!held || click.detail === 0) return false;
    return click.pointerType === undefined || click.pointerType === "touch" || click.pointerType === "pen";
  }

  /** Another tip showed (TipStage). */
  close(): void {
    this.#set(false);
  }

  dispose(): void {
    this.#cancel();
    this.#stage?.gone(this);
  }

  #after(ms: number, shown: boolean): void {
    this.#cancel();
    this.#pending = this.#clock.set(() => {
      this.#pending = null;
      this.#set(shown);
    }, ms);
  }

  #cancel(): void {
    if (this.#pending !== null) this.#clock.clear(this.#pending);
    this.#pending = null;
  }

  #set(shown: boolean): void {
    this.#cancel();
    if (shown && this.#pressing) this.#pressShown = true;
    if (!shown) this.#pressShown = false;
    if (this.shown === shown) return;
    this.shown = shown;
    if (shown) this.#stage?.shows(this);
    else this.#stage?.gone(this);
    this.#onChange(shown);
  }
}

export type Box = { top: number; left: number; width: number; height: number };
export type Size = { width: number; height: number };

/**
 * Where a tip goes on a laptop: centered above its button with a 6 px
 * gap, or below it where the window's top leaves no room, as under the
 * bar stuck to the top, and 8 px inside the window's sides. It never
 * covers the button, so a click aimed at the button never lands on its
 * tip.
 */
export function placeTip(anchor: Box, tip: Size, view: { width: number }): { top: number; left: number } {
  const above = anchor.top - GAP - tip.height;
  const top = above >= MARGIN ? above : anchor.top + anchor.height + GAP;
  return { top, left: inside(anchor.left + anchor.width / 2 - tip.width / 2, tip.width, view.width) };
}

/**
 * Where a tip goes on a phone: level with its button, beside it, to the
 * right where it fits and else to the left, and 8 px inside the window's
 * sides. It stays within the bar's own height, over the other buttons, so
 * it never covers the text being written, which runs above the bar while
 * it rides over the keyboard and below it while it stands over the page.
 * A finger on the button hides the button, not the tip beside it.
 */
export function placeBeside(anchor: Box, tip: Size, view: { width: number }): { top: number; left: number } {
  const top = anchor.top + (anchor.height - tip.height) / 2;
  const right = anchor.left + anchor.width + GAP;
  if (right + tip.width <= view.width - MARGIN) return { top, left: right };
  const left = anchor.left - GAP - tip.width;
  if (left >= MARGIN) return { top, left };
  return { top, left: inside(right, tip.width, view.width) };
}

/** `left`, moved so a tip of `width` stays 8 px inside a window `view` wide where it can. */
function inside(left: number, width: number, view: number): number {
  return Math.max(MARGIN, Math.min(left, view - MARGIN - width));
}

/** The widest a tip draws: 240 px, or the window less both margins where that is narrower. */
export function tipMaxWidth(view: { width: number }): number {
  return Math.min(240, view.width - 2 * MARGIN);
}

/** What the browser's top layer needs of a tip. A browser without the Popover API has neither method (D-261207-5). */
type TopLayer = { showPopover?: () => void; hidePopover?: () => void };

/**
 * Puts a tip in the top layer where the browser can, over every pane and
 * dialog. A browser without the Popover API, such as Safari before 17,
 * draws it as the fixed box it also is, above the bar, rather than throw
 * and take the page down with the text being written.
 */
export function showOnTop(tip: TopLayer): void {
  if (typeof tip.showPopover === "function") tip.showPopover();
}

export function hideFromTop(tip: TopLayer): void {
  if (typeof tip.hidePopover === "function") tip.hidePopover();
}
