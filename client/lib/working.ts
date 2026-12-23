import type { TapClock } from "./secondTap.ts";

/**
 * What a screen reader hears while a tap is on its way, as "Saving", since
 * many say nothing of `aria-busy` (docs/design/ux-pass.md, section 6). No
 * React and no DOM in the class, so its times are tested on a fake clock.
 */

/** A quick answer turns no spinner and says no word. Button.tsx shows its spinner after as long. */
export const WORKING_AFTER_MS = 300;

/** What a button is `doing`, for the taps people wait for most. One without a word of its own is "Working". */
export const DOING = { save: "Saving", create: "Creating", restore: "Restoring", delete: "Deleting", signIn: "Signing in" } as const;

/** The one place that is read out: `near` puts it where a reader can hear it, and `say` changes its words. */
export type Voice<Place> = { near(place: Place): void; say(words: string): void };

export class Working<Place> {
  /** The waits that go on, with the timer of each. The one said last keeps the voice until it ends. */
  readonly #waits = new Map<object, unknown>();
  #said: object | null = null;
  readonly #clock: TapClock;
  readonly #voice: Voice<Place>;

  constructor(clock: TapClock, voice: Voice<Place>) {
    this.#clock = clock;
    this.#voice = voice;
  }

  /** A tap at `place` is on its way. What comes back ends the wait, and takes its word away unless another was said since. */
  begin(place: Place, words: string): () => void {
    const wait = {};
    this.#voice.near(place);
    this.#waits.set(
      wait,
      this.#clock.set(() => {
        this.#said = wait;
        this.#voice.say(words);
      }, WORKING_AFTER_MS),
    );
    return () => {
      if (!this.#waits.has(wait)) return;
      this.#clock.clear(this.#waits.get(wait));
      this.#waits.delete(wait);
      if (this.#said !== wait) return;
      this.#said = null;
      this.#voice.say("");
    };
  }
}

/**
 * One element, read out as its words change and drawn nowhere. It stands
 * there before it has words, since a reader may miss an element that comes
 * with them, and inside the open dialog where the tap was in one, since a
 * modal dialog hides everything else from a reader. The line that says how
 * it ended is another element's, so taking these words away leaves it be.
 */
function pageVoice(): Voice<Element> {
  let region: HTMLElement | null = null;
  return {
    near(place) {
      region ??= made();
      const home = place.closest("dialog") ?? document.body;
      if (region.parentElement !== home) home.append(region);
    },
    say(words) {
      if (region !== null) region.textContent = words;
    },
  };
}

function made(): HTMLElement {
  const region = document.createElement("div");
  region.setAttribute("aria-live", "polite");
  region.setAttribute("data-hoard-working", "");
  // At the top, or it would make the page a pixel longer than what it shows.
  Object.assign(region.style, { position: "absolute", top: "0", left: "0", width: "1px", height: "1px", overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" });
  return region;
}

const page = new Working<Element>({ set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) }, pageVoice());

/** Says `words` once while what `place` started is on its way. The caller calls what comes back as it ends. */
export const working = (place: Element, words: string): (() => void) => page.begin(place, words);
