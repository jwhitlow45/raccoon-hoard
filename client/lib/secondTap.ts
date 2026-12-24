import { PRESS_AGAIN_MS } from "./pressAgain.ts";

/**
 * A step that asks on its own spot: the first tap turns the control into a
 * question and the second one acts (docs/design/ux-pass.md, section 6). No
 * React and no DOM here, so its times are tested on a fake clock.
 */
export type TapClock = { set(run: () => void, ms: number): unknown; clear(handle: unknown): void };

/** A double tap is one slip, so the second tap counts only after this long, as every guard has it. */
export const COUNTS_AFTER_MS = PRESS_AGAIN_MS;
/**
 * A question a finger or a mouse opened and nobody answers goes back to
 * rest, so a tap much later asks again. Long enough to look up from the
 * phone and back. One the keyboard or a screen reader opened has no clock,
 * since the question may take longer to be heard than any time given it.
 */
export const RESTS_AFTER_MS = 10_000;

export class SecondTap {
  #armed = false;
  #counts = false;
  #timers: unknown[] = [];
  readonly #clock: TapClock;
  readonly #act: () => void;
  readonly #changed: (armed: boolean) => void;
  readonly #keyboardOn: () => boolean;

  /** `keyboardOn` says whether the keyboard's focus is on the control now, which keeps its question up however long it takes. */
  constructor(clock: TapClock, act: () => void, changed: (armed: boolean) => void, keyboardOn: () => boolean = () => false) {
    this.#clock = clock;
    this.#act = act;
    this.#changed = changed;
    this.#keyboardOn = keyboardOn;
  }

  /** `byHand` is a finger's tap or a mouse's click, and not a key's or a screen reader's. */
  tap(byHand = true): void {
    if (!this.#armed) {
      this.#armed = true;
      this.#timers = [this.#clock.set(() => (this.#counts = true), COUNTS_AFTER_MS)];
      if (byHand) this.#timers.push(this.#clock.set(() => this.#keyboardOn() || this.rest(), RESTS_AFTER_MS));
      this.#changed(true);
      return;
    }
    if (!this.#counts) return;
    this.rest();
    this.#act();
  }

  /** Back to asking first: Escape, a tap beside it, the focus gone, or its time over. */
  rest(): void {
    if (!this.#armed) return;
    this.dispose();
    this.#changed(false);
  }

  /** Nothing of it runs once its control is gone. */
  dispose(): void {
    for (const timer of this.#timers) this.#clock.clear(timer);
    this.#timers = [];
    this.#armed = false;
    this.#counts = false;
  }
}

/** What a screen reader hears as the question comes up: "Revoke? Tap again to revoke." */
export function askWords(word: string, of?: string, lost?: string): string {
  return `${word}? Tap again to ${word.charAt(0).toLowerCase()}${word.slice(1)}${of === undefined ? "" : ` ${of}`}.${lost === undefined ? "" : ` ${lost}`}`;
}
