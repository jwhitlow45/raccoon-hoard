import type { TapClock } from "./secondTap.ts";

/**
 * What a screen reader hears while a tap is on its way, as "Saving", since
 * many say nothing of `aria-busy` (docs/design/ux-pass.md, section 6). No
 * React and no DOM in the class, so its times are tested on a fake clock.
 */

/** A quick answer turns no spinner and says no word. Button.tsx shows its spinner after as long. */
export const WORKING_AFTER_MS = 300;

/** What a button is `doing`, for the taps people wait for most. One without a word of its own is "Working". */
export const DOING = { save: "Saving", create: "Creating", restore: "Restoring", delete: "Deleting", signIn: "Signing in", signOut: "Signing out", duplicate: "Duplicating", link: "Linking", unlink: "Unlinking" } as const;

/** What is read out: `home` is the dialog or the page a tap was in, and `say` changes the words there. */
export type Voice<Place, Home> = { home(place: Place): Home; say(home: Home, words: string): void };

export class Working<Place, Home extends object> {
  /** The waits that go on, with the timer of each. */
  readonly #waits = new Map<object, unknown>();
  /** The wait each home said last, which keeps its words until it ends. */
  readonly #said = new Map<Home, object>();
  readonly #clock: TapClock;
  readonly #voice: Voice<Place, Home>;

  constructor(clock: TapClock, voice: Voice<Place, Home>) {
    this.#clock = clock;
    this.#voice = voice;
  }

  /** A tap at `place` is on its way. What comes back ends the wait, and takes its word away unless another was said there since. */
  begin(place: Place, words: string): () => void {
    const wait = {};
    const home = this.#voice.home(place);
    this.#waits.set(
      wait,
      this.#clock.set(() => {
        this.#said.set(home, wait);
        this.#voice.say(home, words);
      }, WORKING_AFTER_MS),
    );
    return () => {
      if (!this.#waits.has(wait)) return;
      this.#clock.clear(this.#waits.get(wait));
      this.#waits.delete(wait);
      if (this.#said.get(home) !== wait) return;
      this.#said.delete(home);
      this.#voice.say(home, "");
    };
  }
}

/**
 * One element in each home, read out as its words change and drawn
 * nowhere. It stands there before it has words, since a reader may miss an
 * element that comes with them. A dialog has its own, since a modal one
 * hides everything else from a reader, and so a wait that began on the page
 * is never said in a dialog opened since. The line that says how it ended
 * is another element's, so taking these words away leaves it be.
 */
function pageVoice(): Voice<Element, Element> {
  const regions = new WeakMap<Element, HTMLElement>();
  return {
    home(place) {
      const home = place.closest("dialog") ?? document.body;
      let region = regions.get(home);
      if (region === undefined) regions.set(home, (region = made()));
      // What draws the home may have cleared it since.
      if (region.parentElement !== home) home.append(region);
      return home;
    },
    say(home, words) {
      const region = regions.get(home);
      if (region !== undefined) region.textContent = words;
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

const page = new Working<Element, Element>({ set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) }, pageVoice());

/** Says `words` once while what `place` started is on its way. The caller calls what comes back as it ends. */
export const working = (place: Element, words: string): (() => void) => page.begin(place, words);
