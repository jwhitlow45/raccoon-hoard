/**
 * A list whose rows move under a finger: a press takes its row away or
 * swaps its control, the next row's button comes up to the same place, and
 * the second tap of a double tap shows, hides or deletes that one too. So
 * for a moment after a list's rows have changed, a press in it does
 * nothing.
 *
 * The moment starts when the rows change, whether at the tap or once the
 * server has answered it, and also when another device changed them. A
 * press is judged by its own time stamp and never by a timer, since a slow
 * page can run a tap long after the finger made it.
 */

/** Two presses closer than this are one: a double tap never counts as a second press. Windows takes two clicks up to half a second apart as a double click, so no less. */
export const PRESS_AGAIN_MS = 500;

/** One list's guard, or one for each of several places by its key. Times are on the page's clock, as `performance.now()` and an event's `timeStamp` are. */
export class PressGuard<Key = string> {
  readonly #moved = new Map<Key, number>();

  /** What stands at `key` changed at `at`. */
  moved(key: Key, at: number): void {
    this.#moved.set(key, at);
  }

  /** Whether a press made at `at` came too soon after the change to be meant for what stands there now. One made before the change was meant for what stood there then. */
  refuses(key: Key, at: number): boolean {
    const moved = this.#moved.get(key);
    return moved !== undefined && at - moved < PRESS_AGAIN_MS;
  }

  /** Forgets every place but these. */
  keepOnly(keys: ReadonlySet<Key>): void {
    for (const key of this.#moved.keys()) if (!keys.has(key)) this.#moved.delete(key);
  }
}

/** Keys that press, or that only go with another key. Any other may move the focus. */
const STAYING_KEYS: ReadonlySet<string> = new Set(["Enter", " ", "Shift", "Control", "Alt", "Meta"]);

/**
 * Which presses by keys were steered. A finger or a mouse presses a place,
 * and the rows move under it. A key presses the control that has the focus,
 * wherever that stands, so a press after Tab or an arrow is meant for it and
 * always counts. One that follows a press with no such key between is the
 * double tap's twin: the focus was handed on to it, or its control changed.
 *
 * A sheet takes the focus as it comes up, so a key pressed before then went
 * to nothing in it (`cameUp()`).
 *
 * A screen reader's press sends no key, so soon after a change it is held
 * back too. The control's name or meaning has just changed, and the person
 * has not heard the new one yet.
 */
export class SteeredPresses {
  #steered = true;

  /** A key went down on the page. */
  key(key: string): void {
    if (!STAYING_KEYS.has(key)) this.#steered = true;
  }

  /** What they press has come up and taken the focus, maybe by a key: that key pressed again lands on whichever control the focus went to. */
  cameUp(): void {
    this.#steered = false;
  }

  /** A press, by its click's `detail`, which is 0 for one made by keys or a screen reader: whether it was steered. */
  press(detail: number): boolean {
    const steered = detail === 0 && this.#steered;
    this.#steered = false;
    return steered;
  }
}

/**
 * Whether a list drawn as `was` and now as `now` may show another control
 * where one stood. Rows added at the end move none of those before them. Nor
 * does the last row by leaving, where the list `hangs` from its top. In a
 * sheet that stands on the screen's foot or a dialog in its middle, the rows
 * before it come down.
 */
export function rowsMoved(was: readonly string[], now: readonly string[], hangs = false): boolean {
  return was.some((row, i) => now[i] !== row && !(hangs && i >= now.length));
}

/** A box's place on screen. */
export type Place = { top: number; left: number };

/**
 * Which boxes may stand where another did a moment ago: those that stand
 * elsewhere now, and one drawn for the first time as another left, such as
 * the toast that waited for the one row. One that comes with none leaving
 * has not moved.
 */
export function movedPlaces<Key>(was: ReadonlyMap<Key, Place>, now: ReadonlyMap<Key, Place>): Key[] {
  const left = [...was.keys()].some((key) => !now.has(key));
  return [...now].flatMap(([key, place]) => {
    const before = was.get(key);
    const moved = before ? Math.abs(before.top - place.top) > 0.5 || Math.abs(before.left - place.left) > 0.5 : left;
    return moved ? [key] : [];
  });
}

/**
 * The rows of a list in the places they hold on screen, for a list where a
 * row pressed here stays: those drawn before in that order, then the new
 * ones at the end, where they push no other row away.
 */
export function inPlace(was: readonly string[], now: readonly string[]): string[] {
  const live = new Set(now);
  const stayed = was.filter((key) => live.has(key));
  const had = new Set(stayed);
  return [...stayed, ...[...live].filter((key) => !had.has(key))];
}
