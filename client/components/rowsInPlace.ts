import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type RefCallback, type RefObject } from "react";
import { inPlace, PRESS_AGAIN_MS, PressGuard, rowsMoved, SteeredPresses } from "../lib/pressAgain.ts";
import { inLayout, layoutBox, type LayoutBox } from "../lib/scale.ts";

const LIST = "list";

/** What the browser draws over the page, clear of the element it stands in. */
const OVER_THE_PAGE = "dialog, [popover]";

/** The props that put a guard on an element. */
export type Guard = { onClickCapture(e: MouseEvent): void };

/** A guard's props with a `ref`, which hears when something above the element moves it. An element that sticks as the page scrolls, or stands in one that does, takes `onClickCapture` alone. */
export type PlacedGuard = Guard & { ref: RefCallback<HTMLElement> };

/**
 * Whether a press landed on the list itself. React also hands the list the
 * presses in whatever its rows open: a dialog or a card drawn elsewhere on
 * the page, and a menu that stands in its row but is drawn over the page.
 * Those hold still while the rows move, so the list has no say over them.
 */
export function pressedOn(list: Pick<Element, "contains" | "closest">, target: EventTarget): boolean {
  const pressed = target as Element;
  return list.contains(pressed) && pressed.closest(OVER_THE_PAGE) === list.closest(OVER_THE_PAGE);
}

/** The page's presses by keys, and whether the click now on its way was steered (lib/pressAgain.ts `SteeredPresses`). */
const presses = new SteeredPresses();
let steered = false;

/**
 * Whether a press counts however lately something moved: one by keys, on a
 * control that the person went to by keys, and a script's click, which is
 * no press at all. A button that counted makes one itself, as on the hidden
 * field that opens the file picker.
 *
 * The page judges each press once, at the window, and every guard reads
 * that answer. Enter on a button outside a list may hand the focus into the
 * list, where Enter again is its twin.
 */
export function alwaysCounts(e: Pick<globalThis.MouseEvent, "isTrusted">): boolean {
  return !e.isTrusted || steered;
}

/** One guard, and the word to it that what it holds has moved. */
function useMoves(): { guard: Guard; moved: () => void } {
  const [moves] = useState(() => new PressGuard());
  const moved = useCallback(() => moves.moved(LIST, performance.now()), [moves]);
  const onClickCapture = useCallback(
    (e: MouseEvent) => {
      if (alwaysCounts(e) || !pressedOn(e.currentTarget, e.target) || !moves.refuses(LIST, e.timeStamp)) return;
      // A checkbox would turn by itself.
      e.preventDefault();
      e.stopPropagation();
    },
    [moves],
  );
  return { guard: { onClickCapture }, moved };
}

/** How far apart two places of one thing still pass for the same, in px, as near as a line's height is rounded to another at some interface sizes. */
const STILL = 2;
const near = (was: number, now: number): boolean => Math.abs(was - now) <= STILL;

/**
 * Hears when an element has been moved by what stands above it on the page,
 * as by a line that comes in there, which its own rows say nothing of. What
 * grows or shrinks above it is a box before it or around it, and what comes
 * or goes is a child of one around it. Its place counts both on screen and
 * on the page: scrolling changes the first alone, and where the browser
 * scrolls to keep the text in view still, only the second changes. It
 * looks after every scroll too, or the scroll would count with the next
 * change above: one that the browser hid would pass for a move, and a real
 * move could pass for none. `shifted()` says whether the element stands
 * elsewhere on the page, up, down or sideways, than when it last looked,
 * as in the middle of a change that it hasn't heard of yet.
 */
function watchPlace(el: Element, moved: () => void): { stop(): void; shifted(): boolean } {
  const read = () => {
    const { top: screen, left } = layoutBox(el.getBoundingClientRect());
    let [page, side] = [screen, left];
    for (let box = el.parentElement; box; box = box.parentElement) {
      // The page counts what it scrolls in the screen's pixels, and a box in the app's root in the root's own.
      const own = box === document.scrollingElement ? inLayout : (px: number) => px;
      page += own(box.scrollTop);
      side += own(box.scrollLeft);
    }
    return { screen, page, side };
  };
  let was = read();
  const look = () => {
    const now = read();
    if (Math.abs(now.screen - was.screen) > 0.5 && Math.abs(now.page - was.page) > 0.5) moved();
    was = now;
  };
  const sizes = new ResizeObserver(look);
  const watchSizes = () => {
    sizes.disconnect();
    for (let box: Element | null = el; box; box = box.parentElement) {
      if (box !== el) sizes.observe(box);
      for (let above = box.previousElementSibling; above; above = above.previousElementSibling) sizes.observe(above);
    }
  };
  watchSizes();
  const children = new MutationObserver(() => {
    watchSizes();
    look();
  });
  for (let box = el.parentElement; box; box = box.parentElement) children.observe(box, { childList: true });
  // At the window, which hears whatever box around the element scrolls.
  window.addEventListener("scroll", look, { capture: true, passive: true });
  return {
    stop() {
      sizes.disconnect();
      children.disconnect();
      window.removeEventListener("scroll", look, { capture: true });
    },
    shifted() {
      const now = read();
      return !near(was.page, now.page) || !near(was.side, now.side);
    },
  };
}

/**
 * A word for what a guard holds, `now`, that changes only with news: not
 * where `isNews` says that the person did it themselves, as a value typed
 * just before whose write is stored as a picker opens. It takes no press.
 */
export function useNews<T>(now: T, same: (a: T, b: T) => boolean, isNews: (was: T, now: T) => boolean): string {
  const [held, setHeld] = useState({ now, news: 0 });
  if (!same(held.now, now)) setHeld({ now, news: held.news + (isNews(held.now, now) ? 1 : 0) });
  return String(held.news);
}

function useRowMoves(rows: readonly string[], hangs: boolean, moved: () => void): void {
  const drawn = useRef(rows);
  useLayoutEffect(() => {
    const was = drawn.current;
    drawn.current = rows;
    if (rowsMoved(was, rows, hangs)) moved();
  });
}

/**
 * The guard for a list whose rows move (lib/pressAgain.ts), as the props of
 * an element around it. `rows` names the rows drawn and what stands in
 * each, in the order they are drawn, after any sorting and filtering: by
 * their ids, a row that comes in at the top may look like one that joined at
 * the end. Once one of them moves or holds another control, a press in the
 * list does nothing for a moment. A row that joins at the end starts none,
 * so a card that has just come up can be pressed at once. The guard
 * takes the click itself, which a tap, a mouse, Enter, Space and a screen
 * reader all end in, before any control in the list hears it. A press by
 * keys on a control the person went to by keys always counts. `hangs` says
 * the list hangs from its top, so its last row's leaving moves no other.
 * What stands above the list and moves all of it counts as well
 * (`watchPlace()`), so nothing of that belongs in `rows`.
 *
 * What a row says of itself belongs in `rows` only where it moves the rows
 * under it: every other row refuses its press too. A control that turns
 * into another in place has a guard of its own, around it alone. So has
 * what a row draws over the page, whose presses this one never judges.
 */
export function usePressGuard(rows: readonly string[], hangs = false): PlacedGuard {
  const { guard, moved } = useMoves();
  useRowMoves(rows, hangs, moved);
  const ref = useCallback((el: HTMLElement | null) => (el ? watchPlace(el, moved).stop : undefined), [moved]);
  return { ...guard, ref };
}

/** How many sheets and dialogs stand over the page or are on their way there, and who hears when that changes. */
let sheets = 0;
const hearSheets = new Set<() => void>();

function countSheets(by: number): void {
  sheets += by;
  for (const hear of [...hearSheets]) hear();
}

const watchSheets = (hear: () => void) => {
  hearSheets.add(hear);
  return () => void hearSheets.delete(hear);
};

/** Whether a sheet or a dialog stands over the page now, or was asked for and is about to. */
export const underSheet = (): boolean => sheets > 0;

/** The same for what draws by it. Each of them has a guard of its own, which counts it (`useSheetGuard()`). */
export const useUnderSheet = (): boolean => useSyncExternalStore(watchSheets, underSheet);

/**
 * Counts a sheet that waits for what it shows before it opens, from the
 * moment it is asked for until it leaves the page, opened or not. What
 * comes up on the page in between would go again as the sheet takes the
 * focus, and nobody would have read it.
 */
export function useSheetAsked(): void {
  useLayoutEffect(() => {
    countSheets(1);
    return () => countSheets(-1);
  }, []);
}

/**
 * The guard of a sheet or a dialog over the page, as the props of its
 * `<dialog>`. It comes up under the finger that opened it, so for a moment
 * no press in it or on its backdrop counts, and the key that opened it,
 * pressed again, doesn't press what it gave the focus to. The same goes
 * once `rows`, what stands in it, change as `usePressGuard()` has it, and
 * once `content`, the element around all it holds, has another height,
 * since a sheet on the screen's foot lifts everything above a line that
 * comes in, and a dialog in its middle moves it both ways. What stood
 * behind it is guarded as it closes (`useGuardBehind()`).
 *
 * With `content`, nothing that the person does in the sheet may change its
 * height, or their next press is lost: a line that comes with a choice
 * needs its room held from the start.
 */
export function useSheetGuard(open: boolean, rows: readonly string[] = [], content?: RefObject<HTMLElement | null>): Guard {
  const { guard, moved } = useMoves();
  useGuardBehind(open);
  useRowMoves(rows, false, moved);
  // Before the browser draws the sheet, so no press comes between its opening and the guard's knowing of it.
  useLayoutEffect(() => {
    if (!open) return;
    moved();
    presses.cameUp();
    countSheets(1);
    return () => countSheets(-1);
  }, [open, moved]);
  useHeightMoves(open, content, moved);
  return guard;
}

/**
 * The guard of a menu that hangs over the page beside its button, as the
 * props of its box. A menu comes up clear of the finger that opened it, so
 * its lines count at once. One that a refusal opens (`itself`) comes up
 * while the finger may be on its way to what it covers, so its lines wait
 * for a moment. After that only a line that opens or shuts a step, a list
 * that has loaded and a refusal that comes or goes move the lines under
 * them, and each changes the height of `box`. What lies behind isn't
 * guarded as a press closes it, only as it goes by itself.
 */
export function useMenuGuard(open: boolean, box: RefObject<HTMLElement | null>, itself = false): Guard {
  const { guard, moved } = useMoves();
  // Before the browser draws the menu, so no press comes between.
  useLayoutEffect(() => {
    if (open && itself) moved();
  }, [open, itself, moved]);
  useHeightMoves(open, box, moved);
  useGuardAsTaken(() => box.current, open);
  return guard;
}

function useHeightMoves(open: boolean, content: RefObject<HTMLElement | null> | undefined, moved: () => void): void {
  useLayoutEffect(() => {
    const box = content?.current;
    if (!open || !box) return;
    let height = box.offsetHeight;
    const sizes = new ResizeObserver(() => {
      if (box.offsetHeight === height) return;
      height = box.offsetHeight;
      moved();
    });
    sizes.observe(box);
    return () => sizes.disconnect();
  }, [open, content, moved]);
}

const WINDOW = "window";
const behind = new PressGuard();

/** Where the control stood that was last pressed, as it was pressed, or null once a key was pressed since. */
let pressed: LayoutBox | null = null;

/** Where the finger is, for what opens at a press and must not lie there. Null where a key was pressed since the last press. */
export function pressedPlace(): LayoutBox | null {
  return pressed;
}

/** Whether the page was last touched by a key or a screen reader, and not by a finger or the mouse. */
let byKeys = false;

/** Whether what a script gives the focus shows its ring: after a key it does, as the browser's own rule has it. */
export function lastByKeys(): boolean {
  return byKeys;
}

/** What a person does on the page, whose handlers run before the next task. */
const ACTS = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "keydown", "input", "change", "submit"] as const;

/** Whether the page is answering something that the person did just now, which so may close what goes from it. */
let acting = false;

function hearAct(e: Event): void {
  if (e.isTrusted) actedHere();
}

/** Says that the person here did what the page now answers, where none of `ACTS` tells of it, as a phone's Back or a screen reader that moves the focus. */
export function actedHere(): void {
  if (acting) return;
  acting = true;
  setTimeout(() => (acting = false));
}

/** Hears each press at the window, before any guard: judges it for all of them, and refuses it where a sheet or a button has just gone. */
function hearPress(e: globalThis.MouseEvent): void {
  if (!e.isTrusted) return;
  steered = e.type === "click" && presses.press(e.detail);
  byKeys = e.type === "click" && e.detail === 0;
  if (e.type === "click") {
    const control = byKeys ? null : (e.target as Element).closest("button, a, label");
    pressed = control === null ? null : layoutBox(control.getBoundingClientRect());
  }
  if ((alwaysCounts(e) || !behind.refuses(WINDOW, e.timeStamp)) && (byKeys || !meantForTaken(e))) return;
  e.preventDefault();
  e.stopPropagation();
}

// As the file loads and not with the first guard, which a press may bring up. A test loads it with no window.
if (typeof window !== "undefined") {
  window.addEventListener(
    "keydown",
    (e) => {
      presses.key(e.key);
      byKeys = true;
      // What a key opens without a click, as Enter in a field, has no finger to stand clear of.
      pressed = null;
    },
    true,
  );
  for (const type of ["pointerdown", "mousedown", "click"] as const) window.addEventListener(type, hearPress, true);
  for (const type of ACTS) window.addEventListener(type, hearAct, true);
}

/**
 * For a moment after a sheet has closed, no press does anything, whatever
 * stands there. The second tap of a double tap on its button lands on the
 * page behind, or on the page that its link opened, where a button that
 * deletes may be. Its backdrop lay over the whole window, so all of the
 * window is guarded. The first events of a press are taken as well as its
 * click, or it would put the focus, and a phone's keyboard, in a field
 * behind.
 */
export function useGuardBehind(open: boolean): void {
  // As the sheet leaves the page and not once the page is drawn, so no press comes between.
  useLayoutEffect(() => {
    if (!open) return;
    return guardPage;
  }, [open]);
}

/**
 * The same for a line on the page whose button goes once its press is
 * answered, such as **Undo**: what stood under it comes up to where the
 * second tap lands. Called as the answer comes, before the page is drawn.
 */
export function guardPage(): void {
  behind.moved(WINDOW, performance.now());
}

/** What a press lands on. */
export const PRESSED = "button, input, select, textarea, label, a";
/** Text that is written in takes a press as well, by its lines. */
export const WRITTEN = "[contenteditable='true'] :is(p, h1, h2, h3, img)";
const AIMED_AT = `${PRESSED}, ${WRITTEN}, [role='option']`;

/** What went by itself: when, the place it had, and where all that takes a press stood then. */
type Taken = { at: number; place: LayoutBox; stood: ReadonlyMap<Element, LayoutBox> };
let taken: Taken[] = [];
const forget = (at: number) => (taken = taken.filter((one) => at - one.at < PRESS_AGAIN_MS));

const stoodStill = (was: LayoutBox | undefined, now: LayoutBox): boolean => was !== undefined && (["top", "right", "bottom", "left"] as const).every((side) => near(was[side], now[side]));

/**
 * Whether a finger or the mouse may have been on its way to something else
 * than what it has pressed: to what has just gone from there, or to what
 * stood there until the page moved up. What stood in this very place
 * before, and in sight, was meant.
 */
function meantForTaken(e: globalThis.MouseEvent): boolean {
  if (forget(e.timeStamp).length === 0) return false;
  const on = (e.target as Element).closest(AIMED_AT);
  const [x, y] = [inLayout(e.clientX), inLayout(e.clientY)];
  return taken.some(({ place, stood }) => (x >= place.left && x <= place.right && y >= place.top && y <= place.bottom) || (on !== null && !stoodStill(stood.get(on), layoutBox(on.getBoundingClientRect()))));
}

/**
 * For a step, a card or a menu that goes by itself, as once another DM
 * changed what it is about: what stood under it comes up to where a press
 * for it is on its way. For a moment no press by a finger or the mouse
 * counts where it stood, nor on what stands elsewhere since or is new.
 * What stood still takes a press at once, and a key always presses, as it
 * is aimed at no place.
 *
 * React changes the page from its top down, and calls this as it comes to
 * the element, which still stands. What it changed before that stands
 * where it will already, so nobody can tell what moved there. Where any of
 * that has shifted the element, the whole page waits for a moment
 * (`guardPage()`), and so it does where the element's place isn't known.
 * One thing passes for still that isn't: what the same change moves
 * elsewhere without shifting the element, such as the lines of the index
 * under one that goes, since the parts above have changed by then. Nothing
 * in the index or the header deletes, archives or shares by one press.
 *
 * One that the person here closes guards nothing, and neither does one
 * whose own button waited for the answer that took it away, one that goes
 * with its page, nor one behind a sheet. `box` finds the element, once as
 * it opens.
 */
export function useGuardAsTaken(box: () => HTMLElement | null, open = true): void {
  useLayoutEffect(() => {
    if (!open) return;
    const el = box();
    const on = location.pathname;
    const place = el && watchPlace(el, () => {});
    return () => {
      place?.stop();
      if (acting || location.pathname !== on || el?.querySelector("[aria-busy='true']")) return;
      // A sheet over it hid its going, and guards the page itself as it closes.
      if (underSheet() && !el?.closest("dialog")) return;
      if (el === null || place?.shifted() !== false) return guardPage();
      const stood = new Map(Array.from(document.querySelectorAll(AIMED_AT), (one) => [one, layoutBox(one.getBoundingClientRect())]));
      const at = performance.now();
      forget(at).push({ at, place: layoutBox(el.getBoundingClientRect()), stood });
    };
  }, [open]);
}

/** A row pressed here: what draws it once the room no longer lists it, and the height it had. */
export type HeldRow<T> = { value: T; height: number };

export type HeldRows<T> = {
  held: ReadonlyMap<string, HeldRow<T>>;
  /** Holds a row pressed here in its place, `row` being its box now. */
  hold(key: string, value: T, row: HTMLElement | null): void;
  /** Lets it go, where the press came to nothing. */
  release(key: string): void;
};

/**
 * The rows held where they stand once a press in them has shown something
 * to players or let someone in. The row says what happened instead of
 * moving to its new group or off the list, so the rows under it wait where
 * the next tap is about to land. The list sorts itself anew when it is next
 * opened: the rows are let go once `open` is false, which the caller passes,
 * since a list may stay mounted while nobody sees it.
 */
export function useHeldRows<T>(open: boolean): HeldRows<T> {
  const [held, setHeld] = useState<ReadonlyMap<string, HeldRow<T>>>(new Map());
  useEffect(() => {
    if (!open) setHeld((h) => (h.size === 0 ? h : new Map()));
  }, [open]);
  const hold = useCallback((key: string, value: T, row: HTMLElement | null) => setHeld((h) => new Map(h).set(key, { value, height: row?.offsetHeight ?? 0 })), []);
  const release = useCallback(
    (key: string) =>
      setHeld((h) => {
        if (!h.has(key)) return h;
        const next = new Map(h);
        next.delete(key);
        return next;
      }),
    [],
  );
  return { held, hold, release };
}

/** The keys of a list's rows in the places they hold on screen: the room's, `live`, as it orders them until a row is held, and then where they stood, the held ones among them. */
export function useRowPlaces(live: readonly string[], held: ReadonlyMap<string, unknown>): readonly string[] {
  const drawn = useRef<readonly string[]>([]);
  const rows = held.size === 0 ? live : inPlace(drawn.current, [...live, ...held.keys()]);
  useLayoutEffect(() => {
    drawn.current = rows;
  });
  return rows;
}
