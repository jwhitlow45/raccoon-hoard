import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { inPlace, PressGuard, rowsMoved, SteeredPresses } from "../lib/pressAgain.ts";

const LIST = "list";

/** The props that put a guard on an element. */
export type Guard = { onClickCapture(e: MouseEvent): void };

/** The presses of a list or a stack, told what keys go down on the page (lib/pressAgain.ts `SteeredPresses`). */
export function useSteeredPresses(): SteeredPresses {
  const [presses] = useState(() => new SteeredPresses());
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => presses.key(e.key);
    // On the page and not the list: the focus may have fallen out of the list with its row.
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [presses]);
  return presses;
}

/** One guard, and the word to it that what it holds has moved. */
function useMoves(): { guard: Guard; moved: () => void; presses: SteeredPresses } {
  const [moves] = useState(() => new PressGuard());
  const presses = useSteeredPresses();
  const moved = useCallback(() => moves.moved(LIST, performance.now()), [moves]);
  const onClickCapture = useCallback(
    (e: MouseEvent) => {
      if (presses.press(e.detail) || !moves.refuses(LIST, e.timeStamp)) return;
      // React also hands up the presses of a card or a menu that a row draws in a portal, which stands still as the rows move.
      if (!e.currentTarget.contains(e.target as Node)) return;
      // A checkbox would turn by itself.
      e.preventDefault();
      e.stopPropagation();
    },
    [moves, presses],
  );
  return { guard: { onClickCapture }, moved, presses };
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
 * an element around it. `rows` names the rows drawn, in order, and what
 * stands in each: once one of them moves or holds another control, a press
 * in the list does nothing for a moment. A row that joins at the end starts
 * none, so a card that has just come up can be pressed at once. The guard
 * takes the click itself, which a tap, a mouse, Enter, Space and a screen
 * reader all end in, before any control in the list hears it. A press by
 * keys on a control the person went to by keys always counts. `hangs` says
 * the list hangs from its top, so its last row's leaving moves no other.
 *
 * What a row says of itself belongs in `rows` only where it moves the rows
 * under it: every other row refuses its press too. A control that turns
 * into another in place has a guard of its own, around it alone. So has
 * what a row draws in a portal, whose presses this one never judges.
 */
export function usePressGuard(rows: readonly string[], hangs = false): Guard {
  const { guard, moved } = useMoves();
  useRowMoves(rows, hangs, moved);
  return guard;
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
  const { guard, moved, presses } = useMoves();
  useGuardBehind(open);
  useRowMoves(rows, false, moved);
  // Before the browser draws the sheet, so no press comes between its opening and the guard's knowing of it.
  useLayoutEffect(() => {
    if (!open) return;
    moved();
    presses.cameUp();
  }, [open, moved, presses]);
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
  return guard;
}

const WINDOW = "window";
const behind = new PressGuard();
const behindPresses = new SteeredPresses();
let listening = false;

function refuseBehind(e: globalThis.MouseEvent): void {
  // As in a list, Tab or an arrow since the last press says that the person went to what they press now.
  const steered = e.type === "click" && behindPresses.press(e.detail);
  if (steered || !behind.refuses(WINDOW, e.timeStamp)) return;
  e.preventDefault();
  e.stopPropagation();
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
    if (!listening) {
      // For good, since the press to refuse comes once the sheet is gone.
      listening = true;
      for (const type of ["pointerdown", "mousedown", "click"] as const) window.addEventListener(type, refuseBehind, true);
      window.addEventListener("keydown", (e) => behindPresses.key(e.key), true);
    }
    return () => behind.moved(WINDOW, performance.now());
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
